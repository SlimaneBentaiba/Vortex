// Planner D1 repository (R4).
//
// Handles the user's own plans: goals, tasks, events and habits. `task_runs` is
// a different concept (agent execution) and is NOT touched here.
//
// Isolation: every SQL statement includes `user_id = ?` bound to the verified
// Firebase uid. Raw database messages are never exposed.

const LEVEL_ORDER = { year: 0, month: 1, week: 2, day: 3 };
const TASK_STATUS = new Set(['todo', 'doing', 'done', 'cancelled']);
const GOAL_STATUS = new Set(['active', 'completed', 'archived']);
const HABIT_STATUS = new Set(['active', 'paused']);
const RECURRENCE = new Set(['none', 'daily', 'weekly', 'monthly']);
const CADENCE = new Set(['daily', 'weekly']);
const ID_RE = /^[A-Za-z0-9_.:-]{1,100}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_TITLE = 200;
const MAX_NOTES = 4000;
const MAX_GOAL_DEPTH = 8;

/** Safe planner error. `code` is stable; the message never contains SQL or user data. */
export class PlannerError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PlannerError';
    this.code = code;
  }
}

function invalid(message) {
  return new PlannerError('invalid_input', message);
}

function requireUserId(userId) {
  if (typeof userId !== 'string' || userId.trim().length === 0 || userId.length > 128) {
    throw invalid('A valid user id is required.');
  }
  return userId;
}

function requireId(id, field = 'id') {
  if (typeof id !== 'string' || !ID_RE.test(id)) throw invalid(`${field} must be a valid id.`);
  return id;
}

function requireText(value, field, max = MAX_TITLE) {
  if (typeof value !== 'string') throw invalid(`${field} must be a string.`);
  const trimmed = value.trim();
  if (trimmed.length === 0) throw invalid(`${field} must not be empty.`);
  if (trimmed.length > max) throw invalid(`${field} must be at most ${max} characters.`);
  return trimmed;
}

function optionalText(value, field, max = MAX_NOTES) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw invalid(`${field} must be a string.`);
  if (value.length > max) throw invalid(`${field} must be at most ${max} characters.`);
  return value;
}

/** True only for a real calendar date in YYYY-MM-DD form. */
export function isValidLocalDate(value) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

function requireLocalDate(value, field) {
  if (!isValidLocalDate(value)) throw invalid(`${field} must be a real date (YYYY-MM-DD).`);
  return value;
}

function optionalLocalDate(value, field) {
  if (value === undefined || value === null) return null;
  return requireLocalDate(value, field);
}

function requireIso(value, field) {
  if (typeof value !== 'string') throw invalid(`${field} must be an ISO date-time.`);
  const t = Date.parse(value);
  if (!Number.isFinite(t)) throw invalid(`${field} must be an ISO date-time.`);
  return new Date(t).toISOString();
}

function requireBool(value, field) {
  // JSON clients commonly send 0/1 for booleans; both forms are accepted.
  if (value === true || value === 1) return 1;
  if (value === false || value === 0) return 0;
  throw invalid(`${field} must be true or false.`);
}

function optionalPriority(value) {
  if (value === undefined || value === null) return null;
  if (!Number.isInteger(value) || value < 1 || value > 3) {
    throw invalid('priority must be 1, 2, 3 or null.');
  }
  return value;
}

function optionalEstimate(value) {
  if (value === undefined || value === null) return null;
  if (!Number.isInteger(value) || value < 1 || value > 1440) {
    throw invalid('estimateMinutes must be between 1 and 1440.');
  }
  return value;
}

function clampLimit(limit, fallback = 50, max = 100) {
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit < 1) return fallback;
  return Math.min(Math.floor(limit), max);
}

function nowIso(now) {
  return typeof now === 'function' ? now() : new Date().toISOString();
}

