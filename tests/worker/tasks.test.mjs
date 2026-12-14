// R4 tasks API tests — CRUD, quick capture and the My Day dashboard contract.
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
};

const d1Skip = d1Available ? false : 'Wrangler unavailable; real local D1 not verified';
let d1;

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
const realFetch = globalThis.fetch;

before(async () => { if (d1Available) d1 = await startLocalD1(); });
after(async () => { if (d1) await d1.stop(); });

beforeEach(async () => {
  resetKeyCache();
  resetRateLimits();
  resetChatRateLimits();
  globalThis.fetch = async (url) => {
    assert.match(String(url), /securetoken@system\.gserviceaccount\.com/, 'unexpected outbound fetch');
    return new Response(JSON.stringify({ keys: [KEY_A.jwk] }), {
      status: 200,
      headers: { 'Cache-Control': 'public, max-age=21600' },
    });
  };
  if (d1) await d1.reset();
});

afterEach(() => { globalThis.fetch = realFetch; });

async function sign({ payload = {} } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const h = { alg: 'RS256', typ: 'JWT', kid: KEY_A.kid };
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
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', KEY_A.privateKey, enc.encode(input));
  return `${input}.${b64url(new Uint8Array(signature))}`;
}

const call = (token, { path = '/api/tasks', method = 'GET', body, headers = {} } = {}) => {
  const reqHeaders = { 'CF-Connecting-IP': '203.0.113.1', ...headers };
  if (token) reqHeaders.Authorization = `Bearer ${token}`;
  if (body !== undefined && !reqHeaders['Content-Type']) reqHeaders['Content-Type'] = 'application/json';
  return worker.fetch(
    new Request(`http://worker.test${path}`, {
      method,
      headers: reqHeaders,
      body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
    }),
    { ...ENV, DB: d1?.db },
    {},
  );
};

test('GET /api/tasks without auth -> 401', { skip: d1Skip }, async () => {
  const res = await call(null);
  assert.equal(res.status, 401);
});

test('POST /api/tasks creates, lists by day and isolates users', { skip: d1Skip }, async () => {
  const tokenA = await sign({ payload: { sub: 'uid-user-a' } });
  const tokenB = await sign({ payload: { sub: 'uid-user-b' } });

  const created = await call(tokenA, {
    method: 'POST',
    body: { title: 'Revise chapter 1', scheduledDate: '2026-12-14', priority: 2, userId: 'uid-user-b' },
  });
  assert.equal(created.status, 201);
  const task = (await created.json()).task;
  assert.equal(task.title, 'Revise chapter 1');
  assert.equal(task.priority, 2);
  assert.equal(task.userId, undefined);

  const sameDay = await (await call(tokenA, { path: '/api/tasks?date=2026-12-14' })).json();
  assert.deepEqual(sameDay.tasks.map((t) => t.id), [task.id]);
  const otherDay = await (await call(tokenA, { path: '/api/tasks?date=2026-12-15' })).json();
  assert.deepEqual(otherDay.tasks, []);
  const otherUser = await (await call(tokenB, { path: '/api/tasks?date=2026-12-14' })).json();
  assert.deepEqual(otherUser.tasks, []);
});

test('quick capture puts a line in the inbox until it is planned', { skip: d1Skip }, async () => {
  const tokenA = await sign({ payload: { sub: 'uid-user-a' } });
  const captured = await call(tokenA, { path: '/api/tasks/capture', method: 'POST', body: { title: 'Call the dentist' } });
  assert.equal(captured.status, 201);
  const task = (await captured.json()).task;
  assert.equal(task.isInbox, true);

  const inbox = await (await call(tokenA, { path: '/api/tasks?inbox=true' })).json();
  assert.deepEqual(inbox.tasks.map((t) => t.id), [task.id]);

  const planned = await call(tokenA, {
    path: `/api/tasks/${task.id}`,
    method: 'PATCH',
    body: { isInbox: false, scheduledDate: '2026-12-15', priority: 1 },
  });
  assert.equal(planned.status, 200);
  const plannedTask = (await planned.json()).task;
  assert.equal(plannedTask.isInbox, false);
  assert.equal(plannedTask.scheduledDate, '2026-12-15');
  const after = await (await call(tokenA, { path: '/api/tasks?inbox=true' })).json();
  assert.deepEqual(after.tasks, []);
});

