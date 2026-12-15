// Notifications D1 repository (R5).
//
// Owns the user's notification settings, Web Push subscriptions, the send log
// that prevents double sends, and reschedule proposals produced by rules.
// Applying a proposal is R6; nothing here moves a task.
//
// Isolation: every statement is scoped by the verified user id. Push endpoints
// are stored only for their owner. Raw database messages are never exposed.

const ID_RE = /^[A-Za-z0-9_.:-]{1,100}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DEDUPE_RE = /^[A-Za-z0-9_.:/-]{1,200}$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+={0,2}$/;
const MAX_ENDPOINT = 2048;
const MAX_USER_AGENT = 300;
const MAX_PLACE = 200;
const MAX_REASON = 500;
const MAX_FAILURES = 5;

export const SECTIONS = Object.freeze(['priorities', 'events', 'habits', 'weather', 'inbox']);
export const NOTIFICATION_KINDS = Object.freeze([
  'briefing', 'weekly_review', 'monthly_review', 'yearly_review', 'reminder', 'proposal', 'inbox',
]);
export const LOG_STATUS = Object.freeze(['sent', 'partial', 'failed', 'skipped']);
export const PROPOSAL_STATUS = Object.freeze(['proposed', 'accepted', 'dismissed']);
const SECTION_SET = new Set(SECTIONS);
const KIND_SET = new Set(NOTIFICATION_KINDS);
const STATUS_SET = new Set(LOG_STATUS);
const PROPOSAL_SET = new Set(PROPOSAL_STATUS);
const WEEKDAYS = ['0', '1', '2', '3', '4', '5', '6'];

/** Safe notification error. `code` is stable; the message has no SQL or user data. */
export class NotificationsError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'NotificationsError';
    this.code = code;
  }
}

function invalid(message) {
  return new NotificationsError('invalid_input', message);
}

/** Approved R5 defaults (owner decision): 06:00 briefing, Sunday 18:00 review, 4/day, 22:00-06:00 quiet. */
export function defaultSettings() {
  return {
    timezone: 'Africa/Algiers',
    briefingEnabled: true,
    briefingWeekdayTimes: { 0: '06:00', 1: '06:00', 2: '06:00', 3: '06:00', 4: '06:00', 5: '06:00', 6: '06:00' },
    briefingSections: [...SECTIONS],
    weeklyReviewEnabled: true,
    weeklyReviewTime: '18:00',
    monthlyReviewEnabled: true,
    yearlyReviewEnabled: true,
    reviewTime: '18:00',
    dailyCap: 4,
    quietStart: '22:00',
    quietEnd: '06:00',
    weatherPlace: 'Algiers',
    weatherLat: 36.7538,
    weatherLon: 3.0588,
  };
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

function requireText(value, field, max) {
  if (typeof value !== 'string') throw invalid(`${field} must be a string.`);
  const trimmed = value.trim();
  if (trimmed.length === 0) throw invalid(`${field} must not be empty.`);
  if (trimmed.length > max) throw invalid(`${field} must be at most ${max} characters.`);
  return trimmed;
}

function optionalText(value, field, max) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw invalid(`${field} must be a string.`);
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > max) throw invalid(`${field} must be at most ${max} characters.`);
  return trimmed;
}

function isValidLocalDate(value) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

function requireLocalDate(value, field) {
  if (!isValidLocalDate(value)) throw invalid(`${field} must be a real date (YYYY-MM-DD).`);
  return value;
}

function requireTime(value, field) {
  if (typeof value !== 'string' || !TIME_RE.test(value)) {
    throw invalid(`${field} must be a local time (HH:MM).`);
  }
  return value;
}

function requireIso(value, field) {
  if (typeof value !== 'string') throw invalid(`${field} must be an ISO date-time.`);
  const t = Date.parse(value);
  if (!Number.isFinite(t)) throw invalid(`${field} must be an ISO date-time.`);
  return new Date(t).toISOString();
}

function requireBool(value, field) {
  if (value === true || value === 1) return true;
  if (value === false || value === 0) return false;
  throw invalid(`${field} must be true or false.`);
}

function optionalCoordinate(value, field, min, max) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw invalid(`${field} is out of range.`);
  }
  return value;
}

