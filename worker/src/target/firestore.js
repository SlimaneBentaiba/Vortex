// Target (Tracker) Firestore read-only client (R8a).
//
// Reads ONLY the single allowlisted document users/{TARGET_UID} in the separate
// Target Firebase project through the Firestore REST API with GET requests.
// No write, delete or list operation exists in this module. Unknown fields are
// ignored; private journal data (journalHistory and cycles[].days[].journal) is
// never requested or returned, following Decision 11 and the sensitive-data
// rule. Field values are typed Firestore JSON values: most Tracker fields are
// JSON-encoded strings that are parsed here and validated leniently (a bad
// value is dropped rather than exposed). Provider bodies, keys and tokens are
// never copied into error messages.

import { TargetError, targetConfig, getTargetAccessToken } from './auth.js';

export { TargetError };

export const TARGET_PROFILE_FIELDS = Object.freeze([
  'challengeStartDate',
  'cycleArchivedStartDate',
  'cycleModel',
  'cycles',
  'habits',
  'habitsHistory',
  'habitsNegative',
  'habitsHistoryNegative',
  'missionHistory',
  'missionPoints',
  'missionTotal',
  'caffeineHistory',
  'moodHistory',
  'pushupsHistory',
  'sleepHistory',
  'stepsHistory',
  'waterHistory',
  'pastChallenges',
  'todos',
  'todosByDate',
  'todosMonthly',
  'todosLegacy',
  'todosMigrated',
  'updatedAt',
]);

// Never requested and never returned (journal is free-form sensitive text).
export const TARGET_REDACTED_FIELDS = Object.freeze([
  'journalHistory',
  'cycles[].days[].journal',
]);

const FIRESTORE_BASE = 'https://firestore.googleapis.com/v1';
const PROJECT_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const UID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_TOKEN = 4096;
const MAX_STRING = 4_096;
const MAX_TEXT = 1_000;
const MAX_ARRAY = 20_000;
const DEFAULT_TIMEOUT_MS = 10_000;

const invalidResponse = () => new TargetError('invalid_response', 'Target returned an invalid response.');
const notConfigured = () => new TargetError('not_configured', 'Target is not configured on this server.');

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isSafeNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function boundedString(value, max = MAX_STRING) {
  return typeof value === 'string' ? value.slice(0, max) : undefined;
}

function parseStringValue(field) {
  return typeof field?.stringValue === 'string' ? field.stringValue.slice(0, MAX_STRING) : undefined;
}

function parseIntegerValue(field) {
  if (typeof field?.integerValue !== 'string' || !/^-?\d+$/.test(field.integerValue)) return undefined;
  const value = Number(field.integerValue);
  return Number.isSafeInteger(value) ? value : undefined;
}

function parseJsonStringValue(field) {
  if (typeof field?.stringValue !== 'string' || field.stringValue.length > 512 * 1024) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(field.stringValue) };
  } catch {
    return { ok: false };
  }
}

function stringArray(value) {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item) => typeof item === 'string').map((item) => item.slice(0, 200)).slice(0, MAX_ARRAY);
}

function numberArray(value) {
  if (!Array.isArray(value)) return undefined;
  return value.filter(isSafeNumber).slice(0, MAX_ARRAY);
}

function booleanMatrix(value) {
  if (!Array.isArray(value)) return undefined;
  const rows = [];
  for (const row of value.slice(0, MAX_ARRAY)) {
    if (!Array.isArray(row)) continue;
    rows.push(row.filter((item) => typeof item === 'boolean'));
  }
  return rows;
}

function cleanTodos(value) {
  if (!Array.isArray(value)) return null;
  const out = [];
  for (const item of value) {
    if (!isPlainObject(item) || typeof item.text !== 'string') continue;
    const text = item.text.trim();
    if (text.length === 0) continue;
    const todo = { text: text.slice(0, MAX_TEXT), done: item.done === true };
    if (typeof item.carried === 'boolean') todo.carried = item.carried;
    out.push(todo);
  }
  return out.slice(0, MAX_ARRAY);
}

