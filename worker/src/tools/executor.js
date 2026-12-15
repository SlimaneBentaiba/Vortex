// Tool executor (R6).
//
// Connects the typed registry to the planner and the runtime tables:
//   - automatic tools (task/event create and edit, reschedule apply, goal
//     breakdown apply, web search) run immediately, are logged in tool_actions
//     and, when they change data, can be undone;
//   - gated tools (delete, publish, share, message) never run here. They create
//     a task_run + task_step + approval_request and return approval_required.
//     The action runs only after the user approves it.
//
// Model output is validated by the registry before any write. Web and file
// content cannot trigger tools (the registry refuses those sources).

import { validateToolCall, ToolError } from './registry.js';
import { createToolRepository, ToolRepositoryError } from './repository.js';
import { webSearch } from './search.js';
import { createPlannerRepository, PlannerError } from '../planner/repository.js';
import { createTaskRepository, TaskRepositoryError } from '../ai/task-repository.js';
import { AGENT_ERROR_CODES } from '../ai/contracts.js';
import { validateModelProposal } from '../planner/nl.js';

const DEFAULT_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_RESULT_JSON = 16_384;

export class ToolExecutionError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ToolExecutionError';
    this.code = code;
  }
}

const invalid = (message) => new ToolExecutionError('invalid_input', message);
const notFound = (message) => new ToolExecutionError('not_found', message);

