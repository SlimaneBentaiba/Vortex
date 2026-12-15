// R5 notifications API tests: settings, VAPID key, push subscriptions, send
// log and proposals. Runs against a REAL local D1 with a mocked Firebase key.
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../../worker/src/index.js';
import { resetKeyCache } from '../../worker/src/lib/jwt.js';
import { resetRateLimits } from '../../worker/src/lib/rate-limit.js';
import { resetChatRateLimits } from '../../worker/src/lib/chat-rate-limit.js';
import { startLocalD1, d1Available } from '../d1/d1-env.mjs';

const PROJECT = 'test-project';
const OWNER = 'owner@example.com';
const ENV = {
  ALLOWED_ORIGINS: 'https://app.test',
  FIREBASE_PROJECT_ID: PROJECT,
  ALLOWED_EMAILS: 'owner@example.com',
  VAPID_PUBLIC_KEY: 'test-public-key',
};

const d1Skip = d1Available ? false : 'Wrangler unavailable; real local D1 not verified';
let d1;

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
const realFetch = globalThis.fetch;

before(async () => { if (d1Available) d1 = await startLocalD1(); });
after(async () => { if (d1) await d1.stop(); });

beforeEach(async () => {
  resetKeyCache();
  resetRateLimits();
  resetChatRateLimits();
  globalThis.fetch = async (url) => {
    assert.match(String(url), /securetoken@system\.gserviceaccount\.com/, 'unexpected outbound fetch');
    return new Response(JSON.stringify({ keys: [KEY.jwk] }), {
      status: 200,
      headers: { 'Cache-Control': 'public, max-age=21600' },
    });
  };
  if (d1) await d1.reset();
});

afterEach(() => { globalThis.fetch = realFetch; });

async function sign(sub) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT', kid: KEY.kid };
  const payload = {
    iss: `https://securetoken.google.com/${PROJECT}`,
    aud: PROJECT,
    sub,
    iat: now - 10,
    auth_time: now - 10,
    exp: now + 3500,
    email: OWNER,
    email_verified: true,
  };
  const input = `${b64urlJson(header)}.${b64urlJson(payload)}`;
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', KEY.privateKey, enc.encode(input));
  return `${input}.${b64url(new Uint8Array(signature))}`;
}