function todoMap(value) {
  if (!isPlainObject(value)) return undefined;
  const out = {};
  for (const [key, list] of Object.entries(value).slice(0, MAX_ARRAY)) {
    if (typeof key !== 'string' || key.length > 40) continue;
    const todos = cleanTodos(list);
    if (todos) out[key] = todos;
  }
  return out;
}

function cleanDays(value) {
  if (!Array.isArray(value)) return [];
  const days = [];
  for (const raw of value.slice(0, 400)) {
    if (!isPlainObject(raw)) continue;
    const day = {};
    if (isSafeNumber(raw.day)) day.day = raw.day;
    if (typeof raw.date === 'string') day.date = raw.date.slice(0, 20);
    for (const key of ['water', 'steps', 'sleep', 'pushups', 'caffeine', 'mood']) {
      if (isSafeNumber(raw[key])) day[key] = raw[key];
    }
    for (const key of ['habits', 'habitsNegative']) {
      if (Array.isArray(raw[key])) day[key] = raw[key].filter((item) => typeof item === 'boolean');
    }
    const todos = cleanTodos(raw.todos);
    if (todos) day.todos = todos;
    // raw.journal is deliberately dropped.
    days.push(day);
  }
  return days;
}

function cleanCycles(value) {
  if (!Array.isArray(value)) return undefined;
  const cycles = [];
  for (const raw of value.slice(0, 120)) {
    if (!isPlainObject(raw)) continue;
    const cycle = {};
    if (typeof raw.id === 'string') cycle.id = raw.id.slice(0, 100);
    if (typeof raw.archived === 'boolean') cycle.archived = raw.archived;
    for (const key of ['startDate', 'endDate']) {
      if (typeof raw[key] === 'string') cycle[key] = raw[key].slice(0, 20);
    }
    if (raw.archivedAt === null) cycle.archivedAt = null;
    else if (typeof raw.archivedAt === 'string') cycle.archivedAt = raw.archivedAt.slice(0, 40);
    cycle.days = cleanDays(raw.days);
    cycles.push(cycle);
  }
  return cycles;
}

function cleanPastChallenges(value) {
  if (!Array.isArray(value)) return undefined;
  const out = [];
  for (const raw of value.slice(0, 500)) {
    if (!isPlainObject(raw)) continue;
    out.push({
      label: boundedString(raw.label, 200) ?? '',
      score: isSafeNumber(raw.score) ? raw.score : 0,
      detail: boundedString(raw.detail, 1_000) ?? '',
      date: boundedString(raw.date, 40) ?? '',
      startDate: boundedString(raw.startDate, 40) ?? '',
    });
  }
  return out;
}

function jsonField(fields, name, handler) {
  const field = fields[name];
  if (field === undefined) return undefined;
  if (!isPlainObject(field)) throw invalidResponse();
  const parsed = parseJsonStringValue(field);
  if (!parsed.ok) return undefined;
  return handler(parsed.value);
}

function stringField(fields, name) {
  const field = fields[name];
  if (field === undefined) return undefined;
  if (!isPlainObject(field)) throw invalidResponse();
  return parseStringValue(field);
}

/**
 * Convert one Firestore REST document into the sanitized read-only profile.
 * Unknown fields are ignored. Malformed field values are omitted; a document
 * that is not a Firestore document shape fails with invalid_response.
 */
