// Firebase ID token verification for the Worker. No dependencies: Web Crypto only.
//
// A token is accepted only if ALL of these hold:
//   - three base64url segments, bounded length
//   - header alg is exactly RS256 and has a string kid (so "none"/HS256 are rejected)
//   - the signature verifies against Google's published key for that kid
//   - iss == https://securetoken.google.com/<projectId> and aud == <projectId>
//   - exp is in the future, iat/auth_time are not in the future (small clock skew), exp > iat
//   - sub is a non-empty string (<= 128 chars)
// Claims are read only AFTER the signature has been verified. The caller never
// supplies a uid or an email: both come from the verified token.

const JWKS_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';

const MAX_TOKEN_LENGTH = 4096;
const CLOCK_SKEW_SECONDS = 60;

// Key cache policy (Google rotates signing keys; each response says how long it is valid).
const DEFAULT_TTL_MS = 3_600_000;
const MIN_TTL_MS = 60_000;
const MAX_TTL_MS = 86_400_000;
const MIN_REFETCH_MS = 60_000;      // unknown kid: refetch at most once a minute (anti-flood)
const RETRY_AFTER_FAILURE_MS = 5_000; // cache expired and last fetch failed: retry at most every 5 s
const MAX_STALE_MS = 86_400_000;    // keep using old keys for up to 24 h if Google is unreachable

/** The token itself is invalid. Callers answer 401 and never reveal `reason`. */
export class TokenError extends Error {
  constructor(reason) {
    super(reason);
    this.name = 'TokenError';
    this.reason = reason;
  }
}

/** We could not decide (no signing keys, or the Worker is misconfigured). Callers answer 503. */
export class VerifierUnavailableError extends Error {
  constructor(reason) {
    super(reason);
    this.name = 'VerifierUnavailableError';
    this.reason = reason;
  }
}

const state = {
  keys: new Map(),     // kid -> CryptoKey
  fetchedAtMs: 0,      // last successful fetch
  expiresAtMs: 0,
  lastAttemptMs: 0,    // last fetch attempt (success or failure)
  inflight: null,
};

/** Test hook: forget all cached keys. */
export function resetKeyCache() {
  state.keys = new Map();
  state.fetchedAtMs = 0;
  state.expiresAtMs = 0;
  state.lastAttemptMs = 0;
  state.inflight = null;
}

function ttlFromHeaders(headers) {
  const match = /max-age=(\d+)/i.exec(headers.get('Cache-Control') ?? '');
  const ms = match ? Number(match[1]) * 1000 : DEFAULT_TTL_MS;
  return Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, ms));
}

function refreshKeys() {
  if (state.inflight) return state.inflight; // concurrent requests share one fetch
  state.lastAttemptMs = Date.now();
  state.inflight = (async () => {
    try {
      const response = await fetch(JWKS_URL, { headers: { Accept: 'application/json' } });
      if (!response.ok) throw new Error(`JWKS HTTP ${response.status}`);
      const body = await response.json();
      if (!Array.isArray(body?.keys)) throw new Error('JWKS malformed');

      const next = new Map();
      for (const jwk of body.keys) {
        if (jwk?.kty !== 'RSA' || typeof jwk.kid !== 'string' || !jwk.n || !jwk.e) continue;
        if (jwk.alg && jwk.alg !== 'RS256') continue;
        const key = await crypto.subtle.importKey(
          'jwk',
          { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256' },
          { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
          false,
          ['verify'],
        );
        next.set(jwk.kid, key);
      }
      if (next.size === 0) throw new Error('JWKS contained no usable keys');

      const now = Date.now();
      state.keys = next;
      state.fetchedAtMs = now;
      state.expiresAtMs = now + ttlFromHeaders(response.headers);
    } finally {
      state.inflight = null;
    }
  })();
  return state.inflight;
}

async function getVerificationKey(kid, now) {
  const fresh = state.expiresAtMs > now;
  if (fresh && state.keys.has(kid)) return state.keys.get(kid);

  // Refetch when the cache is expired, or when a fresh cache lacks this kid (key rotation).
  const sinceAttempt = now - state.lastAttemptMs;
  const mayFetch = fresh ? sinceAttempt >= MIN_REFETCH_MS : sinceAttempt >= RETRY_AFTER_FAILURE_MS;

  // A fetch already in flight is always awaited (never answer 503 just because another
  // request started the download a moment ago).
  if (state.inflight || mayFetch) {
    try {
      await refreshKeys();
    } catch (error) {
      console.error('Signing-key refresh failed:', error?.message);
    }
  }

  const usable =
    state.expiresAtMs > now || (state.keys.size > 0 && now - state.fetchedAtMs < MAX_STALE_MS);
  if (!usable) throw new VerifierUnavailableError('no_signing_keys');

  const key = state.keys.get(kid);
  if (!key) throw new TokenError('unknown_kid');
  return key;
}

function base64urlToBytes(segment) {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) throw new TokenError('malformed');
  const padded = segment.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(segment.length / 4) * 4, '=');
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function parseJsonSegment(segment) {
  try {
    const value = JSON.parse(new TextDecoder().decode(base64urlToBytes(segment)));
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new TokenError('malformed');
    }
    return value;
  } catch (error) {
    throw error instanceof TokenError ? error : new TokenError('malformed');
  }
}

