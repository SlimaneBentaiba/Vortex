// Auth tests for GET /api/me and the shared auth layer. No network, no Wrangler:
// we generate our own RSA keys, sign tokens with them, and serve them as the "Google" key set.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import worker from '../../worker/src/index.js';
import { resetKeyCache } from '../../worker/src/lib/jwt.js';
import { resetRateLimits } from '../../worker/src/lib/rate-limit.js';

const PROJECT = 'test-project';
const OWNER = 'Owner@Example.com';
const ENV = {
  ALLOWED_ORIGINS: 'https://app.test',
  FIREBASE_PROJECT_ID: PROJECT,
  ALLOWED_EMAILS: 'owner@example.com',
};

const enc = new TextEncoder();
const b64url = (bytes) => Buffer.from(bytes).toString('base64url');
const b64urlJson = (value) => b64url(enc.encode(JSON.stringify(value)));

async function makeKey(kid) {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  return { kid, privateKey: pair.privateKey, jwk: { ...jwk, kid, alg: 'RS256', use: 'sig' } };
}

const KEY_A = await makeKey('kid-a');
const KEY_B = await makeKey('kid-b'); // an attacker's key, never published
const KEY_NEW = await makeKey('kid-new');

/** Build a signed token. `header`/`payload` override defaults; set a field to undefined to drop it. */
async function sign({ key = KEY_A, header = {}, payload = {} } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const h = { alg: 'RS256', typ: 'JWT', kid: key.kid, ...header };
  const p = {
    iss: `https://securetoken.google.com/${PROJECT}`,
    aud: PROJECT,
    sub: 'uid-owner',
    iat: now - 10,
    auth_time: now - 10,
    exp: now + 3500,
    email: OWNER,
    email_verified: true,
    ...payload,
  };
  const input = `${b64urlJson(h)}.${b64urlJson(p)}`;
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key.privateKey, enc.encode(input));
  return `${input}.${b64url(new Uint8Array(signature))}`;
}

const realFetch = globalThis.fetch;
const realNow = Date.now;
let jwksCalls;
let jwksKeys;
let jwksFail;

beforeEach(() => {
  resetKeyCache();
  resetRateLimits();
  jwksCalls = 0;
  jwksKeys = [KEY_A.jwk];
  jwksFail = false;
  globalThis.fetch = async (url) => {
    assert.match(String(url), /securetoken@system\.gserviceaccount\.com/, 'unexpected outbound fetch');
    jwksCalls += 1;
    if (jwksFail) return new Response('down', { status: 500 });
    return new Response(JSON.stringify({ keys: jwksKeys }), {
      status: 200,
      headers: { 'Cache-Control': 'public, max-age=21600' },
    });
  };
});

afterEach(() => {
  globalThis.fetch = realFetch;
  Date.now = realNow;
});

const advance = (ms) => { Date.now = () => realNow() + ms; };

const call = (token, { env = ENV, path = '/api/me', headers = {}, ip = '203.0.113.1', method = 'GET' } = {}) =>
  worker.fetch(
    new Request(`http://worker.test${path}`, {
      method,
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'CF-Connecting-IP': ip, ...headers },
    }),
    env,
    {},
  );

async function assertRejected(res, status, error) {
  assert.equal(res.status, status);
  const body = await res.json();
  assert.equal(body.error, error);
  // Safe errors: only a code and a generic message. No reasons, tokens or internals.
  assert.deepEqual(Object.keys(body).sort(), ['error', 'message']);
  assert.doesNotMatch(JSON.stringify(body), /signature|kid|expired|issuer|audience|jwk|token/i);
}

// ---- Success path ---------------------------------------------------------------------------

test('valid token from the allowlisted, verified owner returns only uid and email', async () => {
  const res = await call(await sign());
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await res.json(), { uid: 'uid-owner', email: 'owner@example.com' });
});

