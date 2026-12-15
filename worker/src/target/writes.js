// Target (Tracker) todo write client (R8b).
//
// Writes ONLY users/{TARGET_UID} fields todosByDate, todosMonthly and updatedAt
// through the Firestore REST API. Before every write it GETs the latest
// allowlisted snapshot, updates only the targeted todo list, and PATCHes with
// updateMask.fieldPaths plus currentDocument.updateTime so concurrent Tracker
// edits are never overwritten. The response carries the previous item state
// in its audit and a signed, config-bound, state-bound undo token. No secret,
// access token or provider body is ever returned.

import { TargetError, targetConfig, getTargetAccessToken } from './auth.js';
import {
  TARGET_TODO_FIELDS,
  validateTodoOperation,
  extractTodoMap,
  buildTodoWrite,
  buildTodoUndo,
  buildTodoPatch,
} from './todos.js';

export { TargetError };

export const TARGET_WRITE_READ_FIELDS = Object.freeze([...TARGET_TODO_FIELDS, 'updatedAt']);

const FIRESTORE_BASE = 'https://firestore.googleapis.com/v1';
const PROJECT_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const UID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const UPDATE_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const MAX_TOKEN = 4096;
const MAX_TOKEN_CHARS = 32_768;
const MAX_TOKEN_PAYLOAD = 8_192;
const MAX_PRIVATE_KEY = 8_192;
const DEFAULT_TIMEOUT_MS = 10_000;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const notConfigured = () => new TargetError('not_configured', 'Target is not configured on this server.');
const unavailable = () => new TargetError('unavailable', 'Target is unavailable right now.');
const invalidResponse = () => new TargetError('invalid_response', 'Target returned an invalid response.');
const invalidToken = () => new TargetError('invalid_input', 'The undo token is invalid.');
const preconditionConflict = () => new TargetError('conflict', 'Target changed since it was read; nothing was written.');
const staleUndoConflict = () => new TargetError('conflict', 'Target changed since this action; the undo was refused.');

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function limitTimeout(timeoutMs, fallback = DEFAULT_TIMEOUT_MS) {
  return Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(Math.floor(timeoutMs), 15_000) : fallback;
}

function validateBasicArgs({ projectId, targetUid, accessToken, fetchImpl }) {
  if (typeof projectId !== 'string' || !PROJECT_RE.test(projectId)
    || typeof targetUid !== 'string' || !UID_RE.test(targetUid)
    || typeof accessToken !== 'string' || accessToken.trim().length === 0
    || accessToken.length > MAX_TOKEN || /[\r\n]/.test(accessToken)
    || typeof fetchImpl !== 'function') {
    throw notConfigured();
  }
}

function parseDocUpdateTime(value) {
  if (typeof value !== 'string' || value.length > 64 || !UPDATE_TIME_RE.test(value)) {
    throw invalidResponse();
  }
  return value;
}

function requireClientUpdateTime(value, field = 'updateTime') {
  if (typeof value !== 'string' || value.length > 64 || !UPDATE_TIME_RE.test(value)) {
    throw new TargetError('invalid_input', `${field} is not valid.`);
  }
  return value;
}

function resolveNowMs(now) {
  let value = typeof now === 'function' ? now() : now;
  if (value === undefined) value = Date.now();
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TargetError('invalid_input', 'now must be epoch milliseconds.');
  }
  return value;
}

function tokenNow(now) {
  const value = typeof now === 'function' ? now() : now;
  return Number.isFinite(value) ? value : undefined;
}

async function timedFetch(fetchImpl, url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), limitTimeout(timeoutMs));
  let response;
  try {
    response = await fetchImpl(url, { ...init, signal: controller.signal });
  } catch {
    throw unavailable();
  } finally {
    clearTimeout(timer);
  }
  if (!response || typeof response.status !== 'number') throw unavailable();
  return response;
}

function docUrl(projectId, targetUid, params) {
  return `${FIRESTORE_BASE}/projects/${encodeURIComponent(projectId)}`
    + `/databases/(default)/documents/users/${encodeURIComponent(targetUid)}?${params.toString()}`;
}

