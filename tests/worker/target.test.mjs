// R8a Target API tests: authenticated read-only status and profile routes,
// allowlist/redaction, missing credentials, malformed upstream responses and
// refusal of every write method. Mocked Google/Firestore only.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../../worker/src/index.js';
import { resetKeyCache } from '../../worker/src/lib/jwt.js';
import { resetRateLimits } from '../../worker/src/lib/rate-limit.js';
import { resetChatRateLimits } from '../../worker/src/lib/chat-rate-limit.js';

const PROJECT = 'test-project';
const OWNER = 'owner@example.com';
const TARGET_PROJECT = 'tracker-854c4';
const TARGET_UID = 'target-user-1';
const enc = new TextEncoder();
const b64url = (bytes) => Buffer.from(bytes).toString('base64url');
const b64urlJson = (value) => b64url(enc.encode(JSON.stringify(value)));

const pair = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true,
  ['sign', 'verify'],
);
const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
const KEY = { kid: 'kid-a', privateKey: pair.privateKey, jwk: { ...jwk, kid: 'kid-a', alg: 'RS256', use: 'sig' } };

const PEM_BEGIN = ['-----BEGIN', 'PRIVATE', 'KEY-----'].join(' ');
const PEM_END = ['-----END', 'PRIVATE', 'KEY-----'].join(' ');
const keyPair = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true,
  ['sign', 'verify'],
);
const SA_KEY = `${PEM_BEGIN}\n${Buffer.from(await crypto.subtle.exportKey('pkcs8', keyPair.privateKey)).toString('base64').match(/.{1,64}/g).join('\n')}\n${PEM_END}\n`;

const TARGET_ENV = {
  TARGET_PROJECT_ID: TARGET_PROJECT,
  TARGET_UID,
  TARGET_SERVICE_ACCOUNT_JSON: JSON.stringify({
    client_email: 'reader@tracker-854c4.iam.gserviceaccount.com',
    private_key: SA_KEY,
    token_uri: 'https://oauth2.googleapis.com/token',
  }),
};
const ENV = {
  ALLOWED_ORIGINS: 'https://app.test',
  FIREBASE_PROJECT_ID: PROJECT,
  ALLOWED_EMAILS: OWNER,
  ...TARGET_ENV,
};
const NO_TARGET_ENV = {
  ALLOWED_ORIGINS: 'https://app.test',
  FIREBASE_PROJECT_ID: PROJECT,
  ALLOWED_EMAILS: OWNER,
};

const s = (value) => ({ stringValue: value });
const PROFILE_FIELDS = {
  challengeStartDate: s('2026-12-01'),
  cycleModel: s('calendar-v1'),
  cycles: s(JSON.stringify([{ id: 'c1', days: [{ day: 1, date: '2026-12-01', water: 8, journal: 'PRIVATE JOURNAL TEXT', todos: [{ text: 'Read', done: true }] }] }])),
  habits: s(JSON.stringify(['Read'])),
  journalHistory: s(JSON.stringify({ '2026-12-01': 'PRIVATE JOURNAL HISTORY' })),
  updatedAt: { integerValue: '1800000000000' },
  unknownField: s('IGNORED UNKNOWN'),
};

const realFetch = globalThis.fetch;
const upstream = { tokenResponder: null, docResponder: null, calls: [] };

beforeEach(() => {
  resetKeyCache();
  resetRateLimits();
  resetChatRateLimits();
  upstream.calls = [];
  upstream.tokenResponder = async () => new Response(JSON.stringify({ access_token: 'target-token-1', expires_in: 3600 }), { status: 200 });
  upstream.docResponder = async () => new Response(JSON.stringify({ fields: PROFILE_FIELDS }), { status: 200 });

  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target.includes('securetoken@system.gserviceaccount.com')) {
      return new Response(JSON.stringify({ keys: [KEY.jwk] }), {
        status: 200, headers: { 'Cache-Control': 'public, max-age=21600' },
      });
    }
    upstream.calls.push({ url: target, method: init.method ?? 'GET' });
    if (target === 'https://oauth2.googleapis.com/token') return upstream.tokenResponder(new URLSearchParams(init.body));
    if (target.startsWith('https://firestore.googleapis.com/')) return upstream.docResponder(new URL(target), init);
    assert.fail(`unexpected outbound fetch: ${target}`);
  };
});

afterEach(() => { globalThis.fetch = realFetch; });

async function sign(sub, email = OWNER) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT', kid: KEY.kid };
  const payload = {
    iss: `https://securetoken.google.com/${PROJECT}`, aud: PROJECT, sub,
    iat: now - 10, auth_time: now - 10, exp: now + 3500,
    email, email_verified: true,
  };
  const input = `${b64urlJson(header)}.${b64urlJson(payload)}`;
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', KEY.privateKey, enc.encode(input));
  return `${input}.${b64url(new Uint8Array(signature))}`;
}

const api = (token, path, { method = 'GET', env = ENV } = {}) => {
  const headers = { 'CF-Connecting-IP': '203.0.113.1' };
  if (token) headers.Authorization = `Bearer ${token}`;
  return worker.fetch(
    new Request(`http://worker.test${path}`, { method, headers }),
    { ...env },
    {},
  );
};