const call = (token, { path = '/api/notifications/settings', method = 'GET', body, env = ENV } = {}) => {
  const headers = { 'CF-Connecting-IP': '203.0.113.1' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  return worker.fetch(
    new Request(`http://worker.test${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
    }),
    { ...env, DB: d1?.db },
    {},
  );
};

const KEY64 = 'BOrT8Yt3p2wZ0k4mN6qR8sV1xY5aC7eG9jL2hK4fD6';
const ENDPOINT = 'https://push.example/send/abc123';

test('notification routes require auth', { skip: d1Skip }, async () => {
  for (const path of [
    '/api/notifications/settings', '/api/notifications/vapid-key',
    '/api/notifications/subscriptions', '/api/notifications/log', '/api/notifications/proposals',
  ]) {
    assert.equal((await call(null, { path })).status, 401, path);
  }
});

test('settings return defaults, save partial patches and isolate users', { skip: d1Skip }, async () => {
  const tokenA = await sign('uid-a');
  const tokenB = await sign('uid-b');

  const initial = await (await call(tokenA)).json();
  assert.equal(initial.settings.dailyCap, 4);
  assert.equal(initial.settings.quietStart, '22:00');
  assert.equal(initial.settings.briefingEnabled, true);
  assert.equal(initial.settings.userId, undefined);

  const patched = await call(tokenA, {
    method: 'PATCH',
    body: { dailyCap: 2, briefingWeekdayTimes: { 0: '09:00' }, briefingSections: ['events', 'weather'] },
  });
  assert.equal(patched.status, 200);
  const saved = (await patched.json()).settings;
  assert.equal(saved.dailyCap, 2);
  assert.equal(saved.briefingWeekdayTimes['0'], '09:00');
  assert.equal(saved.briefingWeekdayTimes['1'], '06:00');
  assert.deepEqual(saved.briefingSections, ['events', 'weather']);

  const other = (await (await call(tokenB)).json()).settings;
  assert.equal(other.dailyCap, 4);
  assert.equal(other.briefingWeekdayTimes['0'], '06:00');
});

test('settings reject bad input and non-JSON bodies with a safe message', { skip: d1Skip }, async () => {
  const token = await sign('uid-a');
  for (const body of [{ dailyCap: 0 }, { briefingSections: [] }, { quietStart: '9:00' }, { nope: 1 }, '[]', 'null']) {
    const res = await call(token, { method: 'PATCH', body });
    assert.equal(res.status, 400, JSON.stringify(body));
    const parsed = await res.json();
    assert.equal(parsed.error, 'invalid_input');
    assert.doesNotMatch(parsed.message, /sqlite|D1_ERROR|constraint failed/i);
  }
  const notJson = await call(token, { method: 'PATCH', body: '{' });
  assert.equal(notJson.status, 400);
});

test('the VAPID public key endpoint exposes only the public key', { skip: d1Skip }, async () => {
  const token = await sign('uid-a');
  const res = await call(token, { path: '/api/notifications/vapid-key' });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body, { publicKey: 'test-public-key' });
  const unset = await (await call(token, { path: '/api/notifications/vapid-key', env: { ...ENV, VAPID_PUBLIC_KEY: '' } })).json();
  assert.deepEqual(unset, { publicKey: null });
});

test('push subscriptions are created, listed and deleted per user', { skip: d1Skip }, async () => {
  const tokenA = await sign('uid-a');
  const tokenB = await sign('uid-b');

  const created = await call(tokenA, {
    path: '/api/notifications/subscriptions',
    method: 'POST',
    body: { endpoint: ENDPOINT, p256dh: KEY64, auth: 'auth-key-123', userAgent: 'Android', userId: 'uid-b' },
  });
  assert.equal(created.status, 201);
  const sub = (await created.json()).subscription;
  assert.equal(sub.endpoint, ENDPOINT);
  assert.equal(sub.failureCount, 0);
  assert.equal(sub.p256dh, undefined, 'push keys are not returned in views');
  assert.equal(sub.auth, undefined);

  const listA = await (await call(tokenA, { path: '/api/notifications/subscriptions' })).json();
  assert.deepEqual(listA.subscriptions.map((s) => s.id), [sub.id]);
  const listB = await (await call(tokenB, { path: '/api/notifications/subscriptions' })).json();
  assert.deepEqual(listB.subscriptions, []);

  const deleteB = await call(tokenB, { path: `/api/notifications/subscriptions/${sub.id}`, method: 'DELETE' });
  assert.equal(deleteB.status, 404);
  const deleteA = await call(tokenA, { path: `/api/notifications/subscriptions/${sub.id}`, method: 'DELETE' });
  assert.equal(deleteA.status, 200);
  assert.deepEqual((await (await call(tokenA, { path: '/api/notifications/subscriptions' })).json()).subscriptions, []);
});

test('subscription routes reject bad input', { skip: d1Skip }, async () => {
  const token = await sign('uid-a');
  for (const body of [
    {},
    { endpoint: 'http://push.example/x', p256dh: KEY64, auth: 'auth-key-123' },
    { endpoint: ENDPOINT, p256dh: 'short', auth: 'auth-key-123' },
    { endpoint: ENDPOINT, p256dh: KEY64, auth: 'bad key!' },
  ]) {
    const res = await call(token, { path: '/api/notifications/subscriptions', method: 'POST', body });
    assert.equal(res.status, 400, JSON.stringify(body));
  }
});

test('the send log and proposals start empty and validate query bounds', { skip: d1Skip }, async () => {
  const token = await sign('uid-a');
  const log = await call(token, { path: '/api/notifications/log?date=2026-12-14' });
  assert.equal(log.status, 200);
  assert.deepEqual((await log.json()).notifications, []);
  assert.equal((await call(token, { path: '/api/notifications/log?date=bad' })).status, 400);
  assert.equal((await call(token, { path: '/api/notifications/log?limit=0' })).status, 400);
  assert.equal((await call(token, { path: '/api/notifications/log?limit=abc' })).status, 400);

  const proposals = await call(token, { path: '/api/notifications/proposals' });
  assert.equal(proposals.status, 200);
  assert.deepEqual((await proposals.json()).proposals, []);
  assert.equal((await call(token, { path: '/api/notifications/proposals?status=spam' })).status, 400);
  assert.equal((await call(token, { path: '/api/notifications/proposals', method: 'POST', body: {} })).status, 405);
});