/**
 * GET the single allowlisted Target document and return only the fields the
 * write path needs plus its exact updateTime precondition value.
 */
export async function fetchTargetTodoSnapshot({
  projectId, targetUid, accessToken, fetchImpl = fetch, timeoutMs,
} = {}) {
  validateBasicArgs({ projectId, targetUid, accessToken, fetchImpl });
  const params = new URLSearchParams();
  for (const field of TARGET_WRITE_READ_FIELDS) params.append('mask.fieldPaths', field);
  const response = await timedFetch(fetchImpl, docUrl(projectId, targetUid, params), {
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
  }, timeoutMs);

  if (response.status === 404) throw new TargetError('not_found', 'Target profile was not found.');
  if (response.status === 401 || response.status === 403) {
    throw new TargetError('auth_failed', 'Target authentication failed.');
  }
  if (!response.ok) throw unavailable();

  let document;
  try {
    document = await response.json();
  } catch {
    throw invalidResponse();
  }
  if (!isPlainObject(document)) throw invalidResponse();
  if (document.fields !== undefined && !isPlainObject(document.fields)) throw invalidResponse();
  const fields = document.fields ?? {};
  const updateTime = parseDocUpdateTime(document.updateTime);
  return {
    updateTime,
    todosByDate: extractTodoMap(fields, 'todosByDate'),
    todosMonthly: extractTodoMap(fields, 'todosMonthly'),
  };
}

async function isPreconditionFailure(response) {
  let payload;
  try {
    payload = await response.json();
  } catch {
    return false;
  }
  const error = isPlainObject(payload) ? payload.error : null;
  if (!isPlainObject(error)) return false;
  return error.status === 'FAILED_PRECONDITION'
    || error.status === 'ABORTED'
    || error.code === 409;
}

/**
 * PATCH the targeted todo field plus updatedAt with updateMask.fieldPaths and
 * currentDocument.updateTime. Any mismatch/precondition failure is a conflict
 * and writes nothing. Returns the server's new updateTime.
 */
export async function patchTargetTodo({
  projectId, targetUid, accessToken, field, map, updatedAt, updateTime,
  fetchImpl = fetch, timeoutMs,
} = {}) {
  validateBasicArgs({ projectId, targetUid, accessToken, fetchImpl });
  const patch = buildTodoPatch({ field, map, updatedAt });
  const precondition = requireClientUpdateTime(updateTime, 'updateTime');

  const params = new URLSearchParams();
  for (const path of patch.updateMask) params.append('updateMask.fieldPaths', path);
  params.set('currentDocument.updateTime', precondition);

  const response = await timedFetch(fetchImpl, docUrl(projectId, targetUid, params), {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ fields: patch.fields }),
  }, timeoutMs);

  if (response.status === 404) throw new TargetError('not_found', 'Target profile was not found.');
  if (response.status === 401 || response.status === 403) {
    throw new TargetError('auth_failed', 'Target authentication failed.');
  }
  if (response.status === 409) throw preconditionConflict();
  if (response.status === 400) {
    if (await isPreconditionFailure(response)) throw preconditionConflict();
    throw invalidResponse();
  }
  if (!response.ok) throw unavailable();

  let document;
  try {
    document = await response.json();
  } catch {
    throw invalidResponse();
  }
  if (!isPlainObject(document)) throw invalidResponse();
  return { updateTime: parseDocUpdateTime(document.updateTime) };
}

