// Google OAuth helpers for the Drive integration (R7).
//
// Web Crypto and fetch only: no npm dependency. The scope is pinned to
// drive.file (files VORTEX creates or the user picks), so VORTEX never gets
// access to the whole Drive. OAuth state is an HMAC-signed, short-lived value
// that binds the callback to one verified user id and one allow-listed origin.
//
// Errors carry a stable code and a safe message: Google's error body, the
// client secret and any token are never copied into a message or a log.

import { DRIVE_SCOPE, deriveStateKey, toBase64Url, fromBase64Url } from './crypto.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const STATE_TTL_MS = 10 * 60 * 1000;
const STATE_MAX_TTL_MS = 15 * 60 * 1000;
const STATE_MIN_TTL_MS = 60 * 1000;
const MAX_STATE_LENGTH = 4096;
const MAX_TOKEN_LENGTH = 4096;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

export const DRIVE_OAUTH = Object.freeze({
  authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenUrl: 'https://oauth2.googleapis.com/token',
  revokeUrl: 'https://oauth2.googleapis.com/revoke',
  scope: DRIVE_SCOPE,
});

export class DriveOAuthError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'DriveOAuthError';
    this.code = code;
  }
}

function requireOrigin(origin) {
  if (typeof origin !== 'string' || origin.length === 0 || origin.length > 300) {
    throw new RangeError('A valid app origin is required.');
  }
  let parsed;
  try { parsed = new URL(origin); } catch { throw new RangeError('A valid app origin is required.'); }
  const local = parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
  if (parsed.protocol !== 'https:' && !local) throw new RangeError('A valid app origin is required.');
  if (parsed.origin !== origin) throw new RangeError('A valid app origin is required.');
  return origin;
}

function requireUserId(userId) {
  if (typeof userId !== 'string' || userId.trim().length === 0 || userId.length > 128) {
    throw new RangeError('A valid user id is required.');
  }
  return userId;
}

/** Read the required Drive env values. Missing values fail with not_configured. */
export function driveConfig(env) {
  const clientId = typeof env?.GOOGLE_CLIENT_ID === 'string' ? env.GOOGLE_CLIENT_ID.trim() : '';
  const clientSecret = typeof env?.GOOGLE_CLIENT_SECRET === 'string' ? env.GOOGLE_CLIENT_SECRET.trim() : '';
  const secret = typeof env?.DRIVE_TOKEN_KEY === 'string' ? env.DRIVE_TOKEN_KEY.trim() : '';
  if (!clientId || !clientSecret || !secret) {
    throw new DriveOAuthError('not_configured', 'Google Drive is not configured on this server.');
  }
  return { clientId, clientSecret, secret };
}

/** Redirect URI registered with Google: the Worker's own callback route. */
export function driveRedirectUri(requestUrl) {
  return `${new URL(requestUrl).origin}/api/drive/callback`;
}

/**
 * Create a signed, short-lived OAuth state value for one user and origin.
 * @param {{userId: string, origin: string, secret: string, now?: number, ttlMs?: number, nonce?: string}} params
 */
export async function createState({
  userId, origin, secret, now = Date.now(), ttlMs = STATE_TTL_MS, nonce = crypto.randomUUID(),
} = {}) {
  const uid = requireUserId(userId);
  const appOrigin = requireOrigin(origin);
  if (!Number.isFinite(ttlMs) || ttlMs < STATE_MIN_TTL_MS || ttlMs > STATE_MAX_TTL_MS) {
    throw new RangeError('The state lifetime is out of range.');
  }
  if (typeof nonce !== 'string' || nonce.length === 0 || nonce.length > 100) {
    throw new RangeError('A valid nonce is required.');
  }
  const payload = {
    v: 1,
    uid,
    origin: appOrigin,
    nonce,
    exp: Math.floor(now / 1000) + Math.floor(ttlMs / 1000),
  };
  const body = toBase64Url(encoder.encode(JSON.stringify(payload)));
  const key = await deriveStateKey(secret);
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(body)));
  return `${body}.${toBase64Url(signature)}`;
}

/**
 * Verify a signed state value. Throws DriveOAuthError('invalid_state') on any
 * mismatch, tampering or expiry.
 */
