import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createTaskRepository } from '../../worker/src/ai/task-repository.js';
import { TASK_RUN_STATUS, TASK_STEP_STATUS, APPROVAL_STATUS, TOOL_RISK_LEVELS } from '../../worker/src/ai/contracts.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');

// Minimal in-memory D1 mock tailored to task-repository.js SQL statements.
// Also records every prepared statement so we can assert strict user_id binding.
function createMockD1() {
  const store = {
    conversations: [],
    messages: [],
    task_runs: [],
    task_steps: [],
    approval_requests: [],
  };
  const executed = [];

  function runQuery(sql, params, mode) {
    const s = sql.replace(/\s+/g, ' ').trim();
    executed.push({ sql: s, params });

    // --- conversations ---
    if (s.startsWith('INSERT INTO conversations')) {
      const [user_id, id, title, created_at, updated_at] = params;
      store.conversations.push({ user_id, id, title, created_at, updated_at, archived_at: null });
      return { meta: { changes: 1 } };
    }
    if (s.startsWith('SELECT user_id, id, title, created_at, updated_at, archived_at FROM conversations WHERE user_id = ? AND id = ?')) {
      const [uid, id] = params;
      return store.conversations.find((r) => r.user_id === uid && r.id === id) ?? null;
    }
    if (s.startsWith('SELECT user_id, id, title, created_at, updated_at, archived_at FROM conversations WHERE user_id = ?')) {
      const uid = params[0];
      const includeArchived = !s.includes('archived_at IS NULL');
      const limit = params[params.length - 1];
      const rows = store.conversations
        .filter((r) => r.user_id === uid && (includeArchived || r.archived_at === null))
        .sort((a, b) => b.updated_at.localeCompare(a.updated_at) || b.id.localeCompare(a.id))
        .slice(0, limit);
      return { results: rows };
    }
    if (s.startsWith('UPDATE conversations SET archived_at = ?')) {
      const [archived_at, updated_at, uid, id] = params;
      const row = store.conversations.find((r) => r.user_id === uid && r.id === id);
      if (!row) return { meta: { changes: 0 } };
      row.archived_at = archived_at;
      row.updated_at = updated_at;
      return { meta: { changes: 1 } };
    }
    if (s.startsWith('UPDATE conversations SET updated_at = ?')) {
      const [updated_at, uid, id] = params;
      const row = store.conversations.find((r) => r.user_id === uid && r.id === id);
      if (!row) return { meta: { changes: 0 } };
      row.updated_at = updated_at;
      return { meta: { changes: 1 } };
    }
    if (s.startsWith('DELETE FROM conversations WHERE user_id = ? AND id = ?')) {
      const [uid, id] = params;
      const before = store.conversations.length;
      store.conversations = store.conversations.filter((r) => !(r.user_id === uid && r.id === id));
      store.messages = store.messages.filter((r) => !(r.user_id === uid && r.conversation_id === id));
      return { meta: { changes: before - store.conversations.length } };
    }

    // --- messages ---
    if (s.startsWith('INSERT INTO messages')) {
      const [user_id, id, conversation_id, role, content, provider, model, request_id, created_at] = params;
      store.messages.push({ user_id, id, conversation_id, role, content, provider, model, request_id, created_at });
      return { meta: { changes: 1 } };
    }
    if (s.startsWith('SELECT user_id, id, conversation_id, role, content, provider, model, request_id, created_at FROM messages')) {
      const [uid, convId, limit] = params;
      const rows = store.messages
        .filter((r) => r.user_id === uid && r.conversation_id === convId)
        .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id)) // newest first (DESC)
        .slice(0, limit);
      return { results: rows };
    }

    // --- task_runs ---
    if (s.startsWith('SELECT * FROM task_runs WHERE user_id = ? AND idempotency_key = ?')) {
      const [uid, key] = params;
      return store.task_runs.find((r) => r.user_id === uid && r.idempotency_key === key) ?? null;
    }
    if (s.startsWith('SELECT * FROM task_runs WHERE user_id = ? AND id = ?')) {
      const [uid, id] = params;
      return store.task_runs.find((r) => r.user_id === uid && r.id === id) ?? null;
    }
    if (s.startsWith('SELECT * FROM task_runs WHERE user_id = ?')) {
      const uid = params[0];
      const hasStatus = s.includes('AND status = ?');
      const status = hasStatus ? params[1] : null;
      const limit = params[params.length - 1];
      const rows = store.task_runs
        .filter((r) => r.user_id === uid && (!status || r.status === status))
        .sort((a, b) => b.updated_at.localeCompare(a.updated_at) || b.id.localeCompare(a.id))
        .slice(0, limit);
      return { results: rows };
    }
    if (s.startsWith('INSERT INTO task_runs')) {
      const [user_id, id, conversation_id, request_id, objective, status, idempotency_key, max_steps, step_count, deadline_ms, error_json, created_at, updated_at, started_at, completed_at] = params;
      store.task_runs.push({ user_id, id, conversation_id, request_id, objective, status, idempotency_key, max_steps, step_count, deadline_ms, error_json, created_at, updated_at, started_at, completed_at });
      return { meta: { changes: 1 } };
    }
    if (s.startsWith('UPDATE task_runs SET status = ?')) {
      const [status, error_json, updated_at, started_at, completed_at, uid, id, expected] = params;
      const row = store.task_runs.find((r) => r.user_id === uid && r.id === id && r.status === expected);
      if (!row) return { meta: { changes: 0 } };
      Object.assign(row, { status, error_json, updated_at, started_at, completed_at });
      return { meta: { changes: 1 } };
    }
    if (s.startsWith('UPDATE task_runs SET step_count = step_count + 1')) {
      const [updated_at, uid, id] = params;
      const row = store.task_runs.find((r) => r.user_id === uid && r.id === id);
      if (!row) return { meta: { changes: 0 } };
      row.step_count += 1;
      row.updated_at = updated_at;
      return { meta: { changes: 1 } };
    }

    // --- task_steps ---
    if (s.startsWith('SELECT * FROM task_steps WHERE user_id = ? AND run_id = ? AND idempotency_key = ?')) {
      const [uid, runId, key] = params;
      return store.task_steps.find((r) => r.user_id === uid && r.run_id === runId && r.idempotency_key === key) ?? null;
    }
    if (s.startsWith('SELECT * FROM task_steps WHERE user_id = ? AND id = ?')) {
      const [uid, id] = params;
      return store.task_steps.find((r) => r.user_id === uid && r.id === id) ?? null;
    }
    if (s.startsWith('SELECT * FROM task_steps WHERE user_id = ? AND run_id = ?')) {
      const [uid, runId] = params;
      const rows = store.task_steps
        .filter((r) => r.user_id === uid && r.run_id === runId)
        .sort((a, b) => a.step_order - b.step_order || a.id.localeCompare(b.id));
      return { results: rows };
    }
    if (s.startsWith('INSERT INTO task_steps')) {
      const [user_id, id, run_id, step_order, description, type, status, risk_level, tool_type, parameters_json, result_json, error_json, depends_on_json, attempt_count, max_attempts, idempotency_key, created_at, updated_at, started_at, completed_at] = params;
      store.task_steps.push({ user_id, id, run_id, step_order, description, type, status, risk_level, tool_type, parameters_json, result_json, error_json, depends_on_json, attempt_count, max_attempts, idempotency_key, created_at, updated_at, started_at, completed_at });
      return { meta: { changes: 1 } };
    }
    if (s.startsWith('UPDATE task_steps SET status = ?')) {
      const [status, attempt_count, result_json, error_json, updated_at, started_at, completed_at, uid, id, expected] = params;
      const row = store.task_steps.find((r) => r.user_id === uid && r.id === id && r.status === expected);
      if (!row) return { meta: { changes: 0 } };
      const parent = store.task_runs.find((r) => r.user_id === uid && r.id === row.run_id);
      if (!parent || !['pending', 'running', 'waiting_approval'].includes(parent.status)) return { meta: { changes: 0 } };
      Object.assign(row, { status, attempt_count, result_json, error_json, updated_at, started_at, completed_at });
      return { meta: { changes: 1 } };
    }

    // --- approval_requests ---
    if (s.startsWith('INSERT INTO approval_requests')) {
      const [user_id, id, run_id, step_id, action_type, risk_level, summary, parameters_json, status, requested_at, expires_at, decided_at, decided_by] = params;
      store.approval_requests.push({ user_id, id, run_id, step_id, action_type, risk_level, summary, parameters_json, status, requested_at, expires_at, decided_at, decided_by });
      return { meta: { changes: 1 } };
    }
    if (s.startsWith('SELECT * FROM approval_requests WHERE user_id = ? AND id = ?')) {
      const [uid, id] = params;
      return store.approval_requests.find((r) => r.user_id === uid && r.id === id) ?? null;
    }
    if (s.startsWith('SELECT * FROM approval_requests WHERE user_id = ?')) {
      const uid = params[0];
      let idx = 1;
      const status = s.includes('AND status = ?') ? params[idx++] : null;
      const runId = s.includes('AND run_id = ?') ? params[idx++] : null;
      const limit = params[idx];
      const rows = store.approval_requests
        .filter((r) => r.user_id === uid && (!status || r.status === status) && (!runId || r.run_id === runId))
        .slice(0, limit);
      return { results: rows };
    }
    if (s.startsWith('UPDATE approval_requests SET status = ?')) {
      const [status, decided_at, decided_by, uid, id, expected] = params;
      const row = store.approval_requests.find((r) => r.user_id === uid && r.id === id && r.status === expected);
      if (!row) return { meta: { changes: 0 } };
      Object.assign(row, { status, decided_at, decided_by });
      return { meta: { changes: 1 } };
    }

    throw new Error(`Unhandled mock SQL (${mode}): ${s}`);
  }

  return {
    executed,
    prepare(sql) {
      return {
        bind(...params) {
          return {
            async run() { return runQuery(sql, params, 'run'); },
            async first() { return runQuery(sql, params, 'first'); },
            async all() { return runQuery(sql, params, 'all'); },
          };
        },
      };
    },
  };
}

