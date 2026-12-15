// Tool action repository (R6).
//
// Stores the audit and undo log for every tool call. The unique
// (user_id, idempotency_key) row is the replay guard: a retried call returns
// the first action instead of applying the tool twice.
//
// Isolation: every statement includes `user_id = ?` bound to the verified
// Firebase uid. Raw database messages are never exposed.

const ID_RE = /^[A-Za-z0-9_.:-]{1,100}$/;
const KEY_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const RISK_LEVELS = new Set(['safe_read', 'internal_write', 'sensitive_external']);
const STATUSES = new Set(['executed', 'approved', 'undone', 'failed']);
const MAX_SUMMARY = 500;
const MAX_JSON = 16_384;

export class ToolRepositoryError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ToolRepositoryError';
    this.code = code;
  }
}

const invalid = (message) => new ToolRepositoryError('invalid_input', message);

function requireUserId(userId) {
  if (typeof userId !== 'string' || userId.trim().length === 0 || userId.length > 128) {
    throw invalid('A valid user id is required.');
  }
  return userId;
}

function requireId(value, field = 'id') {
  if (typeof value !== 'string' || !ID_RE.test(value)) throw invalid(`${field} must be a valid id.`);
  return value;
}

function optionalId(value, field) {
  if (value === undefined || value === null) return null;
  return requireId(value, field);
}

function requireText(value, field, max) {
  if (typeof value !== 'string') throw invalid(`${field} must be a string.`);
  const trimmed = value.trim();
  if (trimmed.length === 0) throw invalid(`${field} must not be empty.`);
  if (trimmed.length > max) throw invalid(`${field} is too long.`);
  return trimmed;
}

function requireEnum(value, allowed, field) {
  if (typeof value !== 'string' || !allowed.has(value)) throw invalid(`${field} is not valid.`);
  return value;
}

function optionalKey(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !KEY_RE.test(value)) throw invalid('idempotencyKey is not valid.');
  return value;
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

function jsonOf(value, field) {
  if (value === undefined || value === null) return null;
  let json;
  try { json = stableStringify(value); } catch { json = undefined; }
  if (typeof json !== 'string') throw invalid(`${field} must be JSON-serializable.`);
  if (json.length > MAX_JSON) throw invalid(`${field} is too large.`);
  return json;
}

function parseJson(value, fallback) {
  if (value === null || value === undefined) return fallback;
  try { return JSON.parse(value); } catch { return fallback; }
}

function nowIso(now) {
  return typeof now === 'function' ? now() : new Date().toISOString();
}

function defaultId(prefix) {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

function normalizeDbError(err) {
  if (err instanceof ToolRepositoryError) return err;
  const msg = typeof err?.message === 'string' ? err.message : '';
  if (/UNIQUE constraint failed|PRIMARY KEY/i.test(msg)) {
    return new ToolRepositoryError('conflict', 'A record with the same identifier already exists.');
  }
  if (/CHECK constraint failed|NOT NULL constraint failed/i.test(msg)) {
    return new ToolRepositoryError('invalid_input', 'The record violates a storage constraint.');
  }
  return new ToolRepositoryError('storage_error', 'Tool storage operation failed.');
}

function rowToAction(row) {
  if (!row) return null;
  return {
    userId: row.user_id,
    id: row.id,
    runId: row.run_id ?? null,
    stepId: row.step_id ?? null,
    toolType: row.tool_type,
    riskLevel: row.risk_level,
    status: row.status,
    summary: row.summary,
    parameters: parseJson(row.parameters_json, {}),
    result: parseJson(row.result_json, null),
    undo: parseJson(row.undo_json, null),
    idempotencyKey: row.idempotency_key ?? null,
    createdAt: row.created_at,
    undoneAt: row.undone_at ?? null,
  };
}

function clampLimit(limit, fallback = 50, max = 100) {
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit < 1) return fallback;
  return Math.min(Math.floor(limit), max);
}

/**
 * Create a user-scoped tool action repository.
 * @param {object} db - D1 database binding.
 * @param {{now?: () => string, newId?: (prefix: string) => string}} [options]
 */