function toB64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64Url(text) {
  if (typeof text !== 'string' || text.length === 0 || !/^[A-Za-z0-9_-]+$/.test(text)) throw invalidToken();
  const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
  let binary;
  try {
    binary = atob(padded);
  } catch {
    throw invalidToken();
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function importUndoKey({ privateKey, projectId, targetUid } = {}) {
  if (typeof privateKey !== 'string' || privateKey.length === 0 || privateKey.length > MAX_PRIVATE_KEY
    || typeof projectId !== 'string' || !PROJECT_RE.test(projectId)
    || typeof targetUid !== 'string' || !UID_RE.test(targetUid)) {
    throw notConfigured();
  }
  // Derive the HMAC key from config values so the token is bound to this
  // Target project/UID without storing the service-account key in the token.
  const secret = encoder.encode(`vortex-target-undo-v1\n${projectId}\n${targetUid}\n${privateKey}`);
  return crypto.subtle.importKey(
    'raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'],
  );
}

/** Sign an undo-token payload with the config-bound HMAC key. */
export async function signTargetUndoToken(payload, parts = {}) {
  const key = await importUndoKey(parts);
  let json;
  try {
    json = JSON.stringify(payload);
  } catch {
    throw invalidToken();
  }
  if (typeof json !== 'string' || json.length === 0 || json.length > MAX_TOKEN_PAYLOAD) throw invalidToken();
  const encodedPayload = toB64Url(encoder.encode(json));
  const signature = new Uint8Array(
    await crypto.subtle.sign('HMAC', key, encoder.encode(encodedPayload)),
  );
  return `${encodedPayload}.${toB64Url(signature)}`;
}

/** Verify the HMAC and basic payload shape of an undo token. */
export async function verifyTargetUndoToken(token, parts = {}) {
  const key = await importUndoKey(parts);
  if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_CHARS
    || CONTROL_RE.test(token)) {
    throw invalidToken();
  }
  const segments = token.split('.');
  if (segments.length !== 2 || !segments[0] || !segments[1]) throw invalidToken();
  const payloadBytes = fromB64Url(segments[0]);
  const signatureBytes = fromB64Url(segments[1]);
  let valid = false;
  try {
    valid = await crypto.subtle.verify(
      'HMAC', key, signatureBytes, encoder.encode(segments[0]),
    );
  } catch {
    valid = false;
  }
  if (!valid) throw invalidToken();

  let payload;
  try {
    payload = JSON.parse(decoder.decode(payloadBytes));
  } catch {
    throw invalidToken();
  }
  if (!isPlainObject(payload) || payload.v !== 1) throw invalidToken();
  if (typeof payload.afterUpdateTime !== 'string' || !UPDATE_TIME_RE.test(payload.afterUpdateTime)) {
    throw invalidToken();
  }
  const plan = payload.undoPlan;
  if (!isPlainObject(plan) || !TARGET_TODO_FIELDS.includes(plan.field)
    || typeof plan.key !== 'string' || !Number.isInteger(plan.index) || plan.index < 0
    || (plan.kind !== 'remove_item' && plan.kind !== 'restore_item')) {
    throw invalidToken();
  }
  if (plan.kind === 'remove_item' && !isPlainObject(plan.expected)) throw invalidToken();
  if (plan.kind === 'restore_item' && (!isPlainObject(plan.previous) || !isPlainObject(plan.written))) {
    throw invalidToken();
  }
  return payload;
}

async function readAccessToken(env, options) {
  const result = await getTargetAccessToken(env, {
    fetchImpl: options.fetchImpl,
    now: tokenNow(options.now),
    timeoutMs: options.timeoutMs,
  });
  return result.accessToken;
}

/**
 * Build a confirmation card for one todo operation. Reads Target to compute
 * the preview and expected updateTime, and NEVER writes.
 */
export async function proposeTargetTodo(env, input, options = {}) {
  const operation = validateTodoOperation(input);
  const cfg = targetConfig(env);
  const nowMs = resolveNowMs(options.now);
  const accessToken = await readAccessToken(env, options);
  const snapshot = await fetchTargetTodoSnapshot({
    projectId: cfg.projectId,
    targetUid: cfg.targetUid,
    accessToken,
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs,
  });
  const mutation = buildTodoWrite({
    currentMap: snapshot[operation.field],
    operation,
    nowMs,
  });
  return {
    kind: 'target_todo',
    requiresConfirmation: true,
    action: operation.action,
    field: operation.field,
    key: operation.key,
    expectedUpdateTime: snapshot.updateTime,
    preview: {
      previous: mutation.previous,
      result: mutation.result,
      updatedAt: mutation.updatedAt,
    },
  };
}

