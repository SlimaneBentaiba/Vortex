// Target (Tracker) todo write schema and pure mutation helpers (R8b).
//
// Strict write allowlist: only todosByDate, todosMonthly and updatedAt may
// ever be written. Target stores todo maps as JSON-encoded strings; these
// helpers preserve the exact schema and every untouched key/item, compute the
// minimal array change, record the previous item state for undo, and build the
// Firestore REST PATCH payload. This module performs no network calls.

import { TargetError } from './auth.js';

export const TARGET_TODO_FIELDS = Object.freeze(['todosByDate', 'todosMonthly']);
export const TARGET_WRITE_FIELDS = Object.freeze([...TARGET_TODO_FIELDS, 'updatedAt']);

const MAX_TEXT = 1000;
const MAX_ITEMS = 20_000;
const MAX_JSON_LENGTH = 512 * 1024;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTH_RE = /^(\d{4})-(\d{2})$/;

const invalid = (message) => new TargetError('invalid_input', message);
const invalidResponse = () => new TargetError('invalid_response', 'Target returned an invalid response.');
const conflict = () => new TargetError('conflict', 'Target changed since this action; the undo was refused.');

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

function sameJson(a, b) {
  return stableStringify(a) === stableStringify(b);
}

function isValidDateKey(key) {
  if (typeof key !== 'string') return false;
  const match = DATE_RE.exec(key);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1900 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year
    && date.getUTCMonth() === month - 1
    && date.getUTCDate() === day;
}

function isValidMonthKey(key) {
  if (typeof key !== 'string') return false;
  const match = MONTH_RE.exec(key);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  return year >= 1900 && year <= 9999 && month >= 1 && month <= 12;
}

function isValidKey(field, key) {
  return field === 'todosByDate' ? isValidDateKey(key) : isValidMonthKey(key);
}

function requireText(value) {
  if (typeof value !== 'string') throw invalid('Todo text must be a string.');
  const text = value.trim();
  if (text.length === 0) throw invalid('Todo text must not be empty.');
  if (text.length > MAX_TEXT) throw invalid('Todo text is too long.');
  if (CONTROL_RE.test(text)) throw invalid('Todo text has invalid characters.');
  return text;
}

function requireIndex(value) {
  if (!Number.isInteger(value) || value < 0) throw invalid('Todo index must be a non-negative integer.');
  return value;
}

function requireUpdatedAt(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw invalid('updatedAt is not valid.');
  return value;
}

function assertField(field) {
  if (!TARGET_TODO_FIELDS.includes(field)) {
    throw invalid('Only todosByDate and todosMonthly may be written.');
  }
}

/**
 * Validate one add/toggle/update todo operation. Unknown keys (including
 * attempts to choose another Target field, project or user) are rejected.
 */
export function validateTodoOperation(input) {
  if (!isPlainObject(input)) throw invalid('Todo operation must be an object.');
  const { field, key, action } = input;
  assertField(field);
  if (typeof key !== 'string' || !isValidKey(field, key)) {
    throw invalid(field === 'todosByDate'
      ? 'key must be a valid date (YYYY-MM-DD).'
      : 'key must be a valid month (YYYY-MM).');
  }
  if (action !== 'add' && action !== 'toggle' && action !== 'update') {
    throw invalid('action must be add, toggle or update.');
  }

  const allowed = action === 'add'
    ? new Set(['field', 'key', 'action', 'text'])
    : action === 'toggle'
      ? new Set(['field', 'key', 'action', 'index'])
      : new Set(['field', 'key', 'action', 'index', 'text']);
  for (const name of Object.keys(input)) {
    if (!allowed.has(name)) throw invalid(`${name} is not supported.`);
  }

  if (action === 'add') {
    return { field, key, action, text: requireText(input.text) };
  }
  const index = requireIndex(input.index);
  if (action === 'toggle') return { field, key, action, index };
  return { field, key, action, index, text: requireText(input.text) };
}

/**
 * Read one allowlisted todo map from Firestore document fields. Missing field
 * means an empty map; a malformed Firestore value fails closed.
 */
export function extractTodoMap(fields, field) {
  assertField(field);
  if (!isPlainObject(fields)) throw invalidResponse();
  const raw = fields[field];
  if (raw === undefined) return {};
  if (!isPlainObject(raw) || typeof raw.stringValue !== 'string') throw invalidResponse();
  if (raw.stringValue.length > MAX_JSON_LENGTH) throw invalidResponse();
  let parsed;
  try {
    parsed = JSON.parse(raw.stringValue);
  } catch {
    throw invalidResponse();
  }
  if (!isPlainObject(parsed)) throw invalidResponse();
  return parsed;
}

function checkMapSize(map) {
  let encoded;
  try {
    encoded = JSON.stringify(map);
  } catch {
    throw invalidResponse();
  }
  if (typeof encoded !== 'string' || encoded.length > MAX_JSON_LENGTH) {
    throw invalid('Todo list is too large.');
  }
  return encoded;
}

/**
 * Apply one validated operation to a todo map without mutating the input.
 * Returns the next map, the previous item state, the result and an undo plan.
 */