export async function verifyState(token, { secret, now = Date.now() } = {}) {
  const fail = () => new DriveOAuthError('invalid_state', 'The sign-in link is invalid or has expired.');
  try {
    if (typeof token !== 'string' || token.length === 0 || token.length > MAX_STATE_LENGTH) throw fail();
    const parts = token.split('.');
    if (parts.length !== 2) throw fail();
    const [body, encodedSignature] = parts;
    if (!BASE64URL_RE.test(body) || !BASE64URL_RE.test(encodedSignature)) throw fail();

    const key = await deriveStateKey(secret);
    const valid = await crypto.subtle.verify(
      'HMAC', key, fromBase64Url(encodedSignature), encoder.encode(body),
    );
    if (!valid) throw fail();

    let payload;
    try {
      payload = JSON.parse(decoder.decode(fromBase64Url(body)));
    } catch {
      throw fail();
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw fail();
    if (payload.v !== 1) throw fail();
    if (typeof payload.uid !== 'string' || payload.uid.trim().length === 0 || payload.uid.length > 128) throw fail();
    let appOrigin;
    try { appOrigin = requireOrigin(payload.origin); } catch { throw fail(); }
    if (typeof payload.nonce !== 'string' || payload.nonce.length === 0 || payload.nonce.length > 100) throw fail();
    if (!Number.isInteger(payload.exp)) throw fail();
    const nowSeconds = Math.floor(now / 1000);
    if (payload.exp <= nowSeconds) throw fail();
    if (payload.exp > nowSeconds + Math.floor(STATE_MAX_TTL_MS / 1000) + 60) throw fail();
    return { userId: payload.uid, origin: appOrigin, nonce: payload.nonce, expiresAt: payload.exp };
  } catch (error) {
    if (error instanceof DriveOAuthError) throw error;
    throw fail();
  }
}

/** Build the Google consent URL. The client secret is never part of it. */
export function buildAuthorizationUrl({ clientId, redirectUri, state } = {}) {
  for (const [name, value] of Object.entries({ clientId, redirectUri, state })) {
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new RangeError(`${name} is required.`);
    }
  }
  const url = new URL(DRIVE_OAUTH.authorizeUrl);
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', DRIVE_SCOPE);
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('prompt', 'consent');
  url.searchParams.set('include_granted_scopes', 'false');
  url.searchParams.set('state', state);
  return url.toString();
}

async function postForm(url, params, fetchImpl, timeoutMs) {
  if (typeof fetchImpl !== 'function') throw new Error('fetch unavailable');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: new URLSearchParams(params).toString(),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

function limitTimeout(timeoutMs, fallback = 8000) {
  return Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(Math.floor(timeoutMs), 15_000) : fallback;
}

/**
 * Exchange one authorization code for tokens. Only drive.file is accepted and
 * a refresh token is required (the app always requests offline access).
 * @returns {Promise<{refreshToken: string, scope: string}>}
 */
export async function exchangeCode({
  code, clientId, clientSecret, redirectUri, fetchImpl = fetch, timeoutMs,
} = {}) {
  const failed = () => new DriveOAuthError('oauth_failed', 'Google sign-in could not be completed.');
  for (const [name, value] of Object.entries({ code, clientId, clientSecret, redirectUri })) {
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new RangeError(`${name} is required.`);
    }
  }
  let response;
  try {
    response = await postForm(DRIVE_OAUTH.tokenUrl, {
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    }, fetchImpl, limitTimeout(timeoutMs));
  } catch {
    throw failed();
  }
  if (!response || !response.ok) throw failed();

  let payload;
  try { payload = await response.json(); } catch { throw failed(); }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw failed();

  const scopes = typeof payload.scope === 'string'
    ? payload.scope.split(/\s+/).filter(Boolean)
    : [];
  if (scopes.length !== 1 || scopes[0] !== DRIVE_SCOPE) {
    throw new DriveOAuthError('scope_not_allowed', 'Only the Google Drive drive.file scope is allowed.');
  }
  if (typeof payload.refresh_token !== 'string' || payload.refresh_token.length === 0
    || payload.refresh_token.length > MAX_TOKEN_LENGTH) {
    throw new DriveOAuthError('missing_refresh_token', 'Google did not return a refresh token. Please try again.');
  }
  return { refreshToken: payload.refresh_token, scope: DRIVE_SCOPE };
}

/**
 * Get a short-lived access token from a stored refresh token.
 * invalid_grant means the user must reconnect; all else is temporary.
 * @returns {Promise<{accessToken: string, expiresIn: number}>}
 */
export async function refreshAccessToken({
  refreshToken, clientId, clientSecret, fetchImpl = fetch, timeoutMs,
} = {}) {
  const unavailable = () => new DriveOAuthError('drive_unavailable', 'Google Drive is unavailable right now.');
  for (const [name, value] of Object.entries({ refreshToken, clientId, clientSecret })) {
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new RangeError(`${name} is required.`);
    }
  }
  let response;
  try {
    response = await postForm(DRIVE_OAUTH.tokenUrl, {
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }, fetchImpl, limitTimeout(timeoutMs));
  } catch {
    throw unavailable();
  }

  let payload = null;
  try { payload = await response.json(); } catch { payload = null; }
  if (!response.ok) {
    if (payload && payload.error === 'invalid_grant') {
      throw new DriveOAuthError('reconnect_required', 'Google Drive access has expired. Please reconnect Google Drive.');
    }
    throw unavailable();
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)
    || typeof payload.access_token !== 'string' || payload.access_token.length === 0
    || typeof payload.expires_in !== 'number' || !Number.isFinite(payload.expires_in)
    || payload.expires_in <= 0) {
    throw unavailable();
  }
  return { accessToken: payload.access_token, expiresIn: payload.expires_in };
}

/** Best-effort revocation at Google. Never throws and never logs the token. */
export async function revokeToken({ token, fetchImpl = fetch, timeoutMs = 5000 } = {}) {
  if (typeof token !== 'string' || token.length === 0) return false;
  try {
    const response = await postForm(DRIVE_OAUTH.revokeUrl, { token }, fetchImpl, limitTimeout(timeoutMs, 5000));
    return Boolean(response && response.ok);
  } catch {
    return false;
  }
}