test('uid and email come from the token, never from the request', async () => {
  const res = await call(await sign(), {
    path: '/api/me?uid=evil&email=evil@example.com',
    headers: { 'X-User-Email': 'evil@example.com', 'X-Uid': 'evil', 'X-Forwarded-User': 'evil' },
  });
  assert.deepEqual(await res.json(), { uid: 'uid-owner', email: 'owner@example.com' });
});

test('/api/health stays public and /api/me answers CORS preflight without a token', async () => {
  assert.equal((await call(null, { path: '/api/health' })).status, 200);
  const pre = await call(null, {
    method: 'OPTIONS',
    headers: { Origin: 'https://app.test', 'Access-Control-Request-Method': 'GET' },
  });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), 'https://app.test');
  assert.match(pre.headers.get('access-control-allow-headers'), /Authorization/);
});

// ---- Missing / malformed credentials -------------------------------------------------------

test('no Authorization header -> 401', async () => {
  const res = await call(null);
  await assertRejected(res, 401, 'unauthorized');
  assert.equal(res.headers.get('www-authenticate'), 'Bearer');
});

test('wrong scheme, empty bearer, garbage and oversized tokens -> 401', async () => {
  const bad = ['Basic abc.def.ghi', 'Bearer', 'Bearer not-a-jwt', 'Bearer a.b.c', `Bearer a.${'b'.repeat(5000)}.c`];
  for (const [i, header] of bad.entries()) {
    const res = await call(null, { headers: { Authorization: header }, ip: `198.51.100.${i + 1}` });
    await assertRejected(res, 401, 'unauthorized');
  }
});

// ---- Token verification --------------------------------------------------------------------

test('signature made by a different key (same kid) -> 401', async () => {
  const forged = await sign({ key: KEY_B, header: { kid: 'kid-a' } });
  await assertRejected(await call(forged), 401, 'unauthorized');
});

test('payload tampered after signing -> 401', async () => {
  const [h, , s] = (await sign()).split('.');
  const evil = b64urlJson({
    iss: `https://securetoken.google.com/${PROJECT}`, aud: PROJECT, sub: 'someone-else',
    iat: Math.floor(Date.now() / 1000) - 10, auth_time: Math.floor(Date.now() / 1000) - 10,
    exp: Math.floor(Date.now() / 1000) + 3000, email: OWNER, email_verified: true,
  });
  await assertRejected(await call(`${h}.${evil}.${s}`), 401, 'unauthorized');
});

test('algorithm confusion: none, HS256, RS384 -> 401', async () => {
  const now = Math.floor(Date.now() / 1000);
  const payload = b64urlJson({ iss: `https://securetoken.google.com/${PROJECT}`, aud: PROJECT, sub: 'x', iat: now, auth_time: now, exp: now + 100, email: OWNER, email_verified: true });
  for (const [i, alg] of ['none', 'HS256', 'RS384'].entries()) {
    const token = `${b64urlJson({ alg, typ: 'JWT', kid: 'kid-a' })}.${payload}.AAAA`;
    await assertRejected(await call(token, { ip: `198.51.100.${10 + i}` }), 401, 'unauthorized');
  }
  await assertRejected(await call(await sign({ header: { alg: 'RS384' } }), { ip: '198.51.100.20' }), 401, 'unauthorized');
});

test('missing or empty kid, unknown kid -> 401', async () => {
  await assertRejected(await call(await sign({ header: { kid: undefined } }), { ip: '198.51.100.30' }), 401, 'unauthorized');
  await assertRejected(await call(await sign({ header: { kid: '' } }), { ip: '198.51.100.31' }), 401, 'unauthorized');
  await assertRejected(await call(await sign({ key: KEY_NEW }), { ip: '198.51.100.32' }), 401, 'unauthorized');
});

test('wrong issuer or audience -> 401', async () => {
  await assertRejected(await call(await sign({ payload: { iss: 'https://securetoken.google.com/other' } }), { ip: '198.51.100.40' }), 401, 'unauthorized');
  await assertRejected(await call(await sign({ payload: { iss: 'https://accounts.google.com' } }), { ip: '198.51.100.41' }), 401, 'unauthorized');
  await assertRejected(await call(await sign({ payload: { aud: 'other-project' } }), { ip: '198.51.100.42' }), 401, 'unauthorized');
});

