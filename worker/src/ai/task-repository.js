// Agent Runtime D1 Repository (P1.7.0).
//
// Isolation: EVERY statement includes `user_id = ?` bound to the verified Firebase uid.
// State safety: Task run and task step status updates validate transitions against
// contracts.js before writing to D1. Approval decisions are only valid from `pending`.
// Never logs, and never leaks record contents or raw SQL errors.

import {
  TASK_RUN_STATUS,
  TASK_STEP_STATUS,
  APPROVAL_STATUS,
  EXECUTION_LIMITS,
  assertTaskStatusTransition,
  validateTaskRun,
  validateTaskStep,
  validateApprovalRecord,
  validateIdempotencyKey,
  validateAgentError,
  requireString,
  requireId,
} from './contracts.js';

const USER_APPROVAL_DECISIONS = new Set([
  APPROVAL_STATUS.APPROVED,
  APPROVAL_STATUS.DENIED,
]);

/**
 * Every failure the repository raises for storage/state reasons is a TaskRepositoryError with a
 * stable `code`. Raw database messages are NEVER exposed (and never attached as `cause`).
 * Codes: state_conflict, idempotency_conflict, conflict, not_found, limit_exceeded,
 *        approval_expired, run_terminal, step_not_waiting_approval, invalid_patch,
 *        integrity_error, storage_error.
 * Input-validation failures keep the contracts.js error shape (code 'invalid_input').
 */
export class TaskRepositoryError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'TaskRepositoryError';
    this.code = code;
  }
}

/**
 * Thrown when a guarded UPDATE changed zero rows (another writer won the race, or the row
 * is no longer in the expected state). Nothing was persisted by the failed call.
 */
export class TaskStateConflictError extends TaskRepositoryError {
  constructor(entity, id, message) {
    super('state_conflict', message ?? `${entity} ${id} was modified concurrently; the requested change was not applied.`);
    this.name = 'TaskStateConflictError';
    this.entity = entity;
    this.entityId = id;
  }
}

function assertRowChanged(res, entity, id) {
  if ((res?.meta?.changes ?? 0) < 1) throw new TaskStateConflictError(entity, id);
}

/** Maps a raw database error to a safe TaskRepositoryError. Never forwards the original message. */
function normalizeDbError(err) {
  if (err instanceof TaskRepositoryError) return err;
  const msg = typeof err?.message === 'string' ? err.message : '';
  if (msg.includes('vortex:max_steps_exceeded')) {
    return new TaskRepositoryError('limit_exceeded', 'Run has reached its maximum number of steps.');
  }
  if (msg.includes('vortex:run_terminal')) {
    return new TaskRepositoryError('run_terminal', 'The task run is no longer active.');
  }
  if (/UNIQUE constraint failed|PRIMARY KEY/i.test(msg)) {
    return new TaskRepositoryError('conflict', 'A record with the same identifier already exists.');
  }
  if (/FOREIGN KEY constraint failed/i.test(msg)) {
    return new TaskRepositoryError('integrity_error', 'Referenced record does not exist for this user.');
  }
  if (/CHECK constraint failed|NOT NULL constraint failed/i.test(msg)) {
    return new TaskRepositoryError('integrity_error', 'Record violates a storage constraint.');
  }
  return new TaskRepositoryError('storage_error', 'Database operation failed.');
}

async function guarded(promise) {
  try {
    return await promise;
  } catch (err) {
    throw normalizeDbError(err);
  }
}

const TERMINAL_STATUSES = new Set([
  TASK_RUN_STATUS.COMPLETED,
  TASK_RUN_STATUS.FAILED,
  TASK_RUN_STATUS.CANCELLED,
]);
const MAX_RESULT_JSON_LENGTH = 16_384;

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