test('GET /api/tasks/today shows at most 3 priorities and an overload proposal', { skip: d1Skip }, async () => {
  const tokenA = await sign({ payload: { sub: 'uid-user-a' } });
  const date = '2026-12-14';
  const priorities = [1, 2, 3, null];
  for (const [index, priority] of priorities.entries()) {
    const res = await call(tokenA, {
      method: 'POST',
      body: { title: `Task ${index}`, scheduledDate: date, priority, estimateMinutes: 100 },
    });
    assert.equal(res.status, 201);
  }
  await call(tokenA, { path: '/api/tasks/capture', method: 'POST', body: { title: 'Unsorted idea' } });

  const today = await call(tokenA, { path: `/api/tasks/today?date=${date}&availableMinutes=240` });
  assert.equal(today.status, 200);
  const body = await today.json();
  assert.equal(body.date, date);
  assert.equal(body.priorities.length, 3, 'My Day must never show more than 3 priorities');
  assert.deepEqual(body.priorities.map((t) => t.priority), [1, 2, 3]);
  assert.equal(body.hiddenCount, 1);
  assert.equal(body.overload.overloaded, true);
  assert.equal(body.overload.plannedMinutes, 400);
  assert.equal(body.overload.excessMinutes, 160);
  assert.equal(body.inboxCount, 1);
});

test('PATCH and DELETE /api/tasks/:id are user scoped', { skip: d1Skip }, async () => {
  const tokenA = await sign({ payload: { sub: 'uid-user-a' } });
  const tokenB = await sign({ payload: { sub: 'uid-user-b' } });
  const task = (await (await call(tokenA, {
    method: 'POST', body: { title: 'Private', scheduledDate: '2026-12-14' },
  })).json()).task;

  const patchB = await call(tokenB, { path: `/api/tasks/${task.id}`, method: 'PATCH', body: { title: 'Stolen' } });
  assert.equal(patchB.status, 404);
  const deleteB = await call(tokenB, { path: `/api/tasks/${task.id}`, method: 'DELETE' });
  assert.equal(deleteB.status, 404);

  const done = await call(tokenA, { path: `/api/tasks/${task.id}`, method: 'PATCH', body: { status: 'done' } });
  assert.equal(done.status, 200);
  const doneTask = (await done.json()).task;
  assert.equal(doneTask.status, 'done');
  assert.ok(doneTask.completedAt);

  const deleted = await call(tokenA, { path: `/api/tasks/${task.id}`, method: 'DELETE' });
  assert.equal(deleted.status, 200);
  assert.equal((await call(tokenA, { path: `/api/tasks/${task.id}` })).status, 404);
});

test('task validation rejects bad input with 400 and a safe message', { skip: d1Skip }, async () => {
  const tokenA = await sign({ payload: { sub: 'uid-user-a' } });
  for (const body of ['null', '[]', '{}', { title: '' }, { title: 'x', priority: 4 }, { title: 'x', scheduledDate: '2026-02-30' }]) {
    const res = await call(tokenA, { method: 'POST', body });
    assert.equal(res.status, 400, JSON.stringify(body));
    const parsed = await res.json();
    assert.equal(parsed.error, 'invalid_input');
    assert.doesNotMatch(parsed.message, /sqlite|D1_ERROR|constraint failed/i);
  }
  const badDate = await call(tokenA, { path: '/api/tasks?date=2026-02-30' });
  assert.equal(badDate.status, 400);
  const badLimit = await call(tokenA, { path: '/api/tasks?limit=abc' });
  assert.equal(badLimit.status, 400);
  const wrong = await call(tokenA, { method: 'PUT', path: '/api/tasks/unknown', body: {} });
  assert.equal(wrong.status, 405);
});
