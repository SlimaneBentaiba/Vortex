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

/**
 * Send a chat message to the Agent Core (POST /api/chat).
 * @param {string} message - User message text.
 * @returns {Promise<{ok: boolean, requestId?: string, status?: string, response?: string, errors?: any[], error?: string}>}
 */
export async function sendChat(message) {
  if (!config.apiBaseUrl) {
    return { ok: false, error: 'unconfigured' };
  }
  try {
    const response = await apiRequest('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message }),
    });
    if (response.ok) {
      const body = await response.json();
      return { ok: true, ...body };
    }
    if (response.status === 401) return { ok: false, error: 'unauthorized' };
    if (response.status === 403) return { ok: false, error: 'forbidden' };
    if (response.status === 503) {
      let body = null;
      try {
        body = await response.json();
      } catch {
        body = null;
      }
      return {
        ok: false,
        error: typeof body?.error === 'string' ? body.error : 'unavailable',
        status: 'unavailable',
        ...(body?.requestId ? { requestId: body.requestId } : {}),
        ...(typeof body?.response === 'string' ? { response: body.response } : {}),
        ...(Array.isArray(body?.errors) ? { errors: body.errors } : {}),
      };
    }
    if (response.status === 400) return { ok: false, error: 'invalid_input' };
    return { ok: false, error: `HTTP ${response.status}` };
  } catch (error) {
    return { ok: false, error: error?.name === 'AbortError' ? 'timed_out' : 'unreachable' };
  }
}