function parseWeekdayTimes(value, base = defaultSettings().briefingWeekdayTimes) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw invalid('briefingWeekdayTimes must be an object.');
  }
  const next = { ...base };
  for (const [day, time] of Object.entries(value)) {
    if (!WEEKDAYS.includes(day)) throw invalid('briefingWeekdayTimes keys must be 0..6.');
    next[day] = requireTime(time, `briefingWeekdayTimes.${day}`);
  }
  for (const day of WEEKDAYS) {
    if (!TIME_RE.test(next[day])) throw invalid('briefingWeekdayTimes needs all seven days.');
  }
  return next;
}

function parseSections(value) {
  if (!Array.isArray(value) || value.length === 0) {
    throw invalid('briefingSections must be a non-empty array.');
  }
  const seen = new Set();
  for (const section of value) {
    if (typeof section !== 'string' || !SECTION_SET.has(section)) {
      throw invalid('briefingSections contains an unknown section.');
    }
    if (seen.has(section)) throw invalid('briefingSections contains a duplicate section.');
    seen.add(section);
  }
  return [...value];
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
  if (err instanceof NotificationsError) return err;
  const msg = typeof err?.message === 'string' ? err.message : '';
  if (/FOREIGN KEY constraint failed/i.test(msg)) {
    return new NotificationsError('referenced', 'The referenced record does not exist for this user.');
  }
  if (/UNIQUE constraint failed|PRIMARY KEY/i.test(msg)) {
    return new NotificationsError('conflict', 'A record with the same identifier already exists.');
  }
  if (/CHECK constraint failed|NOT NULL constraint failed/i.test(msg)) {
    return new NotificationsError('invalid_input', 'The record violates a storage constraint.');
  }
  return new NotificationsError('storage_error', 'Notification storage operation failed.');
}

