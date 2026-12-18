// API client for the VORTEX Worker.
// Authenticated requests attach a Firebase ID token as a Bearer token.
// Unauthenticated requests (health check) are sent without Authorization.

import { config } from '../config.js';
import { getCurrentIdToken } from '../auth/auth.js';

/**
 * Ask the Worker whether it is alive.
 * @returns {Promise<{state: 'online'|'offline'|'unconfigured', detail?: string}>}
 */
export async function checkHealth() {
  if (!config.apiBaseUrl) {
    return { state: 'unconfigured' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.healthTimeoutMs);

  try {
    const response = await fetch(`${config.apiBaseUrl}/api/health`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!response.ok) {
      return { state: 'offline', detail: `HTTP ${response.status}` };
    }
    const body = await response.json();
    if (body?.status === 'ok' && body?.service === 'vortex-worker') {
      return { state: 'online', detail: body.version };
    }
    return { state: 'offline', detail: 'Unexpected response' };
  } catch (error) {
    return { state: 'offline', detail: error?.name === 'AbortError' ? 'Timed out' : 'Unreachable' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Get the current Firebase ID token, or null if no user is signed in.
 * @returns {Promise<string | null>}
 */
export async function getAuthHeader() {
  const token = await getCurrentIdToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/**
 * Make an authenticated API request. Attaches the Firebase ID token as a Bearer token.
 * @param {string} path - API path (e.g. '/api/me')
 * @param {object} opts - fetch options
 * @returns {Promise<Response>}
 */
export async function apiRequest(path, opts = {}) {
  const { timeoutMs, ...fetchOptions } = opts;
  const headers = { ...fetchOptions.headers };
  const authHeader = await getAuthHeader();
  Object.assign(headers, authHeader);

  const controller = new AbortController();
  const requestTimeout = timeoutMs ?? config.apiTimeoutMs;
  const timer = setTimeout(() => controller.abort(), requestTimeout);

  try {
    return await fetch(`${config.apiBaseUrl}${path}`, {
      ...fetchOptions,
      headers,
      cache: 'no-store',
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Get the identity of the verified caller (GET /api/me).
 * @returns {Promise<{ok: boolean, uid?: string, email?: string, error?: string}>}
 */
export async function getMe() {
  if (!config.apiBaseUrl) {
    return { ok: false, error: 'unconfigured' };
  }
  try {
    const response = await apiRequest('/api/me', { method: 'GET' });
    if (response.ok) {
      const body = await response.json();
      return { ok: true, uid: body.uid, email: body.email };
    }
    if (response.status === 401) return { ok: false, error: 'unauthorized' };
    if (response.status === 403) return { ok: false, error: 'forbidden' };
    return { ok: false, error: `HTTP ${response.status}` };
  } catch (error) {
    return { ok: false, error: error?.name === 'AbortError' ? 'timed_out' : 'unreachable' };
  }
}

// ---- Shared response helpers ----

async function readOptionalJson(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function parseRetryAfter(response) {
  const raw = response.headers?.get?.('Retry-After');
  if (!raw) return null;
  const seconds = Number(raw);
  return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : null;
}

function networkError(error) {
  return error?.name === 'AbortError' ? 'timed_out' : 'unreachable';
}

function statusError(status) {
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  if (status === 400) return 'invalid_input';
  if (status === 429) return 'rate_limit_exceeded';
  return `HTTP ${status}`;
}

async function errorResult(response) {
  const body = await readOptionalJson(response);
  const result = {
    ok: false,
    error: typeof body?.error === 'string' ? body.error : statusError(response.status),
  };
  if (typeof body?.message === 'string') result.message = body.message;
  if (typeof body?.fallback === 'string') result.fallback = body.fallback;
  if (response.status === 429) result.retryAfter = parseRetryAfter(response);
  return result;
}

/**
 * Send a chat message to the Agent Core (POST /api/chat).
 * @param {string} message - User message text.
 * @param {string | null} conversationId - Existing conversation to continue.
 * @returns {Promise<{ok: boolean, requestId?: string, conversationId?: string, userMessageId?: string, assistantMessageId?: string, status?: string, response?: string, errors?: any[], error?: string, retryAfter?: number | null}>}
 */
export async function sendChat(message, conversationId = null) {
  if (!config.apiBaseUrl) {
    return { ok: false, error: 'unconfigured' };
  }
  try {
    const response = await apiRequest('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(conversationId ? { message, conversationId } : { message }),
    });
    if (response.ok) {
      const body = await response.json();
      return { ok: true, ...body };
    }
    if (response.status === 401) return { ok: false, error: 'unauthorized' };
    if (response.status === 403) return { ok: false, error: 'forbidden' };
    if (response.status === 404) return { ok: false, error: 'not_found' };
    if (response.status === 429) {
      const body = await readOptionalJson(response);
      return {
        ok: false,
        error: typeof body?.error === 'string' ? body.error : 'rate_limit_exceeded',
        retryAfter: parseRetryAfter(response),
      };
    }
    if (response.status === 503) {
      const body = await readOptionalJson(response);
      return {
        ok: false,
        error: typeof body?.error === 'string' ? body.error : 'unavailable',
        status: 'unavailable',
        ...(body?.requestId ? { requestId: body.requestId } : {}),
        ...(body?.conversationId ? { conversationId: body.conversationId } : {}),
        ...(body?.userMessageId ? { userMessageId: body.userMessageId } : {}),
        ...(body?.assistantMessageId ? { assistantMessageId: body.assistantMessageId } : {}),
        ...(typeof body?.response === 'string' ? { response: body.response } : {}),
        ...(Array.isArray(body?.errors) ? { errors: body.errors } : {}),
      };
    }
    if (response.status === 400) return { ok: false, error: 'invalid_input' };
    return { ok: false, error: `HTTP ${response.status}` };
  } catch (error) {
    return { ok: false, error: networkError(error) };
  }
}

// ---- Conversations ----

/**
 * List the signed-in user's saved conversations (GET /api/conversations).
 * @returns {Promise<{ok: boolean, conversations?: object[], error?: string}>}
 */
export async function listConversations() {
  if (!config.apiBaseUrl) return { ok: false, error: 'unconfigured' };
  try {
    const response = await apiRequest('/api/conversations', { method: 'GET' });
    if (response.ok) {
      const body = await response.json();
      return { ok: true, conversations: Array.isArray(body?.conversations) ? body.conversations : [] };
    }
    return errorResult(response);
  } catch (error) {
    return { ok: false, error: networkError(error) };
  }
}

/**
 * Get one conversation owned by the signed-in user (GET /api/conversations/:id).
 * @returns {Promise<{ok: boolean, conversation?: object, error?: string}>}
 */
export async function getConversation(conversationId) {
  if (!config.apiBaseUrl) return { ok: false, error: 'unconfigured' };
  try {
    const response = await apiRequest(`/api/conversations/${encodeURIComponent(conversationId)}`, {
      method: 'GET',
    });
    if (response.ok) {
      const body = await response.json();
      return { ok: true, conversation: body?.conversation ?? null };
    }
    return errorResult(response);
  } catch (error) {
    return { ok: false, error: networkError(error) };
  }
}

/**
 * Create a conversation (POST /api/conversations).
 * @param {string} [title] - Optional title; the server derives one when omitted.
 * @returns {Promise<{ok: boolean, conversation?: object, error?: string}>}
 */
export async function createConversation(title = '') {
  if (!config.apiBaseUrl) return { ok: false, error: 'unconfigured' };
  try {
    const payload = typeof title === 'string' && title.trim() ? { title: title.trim() } : {};
    const response = await apiRequest('/api/conversations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (response.ok) {
      const body = await response.json();
      return { ok: true, conversation: body?.conversation ?? null };
    }
    return errorResult(response);
  } catch (error) {
    return { ok: false, error: networkError(error) };
  }
}

/**
 * Rename a conversation owned by the signed-in user (PATCH /api/conversations/:id).
 * @returns {Promise<{ok: boolean, conversation?: object, error?: string}>}
 */
export async function renameConversation(conversationId, title) {
  if (!config.apiBaseUrl) return { ok: false, error: 'unconfigured' };
  try {
    const response = await apiRequest(`/api/conversations/${encodeURIComponent(conversationId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title }),
    });
    if (response.ok) {
      const body = await response.json();
      return { ok: true, conversation: body?.conversation ?? null };
    }
    return errorResult(response);
  } catch (error) {
    return { ok: false, error: networkError(error) };
  }
}

/**
 * Delete a conversation and its messages (DELETE /api/conversations/:id).
 * @returns {Promise<{ok: boolean, error?: string}>}
 */
export async function deleteConversation(conversationId) {
  if (!config.apiBaseUrl) return { ok: false, error: 'unconfigured' };
  try {
    const response = await apiRequest(`/api/conversations/${encodeURIComponent(conversationId)}`, {
      method: 'DELETE',
    });
    if (response.ok) {
      return { ok: true, ...(await readOptionalJson(response)) };
    }
    return errorResult(response);
  } catch (error) {
    return { ok: false, error: networkError(error) };
  }
}

/**
 * Load messages for one conversation (GET /api/conversations/:id/messages).
 * @param {string} conversationId
 * @param {number} [limit] - Optional 1..100 message limit.
 * @returns {Promise<{ok: boolean, messages?: object[], error?: string}>}
 */
export async function listConversationMessages(conversationId, limit) {
  if (!config.apiBaseUrl) return { ok: false, error: 'unconfigured' };
  try {
    const query = Number.isInteger(limit) && limit > 0 ? `?limit=${limit}` : '';
    const response = await apiRequest(
      `/api/conversations/${encodeURIComponent(conversationId)}/messages${query}`,
      { method: 'GET' },
    );
    if (response.ok) {
      const body = await response.json();
      return { ok: true, messages: Array.isArray(body?.messages) ? body.messages : [] };
    }
    return errorResult(response);
  } catch (error) {
    return { ok: false, error: networkError(error) };
  }
}

// ---- Memory ----

/**
 * List the signed-in user's memories (GET /api/memories).
 * @param {object} [filter] - Optional status/type/tag/key/q/limit/cursor filters.
 * @returns {Promise<{ok: boolean, items?: object[], nextCursor?: string | null, error?: string}>}
 */
export async function listMemories(filter = {}) {
  if (!config.apiBaseUrl) return { ok: false, error: 'unconfigured' };
  try {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(filter || {})) {
      if (value !== undefined && value !== null && value !== '') params.set(key, String(value));
    }
    const query = params.toString();
    const response = await apiRequest(`/api/memories${query ? `?${query}` : ''}`, { method: 'GET' });
    if (response.ok) {
      const body = await response.json();
      return {
        ok: true,
        items: Array.isArray(body?.items) ? body.items : [],
        nextCursor: body?.nextCursor ?? null,
      };
    }
    return errorResult(response);
  } catch (error) {
    return { ok: false, error: networkError(error) };
  }
}

/**
 * Create a memory (POST /api/memories). Confirmed saves send X-Confirm.
 * @param {object} input - Memory create payload.
 * @param {{confirmed?: boolean}} [options]
 * @returns {Promise<{ok: boolean, error?: string, message?: string}>}
 */
export async function createMemory(input, { confirmed = false } = {}) {
  if (!config.apiBaseUrl) return { ok: false, error: 'unconfigured' };
  try {
    const response = await apiRequest('/api/memories', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(confirmed ? { 'X-Confirm': 'true' } : {}),
      },
      body: JSON.stringify(input ?? {}),
    });
    if (response.ok) {
      const body = await response.json();
      return { ok: true, ...body };
    }
    return errorResult(response);
  } catch (error) {
    return { ok: false, error: networkError(error) };
  }
}

/**
 * Update a memory (PATCH /api/memories/:id). Uses optimistic concurrency when
 * `expectUpdatedAt` is provided and X-Confirm for sensitive edits.
 * @param {string} memoryId
 * @param {object} patch
 * @param {{confirmed?: boolean, expectUpdatedAt?: string}} [options]
 * @returns {Promise<{ok: boolean, error?: string, message?: string}>}
 */
export async function updateMemory(memoryId, patch, { confirmed = false, expectUpdatedAt } = {}) {
  if (!config.apiBaseUrl) return { ok: false, error: 'unconfigured' };
  try {
    const response = await apiRequest(`/api/memories/${encodeURIComponent(memoryId)}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        ...(confirmed ? { 'X-Confirm': 'true' } : {}),
        ...(expectUpdatedAt ? { 'If-Match': expectUpdatedAt } : {}),
      },
      body: JSON.stringify(patch ?? {}),
    });
    if (response.ok) {
      const body = await response.json();
      return { ok: true, ...body };
    }
    return errorResult(response);
  } catch (error) {
    return { ok: false, error: networkError(error) };
  }
}

/**
 * Permanently delete a memory (DELETE /api/memories/:id/purge).
 * The caller must have shown an explicit confirmation first.
 * @returns {Promise<{ok: boolean, error?: string, message?: string}>}
 */
export async function deleteMemory(memoryId) {
  if (!config.apiBaseUrl) return { ok: false, error: 'unconfigured' };
  try {
    const response = await apiRequest(`/api/memories/${encodeURIComponent(memoryId)}/purge`, {
      method: 'DELETE',
      headers: { 'X-Confirm': 'true' },
    });
    if (response.ok) {
      return { ok: true, ...(await readOptionalJson(response)) };
    }
    return errorResult(response);
  } catch (error) {
    return { ok: false, error: networkError(error) };
  }
}

// ---- Planner (R4) ----

function plannerQuery(params = {}) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params || {})) {
    if (value !== undefined && value !== null && value !== '') query.set(key, String(value));
  }
  const text = query.toString();
  return text ? `?${text}` : '';
}

async function plannerRequest(path, { method = 'GET', body } = {}) {
  if (!config.apiBaseUrl) return { ok: false, error: 'unconfigured' };
  try {
    const response = await apiRequest(path, {
      method,
      ...(body === undefined ? {} : {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
    });
    if (response.ok) {
      return { ok: true, ...((await readOptionalJson(response)) ?? {}) };
    }
    return errorResult(response);
  } catch (error) {
    return { ok: false, error: networkError(error) };
  }
}

/** My Day dashboard: at most 3 priorities, hidden count and overload. */
export async function getToday({ date, availableMinutes } = {}) {
  return plannerRequest(`/api/tasks/today${plannerQuery({ date, availableMinutes })}`);
}

/** List the user's tasks, optionally filtered by date, range, goal or inbox. */
export async function listTasks(filter = {}) {
  return plannerRequest(`/api/tasks${plannerQuery(filter)}`);
}

export async function createTask(input) {
  return plannerRequest('/api/tasks', { method: 'POST', body: input ?? {} });
}

/** Quick capture: one line, unsorted, waits in the inbox. */
export async function captureTask(title) {
  return plannerRequest('/api/tasks/capture', { method: 'POST', body: { title } });
}

export async function updateTask(taskId, patch) {
  return plannerRequest(`/api/tasks/${encodeURIComponent(taskId)}`, { method: 'PATCH', body: patch ?? {} });
}

export async function deleteTask(taskId) {
  return plannerRequest(`/api/tasks/${encodeURIComponent(taskId)}`, { method: 'DELETE' });
}

// ---- Goals ----

export async function listGoals(filter = {}) {
  return plannerRequest(`/api/goals${plannerQuery(filter)}`);
}

export async function createGoal(input) {
  return plannerRequest('/api/goals', { method: 'POST', body: input ?? {} });
}

export async function updateGoal(goalId, patch) {
  return plannerRequest(`/api/goals/${encodeURIComponent(goalId)}`, { method: 'PATCH', body: patch ?? {} });
}

export async function deleteGoal(goalId) {
  return plannerRequest(`/api/goals/${encodeURIComponent(goalId)}`, { method: 'DELETE' });
}

/** Progress is computed by the Worker; the client only displays it. */
export async function getGoalProgress(goalId) {
  return plannerRequest(`/api/goals/${encodeURIComponent(goalId)}/progress`);
}

// ---- Events ----

export async function listEvents({ month, from, to } = {}) {
  return plannerRequest(`/api/events${plannerQuery({ month, from, to })}`);
}

export async function createEvent(input) {
  return plannerRequest('/api/events', { method: 'POST', body: input ?? {} });
}

export async function updateEvent(eventId, patch) {
  return plannerRequest(`/api/events/${encodeURIComponent(eventId)}`, { method: 'PATCH', body: patch ?? {} });
}

export async function deleteEvent(eventId) {
  return plannerRequest(`/api/events/${encodeURIComponent(eventId)}`, { method: 'DELETE' });
}

// ---- Habits ----

export async function listHabits({ today, from, to } = {}) {
  return plannerRequest(`/api/habits${plannerQuery({ today, from, to })}`);
}

export async function createHabit(input) {
  return plannerRequest('/api/habits', { method: 'POST', body: input ?? {} });
}

export async function checkInHabit(habitId, date) {
  return plannerRequest(`/api/habits/${encodeURIComponent(habitId)}/checkin`, {
    method: 'POST', body: date ? { date } : {},
  });
}

// ---- Proposals ----

/** Ask for a proposal only; nothing is stored until the user confirms it. */
export async function proposePlan(text, { date, availableMinutes } = {}) {
  return plannerRequest('/api/planner/propose', {
    method: 'POST',
    body: { text, ...(date ? { date } : {}), ...(availableMinutes ? { availableMinutes } : {}) },
  });
}

// ---- Notifications (R5) ----

export async function getNotificationSettings() {
  return plannerRequest('/api/notifications/settings');
}

export async function updateNotificationSettings(patch) {
  return plannerRequest('/api/notifications/settings', { method: 'PATCH', body: patch ?? {} });
}

export async function getVapidKey() {
  return plannerRequest('/api/notifications/vapid-key');
}

export async function listPushSubscriptions() {
  return plannerRequest('/api/notifications/subscriptions');
}

export async function subscribePush(input) {
  return plannerRequest('/api/notifications/subscriptions', { method: 'POST', body: input ?? {} });
}

export async function deletePushSubscription(subscriptionId) {
  return plannerRequest(`/api/notifications/subscriptions/${encodeURIComponent(subscriptionId)}`, { method: 'DELETE' });
}

export async function listNotificationLog({ date, limit } = {}) {
  return plannerRequest(`/api/notifications/log${plannerQuery({ date, limit })}`);
}

export async function listNotificationProposals({ status, limit } = {}) {
  return plannerRequest(`/api/notifications/proposals${plannerQuery({ status, limit })}`);
}

// ---- Google Drive (R7) ----

/** Connection status for the signed-in user. Never returns tokens. */
export async function getDriveStatus() {
  return plannerRequest('/api/drive/status');
}

/** Get the Google consent URL that starts the Drive connection. */
export async function getDriveConnectUrl() {
  return plannerRequest('/api/drive/connect');
}

/** Disconnect Google Drive: revoke at Google and delete the local token. */
export async function disconnectDrive() {
  return plannerRequest('/api/drive/disconnect', { method: 'POST' });
}

async function driveWrite(path, { method, body, confirmed = false } = {}) {
  if (!config.apiBaseUrl) return { ok: false, error: 'unconfigured' };
  try {
    const response = await apiRequest(path, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(confirmed ? { 'X-Confirm': 'true' } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (response.ok) {
      return { ok: true, ...((await readOptionalJson(response)) ?? {}) };
    }
    return errorResult(response);
  } catch (error) {
    return { ok: false, error: networkError(error) };
  }
}

/** Create a file in the user's Google Drive. Confirmed from chat sends X-Confirm. */
export async function createDriveFile(input, { confirmed = false } = {}) {
  return driveWrite('/api/drive/files', { method: 'POST', body: input ?? {}, confirmed });
}

/** Find files in Google Drive, optionally by name. */
export async function findDriveFiles(query = '', limit) {
  return plannerRequest(`/api/drive/files${plannerQuery({ q: query, limit })}`);
}

/** Read a text file or Google Doc from Google Drive. */
export async function readDriveFileContent(fileId) {
  return plannerRequest(`/api/drive/files/${encodeURIComponent(fileId)}/content`);
}

/** Replace a Drive file's content after confirmation. */
export async function updateDriveFileContent(fileId, content) {
  return driveWrite(`/api/drive/files/${encodeURIComponent(fileId)}/content`, {
    method: 'PUT', body: { content }, confirmed: true,
  });
}

/** Rename a Drive file after confirmation. */
export async function renameDriveFile(fileId, name) {
  return driveWrite(`/api/drive/files/${encodeURIComponent(fileId)}`, {
    method: 'PATCH', body: { name }, confirmed: true,
  });
}

/** Move a Drive file to Trash after confirmation (never permanent delete). */
export async function trashDriveFile(fileId) {
  return driveWrite(`/api/drive/files/${encodeURIComponent(fileId)}`, {
    method: 'DELETE', confirmed: true,
  });
}

// ---- Target (R8) ----

/** Target connection status (never contacts Target). */
export async function getTargetStatus() {
  return plannerRequest('/api/target/status');
}

/** Read-only Target profile (journal data is redacted by the Worker). */
export async function getTargetProfile() {
  return plannerRequest('/api/target/profile');
}

/** Read-only preview of one Target todo change; never writes. */
export async function proposeTargetTodo(input) {
  return plannerRequest('/api/target/todos/propose', { method: 'POST', body: input ?? {} });
}

/** Apply a confirmed Target todo change (X-Confirm: true). */
export async function applyTargetTodo(input) {
  if (!config.apiBaseUrl) return { ok: false, error: 'unconfigured' };
  try {
    const response = await apiRequest('/api/target/todos', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Confirm': 'true' },
      body: JSON.stringify(input ?? {}),
    });
    if (response.ok) {
      return { ok: true, ...((await readOptionalJson(response)) ?? {}) };
    }
    return errorResult(response);
  } catch (error) {
    return { ok: false, error: networkError(error) };
  }
}

// ---- Voice (R9) ----

/** Voice provider availability and limits for the signed-in user. */
export async function getVoiceStatus() {
  return plannerRequest('/api/voice/status');
}

/** Get the server-built briefing or review text for tap-to-listen playback. */
export async function getVoiceBriefing(kind = 'briefing') {
  return plannerRequest(`/api/voice/briefing${plannerQuery({ kind })}`);
}

function voiceFileName(blob) {
  const type = String(blob?.type || '').split(';')[0].trim().toLowerCase();
  const map = {
    'audio/webm': 'voice.webm',
    'audio/ogg': 'voice.ogg',
    'audio/mp4': 'voice.m4a',
    'audio/x-m4a': 'voice.m4a',
    'audio/mpeg': 'voice.mp3',
    'audio/mp3': 'voice.mp3',
    'audio/wav': 'voice.wav',
    'audio/x-wav': 'voice.wav',
  };
  return map[type] || 'voice.webm';
}

/**
 * Synthesize speech through the Worker TTS interface.
 * On any failure the result carries `fallback: 'browser'` so the UI can use
 * speechSynthesis when quota is exhausted or providers are unavailable.
 * @returns {Promise<{ok: boolean, audio?: Blob, mimeType?: string, provider?: string | null, cached?: boolean, error?: string, message?: string, fallback?: string}>}
 */
export async function synthesizeSpeech(text, { kind } = {}) {
  if (!config.apiBaseUrl) return { ok: false, error: 'unconfigured', fallback: 'browser' };
  try {
    const payload = typeof text === 'string' ? { text } : { text: '' };
    if (kind) payload.kind = kind;
    const response = await apiRequest('/api/voice/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'audio/mpeg, audio/wav, audio/ogg' },
      body: JSON.stringify(payload),
    });
    if (response.ok) {
      const blob = await response.blob();
      if (!blob || blob.size === 0) {
        return { ok: false, error: 'tts_unavailable', fallback: 'browser' };
      }
      return {
        ok: true,
        audio: blob,
        mimeType: response.headers?.get?.('Content-Type') || blob.type || 'audio/mpeg',
        provider: response.headers?.get?.('X-Voice-Provider') || null,
        cached: response.headers?.get?.('X-Voice-Cached') === 'true',
      };
    }
    const result = await errorResult(response);
    return { ...result, fallback: 'browser' };
  } catch (error) {
    return { ok: false, error: networkError(error), fallback: 'browser' };
  }
}

/**
 * Upload one audio recording for Groq Whisper transcription through the Worker.
 * The browser sets the multipart Content-Type with its boundary automatically.
 * @returns {Promise<{ok: boolean, text?: string, provider?: string, error?: string, message?: string}>}
 */
export async function transcribeAudio(audio, { filename, language } = {}) {
  if (!config.apiBaseUrl) return { ok: false, error: 'unconfigured' };
  if (!(audio instanceof Blob) && !ArrayBuffer.isView(audio)) {
    return { ok: false, error: 'invalid_input' };
  }
  try {
    const blob = audio instanceof Blob ? audio : new Blob([audio], { type: 'audio/webm' });
    if (blob.size === 0) return { ok: false, error: 'invalid_input' };
    const form = new FormData();
    const name = typeof filename === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(filename)
      ? filename
      : voiceFileName(blob);
    form.append('audio', blob, name);
    if (language) form.append('language', language);
    const response = await apiRequest('/api/voice/transcribe', {
      method: 'POST',
      body: form,
    });
    if (response.ok) {
      const body = await readOptionalJson(response);
      if (typeof body?.text !== 'string' || !body.text.trim()) {
        return { ok: false, error: 'no_speech' };
      }
      return {
        ok: true,
        text: body.text,
        provider: typeof body.provider === 'string' ? body.provider : 'groq',
      };
    }
    return errorResult(response);
  } catch (error) {
    return { ok: false, error: networkError(error) };
  }
}