test('time claims: expired, exp == now, future iat/auth_time, exp <= iat -> 401; small skew OK', async () => {
  const now = Math.floor(Date.now() / 1000);
  const bads = [
    { exp: now - 1, iat: now - 3700, auth_time: now - 3700 },
    { exp: now },
    { iat: now + 3600 },
    { auth_time: now + 3600 },
    { iat: now + 100, exp: now + 50 },
    { exp: undefined },
    { iat: undefined },
    { auth_time: undefined },
  ];
  for (const [i, payload] of bads.entries()) {
    await assertRejected(await call(await sign({ payload }), { ip: `198.51.100.${50 + i}` }), 401, 'unauthorized');
  }
  const ok = await call(await sign({ payload: { iat: now + 30, auth_time: now + 30 } }), { ip: '198.51.100.99' });
  assert.equal(ok.status, 200);
});

test('subject must be a non-empty string', async () => {
  for (const [i, sub] of [undefined, '', 123, 'x'.repeat(129)].entries()) {
    await assertRejected(await call(await sign({ payload: { sub } }), { ip: `198.51.100.${110 + i}` }), 401, 'unauthorized');
  }
});

// ---- Allowlist and verified email ----------------------------------------------------------

test('a valid, verified user who is NOT on the allowlist -> 403 forbidden', async () => {
  const res = await call(await sign({ payload: { sub: 'uid-x', email: 'stranger@example.com' } }));
  await assertRejected(res, 403, 'forbidden');
});

test('no ALLOWED_EMAILS configured -> everyone is denied (fail closed)', async () => {
  const token = await sign();
  await assertRejected(await call(token, { env: { ...ENV, ALLOWED_EMAILS: undefined }, ip: '198.51.100.120' }), 403, 'forbidden');
  await assertRejected(await call(token, { env: { ...ENV, ALLOWED_EMAILS: ' , ' }, ip: '198.51.100.121' }), 403, 'forbidden');
});

test('allowlist is case-insensitive, trims spaces and supports several entries', async () => {
  const env = { ...ENV, ALLOWED_EMAILS: '  first@example.com , OWNER@EXAMPLE.COM ' };
  assert.equal((await call(await sign(), { env })).status, 200);
});

test('token without an email claim -> 403 forbidden', async () => {
  await assertRejected(await call(await sign({ payload: { email: undefined } })), 403, 'forbidden');
});

test('allowlisted but unverified email -> 403 email_not_verified (missing, false, or string "true")', async () => {
  for (const [i, email_verified] of [false, undefined, 'true', 1].entries()) {
    const res = await call(await sign({ payload: { email_verified } }), { ip: `198.51.100.${130 + i}` });
    await assertRejected(res, 403, 'email_not_verified');
  }
});

test('strangers learn nothing: a non-allowlisted unverified email gets "forbidden", not "email_not_verified"', async () => {
  const res = await call(await sign({ payload: { email: 'stranger@example.com', email_verified: false } }));
  await assertRejected(res, 403, 'forbidden');
});

test('impersonation needs a verified inbox: owner email but unverified is blocked', async () => {
  // Anyone can register with someone else's address; they just cannot verify it.
  await assertRejected(await call(await sign({ payload: { sub: 'uid-attacker', email_verified: false } })), 403, 'email_not_verified');
});

// ---- Signing keys: caching, rotation, outages ----------------------------------------------

test('Google keys are cached: many requests, one key fetch', async () => {
  const token = await sign();
  for (let i = 0; i < 5; i += 1) assert.equal((await call(token)).status, 200);
  assert.equal(jwksCalls, 1);
});

test('concurrent first requests share a single key fetch', async () => {
  const token = await sign();
  const results = await Promise.all([1, 2, 3, 4].map(() => call(token)));
  assert.ok(results.every((r) => r.status === 200));
  assert.equal(jwksCalls, 1);
});

