// Target (Tracker) connector authentication (R8a, read-only).
//
// Uses only the standard Web Crypto API and fetch: no npm dependency.
// Target is a separate Firebase project (project id in TARGET_PROJECT_ID).
// The connector authenticates with one service-account JSON key stored as a
// Worker secret (TARGET_SERVICE_ACCOUNT_JSON), signs a short-lived RS256 JWT
// assertion and exchanges it for an OAuth access token scoped to the Firestore
// datastore API. The key and the access token are never logged or returned to
// the client, and error messages carry no provider body.

const encoder = new TextEncoder();

export const TARGET_SCOPE = 'https://www.googleapis.com/auth/datastore';
export const TARGET_TOKEN_URL = 'https://oauth2.googleapis.com/token';

const PROJECT_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const UID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const PEM_BEGIN = ['-----BEGIN', 'PRIVATE', 'KEY-----'].join(' ');
const PEM_END = ['-----END', 'PRIVATE', 'KEY-----'].join(' ');
const MAX_SA_JSON = 16_384;
const MAX_PEM = 8_192;
const MAX_KEY_BYTES = 4_096;
const MAX_TOKEN = 4_096;
const ASSERTION_TTL_SECONDS = 3600;
const DEFAULT_TIMEOUT_MS = 8_000;

export class TargetError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'TargetError';
    this.code = code;
  }
}

const notConfigured = () => new TargetError('not_configured', 'Target is not configured on this server.');
const unavailable = () => new TargetError('unavailable', 'Target is unavailable right now.');
const authFailed = () => new TargetError('auth_failed', 'Target authentication failed.');

function requireEmail(value) {
  if (typeof value !== 'string') return null;
  const email = value.trim();
  if (email.length === 0 || email.length > 320 || CONTROL_RE.test(email) || !EMAIL_RE.test(email)) return null;
  return email;
}

function requirePrivateKey(value) {
  if (typeof value !== 'string' || value.length > MAX_PEM) return null;
  if (!value.startsWith(`${PEM_BEGIN}\n`) && !value.startsWith(`${PEM_BEGIN}\r\n`)) return null;
  const trimmed = value.trimEnd();
  if (!trimmed.endsWith(PEM_END)) return null;
  const body = trimmed.slice(trimmed.indexOf('\n') + 1, trimmed.length - PEM_END.length).replace(/\s+/g, '');
  if (body.length === 0 || !BASE64_RE.test(body)) return null;
  return value;
}

function pkcs8Bytes(pem) {
  const body = pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  if (body.length === 0 || !BASE64_RE.test(body)) throw notConfigured();
  let binary;
  try {
    binary = atob(body);
  } catch {
    throw notConfigured();
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  if (bytes.length === 0 || bytes.length > MAX_KEY_BYTES) throw notConfigured();
  return bytes;
}

/**
 * Read and validate the Target environment values. Missing or malformed values
 * fail closed with a safe not_configured error; no secret text is included.
 */
export function targetConfig(env) {
  const projectId = typeof env?.TARGET_PROJECT_ID === 'string' ? env.TARGET_PROJECT_ID.trim() : '';
  const targetUid = typeof env?.TARGET_UID === 'string' ? env.TARGET_UID.trim() : '';
  const raw = typeof env?.TARGET_SERVICE_ACCOUNT_JSON === 'string' ? env.TARGET_SERVICE_ACCOUNT_JSON.trim() : '';
  if (!PROJECT_RE.test(projectId) || !UID_RE.test(targetUid) || raw.length === 0 || raw.length > MAX_SA_JSON) {
    throw notConfigured();
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw notConfigured();
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw notConfigured();

  const clientEmail = requireEmail(parsed.client_email);
  const privateKey = requirePrivateKey(parsed.private_key);
  if (!clientEmail || !privateKey) throw notConfigured();

  let tokenUrl = TARGET_TOKEN_URL;
  if (parsed.token_uri !== undefined) {
    if (parsed.token_uri !== TARGET_TOKEN_URL) throw notConfigured();
    tokenUrl = parsed.token_uri;
  }
  // Parse the PEM now so a broken key is reported as not configured.
  pkcs8Bytes(privateKey);

  return { projectId, targetUid, clientEmail, privateKey, tokenUrl };
}

/**
 * Build a signed RS256 service-account assertion JWT for the datastore scope.
 * @returns {Promise<string>}
 */
export async function createServiceAccountAssertion({
  clientEmail, privateKey, tokenUrl = TARGET_TOKEN_URL, now = Date.now(),
} = {}) {
  const email = requireEmail(clientEmail);
  const pem = requirePrivateKey(privateKey);
  if (!email || !pem || tokenUrl !== TARGET_TOKEN_URL) throw notConfigured();
  if (!Number.isFinite(now)) throw notConfigured();

  const iat = Math.floor(now / 1000);
  const header = { alg: 'RS256', typ: 'JWT' };
  const payload = {
    iss: email,
    scope: TARGET_SCOPE,
    aud: tokenUrl,
    iat,
    exp: iat + ASSERTION_TTL_SECONDS,
  };
  const toB64Url = (bytes) => {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  };
  const input = `${toB64Url(encoder.encode(JSON.stringify(header)))}.${toB64Url(encoder.encode(JSON.stringify(payload)))}`;

  let key;
  try {
    key = await crypto.subtle.importKey(
      'pkcs8', pkcs8Bytes(pem), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign'],
    );
  } catch {
    throw notConfigured();
  }
  let signature;
  try {
    signature = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, encoder.encode(input)));
  } catch {
    throw notConfigured();
  }
  return `${input}.${toB64Url(signature)}`;
}

function limitTimeout(timeoutMs, fallback = DEFAULT_TIMEOUT_MS) {
  return Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(Math.floor(timeoutMs), 15_000) : fallback;
}

/**
 * Exchange the service-account assertion for a short-lived access token.
 * @returns {Promise<{accessToken: string, expiresIn: number}>}
 */
export async function fetchTargetAccessToken({
  clientEmail, privateKey, fetchImpl = fetch, now = Date.now(), timeoutMs,
} = {}) {
  const assertion = await createServiceAccountAssertion({ clientEmail, privateKey, now });
  if (typeof fetchImpl !== 'function') throw unavailable();

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), limitTimeout(timeoutMs));
  let response;
  try {
    response = await fetchImpl(TARGET_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }).toString(),
      signal: controller.signal,
    });
  } catch {
    throw unavailable();
  } finally {
    clearTimeout(timer);
  }
  if (!response) throw unavailable();
  if (!response.ok) {
    if (response.status === 400 || response.status === 401 || response.status === 403) throw authFailed();
    throw unavailable();
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    throw unavailable();
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)
    || typeof payload.access_token !== 'string' || payload.access_token.length === 0
    || payload.access_token.length > MAX_TOKEN
    || typeof payload.expires_in !== 'number' || !Number.isFinite(payload.expires_in)
    || payload.expires_in <= 0) {
    throw unavailable();
  }
  return { accessToken: payload.access_token, expiresIn: payload.expires_in };
}

/** Read config from env and return a fresh Target access token. */
export async function getTargetAccessToken(env, options = {}) {
  const cfg = targetConfig(env);
  return fetchTargetAccessToken({
    clientEmail: cfg.clientEmail,
    privateKey: cfg.privateKey,
    fetchImpl: options.fetchImpl,
    now: options.now,
    timeoutMs: options.timeoutMs,
  });
}