test('0002_agent_runtime.sql defines all 5 required tables with composite user_id keys', () => {
  const sql = readFileSync(join(ROOT, 'migrations/0002_agent_runtime.sql'), 'utf8');
  for (const table of ['conversations', 'messages', 'task_runs', 'task_steps', 'approval_requests']) {
    assert.match(sql, new RegExp(`CREATE TABLE ${table}\\s*\\(`), `missing table ${table}`);
  }
  const pkMatches = sql.match(/PRIMARY KEY \(user_id, id\)/g) ?? [];
  assert.equal(pkMatches.length, 5, 'all 5 tables must use PRIMARY KEY (user_id, id)');
  assert.match(sql, /idx_task_runs_idempotency/);
  assert.match(sql, /idx_task_steps_idempotency/);
  assert.match(sql, /FOREIGN KEY \(user_id, conversation_id\)/);
  assert.match(sql, /FOREIGN KEY \(user_id, run_id\)/);
  assert.match(sql, /FOREIGN KEY \(user_id, step_id\)/);
});

test('task repository isolates conversations and messages strictly by user_id', async () => {
  const db = createMockD1();
  const repo = createTaskRepository(db, { now: () => '2026-12-12T12:00:00.000Z' });

  const conv = await repo.createConversation('user_a', { id: 'conv_1', title: 'Planning' });
  await repo.appendMessage('user_a', { id: 'msg_1', conversationId: conv.id, role: 'user', content: 'Hello' });

  // Cross-user reads/writes must fail safely
  assert.equal(await repo.getConversation('user_b', conv.id), null);
  assert.deepEqual(await repo.listConversations('user_b'), []);
  assert.deepEqual(await repo.listMessages('user_b', conv.id), []);
  await assert.rejects(
    () => repo.appendMessage('user_b', { conversationId: conv.id, role: 'user', content: 'Hijack' }),
    /not found/,
  );

  // Every SQL statement must scope by user_id
  for (const q of db.executed) {
    assert.match(q.sql, /user_id/, `query missing user_id scoping: ${q.sql}`);
  }
});