function rowToSettings(row) {
  if (!row) return null;
  const fallback = defaultSettings();
  let weekdayTimes = fallback.briefingWeekdayTimes;
  let sections = fallback.briefingSections;
  try {
    weekdayTimes = parseWeekdayTimes(JSON.parse(row.briefing_weekday_times), fallback.briefingWeekdayTimes);
  } catch { /* fall back to defaults */ }
  try {
    sections = parseSections(JSON.parse(row.briefing_sections));
  } catch { /* fall back to defaults */ }
  return {
    userId: row.user_id,
    timezone: row.timezone,
    briefingEnabled: Number(row.briefing_enabled) === 1,
    briefingWeekdayTimes: weekdayTimes,
    briefingSections: sections,
    weeklyReviewEnabled: Number(row.weekly_review_enabled) === 1,
    weeklyReviewTime: row.weekly_review_time,
    monthlyReviewEnabled: Number(row.monthly_review_enabled) === 1,
    yearlyReviewEnabled: Number(row.yearly_review_enabled) === 1,
    reviewTime: row.review_time,
    dailyCap: row.daily_cap,
    quietStart: row.quiet_start,
    quietEnd: row.quiet_end,
    weatherPlace: row.weather_place ?? null,
    weatherLat: row.weather_lat ?? null,
    weatherLon: row.weather_lon ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToSubscription(row) {
  if (!row) return null;
  return {
    userId: row.user_id,
    id: row.id,
    endpoint: row.endpoint,
    p256dh: row.p256dh,
    auth: row.auth,
    userAgent: row.user_agent ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastSuccessAt: row.last_success_at ?? null,
    failureCount: row.failure_count,
    disabledAt: row.disabled_at ?? null,
  };
}

function rowToLog(row) {
  if (!row) return null;
  return {
    userId: row.user_id,
    id: row.id,
    kind: row.kind,
    localDate: row.local_date,
    slot: row.slot,
    dedupeKey: row.dedupe_key,
    status: row.status,
    sentAt: row.sent_at ?? null,
    createdAt: row.created_at,
  };
}

function rowToProposal(row) {
  if (!row) return null;
  return {
    userId: row.user_id,
    id: row.id,
    taskId: row.task_id,
    kind: row.kind,
    fromDate: row.from_date,
    toDate: row.to_date,
    reason: row.reason,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Create a user-scoped notifications repository.
 * @param {object} db - D1 database binding.
 * @param {{now?: () => string, newId?: (prefix: string) => string}} [options]
 */
export function createNotificationsRepository(db, { now, newId = defaultId } = {}) {
  if (!db || typeof db.prepare !== 'function') {
    throw new Error('Notifications repository requires a valid D1 database binding.');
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

  // ---- Settings ----

  async function getSettings(userId) {
    const uid = requireUserId(userId);
    const row = await stmt(
      'SELECT * FROM notification_settings WHERE user_id = ?', uid,
    ).first();
    if (!row) return { userId: uid, ...defaultSettings() };
    return rowToSettings(row);
  }

  async function updateSettings(userId, patch = {}) {
    const uid = requireUserId(userId);
    if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
      throw invalid('Patch must be an object.');
    }
    const allowed = new Set([
      'timezone', 'briefingEnabled', 'briefingWeekdayTimes', 'briefingSections',
      'weeklyReviewEnabled', 'weeklyReviewTime', 'monthlyReviewEnabled',
      'yearlyReviewEnabled', 'reviewTime', 'dailyCap', 'quietStart', 'quietEnd',
      'weatherPlace', 'weatherLat', 'weatherLon',
    ]);
    for (const key of Object.keys(patch)) {
      if (!allowed.has(key)) throw invalid(`Unsupported settings field: ${key}.`);
    }

    const current = await getSettings(uid);
    const next = { ...current };
    if (patch.timezone !== undefined) {
      if (patch.timezone !== 'Africa/Algiers') throw invalid('Only Africa/Algiers is supported.');
      next.timezone = patch.timezone;
    }
    if (patch.briefingEnabled !== undefined) next.briefingEnabled = requireBool(patch.briefingEnabled, 'briefingEnabled');
    if (patch.briefingWeekdayTimes !== undefined) {
      next.briefingWeekdayTimes = parseWeekdayTimes(patch.briefingWeekdayTimes, current.briefingWeekdayTimes);
    }
    if (patch.briefingSections !== undefined) next.briefingSections = parseSections(patch.briefingSections);
    if (patch.weeklyReviewEnabled !== undefined) next.weeklyReviewEnabled = requireBool(patch.weeklyReviewEnabled, 'weeklyReviewEnabled');
    if (patch.weeklyReviewTime !== undefined) next.weeklyReviewTime = requireTime(patch.weeklyReviewTime, 'weeklyReviewTime');
    if (patch.monthlyReviewEnabled !== undefined) next.monthlyReviewEnabled = requireBool(patch.monthlyReviewEnabled, 'monthlyReviewEnabled');
    if (patch.yearlyReviewEnabled !== undefined) next.yearlyReviewEnabled = requireBool(patch.yearlyReviewEnabled, 'yearlyReviewEnabled');
    if (patch.reviewTime !== undefined) next.reviewTime = requireTime(patch.reviewTime, 'reviewTime');
    if (patch.dailyCap !== undefined) {
      if (!Number.isInteger(patch.dailyCap) || patch.dailyCap < 1 || patch.dailyCap > 20) {
        throw invalid('dailyCap must be between 1 and 20.');
      }
      next.dailyCap = patch.dailyCap;
    }
    if (patch.quietStart !== undefined) next.quietStart = requireTime(patch.quietStart, 'quietStart');
    if (patch.quietEnd !== undefined) next.quietEnd = requireTime(patch.quietEnd, 'quietEnd');
    if (patch.weatherPlace !== undefined) next.weatherPlace = optionalText(patch.weatherPlace, 'weatherPlace', MAX_PLACE);
    if (patch.weatherLat !== undefined) next.weatherLat = optionalCoordinate(patch.weatherLat, 'weatherLat', -90, 90);
    if (patch.weatherLon !== undefined) next.weatherLon = optionalCoordinate(patch.weatherLon, 'weatherLon', -180, 180);

    const ts = nowIso(now);
    const createdAt = current.createdAt ?? ts;
    await stmt(
      `INSERT INTO notification_settings (
         user_id, timezone, briefing_enabled, briefing_weekday_times, briefing_sections,
         weekly_review_enabled, weekly_review_time, monthly_review_enabled, yearly_review_enabled,
         review_time, daily_cap, quiet_start, quiet_end, weather_place, weather_lat, weather_lon,
         created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (user_id) DO UPDATE SET
         timezone = excluded.timezone,
         briefing_enabled = excluded.briefing_enabled,
         briefing_weekday_times = excluded.briefing_weekday_times,
         briefing_sections = excluded.briefing_sections,
         weekly_review_enabled = excluded.weekly_review_enabled,
         weekly_review_time = excluded.weekly_review_time,
         monthly_review_enabled = excluded.monthly_review_enabled,
         yearly_review_enabled = excluded.yearly_review_enabled,
         review_time = excluded.review_time,
         daily_cap = excluded.daily_cap,
         quiet_start = excluded.quiet_start,
         quiet_end = excluded.quiet_end,
         weather_place = excluded.weather_place,
         weather_lat = excluded.weather_lat,
         weather_lon = excluded.weather_lon,
         updated_at = excluded.updated_at`,
      uid, next.timezone, next.briefingEnabled ? 1 : 0,
      JSON.stringify(next.briefingWeekdayTimes), JSON.stringify(next.briefingSections),
      next.weeklyReviewEnabled ? 1 : 0, next.weeklyReviewTime,
      next.monthlyReviewEnabled ? 1 : 0, next.yearlyReviewEnabled ? 1 : 0,
      next.reviewTime, next.dailyCap, next.quietStart, next.quietEnd,
      next.weatherPlace, next.weatherLat, next.weatherLon, createdAt, ts,
    ).run();

    return getSettings(uid);
  }

  // ---- Push subscriptions ----

  function requireEndpoint(value) {
    if (typeof value !== 'string') throw invalid('endpoint must be a string.');
    const endpoint = value.trim();
    if (endpoint.length < 10 || endpoint.length > MAX_ENDPOINT) throw invalid('endpoint length is invalid.');
    let url;
    try { url = new URL(endpoint); } catch { throw invalid('endpoint must be a valid URL.'); }
    if (url.protocol !== 'https:') throw invalid('endpoint must use https.');
    return endpoint;
  }

  function requireKey(value, field, min, max) {
    if (typeof value !== 'string' || value.length < min || value.length > max || !BASE64URL_RE.test(value)) {
      throw invalid(`${field} is not a valid Web Push key.`);
    }
    return value;
  }

  async function getSubscription(userId, id) {
    const uid = requireUserId(userId);
    const subId = requireId(id);
    return rowToSubscription(await stmt(
      'SELECT * FROM push_subscriptions WHERE user_id = ? AND id = ?', uid, subId,
    ).first());
  }

  async function addSubscription(userId, input = {}) {
    const uid = requireUserId(userId);
    const id = input.id ? requireId(input.id) : newId('push');
    const endpoint = requireEndpoint(input.endpoint);
    const p256dh = requireKey(input.p256dh, 'p256dh', 16, 200);
    const auth = requireKey(input.auth, 'auth', 8, 100);
    const userAgent = optionalText(input.userAgent, 'userAgent', MAX_USER_AGENT);
    const ts = nowIso(now);

    await stmt(
      `INSERT INTO push_subscriptions
         (user_id, id, endpoint, p256dh, auth, user_agent, created_at, updated_at, failure_count)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
       ON CONFLICT (user_id, endpoint) DO UPDATE SET
         p256dh = excluded.p256dh,
         auth = excluded.auth,
         user_agent = excluded.user_agent,
         updated_at = excluded.updated_at,
         failure_count = 0,
         disabled_at = NULL`,
      uid, id, endpoint, p256dh, auth, userAgent, ts, ts,
    ).run();

    return rowToSubscription(await stmt(
      'SELECT * FROM push_subscriptions WHERE user_id = ? AND endpoint = ?', uid, endpoint,
    ).first());
  }

  async function listSubscriptions(userId, { activeOnly = true, limit = 20 } = {}) {
    const uid = requireUserId(userId);
    const clauses = ['user_id = ?'];
    const params = [uid];
    if (activeOnly) clauses.push('disabled_at IS NULL');
    params.push(clampLimit(limit, 20, 50));
    const res = await stmt(
      `SELECT * FROM push_subscriptions WHERE ${clauses.join(' AND ')}
       ORDER BY created_at ASC, id ASC LIMIT ?`,
      ...params,
    ).all();
    return (res?.results ?? []).map(rowToSubscription);
  }

  async function deleteSubscription(userId, id) {
    const uid = requireUserId(userId);
    const subId = requireId(id);
    const res = await stmt(
      'DELETE FROM push_subscriptions WHERE user_id = ? AND id = ?', uid, subId,
    ).run();
    return (res?.meta?.changes ?? 0) > 0;
  }

  async function deleteSubscriptionByEndpoint(userId, endpoint) {
    const uid = requireUserId(userId);
    const clean = requireEndpoint(endpoint);
    const res = await stmt(
      'DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?', uid, clean,
    ).run();
    return (res?.meta?.changes ?? 0) > 0;
  }

  /** Record one delivery attempt. Five failures disable the endpoint. */
  async function recordDeliveryResult(userId, id, { ok } = {}) {
    const uid = requireUserId(userId);
    const subId = requireId(id);
    if (typeof ok !== 'boolean') throw invalid('ok must be true or false.');
    const current = await getSubscription(uid, subId);
    if (!current) return null;
    const ts = nowIso(now);
    if (ok) {
      await stmt(
        `UPDATE push_subscriptions SET last_success_at = ?, failure_count = 0, disabled_at = NULL,
           updated_at = ? WHERE user_id = ? AND id = ?`,
        ts, ts, uid, subId,
      ).run();
    } else {
      const failures = current.failureCount + 1;
      const disabledAt = current.disabledAt ?? (failures >= MAX_FAILURES ? ts : null);
      await stmt(
        `UPDATE push_subscriptions SET failure_count = ?, disabled_at = ?, updated_at = ?
         WHERE user_id = ? AND id = ?`,
        failures, disabledAt, ts, uid, subId,
      ).run();
    }
    return getSubscription(uid, subId);
  }

  // ---- Send log ----

  function requireDedupeKey(value) {
    if (typeof value !== 'string' || !DEDUPE_RE.test(value)) {
      throw invalid('dedupeKey is not valid.');
    }
    return value;
  }

  async function getNotificationByKey(userId, dedupeKey) {
    const uid = requireUserId(userId);
    const key = requireDedupeKey(dedupeKey);
    return rowToLog(await stmt(
      'SELECT * FROM notification_log WHERE user_id = ? AND dedupe_key = ?', uid, key,
    ).first());
  }

  async function hasNotification(userId, dedupeKey) {
    return (await getNotificationByKey(userId, dedupeKey)) !== null;
  }

  /**
   * Record a send. The unique dedupe key makes this idempotent: a second call
   * returns the first entry with created=false and sends nothing new.
   */
  async function recordNotification(userId, input = {}) {
    const uid = requireUserId(userId);
    const id = input.id ? requireId(input.id) : newId('note');
    const kind = input.kind;
    if (!KIND_SET.has(kind)) throw invalid('kind is not valid.');
    const localDate = requireLocalDate(input.localDate, 'localDate');
    const slot = requireTime(input.slot, 'slot');
    const dedupeKey = requireDedupeKey(input.dedupeKey);
    const status = input.status ?? 'sent';
    if (!STATUS_SET.has(status)) throw invalid('status is not valid.');
    const sentAt = input.sentAt !== undefined && input.sentAt !== null
      ? requireIso(input.sentAt, 'sentAt')
      : null;
    const ts = nowIso(now);

    const res = await stmt(
      `INSERT INTO notification_log
         (user_id, id, kind, local_date, slot, dedupe_key, status, sent_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (user_id, dedupe_key) DO NOTHING`,
      uid, id, kind, localDate, slot, dedupeKey, status, sentAt, ts,
    ).run();
    const created = (res?.meta?.changes ?? 0) > 0;
    const entry = await getNotificationByKey(uid, dedupeKey);
    return { created, entry };
  }

  async function countNotifications(userId, localDate) {
    const uid = requireUserId(userId);
    const date = requireLocalDate(localDate, 'localDate');
    const row = await stmt(
      'SELECT COUNT(*) AS n FROM notification_log WHERE user_id = ? AND local_date = ?', uid, date,
    ).first();
    return Number(row?.n ?? 0);
  }

  async function listNotifications(userId, { localDate = null, limit = 50 } = {}) {
    const uid = requireUserId(userId);
    const clauses = ['user_id = ?'];
    const params = [uid];
    if (localDate !== null) { clauses.push('local_date = ?'); params.push(requireLocalDate(localDate, 'localDate')); }
    params.push(clampLimit(limit, 50, 100));
    const res = await stmt(
      `SELECT * FROM notification_log WHERE ${clauses.join(' AND ')}
       ORDER BY created_at DESC, id DESC LIMIT ?`,
      ...params,
    ).all();
    return (res?.results ?? []).map(rowToLog);
  }

  // ---- Proposals (applying them is R6) ----

  async function createProposal(userId, input = {}) {
    const uid = requireUserId(userId);
    const id = input.id ? requireId(input.id) : newId('proposal');
    const taskId = requireId(input.taskId, 'taskId');
    const kind = input.kind ?? 'reschedule';
    if (kind !== 'reschedule') throw invalid('kind is not valid.');
    const fromDate = requireLocalDate(input.fromDate, 'fromDate');
    const toDate = requireLocalDate(input.toDate, 'toDate');
    if (fromDate === toDate) throw invalid('toDate must differ from fromDate.');
    const reason = requireText(input.reason, 'reason', MAX_REASON);
    const ts = nowIso(now);

    await stmt(
      `INSERT INTO notification_proposals
         (user_id, id, task_id, kind, from_date, to_date, reason, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'proposed', ?, ?)`,
      uid, id, taskId, kind, fromDate, toDate, reason, ts, ts,
    ).run();
    return getProposal(uid, id);
  }

  async function getProposal(userId, id) {
    const uid = requireUserId(userId);
    const proposalId = requireId(id);
    return rowToProposal(await stmt(
      'SELECT * FROM notification_proposals WHERE user_id = ? AND id = ?', uid, proposalId,
    ).first());
  }

  async function listProposals(userId, { status = 'proposed', limit = 50 } = {}) {
    const uid = requireUserId(userId);
    const clauses = ['user_id = ?'];
    const params = [uid];
    if (status !== null) {
      if (!PROPOSAL_SET.has(status)) throw invalid('status is not valid.');
      clauses.push('status = ?');
      params.push(status);
    }
    params.push(clampLimit(limit, 50, 100));
    const res = await stmt(
      `SELECT * FROM notification_proposals WHERE ${clauses.join(' AND ')}
       ORDER BY created_at ASC, id ASC LIMIT ?`,
      ...params,
    ).all();
    return (res?.results ?? []).map(rowToProposal);
  }

  /** Move a pending proposal to accepted or dismissed. A settled proposal is refused. */
  async function updateProposalStatus(userId, id, status) {
    const uid = requireUserId(userId);
    const proposalId = requireId(id);
    if (status !== 'accepted' && status !== 'dismissed') {
      throw invalid('status must be accepted or dismissed.');
    }
    const current = await getProposal(uid, proposalId);
    if (!current) return null;
    const ts = nowIso(now);
    const res = await stmt(
      `UPDATE notification_proposals SET status = ?, updated_at = ?
       WHERE user_id = ? AND id = ? AND status = 'proposed'`,
      status, ts, uid, proposalId,
    ).run();
    if ((res?.meta?.changes ?? 0) < 1) {
      throw new NotificationsError('conflict', 'Proposal is no longer pending.');
    }
    return getProposal(uid, proposalId);
  }

  return {
    // Settings
    getSettings, updateSettings,
    // Push
    addSubscription, getSubscription, listSubscriptions,
    deleteSubscription, deleteSubscriptionByEndpoint, recordDeliveryResult,
    // Send log
    hasNotification, recordNotification, countNotifications, listNotifications,
    // Proposals
    createProposal, getProposal, listProposals, updateProposalStatus,
  };
}