async function fingerprintOf(obj) {
  const bytes = new TextEncoder().encode(stableStringify(obj));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const runFingerprint = (v) => fingerprintOf({
  objective: v.objective, conversationId: v.conversationId ?? null, maxSteps: v.maxSteps, deadlineMs: v.deadlineMs ?? null,
});
const stepFingerprint = (v) => fingerprintOf({
  stepOrder: v.stepOrder, description: v.description, type: v.type, riskLevel: v.riskLevel,
  toolType: v.toolType ?? null, parameters: v.parameters ?? {}, dependsOn: v.dependsOn ?? [],
});

function idempotencyConflict() {
  return new TaskRepositoryError('idempotency_conflict', 'Idempotency key was already used with a different request.');
}

/** Rejects unknown keys and bad values in a transition patch. Returns normalized {error?, result?}. */
function validatePatch(patch, allowed, entity) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new TaskRepositoryError('invalid_patch', `Invalid ${entity} patch.`);
  }
  for (const key of Object.keys(patch)) {
    if (!allowed.includes(key)) throw new TaskRepositoryError('invalid_patch', `Unsupported ${entity} patch field: ${key}.`);
  }
  const out = {};
  if (patch.error !== undefined) out.error = patch.error === null ? null : validateAgentError(patch.error);
  if (allowed.includes('result') && patch.result !== undefined) {
    if (patch.result === null) {
      out.result = null;
    } else {
      let json;
      try { json = JSON.stringify(patch.result); } catch { json = undefined; }
      if (typeof json !== 'string') throw new TaskRepositoryError('invalid_patch', 'Step result must be JSON-serializable.');
      if (json.length > MAX_RESULT_JSON_LENGTH) throw new TaskRepositoryError('invalid_patch', 'Step result is too large.');
      out.result = patch.result;
    }
  }
  return out;
}

function requireUserId(userId) {
  return requireString(userId, 'userId', { max: 128 });
}

function nowIso(now) {
  return typeof now === 'function' ? now() : new Date().toISOString();
}

function defaultId(prefix) {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

function parseJson(value, fallback) {
  if (value === null || value === undefined) return fallback;
  if (typeof value !== 'string') return value;
  return JSON.parse(value);
}

function conversationFromRow(row) {
  if (!row) return null;
  return {
    userId: row.user_id,
    id: row.id,
    title: row.title,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archivedAt: row.archived_at ?? null,
  };
}

function messageFromRow(row) {
  if (!row) return null;
  return {
    userId: row.user_id,
    id: row.id,
    conversationId: row.conversation_id,
    role: row.role,
    content: row.content,
    provider: row.provider ?? null,
    model: row.model ?? null,
    requestId: row.request_id ?? null,
    createdAt: row.created_at,
  };
}

function taskRunFromRow(row) {
  if (!row) return null;
  return {
    userId: row.user_id,
    id: row.id,
    conversationId: row.conversation_id ?? null,
    requestId: row.request_id ?? null,
    objective: row.objective,
    status: row.status,
    idempotencyKey: row.idempotency_key ?? null,
    maxSteps: row.max_steps,
    stepCount: row.step_count,
    deadlineMs: row.deadline_ms ?? null,
    error: parseJson(row.error_json, null),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at ?? null,
    completedAt: row.completed_at ?? null,
  };
}

function taskStepFromRow(row) {
  if (!row) return null;
  return {
    userId: row.user_id,
    id: row.id,
    runId: row.run_id,
    stepOrder: row.step_order,
    description: row.description,
    type: row.type,
    status: row.status,
    riskLevel: row.risk_level,
    toolType: row.tool_type ?? null,
    parameters: parseJson(row.parameters_json, {}),
    result: parseJson(row.result_json, null),
    error: parseJson(row.error_json, null),
    dependsOn: parseJson(row.depends_on_json, []),
    attemptCount: row.attempt_count,
    maxAttempts: row.max_attempts,
    idempotencyKey: row.idempotency_key ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at ?? null,
    completedAt: row.completed_at ?? null,
  };
}

function approvalFromRow(row) {
  if (!row) return null;
  return {
    userId: row.user_id,
    id: row.id,
    runId: row.run_id,
    stepId: row.step_id,
    actionType: row.action_type,
    riskLevel: row.risk_level,
    summary: row.summary,
    parameters: parseJson(row.parameters_json, {}),
    status: row.status,
    requestedAt: row.requested_at,
    expiresAt: row.expires_at ?? null,
    decidedAt: row.decided_at ?? null,
    decidedBy: row.decided_by ?? null,
  };
}

function clampLimit(limit, fallback = 50, max = 100) {
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit < 1) return fallback;
  return Math.min(Math.floor(limit), max);
}

/**
 * Create a user-scoped D1 repository for P1.7.0 agent runtime entities.
 *
 * @param {object} db - Cloudflare D1 database binding.
 * @param {object} [options]
 * @param {() => string} [options.now] - Optional ISO timestamp generator for tests.
 * @param {(prefix: string) => string} [options.newId] - Optional ID generator for tests.
 */