function mapError(error) {
  if (error instanceof ToolExecutionError) return error;
  if (error instanceof ToolError) return new ToolExecutionError(error.code, error.message);
  if (error instanceof ToolRepositoryError) return new ToolExecutionError(error.code, error.message);
  if (error instanceof PlannerError) {
    switch (error.code) {
      case 'invalid_input': return new ToolExecutionError('invalid_input', error.message);
      case 'not_found': return new ToolExecutionError('not_found', error.message);
      case 'referenced':
      case 'cycle':
      case 'conflict': return new ToolExecutionError('conflict', error.message);
      default: return new ToolExecutionError('internal_error', 'Tool operation failed.');
    }
  }
  if (error instanceof TaskRepositoryError) {
    switch (error.code) {
      case 'not_found': return new ToolExecutionError('not_found', error.message);
      case 'approval_expired': return new ToolExecutionError('approval_expired', error.message);
      case 'state_conflict':
      case 'conflict':
      case 'idempotency_conflict':
      case 'run_terminal':
      case 'step_not_waiting_approval': return new ToolExecutionError('state_conflict', error.message);
      case 'invalid_input':
      case 'invalid_decision': return new ToolExecutionError('invalid_input', error.message);
      default: return new ToolExecutionError('internal_error', 'Tool operation failed.');
    }
  }
  return new ToolExecutionError('internal_error', 'Tool operation failed.');
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

function nowIso(now) {
  return typeof now === 'function' ? now() : new Date().toISOString();
}

function taskFields(prev) {
  return {
    title: prev.title,
    notes: prev.notes ?? null,
    status: prev.status,
    priority: prev.priority ?? null,
    goalId: prev.goalId ?? null,
    isInbox: prev.isInbox ?? false,
    scheduledDate: prev.scheduledDate ?? null,
    startAt: prev.startAt ?? null,
    endsAt: prev.endsAt ?? null,
    estimateMinutes: prev.estimateMinutes ?? null,
    dueAt: prev.dueAt ?? null,
  };
}

function eventFields(prev) {
  return {
    title: prev.title,
    startsAt: prev.startsAt,
    endsAt: prev.endsAt,
    allDay: prev.allDay ?? false,
    location: prev.location ?? null,
    goalId: prev.goalId ?? null,
    recurrence: prev.recurrence ?? 'none',
  };
}

function goalFields(prev) {
  return {
    id: prev.id,
    parentId: prev.parentId ?? null,
    level: prev.level,
    title: prev.title,
    periodStart: prev.periodStart,
    periodEnd: prev.periodEnd,
    status: prev.status ?? 'active',
    createdAt: prev.createdAt,
  };
}

function assertResultSize(value) {
  const json = JSON.stringify(value ?? null);
  if (typeof json === 'string' && json.length > MAX_RESULT_JSON) {
    throw new ToolExecutionError('result_too_large', 'Tool result is too large.');
  }
}

/**
 * Create a tool executor bound to one D1 database.
 * @param {object} db - D1 database binding.
 * @param {{now?: () => string, newId?: (prefix: string) => string, fetchImpl?: typeof fetch, approvalTtlMs?: number}} [options]
 */
export function createToolExecutor(db, {
  now,
  newId,
  fetchImpl = fetch,
  approvalTtlMs = DEFAULT_APPROVAL_TTL_MS,
} = {}) {
  const toolRepo = createToolRepository(db, { now, newId });
  const planner = createPlannerRepository(db, { now, newId });
  const runs = createTaskRepository(db, { now, newId });
  const ttl = Number.isFinite(approvalTtlMs) && approvalTtlMs > 0
    ? Math.min(Math.floor(approvalTtlMs), 7 * 24 * 60 * 60 * 1000)
    : DEFAULT_APPROVAL_TTL_MS;

  async function performTool(userId, call) {
    const p = call.parameters;

    switch (call.tool) {
      case 'task_create': {
        const task = await planner.createTask(userId, p);
        return {
          actionStatus: 'executed',
          result: { task },
          undo: { kind: 'delete_task', id: task.id },
        };
      }
      case 'task_update': {
        const before = await planner.getTask(userId, p.id);
        if (!before) throw notFound('Task not found.');
        const task = await planner.updateTask(userId, p.id, p.patch);
        if (!task) throw notFound('Task not found.');
        return {
          actionStatus: 'executed',
          result: { task },
          undo: { kind: 'restore_task', id: p.id, previous: before },
        };
      }
      case 'event_create': {
        const event = await planner.createEvent(userId, p);
        return {
          actionStatus: 'executed',
          result: { event },
          undo: { kind: 'delete_event', id: event.id },
        };
      }
      case 'event_update': {
        const before = await planner.getEvent(userId, p.id);
        if (!before) throw notFound('Event not found.');
        const event = await planner.updateEvent(userId, p.id, p.patch);
        if (!event) throw notFound('Event not found.');
        return {
          actionStatus: 'executed',
          result: { event },
          undo: { kind: 'restore_event', id: p.id, previous: before },
        };
      }
      case 'task_delete': {
        const before = await planner.getTask(userId, p.id);
        if (!before) throw notFound('Task not found.');
        const deleted = await planner.deleteTask(userId, p.id);
        if (!deleted) throw notFound('Task not found.');
        return {
          actionStatus: 'executed',
          result: { deleted: true, id: p.id },
          undo: { kind: 'restore_task', id: p.id, previous: before },
        };
      }
      case 'event_delete': {
        const before = await planner.getEvent(userId, p.id);
        if (!before) throw notFound('Event not found.');
        const deleted = await planner.deleteEvent(userId, p.id);
        if (!deleted) throw notFound('Event not found.');
        return {
          actionStatus: 'executed',
          result: { deleted: true, id: p.id },
          undo: { kind: 'restore_event', id: p.id, previous: before },
        };
      }
      case 'goal_delete': {
        const before = await planner.getGoal(userId, p.id);
        if (!before) throw notFound('Goal not found.');
        const deleted = await planner.deleteGoal(userId, p.id);
        if (!deleted) throw notFound('Goal not found.');
        return {
          actionStatus: 'executed',
          result: { deleted: true, id: p.id },
          undo: { kind: 'restore_goal', id: p.id, previous: before },
        };
      }
      case 'publish':
      case 'share':
      case 'message': {
        // R6 gates these actions. No external provider is configured yet, so
        // approval is recorded and no message is sent.
        return {
          actionStatus: 'approved',
          result: { delivered: false, reason: 'provider_not_configured' },
          undo: null,
        };
      }
      case 'web_search': {
        const search = await webSearch({
          query: p.query,
          fetchImpl,
          now: nowIso(now),
        });
        return { actionStatus: 'executed', result: search, undo: null };
      }
      case 'reschedule_apply': {
        const row = await db.prepare(
          'SELECT * FROM notification_proposals WHERE user_id = ? AND id = ?',
        ).bind(userId, p.proposalId).first();
        if (!row) throw notFound('Proposal not found.');
        if (row.status !== 'proposed') {
          throw new ToolExecutionError('state_conflict', 'Proposal is no longer pending.');
        }
        const before = await planner.getTask(userId, row.task_id);
        if (!before) throw notFound('Task not found.');
        const task = await planner.updateTask(userId, row.task_id, { scheduledDate: row.to_date });
        if (!task) throw notFound('Task not found.');
        const ts = nowIso(now);
        const res = await db.prepare(
          `UPDATE notification_proposals SET status = 'accepted', updated_at = ?
           WHERE user_id = ? AND id = ? AND status = 'proposed'`,
        ).bind(ts, userId, row.id).run();
        if ((res?.meta?.changes ?? 0) < 1) {
          await planner.updateTask(userId, row.task_id, { scheduledDate: before.scheduledDate });
          throw new ToolExecutionError('state_conflict', 'Proposal is no longer pending.');
        }
        return {
          actionStatus: 'executed',
          result: {
            proposalId: row.id,
            taskId: row.task_id,
            fromDate: row.from_date,
            toDate: row.to_date,
            task,
          },
          undo: {
            kind: 'restore_task',
            id: row.task_id,
            previous: before,
            proposalId: row.id,
            proposalStatus: 'proposed',
          },
        };
      }
      case 'goal_breakdown_apply': {
        const checked = validateModelProposal(p.modelProposal);
        if (!checked.ok) throw invalid(checked.error);
        const parent = await planner.getGoal(userId, checked.proposal.parentGoalId);
        if (!parent) throw notFound('Parent goal not found.');
        const created = [];
        try {
          for (const child of checked.proposal.children) {
            const goal = await planner.createGoal(userId, { ...child, parentId: parent.id });
            created.push(goal);
          }
        } catch (error) {
          for (const goal of [...created].reverse()) {
            try { await planner.deleteGoal(userId, goal.id); } catch { /* best effort rollback */ }
          }
          throw error;
        }
        return {
          actionStatus: 'executed',
          result: { parentGoalId: parent.id, created },
          undo: { kind: 'delete_goals', ids: created.map((goal) => goal.id) },
        };
      }
      default:
        throw new ToolError('unknown_tool', 'That tool is not supported.');
    }
  }

  async function recordPerformed(userId, call, performed, meta = {}) {
    assertResultSize(performed.result);
    const recorded = await toolRepo.recordAction(userId, {
      runId: meta.runId ?? null,
      stepId: meta.stepId ?? null,
      toolType: call.tool,
      riskLevel: call.riskLevel,
      status: performed.actionStatus,
      summary: call.definition.description,
      parameters: call.parameters,
      result: performed.result,
      undo: performed.undo,
      idempotencyKey: meta.idempotencyKey ?? null,
    });
    return recorded;
  }

  async function createApprovalForCall(userId, call) {
    const summary = call.definition.description;
    const run = await runs.createTaskRun(userId, { objective: summary, maxSteps: 1 });
    await runs.transitionTaskRunStatus(userId, run.id, 'running');
    const step = await runs.createTaskStep(userId, {
      runId: run.id,
      stepOrder: 0,
      description: summary,
      type: 'tool_request',
      riskLevel: call.riskLevel,
      toolType: call.tool,
      parameters: call.parameters,
    });
    await runs.transitionTaskStepStatus(userId, step.id, 'running');
    await runs.transitionTaskStepStatus(userId, step.id, 'waiting_approval');
    await runs.transitionTaskRunStatus(userId, run.id, 'waiting_approval');
    const expiresAt = new Date(Date.parse(nowIso(now)) + ttl).toISOString();
    const approval = await runs.createApprovalRequest(userId, {
      runId: run.id,
      stepId: step.id,
      actionType: call.tool,
      riskLevel: call.riskLevel,
      summary,
      parameters: call.parameters,
      expiresAt,
    });
    return { status: 'approval_required', approval, runId: run.id, stepId: step.id };
  }

  async function executeInternal(userId, input = {}) {
    const call = validateToolCall(input);
    const idempotencyKey = input.idempotencyKey ?? null;

    if (idempotencyKey) {
      const existing = await toolRepo.findByIdempotencyKey(userId, idempotencyKey);
      if (existing) {
        const same = existing.toolType === call.tool
          && stableStringify(existing.parameters) === stableStringify(call.parameters);
        if (!same) {
          throw new ToolExecutionError('conflict', 'Idempotency key was already used with a different tool call.');
        }
        return { status: 'replayed', action: existing };
      }
    }

    if (call.approvalRequired) {
      return createApprovalForCall(userId, call);
    }

    const performed = await performTool(userId, call);
    const recorded = await recordPerformed(userId, call, performed, { idempotencyKey });
    if (!recorded.created) {
      return { status: 'replayed', action: recorded.action };
    }
    return {
      status: performed.actionStatus === 'approved' ? 'approved' : 'executed',
      action: recorded.action,
      result: recorded.action.result,
    };
  }

  async function execute(userId, input = {}) {
    try {
      return await executeInternal(userId, input);
    } catch (error) {
      throw mapError(error);
    }
  }

  async function decideApproval(userId, approvalId, decision) {
    try {
      if (decision !== 'approve' && decision !== 'deny') {
        throw invalid('decision must be approve or deny.');
      }
      const approval = await runs.getApprovalRequest(userId, approvalId);
      if (!approval) throw notFound('Approval not found.');
      if (approval.status !== 'pending') {
        throw new ToolExecutionError('state_conflict', 'Approval is already decided.');
      }

      const mapped = decision === 'approve' ? 'approved' : 'denied';
      const decided = await runs.decideApprovalRequest(userId, approvalId, mapped);

      if (decision === 'deny') {
        await runs.transitionTaskStepStatus(userId, approval.stepId, 'cancelled');
        await runs.transitionTaskRunStatus(userId, approval.runId, 'cancelled');
        return { status: 'denied', approval: decided };
      }

      // waiting_approval -> running -> completed is the allowed run path.
      await runs.transitionTaskRunStatus(userId, approval.runId, 'running');

      const step = await runs.getTaskStep(userId, approval.stepId);
      if (!step) throw notFound('Approval step not found.');
      // waiting_approval -> running -> completed is the allowed step path.
      await runs.transitionTaskStepStatus(userId, step.id, 'running');

      let call;
      try {
        call = validateToolCall({
          tool: step.toolType,
          parameters: step.parameters,
          source: 'model',
        });
      } catch (error) {
        throw mapError(error);
      }

      try {
        const performed = await performTool(userId, call);
        const recorded = await recordPerformed(userId, call, performed, {
          runId: approval.runId,
          stepId: approval.stepId,
          idempotencyKey: `approval:${approval.id}`,
        });
        await runs.transitionTaskStepStatus(userId, step.id, 'completed', {
          result: performed.result,
        });
        await runs.transitionTaskRunStatus(userId, approval.runId, 'completed');
        return {
          status: 'approved',
          approval: decided,
          action: recorded.action,
          result: recorded.action.result,
        };
      } catch (error) {
        const failure = mapError(error);
        const agentError = {
          code: AGENT_ERROR_CODES.INTERNAL_ERROR,
          message: 'Approved tool action failed.',
          source: 'tool',
          retryable: false,
        };
        try {
          await runs.transitionTaskStepStatus(userId, step.id, 'failed', { error: agentError });
          await runs.transitionTaskRunStatus(userId, approval.runId, 'failed', { error: agentError });
        } catch { /* the original failure is more useful */ }
        throw failure;
      }
    } catch (error) {
      throw mapError(error);
    }
  }

  async function applyUndoPlan(userId, plan) {
    if (!plan || typeof plan !== 'object') throw new ToolExecutionError('state_conflict', 'This action cannot be undone.');

    switch (plan.kind) {
      case 'delete_task': {
        const deleted = await planner.deleteTask(userId, plan.id);
        if (!deleted) throw notFound('Task not found.');
        return;
      }
      case 'restore_task': {
        const existing = await planner.getTask(userId, plan.id);
        if (existing) {
          const updated = await planner.updateTask(userId, plan.id, taskFields(plan.previous));
          if (!updated) throw notFound('Task not found.');
        } else {
          await planner.createTask(userId, {
            id: plan.id,
            ...taskFields(plan.previous),
            createdAt: plan.previous.createdAt,
          });
        }
        if (plan.proposalId && plan.proposalStatus) {
          await db.prepare(
            `UPDATE notification_proposals SET status = ?, updated_at = ?
             WHERE user_id = ? AND id = ? AND status = 'accepted'`,
          ).bind(plan.proposalStatus, nowIso(now), userId, plan.proposalId).run();
        }
        return;
      }
      case 'delete_event': {
        const deleted = await planner.deleteEvent(userId, plan.id);
        if (!deleted) throw notFound('Event not found.');
        return;
      }
      case 'restore_event': {
        const existing = await planner.getEvent(userId, plan.id);
        if (existing) {
          const updated = await planner.updateEvent(userId, plan.id, eventFields(plan.previous));
          if (!updated) throw notFound('Event not found.');
        } else {
          await planner.createEvent(userId, {
            id: plan.id,
            ...eventFields(plan.previous),
            createdAt: plan.previous.createdAt,
          });
        }
        return;
      }
      case 'restore_goal': {
        await planner.createGoal(userId, goalFields(plan.previous));
        return;
      }
      case 'delete_goals': {
        for (const goalId of [...plan.ids].reverse()) {
          const deleted = await planner.deleteGoal(userId, goalId);
          if (!deleted) throw notFound('Goal not found.');
        }
        return;
      }
      default:
        throw new ToolExecutionError('state_conflict', 'This action cannot be undone.');
    }
  }

  async function undo(userId, actionId) {
    try {
      const action = await toolRepo.getAction(userId, actionId);
      if (!action) throw notFound('Tool action not found.');
      if (action.status !== 'executed') {
        throw new ToolExecutionError('state_conflict', 'Tool action cannot be undone in its current state.');
      }
      if (!action.undo) {
        throw new ToolExecutionError('state_conflict', 'This action has no undo record.');
      }
      await applyUndoPlan(userId, action.undo);
      const undone = await toolRepo.markUndone(userId, actionId);
      return { status: 'undone', action: undone };
    } catch (error) {
      if (error?.code === 'not_found' || error?.code === 'state_conflict') {
        throw error instanceof ToolExecutionError ? error : mapError(error);
      }
      throw mapError(error);
    }
  }

  async function getAction(userId, actionId) {
    try {
      return await toolRepo.getAction(userId, actionId);
    } catch (error) {
      throw mapError(error);
    }
  }

  async function listActions(userId, filters = {}) {
    try {
      return await toolRepo.listActions(userId, filters);
    } catch (error) {
      throw mapError(error);
    }
  }

  async function getApproval(userId, approvalId) {
    try {
      return await runs.getApprovalRequest(userId, approvalId);
    } catch (error) {
      throw mapError(error);
    }
  }

  async function listApprovals(userId, filters = {}) {
    try {
      return await runs.listApprovalRequests(userId, filters);
    } catch (error) {
      throw mapError(error);
    }
  }

  async function expireApprovals(userId, filters = {}) {
    try {
      return await runs.expireDueApprovals(userId, filters);
    } catch (error) {
      throw mapError(error);
    }
  }

  return {
    execute,
    decideApproval,
    undo,
    getAction,
    listActions,
    getApproval,
    listApprovals,
    expireApprovals,
  };
}