test('R8a target API: status and profile require an allowed authenticated user', async () => {
  assert.equal((await api(null, '/api/target/status')).status, 401);
  assert.equal((await api(null, '/api/target/profile')).status, 401);

  const stranger = await sign('uid-stranger', 'stranger@example.com');
  assert.equal((await api(stranger, '/api/target/status')).status, 403);
  assert.equal((await api(stranger, '/api/target/profile')).status, 403);
  assert.equal(upstream.calls.length, 0, 'auth failures make no upstream call');
});

test('R8a target API: status reports configuration honestly without contacting Target', async () => {
  const token = await sign('uid-a');
  const unconfigured = await api(token, '/api/target/status', { env: NO_TARGET_ENV });
  assert.equal(unconfigured.status, 200);
  assert.deepEqual(await unconfigured.json(), { configured: false, readOnly: true });

  const configured = await api(token, '/api/target/status');
  assert.equal(configured.status, 200);
  const body = await configured.json();
  assert.deepEqual(body, { configured: true, readOnly: true });
  assert.equal(JSON.stringify(body).includes('tracker-854c4'), false);
  assert.equal(upstream.calls.length, 0);
});

test('R8a target API: profile without credentials returns a clear 503 and makes no call', async () => {
  const token = await sign('uid-a');
  const res = await api(token, '/api/target/profile', { env: NO_TARGET_ENV });
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.error, 'target_not_configured');
  assert.equal(upstream.calls.length, 0);
});

test('R8a target API: profile returns only allowlisted data, redacts journal and never leaks secrets', async () => {
  const token = await sign('uid-a');
  const res = await api(token, '/api/target/profile');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.readOnly, true);
  assert.equal(body.profile.cycleModel, 'calendar-v1');
  assert.equal(body.profile.challengeStartDate, '2026-12-01');
  assert.deepEqual(body.profile.habits, ['Read']);
  assert.equal(body.profile.updatedAt, 1_800_000_000_000);
  assert.equal(body.profile.cycles[0].days[0].water, 8);
  assert.equal('journalHistory' in body.profile, false);
  assert.equal('journal' in body.profile.cycles[0].days[0], false);
  assert.equal('unknownField' in body.profile, false);
  const text = JSON.stringify(body);
  assert.equal(text.includes('PRIVATE JOURNAL'), false);
  assert.equal(text.includes('IGNORED UNKNOWN'), false);
  assert.equal(text.includes('target-token-1'), false);
  assert.equal(text.includes(SA_KEY), false);
  assert.equal(res.headers.get('Cache-Control'), 'no-store');

  assert.equal(upstream.calls.length, 2);
  assert.equal(upstream.calls[0].url, 'https://oauth2.googleapis.com/token');
  const docCall = upstream.calls[1];
  assert.equal(docCall.method, 'GET');
  const url = new URL(docCall.url);
  assert.equal(url.origin + url.pathname,
    `https://firestore.googleapis.com/v1/projects/${TARGET_PROJECT}/databases/(default)/documents/users/${TARGET_UID}`);
  const mask = url.searchParams.getAll('mask.fieldPaths');
  assert.equal(mask.includes('journalHistory'), false);
  assert.equal(mask.includes('unknownField'), false);
  assert.ok(mask.includes('cycleModel'));
});

test('R8a target API: upstream failures map to safe error codes', async () => {
  const token = await sign('uid-a');
  const cases = [
    [async () => new Response('missing', { status: 404 }), 404, 'target_not_found'],
    [async () => new Response('denied', { status: 403 }), 502, 'target_auth_failed'],
    [async () => new Response('denied', { status: 401 }), 502, 'target_auth_failed'],
    [async () => new Response('down', { status: 503 }), 502, 'target_unavailable'],
    [async () => new Response('not json', { status: 200 }), 502, 'target_unavailable'],
    [async () => new Response(JSON.stringify({ fields: 'bad' }), { status: 200 }), 502, 'target_unavailable'],
    [async () => { throw new Error('network secret detail'); }, 502, 'target_unavailable'],
  ];
  for (const [responder, status, code] of cases) {
    upstream.docResponder = responder;
    const res = await api(token, '/api/target/profile');
    assert.equal(res.status, status, code);
    const body = await res.json();
    assert.equal(body.error, code);
    assert.equal(JSON.stringify(body).includes('secret'), false);
  }

  upstream.tokenResponder = async () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
  const authRes = await api(token, '/api/target/profile');
  assert.equal(authRes.status, 502);
  assert.equal((await authRes.json()).error, 'target_auth_failed');
});

test('R8a target API: every write method and unknown target route is refused without upstream calls', async () => {
  const token = await sign('uid-a');
  for (const path of ['/api/target/profile', '/api/target/status']) {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const res = await api(token, path, { method });
      assert.equal(res.status, 405, `${method} ${path}`);
      assert.equal((await res.json()).error, 'method_not_allowed');
    }
  }
  for (const path of ['/api/target/write', '/api/target/users/target-user-1', '/api/target']) {
    assert.equal((await api(token, path)).status, 404, path);
  }
  assert.equal(upstream.calls.length, 0);
});