test('task runs enforce idempotency and valid state transitions', async () => {
  const db = createMockD1();
  const repo = createTaskRepository(db, { now: () => '2026-12-12T12:00:00.000Z' });

  const run1 = await repo.createTaskRun('user_a', {
    id: 'run_1',
    objective: 'Build study plan',
    idempotencyKey: 'idem_plan_1',
  });
  const runDup = await repo.createTaskRun('user_a', {
    id: 'run_2',
    objective: 'Build study plan',
    idempotencyKey: 'idem_plan_1',
  });
  assert.equal(runDup.id, run1.id, 'idempotency key must return existing run');

  // Cross-user cannot read or collide on idempotency key
  assert.equal(await repo.getTaskRun('user_b', run1.id), null);
  assert.equal(await repo.findTaskRunByIdempotencyKey('user_b', 'idem_plan_1'), null);

  // Valid transition pending -> running -> completed
  const running = await repo.transitionTaskRunStatus('user_a', run1.id, TASK_RUN_STATUS.RUNNING);
  assert.equal(running.status, 'running');
  assert.ok(running.startedAt);

  const completed = await repo.transitionTaskRunStatus('user_a', run1.id, TASK_RUN_STATUS.COMPLETED);
  assert.equal(completed.status, 'completed');
  assert.ok(completed.completedAt);

  // Invalid transition completed -> running rejected
  await assert.rejects(
    () => repo.transitionTaskRunStatus('user_a', run1.id, TASK_RUN_STATUS.RUNNING),
    /invalid task_run transition/,
  );
});

