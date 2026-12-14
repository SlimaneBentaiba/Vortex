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