/**
 * Apply one confirmed todo operation with optimistic concurrency. Returns the
 * previous item state in the audit plus a state-bound signed undo token.
 */
export async function applyTargetTodo(env, input, options = {}) {
  const operation = validateTodoOperation(input);
  const cfg = targetConfig(env);
  const nowMs = resolveNowMs(options.now);
  let expectedUpdateTime = null;
  if (options.expectedUpdateTime !== undefined) {
    expectedUpdateTime = requireClientUpdateTime(options.expectedUpdateTime, 'expectedUpdateTime');
  }
  const accessToken = await readAccessToken(env, options);
  const snapshot = await fetchTargetTodoSnapshot({
    projectId: cfg.projectId,
    targetUid: cfg.targetUid,
    accessToken,
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs,
  });
  if (expectedUpdateTime !== null && snapshot.updateTime !== expectedUpdateTime) {
    throw new TargetError('conflict', 'Target changed since the proposal was created; nothing was written.');
  }
  const mutation = buildTodoWrite({
    currentMap: snapshot[operation.field],
    operation,
    nowMs,
  });
  const patched = await patchTargetTodo({
    projectId: cfg.projectId,
    targetUid: cfg.targetUid,
    accessToken,
    field: operation.field,
    map: mutation.map,
    updatedAt: mutation.updatedAt,
    updateTime: snapshot.updateTime,
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs,
  });
  const audit = {
    field: operation.field,
    key: operation.key,
    action: operation.action,
    previous: mutation.previous,
    written: mutation.result.item,
    updateTimeBefore: snapshot.updateTime,
    updateTimeAfter: patched.updateTime,
    updatedAt: mutation.updatedAt,
  };
  const undoToken = await signTargetUndoToken({
    v: 1,
    afterUpdateTime: patched.updateTime,
    undoPlan: mutation.undoPlan,
  }, {
    privateKey: cfg.privateKey,
    projectId: cfg.projectId,
    targetUid: cfg.targetUid,
  });
  return {
    status: 'applied',
    action: operation.action,
    field: operation.field,
    key: operation.key,
    previous: mutation.previous,
    result: mutation.result,
    audit,
    undoable: true,
    undoToken,
  };
}

/**
 * Undo a previously applied Target todo write. The token must be valid for
 * this config and Target's current updateTime must still equal the state the
 * original write produced; otherwise no PATCH is sent.
 */
export async function undoTargetTodo(env, undoToken, options = {}) {
  const cfg = targetConfig(env);
  const payload = await verifyTargetUndoToken(undoToken, {
    privateKey: cfg.privateKey,
    projectId: cfg.projectId,
    targetUid: cfg.targetUid,
  });
  const nowMs = resolveNowMs(options.now);
  const accessToken = await readAccessToken(env, options);
  const snapshot = await fetchTargetTodoSnapshot({
    projectId: cfg.projectId,
    targetUid: cfg.targetUid,
    accessToken,
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs,
  });
  if (snapshot.updateTime !== payload.afterUpdateTime) throw staleUndoConflict();
  const plan = payload.undoPlan;
  const mutation = buildTodoUndo({
    currentMap: snapshot[plan.field],
    undoPlan: plan,
    nowMs,
  });
  const patched = await patchTargetTodo({
    projectId: cfg.projectId,
    targetUid: cfg.targetUid,
    accessToken,
    field: plan.field,
    map: mutation.map,
    updatedAt: mutation.updatedAt,
    updateTime: snapshot.updateTime,
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs,
  });
  return {
    status: 'undone',
    field: plan.field,
    key: plan.key,
    previous: mutation.previous,
    result: mutation.result,
    audit: {
      field: plan.field,
      key: plan.key,
      action: 'undo',
      previous: mutation.previous,
      restored: mutation.result.item,
      updateTimeBefore: snapshot.updateTime,
      updateTimeAfter: patched.updateTime,
      updatedAt: mutation.updatedAt,
    },
    updateTime: patched.updateTime,
  };
}