test('unknown kid does not trigger a refetch flood; after the cooldown a rotated key is picked up', async () => {
  assert.equal((await call(await sign())).status, 200);
  assert.equal(jwksCalls, 1);

  const rotated = await sign({ key: KEY_NEW });
  assert.equal((await call(rotated, { ip: '198.51.100.140' })).status, 401); // not published yet
  assert.equal((await call(rotated, { ip: '198.51.100.141' })).status, 401);
  assert.equal(jwksCalls, 1, 'attacker-chosen kids must not cause repeated fetches');

  jwksKeys = [KEY_A.jwk, KEY_NEW.jwk]; // Google publishes the new key
  advance(61_000);
  assert.equal((await call(await sign({ key: KEY_NEW }))).status, 200);
  assert.equal(jwksCalls, 2);
  assert.equal((await call(await sign({ key: KEY_A }))).status, 200); // old key still valid
});

test('key set unreachable and nothing cached -> 503 auth_unavailable (not 401, not open)', async () => {
  jwksFail = true;
  await assertRejected(await call(await sign()), 503, 'auth_unavailable');
});

test('key set unreachable but keys cached recently -> still verifies; stale for over 24 h -> 503', async () => {
  assert.equal((await call(await sign())).status, 200);
  jwksFail = true;

  advance(7 * 3600_000); // cache TTL (6 h) has passed, Google is down
  assert.equal((await call(await sign())).status, 200);

  advance(25 * 3600_000); // too stale to trust
  await assertRejected(await call(await sign(), { ip: '198.51.100.150' }), 503, 'auth_unavailable');
});

test('missing FIREBASE_PROJECT_ID -> 503, never an open door', async () => {
  const env = { ...ENV, FIREBASE_PROJECT_ID: undefined };
  await assertRejected(await call(await sign(), { env }), 503, 'auth_unavailable');
});

// ---- Rate limiting -------------------------------------------------------------------------

test('10 failed attempts from one IP -> 429 with Retry-After, even for a valid token; other IPs unaffected', async () => {
  for (let i = 0; i < 10; i += 1) {
    assert.equal((await call('a.b.c', { headers: { Authorization: 'Bearer a.b.c' }, ip: '192.0.2.7' })).status, 401);
  }
  const blocked = await call(await sign(), { ip: '192.0.2.7' });
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get('retry-after')) > 0);
  assert.deepEqual(Object.keys(await blocked.json()).sort(), ['error', 'message']);

  assert.equal((await call(await sign(), { ip: '192.0.2.8' })).status, 200);

  advance(61_000); // window over
  assert.equal((await call(await sign(), { ip: '192.0.2.7' })).status, 200);
});

test('successful requests and missing headers do not count as failures', async () => {
  const token = await sign();
  for (let i = 0; i < 25; i += 1) assert.equal((await call(token, { ip: '192.0.2.9' })).status, 200);
  for (let i = 0; i < 25; i += 1) assert.equal((await call(null, { ip: '192.0.2.10' })).status, 401);
  assert.equal((await call(token, { ip: '192.0.2.10' })).status, 200);
});

// ---- Repository hygiene --------------------------------------------------------------------

test('the real allowlist never appears in committed config; the project ID is configured', () => {
  const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
  assert.doesNotMatch(read('wrangler.toml'), /^\s*ALLOWED_EMAILS\s*=/m, 'ALLOWED_EMAILS must be a secret');
  assert.match(read('wrangler.toml'), /FIREBASE_PROJECT_ID\s*=\s*"vortex-b335c"/);
  assert.match(read('wrangler.toml'), /ALLOWED_ORIGINS\s*=\s*"[^"]*https:\/\/ninjasp2008-stack\.github\.io"/);
  for (const file of ['.env.example', '.dev.vars.example']) {
    assert.doesNotMatch(read(file), /@gmail\.com|@outlook\.com|@hotmail\.com|@yahoo\./i, `${file} must only hold placeholders`);
  }
});