function defaultId(prefix) {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

function normalizeDbError(err) {
  if (err instanceof PlannerError) return err;
  const msg = typeof err?.message === 'string' ? err.message : '';
  if (/FOREIGN KEY constraint failed/i.test(msg)) {
    return new PlannerError('referenced', 'The referenced record does not exist for this user, or is still in use.');
  }
  if (/UNIQUE constraint failed|PRIMARY KEY/i.test(msg)) {
    return new PlannerError('conflict', 'A record with the same identifier already exists.');
  }
  if (/CHECK constraint failed|NOT NULL constraint failed/i.test(msg)) {
    return new PlannerError('invalid_input', 'The record violates a storage constraint.');
  }
  return new PlannerError('storage_error', 'Planner storage operation failed.');
}

function rowToGoal(row) {
  if (!row) return null;
  return {
    userId: row.user_id,
    id: row.id,
    parentId: row.parent_id ?? null,
    level: row.level,
    title: row.title,
    periodStart: row.period_start,
    periodEnd: row.period_end,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToTask(row) {
  if (!row) return null;
  return {
    userId: row.user_id,
    id: row.id,
    title: row.title,
    notes: row.notes ?? null,
    status: row.status,
    priority: row.priority ?? null,
    goalId: row.goal_id ?? null,
    isInbox: Number(row.is_inbox) === 1,
    scheduledDate: row.scheduled_date ?? null,
    startAt: row.start_at ?? null,
    endsAt: row.ends_at ?? null,
    estimateMinutes: row.estimate_minutes ?? null,
    dueAt: row.due_at ?? null,
    completedAt: row.completed_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToEvent(row) {
  if (!row) return null;
  return {
    userId: row.user_id,
    id: row.id,
    title: row.title,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    allDay: Number(row.all_day) === 1,
    location: row.location ?? null,
    goalId: row.goal_id ?? null,
    recurrence: row.recurrence,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToHabit(row) {
  if (!row) return null;
  return {
    userId: row.user_id,
    id: row.id,
    goalId: row.goal_id ?? null,
    title: row.title,
    cadence: row.cadence,
    targetPerPeriod: row.target_per_period,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToHabitEntry(row) {
  if (!row) return null;
  return {
    userId: row.user_id,
    habitId: row.habit_id,
    entryDate: row.entry_date,
    doneAt: row.done_at,
  };
}

/**
 * Create a user-scoped planner repository.
 * @param {object} db - D1 database binding.
 * @param {{now?: () => string, newId?: (prefix: string) => string}} [options]
 */
export function createPlannerRepository(db, { now, newId = defaultId } = {}) {
  if (!db || typeof db.prepare !== 'function') {
    throw new Error('Planner repository requires a valid D1 database binding.');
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

  // ---- Goals ----

  async function getGoal(userId, id) {
    const uid = requireUserId(userId);
    const goalId = requireId(id);
    return rowToGoal(await stmt(
      'SELECT * FROM goals WHERE user_id = ? AND id = ?', uid, goalId,
    ).first());
  }

  async function assertParent(userId, parentId, childId = null) {
    if (parentId === null) return;
    const parent = await getGoal(userId, parentId);
    if (!parent) throw new PlannerError('not_found', 'Parent goal not found for this user.');
    if (childId !== null) {
      // Walk up from the new parent; reaching the child means a cycle.
      let cursor = parent;
      for (let depth = 0; cursor && depth <= MAX_GOAL_DEPTH; depth += 1) {
        if (cursor.id === childId) throw new PlannerError('cycle', 'A goal cannot be its own ancestor.');
        cursor = cursor.parentId ? await getGoal(userId, cursor.parentId) : null;
      }
    }
  }

  async function createGoal(userId, input = {}) {
    const uid = requireUserId(userId);
    const id = input.id ? requireId(input.id) : newId('goal');
    const level = input.level;
    if (!(level in LEVEL_ORDER)) throw invalid('level must be year, month, week or day.');
    const title = requireText(input.title, 'title');
    const periodStart = requireLocalDate(input.periodStart, 'periodStart');
    const periodEnd = requireLocalDate(input.periodEnd, 'periodEnd');
    if (periodEnd < periodStart) throw invalid('periodEnd must not be before periodStart.');
    const parentId = input.parentId === undefined || input.parentId === null ? null : requireId(input.parentId, 'parentId');
    const status = input.status ?? 'active';
    if (!GOAL_STATUS.has(status)) throw invalid('status is not valid.');
    const ts = input.createdAt ?? nowIso(now);

    if (parentId !== null) {
      await assertParent(uid, parentId);
      const parent = await getGoal(uid, parentId);
      if (LEVEL_ORDER[level] !== LEVEL_ORDER[parent.level] + 1) {
        throw invalid(`A ${level} goal must have a ${Object.keys(LEVEL_ORDER)[LEVEL_ORDER[level] - 1] || 'none'} parent.`);
      }
    } else if (level !== 'year') {
      throw invalid('Only a year goal can be a root goal.');
    }

    await stmt(
      `INSERT INTO goals (user_id, id, parent_id, level, title, period_start, period_end, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      uid, id, parentId, level, title, periodStart, periodEnd, status, ts, ts,
    ).run();

    return { userId: uid, id, parentId, level, title, periodStart, periodEnd, status, createdAt: ts, updatedAt: ts };
  }

  async function listGoals(userId, { status = null, level = null, limit = 100 } = {}) {
    const uid = requireUserId(userId);
    if (status !== null && !GOAL_STATUS.has(status)) throw invalid('status is not valid.');
    if (level !== null && !(level in LEVEL_ORDER)) throw invalid('level is not valid.');
    const clauses = ['user_id = ?'];
    const params = [uid];
    if (status) { clauses.push('status = ?'); params.push(status); }
    if (level) { clauses.push('level = ?'); params.push(level); }
    params.push(clampLimit(limit, 100, 100));
    const res = await stmt(
      `SELECT * FROM goals WHERE ${clauses.join(' AND ')}
       ORDER BY CASE level WHEN 'year' THEN 0 WHEN 'month' THEN 1 WHEN 'week' THEN 2 ELSE 3 END,
                period_start ASC, id ASC LIMIT ?`,
      ...params,
    ).all();
    return (res?.results ?? []).map(rowToGoal);
  }

  async function updateGoal(userId, id, patch = {}) {
    const uid = requireUserId(userId);
    const goalId = requireId(id);
    if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) throw invalid('Patch must be an object.');
    const allowed = new Set(['title', 'status', 'periodStart', 'periodEnd', 'parentId']);
    for (const key of Object.keys(patch)) {
      if (!allowed.has(key)) throw invalid(`Unsupported goal field: ${key}.`);
    }
    const current = await getGoal(uid, goalId);
    if (!current) return null;

    const next = { ...current };
    if (patch.title !== undefined) next.title = requireText(patch.title, 'title');
    if (patch.status !== undefined) {
      if (!GOAL_STATUS.has(patch.status)) throw invalid('status is not valid.');
      next.status = patch.status;
    }
    if (patch.periodStart !== undefined) next.periodStart = requireLocalDate(patch.periodStart, 'periodStart');
    if (patch.periodEnd !== undefined) next.periodEnd = requireLocalDate(patch.periodEnd, 'periodEnd');
    if (patch.parentId !== undefined) {
      next.parentId = patch.parentId === null ? null : requireId(patch.parentId, 'parentId');
    }
    if (next.periodEnd < next.periodStart) throw invalid('periodEnd must not be before periodStart.');

    if (next.parentId !== current.parentId) {
      if (next.parentId === goalId) throw new PlannerError('cycle', 'A goal cannot be its own parent.');
      await assertParent(uid, next.parentId, goalId);
      if (next.parentId === null) {
        if (next.level !== 'year') throw invalid('Only a year goal can be a root goal.');
      } else {
        const parent = await getGoal(uid, next.parentId);
        if (LEVEL_ORDER[next.level] !== LEVEL_ORDER[parent.level] + 1) {
          throw invalid('A goal must sit directly below its parent level.');
        }
      }
    }

    const ts = nowIso(now);
    const res = await stmt(
      `UPDATE goals SET parent_id = ?, title = ?, period_start = ?, period_end = ?, status = ?, updated_at = ?
       WHERE user_id = ? AND id = ?`,
      next.parentId, next.title, next.periodStart, next.periodEnd, next.status, ts, uid, goalId,
    ).run();
    if ((res?.meta?.changes ?? 0) < 1) return null;
    return { ...next, updatedAt: ts };
  }

  async function deleteGoal(userId, id) {
    const uid = requireUserId(userId);
    const goalId = requireId(id);
    const goal = await getGoal(uid, goalId);
    if (!goal) return false;
    for (const [table, column] of [['goals', 'parent_id'], ['tasks', 'goal_id'], ['events', 'goal_id'], ['habits', 'goal_id']]) {
      const row = await stmt(
        `SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ? AND ${column} = ?`, uid, goalId,
      ).first();
      if (Number(row?.n ?? 0) > 0) throw new PlannerError('referenced', 'Move or delete the linked items first.');
    }
    const res = await stmt('DELETE FROM goals WHERE user_id = ? AND id = ?', uid, goalId).run();
    return (res?.meta?.changes ?? 0) > 0;
  }

  // ---- Tasks ----

  async function assertGoal(userId, goalId) {
    if (goalId === null) return;
    const goal = await getGoal(userId, goalId);
    if (!goal) throw new PlannerError('not_found', 'Goal not found for this user.');
  }

  function validateTaskFields(input, current = null) {
    const status = input.status ?? current?.status ?? 'todo';
    if (!TASK_STATUS.has(status)) throw invalid('status is not valid.');
    const title = input.title !== undefined
      ? requireText(input.title, 'title')
      : (current?.title ?? requireText(undefined, 'title'));
    const notes = input.notes !== undefined ? optionalText(input.notes, 'notes') : (current?.notes ?? null);
    const priority = input.priority !== undefined ? optionalPriority(input.priority) : (current?.priority ?? null);
    const isInbox = input.isInbox !== undefined ? (requireBool(input.isInbox, 'isInbox') === 1) : (current?.isInbox ?? false);
    const scheduledDate = input.scheduledDate !== undefined
      ? optionalLocalDate(input.scheduledDate, 'scheduledDate')
      : (current?.scheduledDate ?? null);
    const startAt = input.startAt !== undefined ? (input.startAt === null ? null : requireIso(input.startAt, 'startAt')) : (current?.startAt ?? null);
    const endsAt = input.endsAt !== undefined ? (input.endsAt === null ? null : requireIso(input.endsAt, 'endsAt')) : (current?.endsAt ?? null);
    const estimateMinutes = input.estimateMinutes !== undefined ? optionalEstimate(input.estimateMinutes) : (current?.estimateMinutes ?? null);
    const dueAt = input.dueAt !== undefined ? (input.dueAt === null ? null : requireIso(input.dueAt, 'dueAt')) : (current?.dueAt ?? null);
    if (startAt && endsAt && endsAt <= startAt) throw invalid('endsAt must be after startAt.');
    if (isInbox && status === 'done') throw invalid('An inbox item must be planned before it is done.');
    return { title, notes, status, priority, isInbox, scheduledDate, startAt, endsAt, estimateMinutes, dueAt };
  }

  async function createTask(userId, input = {}) {
    const uid = requireUserId(userId);
    const id = input.id ? requireId(input.id) : newId('task');
    const fields = validateTaskFields(input);
    const goalId = input.goalId === undefined || input.goalId === null ? null : requireId(input.goalId, 'goalId');
    await assertGoal(uid, goalId);
    const ts = input.createdAt ?? nowIso(now);
    const completedAt = fields.status === 'done' ? ts : null;

    await stmt(
      `INSERT INTO tasks (user_id, id, title, notes, status, priority, goal_id, is_inbox,
         scheduled_date, start_at, ends_at, estimate_minutes, due_at, completed_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      uid, id, fields.title, fields.notes, fields.status, fields.priority, goalId,
      fields.isInbox ? 1 : 0, fields.scheduledDate, fields.startAt, fields.endsAt,
      fields.estimateMinutes, fields.dueAt, completedAt, ts, ts,
    ).run();

    return {
      userId: uid, id, ...fields, goalId, completedAt, createdAt: ts, updatedAt: ts,
    };
  }

  async function captureTask(userId, input = {}) {
    return createTask(userId, {
      title: input.title,
      notes: input.notes,
      isInbox: true,
      status: 'todo',
      createdAt: input.createdAt,
    });
  }

  async function getTask(userId, id) {
    const uid = requireUserId(userId);
    const taskId = requireId(id);
    return rowToTask(await stmt(
      'SELECT * FROM tasks WHERE user_id = ? AND id = ?', uid, taskId,
    ).first());
  }

  async function listTasks(userId, { date = null, from = null, to = null, status = null, goalId = null, inbox = null, limit = 50 } = {}) {
    const uid = requireUserId(userId);
    if (date !== null) requireLocalDate(date, 'date');
    if (from !== null) requireLocalDate(from, 'from');
    if (to !== null) requireLocalDate(to, 'to');
    if (status !== null && !TASK_STATUS.has(status)) throw invalid('status is not valid.');
    if (goalId !== null) requireId(goalId, 'goalId');
    const clauses = ['user_id = ?'];
    const params = [uid];
    if (date !== null) { clauses.push('scheduled_date = ?'); params.push(date); }
    if (from !== null) { clauses.push('scheduled_date >= ?'); params.push(from); }
    if (to !== null) { clauses.push('scheduled_date <= ?'); params.push(to); }
    if (status !== null) { clauses.push('status = ?'); params.push(status); }
    if (goalId !== null) { clauses.push('goal_id = ?'); params.push(goalId); }
    if (inbox !== null) { clauses.push('is_inbox = ?'); params.push(inbox ? 1 : 0); }
    params.push(clampLimit(limit));
    const res = await stmt(
      `SELECT * FROM tasks WHERE ${clauses.join(' AND ')}
       ORDER BY CASE WHEN priority IS NULL THEN 4 ELSE priority END ASC, created_at ASC, id ASC
       LIMIT ?`,
      ...params,
    ).all();
    return (res?.results ?? []).map(rowToTask);
  }

  async function updateTask(userId, id, patch = {}) {
    const uid = requireUserId(userId);
    const taskId = requireId(id);
    if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) throw invalid('Patch must be an object.');
    const allowed = new Set([
      'title', 'notes', 'status', 'priority', 'goalId', 'isInbox',
      'scheduledDate', 'startAt', 'endsAt', 'estimateMinutes', 'dueAt',
    ]);
    for (const key of Object.keys(patch)) {
      if (!allowed.has(key)) throw invalid(`Unsupported task field: ${key}.`);
    }
    const current = await getTask(uid, taskId);
    if (!current) return null;

    const fields = validateTaskFields(patch, current);
    const goalId = patch.goalId !== undefined
      ? (patch.goalId === null ? null : requireId(patch.goalId, 'goalId'))
      : current.goalId;
    if (goalId !== current.goalId) await assertGoal(uid, goalId);

    const ts = nowIso(now);
    let completedAt = current.completedAt;
    if (fields.status === 'done' && current.status !== 'done') completedAt = ts;
    if (fields.status !== 'done') completedAt = null;

    const res = await stmt(
      `UPDATE tasks SET title = ?, notes = ?, status = ?, priority = ?, goal_id = ?, is_inbox = ?,
         scheduled_date = ?, start_at = ?, ends_at = ?, estimate_minutes = ?, due_at = ?,
         completed_at = ?, updated_at = ?
       WHERE user_id = ? AND id = ?`,
      fields.title, fields.notes, fields.status, fields.priority, goalId, fields.isInbox ? 1 : 0,
      fields.scheduledDate, fields.startAt, fields.endsAt, fields.estimateMinutes, fields.dueAt,
      completedAt, ts, uid, taskId,
    ).run();
    if ((res?.meta?.changes ?? 0) < 1) return null;
    return { ...current, ...fields, goalId, completedAt, updatedAt: ts };
  }

  async function deleteTask(userId, id) {
    const uid = requireUserId(userId);
    const taskId = requireId(id);
    const res = await stmt('DELETE FROM tasks WHERE user_id = ? AND id = ?', uid, taskId).run();
    return (res?.meta?.changes ?? 0) > 0;
  }

  // ---- Events ----

  function validateEventFields(input, current = null) {
    const title = input.title !== undefined
      ? requireText(input.title, 'title')
      : (current?.title ?? requireText(undefined, 'title'));
    const startsAt = input.startsAt !== undefined ? requireIso(input.startsAt, 'startsAt') : current?.startsAt;
    const endsAt = input.endsAt !== undefined ? requireIso(input.endsAt, 'endsAt') : current?.endsAt;
    if (!startsAt || !endsAt) throw invalid('startsAt and endsAt are required.');
    if (endsAt < startsAt) throw invalid('endsAt must not be before startsAt.');
    const allDay = input.allDay !== undefined ? requireBool(input.allDay, 'allDay') === 1 : (current?.allDay ?? false);
    const location = input.location !== undefined ? optionalText(input.location, 'location', 300) : (current?.location ?? null);
    const recurrence = input.recurrence ?? current?.recurrence ?? 'none';
    if (!RECURRENCE.has(recurrence)) throw invalid('recurrence is not valid.');
    return { title, startsAt, endsAt, allDay, location, recurrence };
  }

  async function createEvent(userId, input = {}) {
    const uid = requireUserId(userId);
    const id = input.id ? requireId(input.id) : newId('event');
    const fields = validateEventFields(input);
    const goalId = input.goalId === undefined || input.goalId === null ? null : requireId(input.goalId, 'goalId');
    await assertGoal(uid, goalId);
    const ts = input.createdAt ?? nowIso(now);
    await stmt(
      `INSERT INTO events (user_id, id, title, starts_at, ends_at, all_day, location, goal_id, recurrence, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      uid, id, fields.title, fields.startsAt, fields.endsAt, fields.allDay ? 1 : 0,
      fields.location, goalId, fields.recurrence, ts, ts,
    ).run();
    return { userId: uid, id, ...fields, goalId, createdAt: ts, updatedAt: ts };
  }

  async function getEvent(userId, id) {
    const uid = requireUserId(userId);
    const eventId = requireId(id);
    return rowToEvent(await stmt('SELECT * FROM events WHERE user_id = ? AND id = ?', uid, eventId).first());
  }

  async function listEvents(userId, { from = null, to = null, limit = 100 } = {}) {
    const uid = requireUserId(userId);
    const fromIso = from === null ? null : requireIso(from, 'from');
    const toIso = to === null ? null : requireIso(to, 'to');
    if (fromIso && toIso && toIso <= fromIso) throw invalid('to must be after from.');
    const clauses = ['user_id = ?'];
    const params = [uid];
    if (fromIso) { clauses.push('ends_at > ?'); params.push(fromIso); }
    if (toIso) { clauses.push('starts_at < ?'); params.push(toIso); }
    params.push(clampLimit(limit, 100, 100));
    const res = await stmt(
      `SELECT * FROM events WHERE ${clauses.join(' AND ')} ORDER BY starts_at ASC, id ASC LIMIT ?`,
      ...params,
    ).all();
    return (res?.results ?? []).map(rowToEvent);
  }

  async function updateEvent(userId, id, patch = {}) {
    const uid = requireUserId(userId);
    const eventId = requireId(id);
    if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) throw invalid('Patch must be an object.');
    const allowed = new Set(['title', 'startsAt', 'endsAt', 'allDay', 'location', 'goalId', 'recurrence']);
    for (const key of Object.keys(patch)) {
      if (!allowed.has(key)) throw invalid(`Unsupported event field: ${key}.`);
    }
    const current = await getEvent(uid, eventId);
    if (!current) return null;
    const fields = validateEventFields(patch, current);
    const goalId = patch.goalId !== undefined
      ? (patch.goalId === null ? null : requireId(patch.goalId, 'goalId'))
      : current.goalId;
    if (goalId !== current.goalId) await assertGoal(uid, goalId);
    const ts = nowIso(now);
    const res = await stmt(
      `UPDATE events SET title = ?, starts_at = ?, ends_at = ?, all_day = ?, location = ?, goal_id = ?, recurrence = ?, updated_at = ?
       WHERE user_id = ? AND id = ?`,
      fields.title, fields.startsAt, fields.endsAt, fields.allDay ? 1 : 0, fields.location, goalId,
      fields.recurrence, ts, uid, eventId,
    ).run();
    if ((res?.meta?.changes ?? 0) < 1) return null;
    return { ...current, ...fields, goalId, updatedAt: ts };
  }

  async function deleteEvent(userId, id) {
    const uid = requireUserId(userId);
    const eventId = requireId(id);
    const res = await stmt('DELETE FROM events WHERE user_id = ? AND id = ?', uid, eventId).run();
    return (res?.meta?.changes ?? 0) > 0;
  }

  // ---- Habits ----

  function validateHabitFields(input, current = null) {
    const title = input.title !== undefined
      ? requireText(input.title, 'title')
      : (current?.title ?? requireText(undefined, 'title'));
    const cadence = input.cadence ?? current?.cadence ?? 'daily';
    if (!CADENCE.has(cadence)) throw invalid('cadence must be daily or weekly.');
    const targetPerPeriod = input.targetPerPeriod ?? current?.targetPerPeriod ?? 1;
    if (!Number.isInteger(targetPerPeriod) || targetPerPeriod < 1 || targetPerPeriod > 7) {
      throw invalid('targetPerPeriod must be between 1 and 7.');
    }
    const status = input.status ?? current?.status ?? 'active';
    if (!HABIT_STATUS.has(status)) throw invalid('status is not valid.');
    return { title, cadence, targetPerPeriod, status };
  }

  async function createHabit(userId, input = {}) {
    const uid = requireUserId(userId);
    const id = input.id ? requireId(input.id) : newId('habit');
    const fields = validateHabitFields(input);
    const goalId = input.goalId === undefined || input.goalId === null ? null : requireId(input.goalId, 'goalId');
    await assertGoal(uid, goalId);
    const ts = input.createdAt ?? nowIso(now);
    await stmt(
      `INSERT INTO habits (user_id, id, goal_id, title, cadence, target_per_period, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      uid, id, goalId, fields.title, fields.cadence, fields.targetPerPeriod, fields.status, ts, ts,
    ).run();
    return { userId: uid, id, ...fields, goalId, createdAt: ts, updatedAt: ts };
  }

  async function getHabit(userId, id) {
    const uid = requireUserId(userId);
    const habitId = requireId(id);
    return rowToHabit(await stmt('SELECT * FROM habits WHERE user_id = ? AND id = ?', uid, habitId).first());
  }

  async function listHabits(userId, { status = null, goalId = null, limit = 100 } = {}) {
    const uid = requireUserId(userId);
    if (status !== null && !HABIT_STATUS.has(status)) throw invalid('status is not valid.');
    if (goalId !== null) requireId(goalId, 'goalId');
    const clauses = ['user_id = ?'];
    const params = [uid];
    if (status) { clauses.push('status = ?'); params.push(status); }
    if (goalId) { clauses.push('goal_id = ?'); params.push(goalId); }
    params.push(clampLimit(limit, 100, 100));
    const res = await stmt(
      `SELECT * FROM habits WHERE ${clauses.join(' AND ')} ORDER BY title ASC, id ASC LIMIT ?`,
      ...params,
    ).all();
    return (res?.results ?? []).map(rowToHabit);
  }

  async function updateHabit(userId, id, patch = {}) {
    const uid = requireUserId(userId);
    const habitId = requireId(id);
    if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) throw invalid('Patch must be an object.');
    const allowed = new Set(['title', 'cadence', 'targetPerPeriod', 'status', 'goalId']);
    for (const key of Object.keys(patch)) {
      if (!allowed.has(key)) throw invalid(`Unsupported habit field: ${key}.`);
    }
    const current = await getHabit(uid, habitId);
    if (!current) return null;
    const fields = validateHabitFields(patch, current);
    const goalId = patch.goalId !== undefined
      ? (patch.goalId === null ? null : requireId(patch.goalId, 'goalId'))
      : current.goalId;
    if (goalId !== current.goalId) await assertGoal(uid, goalId);
    const ts = nowIso(now);
    const res = await stmt(
      `UPDATE habits SET goal_id = ?, title = ?, cadence = ?, target_per_period = ?, status = ?, updated_at = ?
       WHERE user_id = ? AND id = ?`,
      goalId, fields.title, fields.cadence, fields.targetPerPeriod, fields.status, ts, uid, habitId,
    ).run();
    if ((res?.meta?.changes ?? 0) < 1) return null;
    return { ...current, ...fields, goalId, updatedAt: ts };
  }

  async function deleteHabit(userId, id) {
    const uid = requireUserId(userId);
    const habitId = requireId(id);
    const res = await stmt('DELETE FROM habits WHERE user_id = ? AND id = ?', uid, habitId).run();
    return (res?.meta?.changes ?? 0) > 0;
  }

  async function checkInHabit(userId, habitId, entryDate) {
    const uid = requireUserId(userId);
    const id = requireId(habitId, 'habitId');
    const date = requireLocalDate(entryDate, 'entryDate');
    const habit = await getHabit(uid, id);
    if (!habit) throw new PlannerError('not_found', 'Habit not found for this user.');
    const ts = nowIso(now);
    await stmt(
      `INSERT INTO habit_entries (user_id, habit_id, entry_date, done_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (user_id, habit_id, entry_date) DO NOTHING`,
      uid, id, date, ts,
    ).run();
    const row = await stmt(
      'SELECT * FROM habit_entries WHERE user_id = ? AND habit_id = ? AND entry_date = ?',
      uid, id, date,
    ).first();
    return rowToHabitEntry(row);
  }

  async function listHabitEntries(userId, habitId, { from = null, to = null, limit = 366 } = {}) {
    const uid = requireUserId(userId);
    const id = requireId(habitId, 'habitId');
    if (from !== null) requireLocalDate(from, 'from');
    if (to !== null) requireLocalDate(to, 'to');
    const clauses = ['user_id = ?', 'habit_id = ?'];
    const params = [uid, id];
    if (from !== null) { clauses.push('entry_date >= ?'); params.push(from); }
    if (to !== null) { clauses.push('entry_date <= ?'); params.push(to); }
    params.push(clampLimit(limit, 366, 366));
    const res = await stmt(
      `SELECT * FROM habit_entries WHERE ${clauses.join(' AND ')} ORDER BY entry_date ASC LIMIT ?`,
      ...params,
    ).all();
    return (res?.results ?? []).map(rowToHabitEntry);
  }

  return {
    // Goals
    createGoal, getGoal, listGoals, updateGoal, deleteGoal,
    // Tasks
    createTask, captureTask, getTask, listTasks, updateTask, deleteTask,
    // Events
    createEvent, getEvent, listEvents, updateEvent, deleteEvent,
    // Habits
    createHabit, getHabit, listHabits, updateHabit, deleteHabit,
    checkInHabit, listHabitEntries,
  };
}
