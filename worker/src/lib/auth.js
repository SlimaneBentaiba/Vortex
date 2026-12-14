// Authentication and authorization for protected Worker routes.
//
// Use at the top of EVERY protected handler:
//   const auth = await requireAuth(request, env);
//   if (auth.response) return auth.response;
//   // auth.user = { uid, email } comes from the verified token, never from the request.
//
// Checks, in order: failed-attempt rate limit -> Bearer token present -> Firebase ID token
// valid -> email is on the ALLOWED_EMAILS allowlist -> email is verified.
// The allowlist is checked before the verified-email requirement so that strangers learn
// nothing about which addresses are allowed. If ALLOWED_EMAILS is missing or empty, EVERYONE
// is denied (fail closed).

import { json } from './http.js';
import { verifyIdToken, TokenError, VerifierUnavailableError } from './jwt.js';
import { retryAfterSeconds, recordFailure } from './rate-limit.js';

const BEARER = /^bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i;

function parseAllowedEmails(env) {
  return new Set(
    String(env?.ALLOWED_EMAILS ?? '')
      .split(',')
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean),
  );
}

const unauthorized = () =>
  json({ error: 'unauthorized', message: 'Authentication required.' }, 401, {
    'WWW-Authenticate': 'Bearer',
  });

const forbidden = () =>
  json({ error: 'forbidden', message: 'This account is not allowed to use VORTEX.' }, 403);

const emailNotVerified = () =>
  json({ error: 'email_not_verified', message: 'Verify your email address, then sign in again.' }, 403);

const unavailable = () =>
  json({ error: 'auth_unavailable', message: 'Authentication is temporarily unavailable.' }, 503);

/** @returns {Promise<{user: {uid: string, email: string, authTime: number}} | {response: Response}>} */
export async function requireAuth(request, env) {
  // Behind Cloudflare this header is set by the edge and cannot be spoofed by the client.
  const client = request.headers.get('CF-Connecting-IP') ?? 'unknown';

  const wait = retryAfterSeconds(client);
  if (wait > 0) {
    return {
      response: json(
        { error: 'rate_limited', message: 'Too many failed attempts. Try again later.' },
        429,
        { 'Retry-After': String(wait) },
      ),
    };
  }

  const header = request.headers.get('Authorization');
  if (!header) return { response: unauthorized() }; // nothing presented: not counted as an attack

  const match = BEARER.exec(header.trim());
  if (!match) {
    recordFailure(client);
    return { response: unauthorized() };
  }

  let identity;
  try {
    identity = await verifyIdToken(match[1], { projectId: env?.FIREBASE_PROJECT_ID });
  } catch (error) {
    if (error instanceof TokenError) {
      // Log the reason server-side only. Never log the token. Never return the reason.
      console.warn('Auth rejected:', error.reason);
      recordFailure(client);
      return { response: unauthorized() };
    }
    if (error instanceof VerifierUnavailableError) {
      console.error('Auth unavailable:', error.reason);
      return { response: unavailable() };
    }
    throw error; // unexpected: the global handler returns a generic 500
  }

  const email = identity.email?.toLowerCase() ?? null;
  if (!email || !parseAllowedEmails(env).has(email)) {
    recordFailure(client);
    return { response: forbidden() };
  }
  if (!identity.emailVerified) return { response: emailNotVerified() };

  // authTime is the VERIFIED token's auth_time claim (seconds). It drives the reauth gate.
  return { user: { uid: identity.uid, email, authTime: identity.authTime } };
}

/** Build a MemoryService actor from the identity that requireAuth already verified. */
export function getActor(request, env) {
  // getActor is synchronous: it only reads the identity that requireAuth stored on the request.
  // It never calls requireAuth (the route already awaited it) and never verifies a token twice.
  if (!request.__authIdentity) {
    // This must not happen: routes call requireAuth first. Fail closed instead of inventing auth.
    throw new Error('Actor not available: call requireAuth first');
  }
  const { uid, email, authTime } = request.__authIdentity;
  const requestId = crypto.randomUUID();
  return { userId: uid, kind: 'user', email, authTime, requestId };
}

// Internal: attach verified identity to request for getActor
export function __setActorIdentity(request, identity) {
  request.__authIdentity = {
    uid: identity.uid,
    email: identity.email?.toLowerCase() ?? null,
    authTime: identity.authTime,
  };
}