export function createToolRepository(db, { now, newId = defaultId } = {}) {
  if (!db || typeof db.prepare !== 'function') {
    throw new Error('Tool repository requires a valid D1 database binding.');
  }

  const stmt = (sql, ...params) => {
    const bound = db.prepare(sql).bind(...params);
    return {
      async run() {
        try { return await bound.run(); } catch (err) { throw normalizeDbError(err); }
      },
      async first() {
        try { return await bound.first(); } catch (err) { throw normalizeDbError(err); }
      },
      async all() {
        try { return await bound.all(); } catch (err) { throw normalizeDbError(err); }
      },
    };
  };

  async function findByIdempotencyKey(userId, idempotencyKey) {
    const uid = requireUserId(userId);
    const key = optionalKey(idempotencyKey);
    if (!key) return null;
    return rowToAction(await stmt(
      'SELECT * FROM tool_actions WHERE user_id = ? AND idempotency_key = ?', uid, key,
    ).first());
  }

  async function getAction(userId, id) {
    const uid = requireUserId(userId);
    const actionId = requireId(id);
    return rowToAction(await stmt(
      'SELECT * FROM tool_actions WHERE user_id = ? AND id = ?', uid, actionId,
    ).first());
  }

  /**
   * Record one tool action. A repeated idempotency key returns the first row
   * (created=false) when the request is the same, and throws conflict when the
   * same key is reused for a different tool call.
   */
  async function recordAction(userId, input = {}) {
    const uid = requireUserId(userId);
    const id = input.id ? requireId(input.id) : newId('tool');
    const toolType = requireText(input.toolType, 'toolType', 100);
    const riskLevel = requireEnum(input.riskLevel, RISK_LEVELS, 'riskLevel');
    const status = requireEnum(input.status ?? 'executed', STATUSES, 'status');
    const summary = requireText(input.summary, 'summary', MAX_SUMMARY);
    const parametersJson = jsonOf(input.parameters ?? {}, 'parameters') ?? '{}';
    const resultJson = jsonOf(input.result, 'result');
    const undoJson = jsonOf(input.undo, 'undo');
    const idempotencyKey = optionalKey(input.idempotencyKey);
    const runId = optionalId(input.runId, 'runId');
    const stepId = optionalId(input.stepId, 'stepId');
    const ts = input.createdAt ?? nowIso(now);

    const fingerprint = stableStringify({ toolType, parameters: input.parameters ?? {} });

    if (idempotencyKey) {
      const existing = await findByIdempotencyKey(uid, idempotencyKey);
      if (existing) return resolveExisting(existing, fingerprint);
    }

    const res = await stmt(
      `INSERT INTO tool_actions (
         user_id, id, run_id, step_id, tool_type, risk_level, status, summary,
         parameters_json, result_json, undo_json, idempotency_key, created_at, undone_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
       ON CONFLICT (user_id, idempotency_key) DO NOTHING`,
      uid, id, runId, stepId, toolType, riskLevel, status, summary,
      parametersJson, resultJson, undoJson, idempotencyKey, ts,
    ).run();

    if ((res?.meta?.changes ?? 0) < 1) {
      const existing = idempotencyKey ? await findByIdempotencyKey(uid, idempotencyKey) : null;
      if (!existing) throw new ToolRepositoryError('conflict', 'A record with the same identifier already exists.');
      return resolveExisting(existing, fingerprint);
    }

    return { created: true, action: await getAction(uid, id) };
  }

  function resolveExisting(existing, fingerprint) {
    const stored = stableStringify({ toolType: existing.toolType, parameters: existing.parameters ?? {} });
    if (stored !== fingerprint) {
      throw new ToolRepositoryError('conflict', 'Idempotency key was already used with a different tool call.');
    }
    return { created: false, action: existing };
  }

  async function listActions(userId, { status = null, limit = 50 } = {}) {
    const uid = requireUserId(userId);
    const clauses = ['user_id = ?'];
    const params = [uid];
    if (status !== null) {
      clauses.push('status = ?');
      params.push(requireEnum(status, STATUSES, 'status'));
    }
    params.push(clampLimit(limit));
    const res = await stmt(
      `SELECT * FROM tool_actions WHERE ${clauses.join(' AND ')}
       ORDER BY created_at DESC, id DESC LIMIT ?`,
      ...params,
    ).all();
    return (res?.results ?? []).map(rowToAction);
  }

  /** Mark an executed action as undone. A second undo is refused. */
  async function markUndone(userId, id, undoneAt) {
    const uid = requireUserId(userId);
    const actionId = requireId(id);
    const ts = undoneAt ?? nowIso(now);
    const res = await stmt(
      `UPDATE tool_actions SET status = 'undone', undone_at = ?
       WHERE user_id = ? AND id = ? AND status = 'executed'`,
      ts, uid, actionId,
    ).run();
    if ((res?.meta?.changes ?? 0) < 1) {
      const current = await getAction(uid, actionId);
      if (!current) throw new ToolRepositoryError('not_found', 'Tool action not found.');
      throw new ToolRepositoryError('state_conflict', 'Tool action cannot be undone in its current state.');
    }
    return getAction(uid, actionId);
  }

  return {
    recordAction,
    getAction,
    findByIdempotencyKey,
    listActions,
    markUndone,
  };
}