export function buildTodoWrite({ currentMap, operation, nowMs = Date.now() } = {}) {
  const op = validateTodoOperation(operation);
  const updatedAt = requireUpdatedAt(nowMs);
  if (currentMap !== undefined && !isPlainObject(currentMap)) throw invalidResponse();
  const source = currentMap ?? {};
  const map = { ...source };

  const currentList = Object.prototype.hasOwnProperty.call(source, op.key) ? source[op.key] : undefined;
  if (currentList !== undefined && !Array.isArray(currentList)) throw invalidResponse();
  const list = currentList === undefined ? [] : currentList.slice();

  let index;
  let previous;
  let resultItem;
  let undoPlan;

  if (op.action === 'add') {
    if (list.length >= MAX_ITEMS) throw invalid('Todo list is too large.');
    index = list.length;
    resultItem = { text: op.text, done: false };
    list.push(resultItem);
    previous = null;
    undoPlan = {
      kind: 'remove_item',
      field: op.field,
      key: op.key,
      index,
      expected: cloneJson(resultItem),
    };
  } else {
    if (op.index >= list.length) throw invalid('Todo index is out of range.');
    const item = list[op.index];
    if (!isPlainObject(item) || typeof item.text !== 'string') throw invalidResponse();
    index = op.index;
    previous = cloneJson(item);
    resultItem = op.action === 'toggle'
      ? { ...item, done: item.done !== true }
      : { ...item, text: op.text };
    list[index] = resultItem;
    undoPlan = {
      kind: 'restore_item',
      field: op.field,
      key: op.key,
      index,
      previous,
      written: cloneJson(resultItem),
    };
  }

  map[op.key] = list;
  checkMapSize(map);
  return {
    field: op.field,
    key: op.key,
    map,
    previous,
    result: { field: op.field, key: op.key, index, item: cloneJson(resultItem) },
    undoPlan,
    updatedAt,
  };
}

function validateUndoPlan(plan) {
  if (!isPlainObject(plan)) throw invalid('Undo plan is not valid.');
  assertField(plan.field);
  if (typeof plan.key !== 'string' || !isValidKey(plan.field, plan.key)) {
    throw invalid('Undo plan key is not valid.');
  }
  if (!Number.isInteger(plan.index) || plan.index < 0) throw invalid('Undo plan index is not valid.');

  if (plan.kind === 'remove_item') {
    for (const name of Object.keys(plan)) {
      if (!['kind', 'field', 'key', 'index', 'expected'].includes(name)) {
        throw invalid(`${name} is not supported.`);
      }
    }
    if (!isPlainObject(plan.expected)) throw invalid('Undo plan item is not valid.');
    return {
      kind: 'remove_item',
      field: plan.field,
      key: plan.key,
      index: plan.index,
      expected: cloneJson(plan.expected),
    };
  }
  if (plan.kind === 'restore_item') {
    for (const name of Object.keys(plan)) {
      if (!['kind', 'field', 'key', 'index', 'previous', 'written'].includes(name)) {
        throw invalid(`${name} is not supported.`);
      }
    }
    if (!isPlainObject(plan.previous) || !isPlainObject(plan.written)) {
      throw invalid('Undo plan items are not valid.');
    }
    return {
      kind: 'restore_item',
      field: plan.field,
      key: plan.key,
      index: plan.index,
      previous: cloneJson(plan.previous),
      written: cloneJson(plan.written),
    };
  }
  throw invalid('Undo plan kind is not valid.');
}

/**
 * Apply a recorded undo plan to the current todo map. The current item must
 * still match what the original write left behind; otherwise refuse (conflict).
 */
export function buildTodoUndo({ currentMap, undoPlan, nowMs = Date.now() } = {}) {
  const plan = validateUndoPlan(undoPlan);
  const updatedAt = requireUpdatedAt(nowMs);
  if (!isPlainObject(currentMap)) throw invalidResponse();
  const map = { ...currentMap };
  const currentList = Object.prototype.hasOwnProperty.call(currentMap, plan.key)
    ? currentMap[plan.key]
    : undefined;
  if (!Array.isArray(currentList)) throw conflict();
  if (plan.index >= currentList.length) throw conflict();
  const currentItem = currentList[plan.index];
  const list = currentList.slice();

  let previous;
  let resultItem;
  if (plan.kind === 'remove_item') {
    if (!sameJson(currentItem, plan.expected)) throw conflict();
    previous = cloneJson(currentItem);
    list.splice(plan.index, 1);
    if (list.length === 0) delete map[plan.key];
    else map[plan.key] = list;
    resultItem = null;
  } else {
    if (!sameJson(currentItem, plan.written)) throw conflict();
    previous = cloneJson(currentItem);
    list[plan.index] = cloneJson(plan.previous);
    map[plan.key] = list;
    resultItem = cloneJson(plan.previous);
  }

  checkMapSize(map);
  return {
    field: plan.field,
    key: plan.key,
    map,
    previous,
    result: { field: plan.field, key: plan.key, index: plan.index, item: resultItem },
    updatedAt,
  };
}

/**
 * Build the Firestore REST PATCH fields and update mask. Only the targeted
 * todo field and updatedAt are included; all other fields are never touched.
 */
export function buildTodoPatch({ field, map, updatedAt } = {}) {
  assertField(field);
  if (!isPlainObject(map)) throw invalidResponse();
  const timestamp = requireUpdatedAt(updatedAt);
  const encoded = checkMapSize(map);
  return {
    updateMask: [field, 'updatedAt'],
    fields: {
      [field]: { stringValue: encoded },
      updatedAt: { integerValue: String(timestamp) },
    },
  };
}
