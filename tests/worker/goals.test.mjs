// R4 goals API tests — authenticated goal tree CRUD and computed progress.
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../../worker/src/index.js';
import { resetKeyCache } from '../../worker/src/lib/jwt.js';
import { resetRateLimits } from '../../worker/src/lib/rate-limit.js';
import { resetChatRateLimits } from '../../worker/src/lib/chat-rate-limit.js';
import { createPlannerRepository } from '../../worker/src/planner/repository.js';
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

const call = (token, { path = '/api/goals', method = 'GET', body, headers = {} } = {}) => {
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

const YEAR = {
  level: 'year', title: 'Pass the exam', periodStart: '2026-01-01', periodEnd: '2026-12-31',
};
const MONTH = {
  level: 'month', title: 'January', periodStart: '2026-01-01', periodEnd: '2026-01-31',
};

test('GET /api/goals without auth -> 401', { skip: d1Skip }, async () => {
  const res = await call(null);
  assert.equal(res.status, 401);
  assert.equal((await res.json()).error, 'unauthorized');
});

test('POST /api/goals creates a goal owned by the verified user', { skip: d1Skip }, async () => {
  const tokenA = await sign({ payload: { sub: 'uid-user-a' } });
  const tokenB = await sign({ payload: { sub: 'uid-user-b' } });

  const created = await call(tokenA, { method: 'POST', body: { ...YEAR, userId: 'uid-user-b' } });
  assert.equal(created.status, 201);
  const body = await created.json();
  assert.equal(body.goal.level, 'year');
  assert.equal(body.goal.title, 'Pass the exam');
  assert.equal(body.goal.userId, undefined, 'must not expose internal userId');

  const listA = await (await call(tokenA)).json();
  assert.equal(listA.goals.length, 1);
  const listB = await (await call(tokenB)).json();
  assert.deepEqual(listB.goals, [], 'other user must not see the goal');
});

test('goal tree children and computed progress are user scoped', { skip: d1Skip }, async () => {
  const tokenA = await sign({ payload: { sub: 'uid-user-a' } });
  const tokenB = await sign({ payload: { sub: 'uid-user-b' } });

  const year = (await (await call(tokenA, { method: 'POST', body: YEAR })).json()).goal;
  const month = await call(tokenA, {
    method: 'POST', body: { ...MONTH, parentId: year.id },
  });
  assert.equal(month.status, 201);
  const monthBody = (await month.json()).goal;
  assert.equal(monthBody.parentId, year.id);

  const repo = createPlannerRepository(d1.db);
  await repo.createTask('uid-user-a', {
    title: 'Revise', goalId: year.id, scheduledDate: '2026-01-05', status: 'done',
  });

  const progress = await call(tokenA, { path: `/api/goals/${year.id}/progress` });
  assert.equal(progress.status, 200);
  const progressBody = await progress.json();
  assert.equal(progressBody.progress.total, 1);
  assert.equal(progressBody.progress.done, 1);
  assert.equal(progressBody.progress.percent, 100);
  assert.equal(progressBody.progress.children[0].goalId, monthBody.id);

  const other = await call(tokenB, { path: `/api/goals/${year.id}/progress` });
  assert.equal(other.status, 404);
});

test('PATCH /api/goals/:id updates, validates and refuses cycles', { skip: d1Skip }, async () => {
  const tokenA = await sign({ payload: { sub: 'uid-user-a' } });
  const year = (await (await call(tokenA, { method: 'POST', body: YEAR })).json()).goal;
  const month = (await (await call(tokenA, {
    method: 'POST', body: { ...MONTH, parentId: year.id },
  })).json()).goal;

  const renamed = await call(tokenA, { path: `/api/goals/${month.id}`, method: 'PATCH', body: { title: 'January plan' } });
  assert.equal(renamed.status, 200);
  assert.equal((await renamed.json()).goal.title, 'January plan');

  const cycle = await call(tokenA, { path: `/api/goals/${year.id}`, method: 'PATCH', body: { parentId: month.id } });
  assert.equal(cycle.status, 400);
  assert.equal((await cycle.json()).error, 'invalid_input');

  const badLevel = await call(tokenA, { method: 'POST', body: { ...MONTH, parentId: null } });
  assert.equal(badLevel.status, 400);

  const missing = await call(tokenA, { path: '/api/goals/missing', method: 'PATCH', body: { title: 'x' } });
  assert.equal(missing.status, 404);
});

test('DELETE /api/goals/:id refuses a goal that is still in use', { skip: d1Skip }, async () => {
  const tokenA = await sign({ payload: { sub: 'uid-user-a' } });
  const year = (await (await call(tokenA, { method: 'POST', body: YEAR })).json()).goal;
  await call(tokenA, { method: 'POST', body: { ...MONTH, parentId: year.id } });

  const res = await call(tokenA, { path: `/api/goals/${year.id}`, method: 'DELETE' });
  assert.equal(res.status, 409);
  assert.equal((await res.json()).error, 'conflict');

  const deleted = await call(tokenA, { path: `/api/goals/${year.id}`, method: 'DELETE' });
  assert.equal(deleted.status, 409, 'the child still exists');
});

test('goal route validation errors are 400 and do not leak internals', { skip: d1Skip }, async () => {
  const tokenA = await sign({ payload: { sub: 'uid-user-a' } });
  for (const body of ['null', '[]', '{}', { ...YEAR, level: 'decade' }, { ...YEAR, periodStart: '2026-02-30' }, { ...YEAR, title: '' }]) {
    const res = await call(tokenA, { method: 'POST', body });
    assert.equal(res.status, 400, JSON.stringify(body));
    const parsed = await res.json();
    assert.equal(parsed.error, 'invalid_input');
    assert.doesNotMatch(parsed.message, /sqlite|D1_ERROR|constraint failed/i);
  }
  const wrong = await call(tokenA, { method: 'PUT', body: {} });
  assert.equal(wrong.status, 405);
  assert.equal(wrong.headers.get('allow'), 'GET, POST');
});