const isNumber = (value) => typeof value === 'number' && Number.isFinite(value);

/**
 * Verify a Firebase ID token.
 * @returns {Promise<{uid: string, email: string|null, emailVerified: boolean, authTime: number}>}
 * @throws {TokenError} token invalid; {VerifierUnavailableError} cannot verify right now.
 */
export async function verifyIdToken(token, { projectId } = {}) {
  if (!projectId || typeof projectId !== 'string') {
    throw new VerifierUnavailableError('missing_project_id');
  }
  if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
    throw new TokenError('malformed');
  }
  const parts = token.split('.');
  if (parts.length !== 3) throw new TokenError('malformed');

  const header = parseJsonSegment(parts[0]);
  parseJsonSegment(parts[1]); // structural check only; claims are read after the signature check
  if (header.alg !== 'RS256') throw new TokenError('bad_alg');
  if (typeof header.kid !== 'string' || header.kid.length === 0) throw new TokenError('bad_kid');

  const now = Date.now();
  const key = await getVerificationKey(header.kid, now);

  const signature = base64urlToBytes(parts[2]);
  const signedData = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  const valid = await crypto.subtle.verify({ name: 'RSASSA-PKCS1-v1_5' }, key, signature, signedData);
  if (!valid) throw new TokenError('bad_signature');

  // The signature is good: now the claims can be trusted to be what Google signed.
  const claims = parseJsonSegment(parts[1]);
  const nowSeconds = Math.floor(now / 1000);

  if (claims.iss !== `https://securetoken.google.com/${projectId}`) throw new TokenError('bad_iss');
  if (claims.aud !== projectId) throw new TokenError('bad_aud');
  if (typeof claims.sub !== 'string' || claims.sub.length === 0 || claims.sub.length > 128) {
    throw new TokenError('bad_sub');
  }
  if (!isNumber(claims.exp) || claims.exp <= nowSeconds) throw new TokenError('expired');
  if (!isNumber(claims.iat) || claims.iat > nowSeconds + CLOCK_SKEW_SECONDS) {
    throw new TokenError('bad_iat');
  }
  if (!isNumber(claims.auth_time) || claims.auth_time > nowSeconds + CLOCK_SKEW_SECONDS) {
    throw new TokenError('bad_auth_time');
  }
  if (claims.exp <= claims.iat) throw new TokenError('bad_lifetime');

  return {
    uid: claims.sub,
    email: typeof claims.email === 'string' ? claims.email : null,
    emailVerified: claims.email_verified === true, // strict: the string "true" does not count
    authTime: claims.auth_time, // seconds since the user last signed in (already validated above)
  };
}