test('task steps and approval requests enforce state transitions and user isolation', async () => {
  const db = createMockD1();
  const repo = createTaskRepository(db, { now: () => '2026-12-12T12:00:00.000Z' });

  const run = await repo.createTaskRun('user_a', { id: 'run_10', objective: 'Save note' });
  const step = await repo.createTaskStep('user_a', {
    id: 'step_10',
    runId: run.id,
    stepOrder: 0,
    description: 'Write memory entry',
    type: 'tool_request',
    riskLevel: TOOL_RISK_LEVELS.INTERNAL_WRITE,
    toolType: 'memory_write',
    idempotencyKey: 'step_idem_1',
  });

  // Same key + same request returns the existing step; same key + different request is a conflict (Phase B S5).
  const stepDup = await repo.createTaskStep('user_a', {
    id: 'step_11',
    runId: run.id,
    stepOrder: 0,
    description: 'Write memory entry',
    type: 'tool_request',
    riskLevel: TOOL_RISK_LEVELS.INTERNAL_WRITE,
    toolType: 'memory_write',
    idempotencyKey: 'step_idem_1',
  });
  assert.equal(stepDup.id, step.id);
  await assert.rejects(
    () => repo.createTaskStep('user_a', {
      id: 'step_12', runId: run.id, stepOrder: 1, description: 'Different write', type: 'tool_request', idempotencyKey: 'step_idem_1',
    }),
    (e) => e.code === 'idempotency_conflict',
  );

  const waiting = await repo.transitionTaskStepStatus('user_a', step.id, TASK_STEP_STATUS.WAITING_APPROVAL);
  assert.equal(waiting.status, 'waiting_approval');

  const appr = await repo.createApprovalRequest('user_a', {
    id: 'appr_10',
    runId: run.id,
    stepId: step.id,
    actionType: 'memory_write',
    riskLevel: TOOL_RISK_LEVELS.INTERNAL_WRITE,
    summary: 'Save preferred study schedule',
  });

  // Cross-user cannot read or approve
  assert.equal(await repo.getApprovalRequest('user_b', appr.id), null);
  assert.equal(await repo.decideApprovalRequest('user_b', appr.id, APPROVAL_STATUS.APPROVED), null);

  // Owner approves once; second decision is rejected
  const approved = await repo.decideApprovalRequest('user_a', appr.id, APPROVAL_STATUS.APPROVED);
  assert.equal(approved.status, 'approved');
  assert.ok(approved.decidedAt);

  await assert.rejects(
    () => repo.decideApprovalRequest('user_a', appr.id, APPROVAL_STATUS.DENIED),
    /already finalized/,
  );
});

test('hardening Issue 1: decideApprovalRequest rejects system-controlled statuses', async () => {
  const db = createMockD1();
  const repo = createTaskRepository(db, { now: () => '2026-12-12T12:00:00.000Z' });
  const run = await repo.createTaskRun('user_a', { id: 'run_h1', objective: 'Check approval' });
  const step = await repo.createTaskStep('user_a', {
    id: 'step_h1', runId: run.id, stepOrder: 0, description: 'Act', type: 'tool_request',
  });
  await repo.transitionTaskStepStatus('user_a', step.id, TASK_STEP_STATUS.WAITING_APPROVAL);
  const appr = await repo.createApprovalRequest('user_a', {
    id: 'appr_h1', runId: run.id, stepId: step.id, actionType: 'memory_write',
    riskLevel: TOOL_RISK_LEVELS.INTERNAL_WRITE, summary: 'Save item',
  });

  for (const forbidden of [APPROVAL_STATUS.EXPIRED, APPROVAL_STATUS.CANCELLED, 'bogus']) {
    await assert.rejects(
      () => repo.decideApprovalRequest('user_a', appr.id, forbidden),
      (e) => e.code === 'invalid_decision',
    );
  }
  assert.equal((await repo.getApprovalRequest('user_a', appr.id)).status, 'pending');
});

test('hardening Issue 2: cannot create or transition steps inside a terminal run', async () => {
  const db = createMockD1();
  const repo = createTaskRepository(db, { now: () => '2026-12-12T12:00:00.000Z' });
  const run = await repo.createTaskRun('user_a', { id: 'run_h2', objective: 'Cancel me' });
  const step = await repo.createTaskStep('user_a', {
    id: 'step_h2', runId: run.id, stepOrder: 0, description: 'Pending step', type: 'reasoning',
  });
  await repo.transitionTaskRunStatus('user_a', run.id, TASK_RUN_STATUS.CANCELLED);

  await assert.rejects(
    () => repo.createTaskStep('user_a', {
      id: 'step_h2_new', runId: run.id, stepOrder: 1, description: 'After cancel', type: 'reasoning',
    }),
    (e) => e.code === 'run_terminal',
  );
  await assert.rejects(
    () => repo.transitionTaskStepStatus('user_a', step.id, TASK_STEP_STATUS.RUNNING),
    (e) => e.code === 'run_terminal',
  );
});