export function createTaskRepository(db, { now, newId = defaultId } = {}) {
  if (!db || typeof db.prepare !== 'function') {
    throw new Error('Task repository requires a valid D1 database binding.');
  }

  // All DB access goes through here so every driver error is normalized (S7).
  const stmt = (sql, ...params) => {
    const bound = db.prepare(sql).bind(...params);
    return {
      run: () => guarded(bound.run()),
      first: () => guarded(bound.first()),
      all: () => guarded(bound.all()),
    };
  };

  // ---- Conversations ----

  async function createConversation(userId, input = {}) {
    const uid = requireUserId(userId);
    const id = input.id ? requireId(input.id, 'id') : newId('conv');
    const title = requireString(input.title ?? 'New chat', 'title', { max: EXECUTION_LIMITS.maxTitleLength });
    const ts = input.createdAt ?? nowIso(now);

    await stmt(
      `INSERT INTO conversations (user_id, id, title, created_at, updated_at, archived_at)
       VALUES (?, ?, ?, ?, ?, NULL)`,
      uid, id, title, ts, ts,
    ).run();

    return { userId: uid, id, title, createdAt: ts, updatedAt: ts, archivedAt: null };
  }

  async function getConversation(userId, id) {
    const uid = requireUserId(userId);
    const convId = requireId(id, 'id');
    const row = await stmt(
      `SELECT user_id, id, title, created_at, updated_at, archived_at
       FROM conversations WHERE user_id = ? AND id = ?`,
      uid, convId,
    ).first();
    return conversationFromRow(row);
  }

  async function listConversations(userId, { includeArchived = false, limit = 50 } = {}) {
    const uid = requireUserId(userId);
    const max = clampLimit(limit);
    const sql = includeArchived
      ? `SELECT user_id, id, title, created_at, updated_at, archived_at
         FROM conversations WHERE user_id = ?
         ORDER BY updated_at DESC, id DESC LIMIT ?`
      : `SELECT user_id, id, title, created_at, updated_at, archived_at
         FROM conversations WHERE user_id = ? AND archived_at IS NULL
         ORDER BY updated_at DESC, id DESC LIMIT ?`;
    const res = await stmt(sql, uid, max).all();
    return (res?.results ?? []).map(conversationFromRow);
  }

  async function archiveConversation(userId, id, archivedAt) {
    const uid = requireUserId(userId);
    const convId = requireId(id, 'id');
    const ts = archivedAt ?? nowIso(now);
    const res = await stmt(
      `UPDATE conversations SET archived_at = ?, updated_at = ?
       WHERE user_id = ? AND id = ?`,
      ts, ts, uid, convId,
    ).run();
    return (res?.meta?.changes ?? 0) > 0;
  }

  async function renameConversation(userId, id, title) {
    const uid = requireUserId(userId);
    const convId = requireId(id, 'id');
    const nextTitle = requireString(title, 'title', { max: EXECUTION_LIMITS.maxTitleLength });
    const ts = nowIso(now);
    const res = await stmt(
      `UPDATE conversations SET title = ?, updated_at = ?
       WHERE user_id = ? AND id = ?`,
      nextTitle, ts, uid, convId,
    ).run();
    if ((res?.meta?.changes ?? 0) === 0) return null;
    return getConversation(uid, convId);
  }

  async function deleteConversation(userId, id) {
    const uid = requireUserId(userId);
    const convId = requireId(id, 'id');
    const res = await stmt(
      `DELETE FROM conversations WHERE user_id = ? AND id = ?`,
      uid, convId,
    ).run();
    return (res?.meta?.changes ?? 0) > 0;
  }

  // ---- Messages ----

  async function appendMessage(userId, input = {}) {
    const uid = requireUserId(userId);
    const id = input.id ? requireId(input.id, 'id') : newId('msg');
    const conversationId = requireId(input.conversationId, 'conversationId');
    const role = input.role;
    if (!['user', 'assistant', 'system'].includes(role)) {
      throw new Error(`Invalid message role: ${role}`);
    }
    const content = requireString(input.content, 'content', { max: 8000 });
    const provider = input.provider ?? null;
    const model = input.model ?? null;
    const requestId = input.requestId ?? null;
    const ts = input.createdAt ?? nowIso(now);

    const existingConv = await getConversation(uid, conversationId);
    if (!existingConv) {
      throw new TaskRepositoryError('not_found', 'Conversation not found for user.');
    }

    await stmt(
      `INSERT INTO messages (user_id, id, conversation_id, role, content, provider, model, request_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      uid, id, conversationId, role, content, provider, model, requestId, ts,
    ).run();

    await stmt(
      `UPDATE conversations SET updated_at = ? WHERE user_id = ? AND id = ?`,
      ts, uid, conversationId,
    ).run();

    return { userId: uid, id, conversationId, role, content, provider, model, requestId, createdAt: ts };
  }

  async function listMessages(userId, conversationId, { limit = EXECUTION_LIMITS.maxHistoryMessages } = {}) {
    const uid = requireUserId(userId);
    const convId = requireId(conversationId, 'conversationId');
    const max = clampLimit(limit, EXECUTION_LIMITS.maxHistoryMessages, 100);
    const res = await stmt(
      `SELECT user_id, id, conversation_id, role, content, provider, model, request_id, created_at
       FROM messages
       WHERE user_id = ? AND conversation_id = ?
       ORDER BY created_at DESC, id DESC LIMIT ?`,
      uid, convId, max,
    ).all();
    // Newest `max` messages, returned in chronological order (oldest -> newest).
    return (res?.results ?? []).map(messageFromRow).reverse();
  }

  // ---- Task Runs ----

  async function findTaskRunByIdempotencyKey(userId, idempotencyKey) {
    const uid = requireUserId(userId);
    const key = validateIdempotencyKey(idempotencyKey);
    if (!key) return null;
    const row = await stmt(
      `SELECT * FROM task_runs WHERE user_id = ? AND idempotency_key = ?`,
      uid, key,
    ).first();
    return taskRunFromRow(row);
  }

  async function createTaskRun(userId, input = {}) {
    const uid = requireUserId(userId);
    const ts = input.createdAt ?? nowIso(now);
    const validated = validateTaskRun({
      id: input.id ?? newId('run'),
      userId: uid,
      conversationId: input.conversationId ?? null,
      requestId: input.requestId ?? null,
      objective: input.objective,
      // Safe initial state is enforced here; lifecycle fields are NOT caller-controlled.
      // Caller-supplied status/stepCount/error/startedAt/completedAt are ignored.
      // Progress only happens through transitionTaskRunStatus().
      status: TASK_RUN_STATUS.PENDING,
      idempotencyKey: input.idempotencyKey ?? null,
      maxSteps: input.maxSteps ?? EXECUTION_LIMITS.maxStepsPerRun,
      stepCount: 0,
      deadlineMs: input.deadlineMs ?? EXECUTION_LIMITS.defaultDeadlineMs,
      error: null,
      createdAt: ts,
      updatedAt: input.updatedAt ?? ts,
      startedAt: null,
      completedAt: null,
    });

    const fingerprint = await runFingerprint(validated);

    // Fast path for retries. The ON CONFLICT insert below is what makes this atomic under races.
    if (validated.idempotencyKey) {
      const row = await stmt(
        `SELECT * FROM task_runs WHERE user_id = ? AND idempotency_key = ?`,
        uid, validated.idempotencyKey,
      ).first();
      if (row) return resolveExistingRun(row, fingerprint);
    }

    const res = await stmt(
      `INSERT INTO task_runs (
        user_id, id, conversation_id, request_id, objective, status,
        idempotency_key, max_steps, step_count, deadline_ms, error_json,
        created_at, updated_at, started_at, completed_at, request_fingerprint
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (user_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING`,
      validated.userId,
      validated.id,
      validated.conversationId,
      validated.requestId,
      validated.objective,
      validated.status,
      validated.idempotencyKey,
      validated.maxSteps,
      validated.stepCount,
      validated.deadlineMs,
      validated.error ? JSON.stringify(validated.error) : null,
      validated.createdAt,
      validated.updatedAt,
      validated.startedAt,
      validated.completedAt,
      fingerprint,
    ).run();

    if ((res?.meta?.changes ?? 0) < 1) {
      // Lost an idempotency race: another request inserted the same key first.
      const row = validated.idempotencyKey
        ? await stmt(`SELECT * FROM task_runs WHERE user_id = ? AND idempotency_key = ?`, uid, validated.idempotencyKey).first()
        : null;
      if (!row) throw new TaskRepositoryError('conflict', 'A record with the same identifier already exists.');
      return resolveExistingRun(row, fingerprint);
    }

    return validated;
  }

  async function resolveExistingRun(row, fingerprint) {
    const stored = row.request_fingerprint
      ?? await runFingerprint({
        objective: row.objective, conversationId: row.conversation_id ?? null,
        maxSteps: row.max_steps, deadlineMs: row.deadline_ms ?? null,
      });
    if (stored !== fingerprint) throw idempotencyConflict();
    return taskRunFromRow(row);
  }

  async function getTaskRun(userId, id) {
    const uid = requireUserId(userId);
    const runId = requireId(id, 'id');
    const row = await stmt(
      `SELECT * FROM task_runs WHERE user_id = ? AND id = ?`,
      uid, runId,
    ).first();
    return taskRunFromRow(row);
  }

  async function listTaskRuns(userId, { status = null, limit = 50 } = {}) {
    const uid = requireUserId(userId);
    const max = clampLimit(limit);
    const sql = status
      ? `SELECT * FROM task_runs WHERE user_id = ? AND status = ? ORDER BY updated_at DESC, id DESC LIMIT ?`
      : `SELECT * FROM task_runs WHERE user_id = ? ORDER BY updated_at DESC, id DESC LIMIT ?`;
    const res = status
      ? await stmt(sql, uid, status, max).all()
      : await stmt(sql, uid, max).all();
    return (res?.results ?? []).map(taskRunFromRow);
  }

  async function transitionTaskRunStatus(userId, id, toStatus, patch = {}) {
    const uid = requireUserId(userId);
    const runId = requireId(id, 'id');
    const p = validatePatch(patch, ['error'], 'task_run');
    const current = await getTaskRun(uid, runId);
    if (!current) return null;

    assertTaskStatusTransition(current.status, toStatus, 'task_run');
    const ts = nowIso(now);
    const startedAt =
      current.startedAt ??
      (toStatus === TASK_RUN_STATUS.RUNNING ? ts : null);
    const completedAt = TERMINAL_STATUSES.has(toStatus) ? ts : current.completedAt;
    const errorObj = p.error !== undefined ? p.error : current.error;
    const errorJson = errorObj ? JSON.stringify(errorObj) : null;

    // step_count is owned by the database (trigger); it is intentionally NOT written here.
    const res = await stmt(
      `UPDATE task_runs
       SET status = ?, error_json = ?, updated_at = ?, started_at = ?, completed_at = ?
       WHERE user_id = ? AND id = ? AND status = ?`,
      toStatus, errorJson, ts, startedAt, completedAt, uid, runId, current.status,
    ).run();
    assertRowChanged(res, 'task_run', runId);

    return {
      ...current,
      status: toStatus,
      error: errorObj ?? null,
      updatedAt: ts,
      startedAt,
      completedAt,
    };
  }

  // ---- Task Steps ----

  async function createTaskStep(userId, input = {}) {
    const uid = requireUserId(userId);
    const ts = input.createdAt ?? nowIso(now);
    const validated = validateTaskStep({
      id: input.id ?? newId('step'),
      userId: uid,
      runId: input.runId,
      stepOrder: input.stepOrder ?? 0,
      description: input.description,
      type: input.type,
      // Safe initial state is enforced here; lifecycle fields are NOT caller-controlled.
      // Progress only happens through transitionTaskStepStatus().
      status: TASK_STEP_STATUS.PENDING,
      riskLevel: input.riskLevel ?? 'safe_read',
      toolType: input.toolType ?? null,
      parameters: input.parameters ?? {},
      result: null,
      error: null,
      dependsOn: input.dependsOn ?? [],
      attemptCount: 0,
      maxAttempts: input.maxAttempts ?? EXECUTION_LIMITS.maxAttemptsPerStep,
      idempotencyKey: input.idempotencyKey ?? null,
      createdAt: ts,
      updatedAt: input.updatedAt ?? ts,
      startedAt: null,
      completedAt: null,
    });

    const run = await getTaskRun(uid, validated.runId);
    if (!run) {
      throw new TaskRepositoryError('not_found', 'Task run not found for user.');
    }

    const fingerprint = await stepFingerprint(validated);
    if (validated.idempotencyKey) {
      const row = await stmt(
        `SELECT * FROM task_steps WHERE user_id = ? AND run_id = ? AND idempotency_key = ?`,
        uid, validated.runId, validated.idempotencyKey,
      ).first();
      if (row) return resolveExistingStep(row, fingerprint);
    }

    if (TERMINAL_STATUSES.has(run.status)) {
      // Friendly pre-check; trg_task_steps_no_insert_on_terminal_run enforces atomically under concurrency.
      throw new TaskRepositoryError('run_terminal', 'Cannot create a step on a terminal task run.');
    }
    if (run.stepCount >= run.maxSteps) {
      // Friendly pre-check; the database trigger is the atomic enforcement under concurrency.
      throw new TaskRepositoryError('limit_exceeded', 'Run has reached its maximum number of steps.');
    }

    // One statement: the step INSERT, the max_steps check and the step_count increment are performed
    // atomically by the database (triggers in 0004), so no multi-statement batch is required.
    const res = await stmt(
      `INSERT INTO task_steps (
        user_id, id, run_id, step_order, description, type, status, risk_level,
        tool_type, parameters_json, result_json, error_json, depends_on_json,
        attempt_count, max_attempts, idempotency_key,
        created_at, updated_at, started_at, completed_at, request_fingerprint
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (user_id, run_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING`,
      validated.userId,
      validated.id,
      validated.runId,
      validated.stepOrder,
      validated.description,
      validated.type,
      validated.status,
      validated.riskLevel,
      validated.toolType,
      JSON.stringify(validated.parameters),
      validated.result !== null ? JSON.stringify(validated.result) : null,
      validated.error ? JSON.stringify(validated.error) : null,
      JSON.stringify(validated.dependsOn),
      validated.attemptCount,
      validated.maxAttempts,
      validated.idempotencyKey,
      validated.createdAt,
      validated.updatedAt,
      validated.startedAt,
      validated.completedAt,
      fingerprint,
    ).run();

    if ((res?.meta?.changes ?? 0) < 1) {
      const row = validated.idempotencyKey
        ? await stmt(
          `SELECT * FROM task_steps WHERE user_id = ? AND run_id = ? AND idempotency_key = ?`,
          uid, validated.runId, validated.idempotencyKey,
        ).first()
        : null;
      if (!row) throw new TaskRepositoryError('conflict', 'A record with the same identifier already exists.');
      return resolveExistingStep(row, fingerprint);
    }

    return validated;
  }

  async function resolveExistingStep(row, fingerprint) {
    const stored = row.request_fingerprint ?? await stepFingerprint({
      stepOrder: row.step_order, description: row.description, type: row.type, riskLevel: row.risk_level,
      toolType: row.tool_type ?? null, parameters: parseJson(row.parameters_json, {}),
      dependsOn: parseJson(row.depends_on_json, []),
    });
    if (stored !== fingerprint) throw idempotencyConflict();
    return taskStepFromRow(row);
  }

  async function getTaskStep(userId, id) {
    const uid = requireUserId(userId);
    const stepId = requireId(id, 'id');
    const row = await stmt(
      `SELECT * FROM task_steps WHERE user_id = ? AND id = ?`,
      uid, stepId,
    ).first();
    return taskStepFromRow(row);
  }

  async function listTaskSteps(userId, runId) {
    const uid = requireUserId(userId);
    const rid = requireId(runId, 'runId');
    const res = await stmt(
      `SELECT * FROM task_steps WHERE user_id = ? AND run_id = ?
       ORDER BY step_order ASC, id ASC`,
      uid, rid,
    ).all();
    return (res?.results ?? []).map(taskStepFromRow);
  }

  async function transitionTaskStepStatus(userId, id, toStatus, patch = {}) {
    const uid = requireUserId(userId);
    const stepId = requireId(id, 'id');
    const p = validatePatch(patch, ['result', 'error'], 'task_step');
    const current = await getTaskStep(uid, stepId);
    if (!current) return null;

    assertTaskStatusTransition(current.status, toStatus, 'task_step');
    const ts = nowIso(now);
    const attemptCount = toStatus === TASK_STEP_STATUS.RUNNING ? current.attemptCount + 1 : current.attemptCount;
    if (attemptCount > current.maxAttempts) {
      throw new TaskRepositoryError('limit_exceeded', `Step ${stepId} exceeded maxAttempts (${current.maxAttempts}).`);
    }

    const startedAt = current.startedAt ?? (toStatus === TASK_STEP_STATUS.RUNNING ? ts : null);
    const completedAt = TERMINAL_STATUSES.has(toStatus) ? ts : current.completedAt;
    const resultObj = p.result !== undefined ? p.result : current.result;
    const errorObj = p.error !== undefined ? p.error : current.error;
    const resultJson = resultObj !== null && resultObj !== undefined ? JSON.stringify(resultObj) : null;
    const errorJson = errorObj ? JSON.stringify(errorObj) : null;

    const res = await stmt(
      `UPDATE task_steps
       SET status = ?, attempt_count = ?, result_json = ?, error_json = ?,
           updated_at = ?, started_at = ?, completed_at = ?
       WHERE user_id = ? AND id = ? AND status = ?
         AND EXISTS (SELECT 1 FROM task_runs r
                      WHERE r.user_id = task_steps.user_id AND r.id = task_steps.run_id
                        AND r.status IN ('pending','running','waiting_approval'))`,
      toStatus, attemptCount, resultJson, errorJson, ts, startedAt, completedAt, uid, stepId, current.status,
    ).run();
    if ((res?.meta?.changes ?? 0) < 1) {
      const parentRun = await getTaskRun(uid, current.runId);
      if (!parentRun || TERMINAL_STATUSES.has(parentRun.status)) {
        throw new TaskRepositoryError('run_terminal', 'Cannot transition a step inside a terminal task run.');
      }
      throw new TaskStateConflictError('task_step', stepId);
    }

    return {
      ...current,
      status: toStatus,
      attemptCount,
      result: resultObj ?? null,
      error: errorObj ?? null,
      updatedAt: ts,
      startedAt,
      completedAt,
    };
  }

  // ---- Approval Requests ----

  async function createApprovalRequest(userId, input = {}) {
    const uid = requireUserId(userId);
    const ts = input.requestedAt ?? nowIso(now);
    let expiresAt = null;
    if (input.expiresAt !== undefined && input.expiresAt !== null) {
      const t = typeof input.expiresAt === 'string' ? Date.parse(input.expiresAt) : NaN;
      if (!Number.isFinite(t) || t <= Date.parse(ts)) {
        throw new TaskRepositoryError('invalid_patch', 'expiresAt must be a valid time after the request time.');
      }
      expiresAt = new Date(t).toISOString(); // canonical form so SQL string comparison is correct
    }
    const validated = validateApprovalRecord({
      id: input.id ?? newId('appr'),
      userId: uid,
      runId: input.runId,
      stepId: input.stepId,
      actionType: input.actionType,
      riskLevel: input.riskLevel,
      summary: input.summary,
      parameters: input.parameters ?? {},
      // Always created pending. Decision metadata is set only by decideApprovalRequest();
      // caller-supplied status/decidedAt/decidedBy are ignored.
      status: APPROVAL_STATUS.PENDING,
      requestedAt: ts,
      expiresAt,
      decidedAt: null,
      decidedBy: null,
    });

    const step = await getTaskStep(uid, validated.stepId);
    if (!step || step.runId !== validated.runId) {
      throw new TaskRepositoryError('not_found', 'Task step not found for user/run.');
    }

    // Atomic: the INSERT only happens if, at that instant, the step is waiting for approval and
    // its run is not terminal. Zero rows inserted => precondition no longer holds.
    const res = await stmt(
      `INSERT INTO approval_requests (
        user_id, id, run_id, step_id, action_type, risk_level,
        summary, parameters_json, status, requested_at, expires_at, decided_at, decided_by
      ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE EXISTS (
        SELECT 1 FROM task_steps s JOIN task_runs r ON r.user_id = s.user_id AND r.id = s.run_id
         WHERE s.user_id = ? AND s.id = ? AND s.run_id = ?
           AND s.status = 'waiting_approval'
           AND r.status IN ('pending','running','waiting_approval')
      )`,
      validated.userId,
      validated.id,
      validated.runId,
      validated.stepId,
      validated.actionType,
      validated.riskLevel,
      validated.summary,
      JSON.stringify(validated.parameters),
      validated.status,
      validated.requestedAt,
      validated.expiresAt,
      validated.decidedAt,
      validated.decidedBy,
      uid, validated.stepId, validated.runId,
    ).run();
    if ((res?.meta?.changes ?? 0) < 1) {
      throw new TaskRepositoryError(
        TERMINAL_STATUSES.has((await getTaskRun(uid, validated.runId))?.status) ? 'run_terminal' : 'step_not_waiting_approval',
        'Approval can only be requested for a step that is waiting for approval in an active run.',
      );
    }

    return validated;
  }

  async function getApprovalRequest(userId, id) {
    const uid = requireUserId(userId);
    const apprId = requireId(id, 'id');
    const row = await stmt(
      `SELECT * FROM approval_requests WHERE user_id = ? AND id = ?`,
      uid, apprId,
    ).first();
    return approvalFromRow(row);
  }

  async function listApprovalRequests(userId, { status = null, runId = null, limit = 50 } = {}) {
    const uid = requireUserId(userId);
    const max = clampLimit(limit);
    const clauses = ['user_id = ?'];
    const params = [uid];
    if (status) {
      clauses.push('status = ?');
      params.push(status);
    }
    if (runId) {
      clauses.push('run_id = ?');
      params.push(requireId(runId, 'runId'));
    }
    params.push(max);
    const res = await stmt(
      `SELECT * FROM approval_requests WHERE ${clauses.join(' AND ')}
       ORDER BY requested_at DESC, id DESC LIMIT ?`,
      ...params,
    ).all();
    return (res?.results ?? []).map(approvalFromRow);
  }

  // The decision identity is ALWAYS the authenticated user id and the decision time is ALWAYS
  // server-generated. No caller-supplied identity or timestamp is accepted (extra args are ignored).
  async function decideApprovalRequest(userId, id, status) {
    const uid = requireUserId(userId);
    const apprId = requireId(id, 'id');
    if (!USER_APPROVAL_DECISIONS.has(status)) {
      throw new TaskRepositoryError(
        'invalid_decision',
        'Approval decision must be "approved" or "denied"; expired and cancelled are system-controlled.',
      );
    }
    const current = await getApprovalRequest(uid, apprId);
    if (!current) return null;
    if (current.status !== APPROVAL_STATUS.PENDING) {
      throw new Error(`Approval ${apprId} is already finalized with status "${current.status}".`);
    }

    const ts = nowIso(now);
    // One guarded statement: pending, not expired, run still active, step still waiting for approval.
    const res = await stmt(
      `UPDATE approval_requests
       SET status = ?, decided_at = ?, decided_by = ?
       WHERE user_id = ? AND id = ? AND status = ?
         AND (expires_at IS NULL OR expires_at > ?)
         AND EXISTS (SELECT 1 FROM task_runs r
                      WHERE r.user_id = approval_requests.user_id AND r.id = approval_requests.run_id
                        AND r.status IN ('pending','running','waiting_approval'))
         AND EXISTS (SELECT 1 FROM task_steps s
                      WHERE s.user_id = approval_requests.user_id AND s.id = approval_requests.step_id
                        AND s.status = 'waiting_approval')`,
      status, ts, uid, uid, apprId, APPROVAL_STATUS.PENDING, ts,
    ).run();

    if ((res?.meta?.changes ?? 0) < 1) await explainRejectedDecision(uid, apprId, ts);

    return { ...current, status, decidedAt: ts, decidedBy: uid };
  }

  // Always throws: figures out why the guarded decision UPDATE changed nothing. Never reports success.
  async function explainRejectedDecision(uid, apprId, ts) {
    const appr = await getApprovalRequest(uid, apprId);
    if (!appr || appr.status !== APPROVAL_STATUS.PENDING) {
      throw new TaskStateConflictError('approval_request', apprId);
    }
    if (appr.expiresAt && appr.expiresAt <= ts) {
      // Persist the expiry (system action: decided_by stays NULL), then refuse.
      await stmt(
        `UPDATE approval_requests SET status = 'expired', decided_at = ?
         WHERE user_id = ? AND id = ? AND status = 'pending'`,
        ts, uid, apprId,
      ).run();
      throw new TaskRepositoryError('approval_expired', 'Approval request has expired.');
    }
    const run = await getTaskRun(uid, appr.runId);
    if (!run || TERMINAL_STATUSES.has(run.status)) {
      throw new TaskRepositoryError('run_terminal', 'The task run is no longer active; the approval cannot be decided.');
    }
    const step = await getTaskStep(uid, appr.stepId);
    if (!step || step.status !== TASK_STEP_STATUS.WAITING_APPROVAL) {
      throw new TaskRepositoryError('step_not_waiting_approval', 'The step is not waiting for approval.');
    }
    throw new TaskStateConflictError('approval_request', apprId);
  }

  // Marks every due pending approval as expired for this user (optionally limited to one run).
  async function expireDueApprovals(userId, { runId = null } = {}) {
    const uid = requireUserId(userId);
    const ts = nowIso(now);
    const res = runId
      ? await stmt(
        `UPDATE approval_requests SET status = 'expired', decided_at = ?
         WHERE user_id = ? AND run_id = ? AND status = 'pending' AND expires_at IS NOT NULL AND expires_at <= ?`,
        ts, uid, requireId(runId, 'runId'), ts,
      ).run()
      : await stmt(
        `UPDATE approval_requests SET status = 'expired', decided_at = ?
         WHERE user_id = ? AND status = 'pending' AND expires_at IS NOT NULL AND expires_at <= ?`,
        ts, uid, ts,
      ).run();
    return res?.meta?.changes ?? 0;
  }

  return {
    // Conversations
    createConversation,
    getConversation,
    listConversations,
    archiveConversation,
    renameConversation,
    deleteConversation,
    // Messages
    appendMessage,
    listMessages,
    // Task runs
    createTaskRun,
    getTaskRun,
    findTaskRunByIdempotencyKey,
    listTaskRuns,
    transitionTaskRunStatus,
    // Task steps
    createTaskStep,
    getTaskStep,
    listTaskSteps,
    transitionTaskStepStatus,
    // Approvals
    createApprovalRequest,
    getApprovalRequest,
    listApprovalRequests,
    decideApprovalRequest,
    expireDueApprovals,
  };
}