export function parseTargetDocument(document) {
  if (!isPlainObject(document)) throw invalidResponse();
  const { fields } = document;
  if (!isPlainObject(fields)) throw invalidResponse();

  const profile = {};
  const setIf = (name, value) => {
    if (value !== undefined) profile[name] = value;
  };

  setIf('challengeStartDate', stringField(fields, 'challengeStartDate'));
  setIf('cycleArchivedStartDate', stringField(fields, 'cycleArchivedStartDate'));
  setIf('cycleModel', stringField(fields, 'cycleModel'));
  setIf('cycles', jsonField(fields, 'cycles', cleanCycles));
  setIf('habits', jsonField(fields, 'habits', stringArray));
  setIf('habitsHistory', jsonField(fields, 'habitsHistory', booleanMatrix));
  setIf('habitsNegative', jsonField(fields, 'habitsNegative', stringArray));
  setIf('habitsHistoryNegative', jsonField(fields, 'habitsHistoryNegative', booleanMatrix));
  setIf('missionHistory', stringField(fields, 'missionHistory'));
  setIf('missionPoints', stringField(fields, 'missionPoints'));
  setIf('missionTotal', stringField(fields, 'missionTotal'));
  for (const name of [
    'caffeineHistory', 'moodHistory', 'pushupsHistory', 'sleepHistory', 'stepsHistory', 'waterHistory',
  ]) {
    setIf(name, jsonField(fields, name, numberArray));
  }
  setIf('pastChallenges', jsonField(fields, 'pastChallenges', cleanPastChallenges));
  setIf('todos', jsonField(fields, 'todos', todoMap));
  setIf('todosByDate', jsonField(fields, 'todosByDate', todoMap));
  setIf('todosMonthly', jsonField(fields, 'todosMonthly', todoMap));
  setIf('todosLegacy', stringField(fields, 'todosLegacy'));
  setIf('todosMigrated', stringField(fields, 'todosMigrated'));
  if (fields.updatedAt !== undefined) {
    if (!isPlainObject(fields.updatedAt)) throw invalidResponse();
    setIf('updatedAt', parseIntegerValue(fields.updatedAt));
  }
  return profile;
}

function limitTimeout(timeoutMs, fallback = DEFAULT_TIMEOUT_MS) {
  return Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(Math.floor(timeoutMs), 15_000) : fallback;
}

/**
 * GET the single allowlisted Target document and return its sanitized profile.
 * @returns {Promise<object>}
 */
export async function fetchTargetDocument({
  projectId, targetUid, accessToken, fetchImpl = fetch, timeoutMs,
} = {}) {
  if (typeof projectId !== 'string' || !PROJECT_RE.test(projectId)
    || typeof targetUid !== 'string' || !UID_RE.test(targetUid)
    || typeof accessToken !== 'string' || accessToken.trim().length === 0
    || accessToken.length > MAX_TOKEN || /[\r\n]/.test(accessToken)
    || typeof fetchImpl !== 'function') {
    throw notConfigured();
  }

  const params = new URLSearchParams();
  for (const field of TARGET_PROFILE_FIELDS) params.append('mask.fieldPaths', field);
  const url = `${FIRESTORE_BASE}/projects/${encodeURIComponent(projectId)}`
    + `/databases/(default)/documents/users/${encodeURIComponent(targetUid)}?${params.toString()}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), limitTimeout(timeoutMs));
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
      signal: controller.signal,
    });
  } catch {
    throw new TargetError('unavailable', 'Target is unavailable right now.');
  } finally {
    clearTimeout(timer);
  }
  if (!response) throw new TargetError('unavailable', 'Target is unavailable right now.');
  if (response.status === 404) throw new TargetError('not_found', 'Target profile was not found.');
  if (response.status === 401 || response.status === 403) {
    throw new TargetError('auth_failed', 'Target authentication failed.');
  }
  if (!response.ok) throw new TargetError('unavailable', 'Target is unavailable right now.');

  let payload;
  try {
    payload = await response.json();
  } catch {
    throw invalidResponse();
  }
  return parseTargetDocument(payload);
}

/**
 * High-level R8a read: validate env, get a token and read the allowlisted doc.
 * Missing credentials fail with not_configured before any network call.
 */
export async function readTargetProfile(env, options = {}) {
  const cfg = targetConfig(env);
  const { accessToken } = await getTargetAccessToken(env, options);
  return fetchTargetDocument({
    projectId: cfg.projectId,
    targetUid: cfg.targetUid,
    accessToken,
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs,
  });
}
