// R6 approvals API tests — list, get, approve, deny, expiry, replay and isolation.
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

const call = (token, { path = '/api/approvals', method = 'GET', body } = {}) => {
  const headers = { 'CF-Connecting-IP': '203.0.113.1' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  return worker.fetch(
    new Request(`http://worker.test${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
    }),
    { ...ENV, DB: d1?.db },
    {},
  );
};

async function makeGatedDelete(token) {
  const created = await (await call(token, {
    path: '/api/tools/execute',
    method: 'POST',
    body: { tool: 'task_create', parameters: { title: 'Protected task' } },
  })).json();
  const gated = await call(token, {
    path: '/api/tools/execute',
    method: 'POST',
    body: { tool: 'task_delete', parameters: { id: created.result.task.id }, source: 'model' },
  });
  assert.equal(gated.status, 202);
  return { taskId: created.result.task.id, gated: await gated.json() };
}

test('R6 approvals API: requires auth', { skip: d1Skip }, async () => {
  assert.equal((await call(null)).status, 401);
  assert.equal((await call(null, { path: '/api/approvals/x', method: 'GET' })).status, 401);
  assert.equal((await call(null, { path: '/api/approvals/x/decide', method: 'POST', body: { decision: 'approve' } })).status, 401);
});

test('R6 approvals API: list, get and approve a gated delete', { skip: d1Skip }, async () => {
  const token = await sign({ payload: { sub: 'uid-user-a' } });
  const { taskId, gated } = await makeGatedDelete(token);

  const list = await (await call(token, { path: '/api/approvals?status=pending' })).json();
  assert.equal(list.approvals.length, 1);
  assert.equal(list.approvals[0].id, gated.approval.id);
  assert.equal(list.approvals[0].actionType, 'task_delete');
  assert.equal(list.approvals[0].riskLevel, 'sensitive_external');

  const got = await call(token, { path: `/api/approvals/${gated.approval.id}` });
  assert.equal(got.status, 200);
  assert.equal((await got.json()).approval.status, 'pending');

  const decided = await call(token, {
    path: `/api/approvals/${gated.approval.id}/decide`,
    method: 'POST',
    body: { decision: 'approve' },
  });
  assert.equal(decided.status, 200);
  const body = await decided.json();
  assert.equal(body.status, 'approved');
  assert.equal(body.approval.status, 'approved');
  assert.equal(body.action.toolType, 'task_delete');
  assert.equal(body.action.status, 'executed');

  const tasks = await (await call(token, { path: '/api/tasks' })).json();
  assert.deepEqual(tasks.tasks, [], 'approved delete ran');

  const replay = await call(token, {
    path: `/api/approvals/${gated.approval.id}/decide`,
    method: 'POST',
    body: { decision: 'approve' },
  });
  assert.equal(replay.status, 409);
  assert.equal((await replay.json()).error, 'state_conflict');

  const actions = await (await call(token, { path: '/api/tools/actions' })).json();
  assert.equal(actions.actions.filter((item) => item.toolType === 'task_delete').length, 1);
  assert.ok(taskId);
});

test('R6 approvals API: deny keeps the task', { skip: d1Skip }, async () => {
  const token = await sign({ payload: { sub: 'uid-user-a' } });
  const { taskId, gated } = await makeGatedDelete(token);
  const denied = await call(token, {
    path: `/api/approvals/${gated.approval.id}/decide`,
    method: 'POST',
    body: { decision: 'deny' },
  });
  assert.equal(denied.status, 200);
  const body = await denied.json();
  assert.equal(body.status, 'denied');
  assert.equal(body.approval.status, 'denied');
  const tasks = await (await call(token, { path: '/api/tasks' })).json();
  assert.equal(tasks.tasks.length, 1);
  assert.equal(tasks.tasks[0].id, taskId);
});

test('R6 approvals API: an expired approval is refused and stays expired', { skip: d1Skip }, async () => {
  const token = await sign({ payload: { sub: 'uid-user-a' } });
  const { taskId, gated } = await makeGatedDelete(token);
  await d1.db.prepare(
    "UPDATE approval_requests SET expires_at = '2000-01-01T00:00:00.000Z' WHERE user_id = ? AND id = ?",
  ).bind('uid-user-a', gated.approval.id).run();

  const res = await call(token, {
    path: `/api/approvals/${gated.approval.id}/decide`,
    method: 'POST',
    body: { decision: 'approve' },
  });
  assert.equal(res.status, 409);
  assert.equal((await res.json()).error, 'approval_expired');

  const after = await (await call(token, { path: `/api/approvals/${gated.approval.id}` })).json();
  assert.equal(after.approval.status, 'expired');
  const tasks = await (await call(token, { path: '/api/tasks' })).json();
  assert.equal(tasks.tasks[0].id, taskId, 'expired approval never runs');
});

test('R6 approvals API: mutations are user scoped and validated', { skip: d1Skip }, async () => {
  const tokenA = await sign({ payload: { sub: 'uid-user-a' } });
  const tokenB = await sign({ payload: { sub: 'uid-user-b' } });
  const { gated } = await makeGatedDelete(tokenA);

  const listB = await (await call(tokenB, { path: '/api/approvals' })).json();
  assert.deepEqual(listB.approvals, []);
  assert.equal((await call(tokenB, { path: `/api/approvals/${gated.approval.id}` })).status, 404);
  const decideB = await call(tokenB, {
    path: `/api/approvals/${gated.approval.id}/decide`,
    method: 'POST',
    body: { decision: 'approve' },
  });
  assert.equal(decideB.status, 404);

  for (const decision of ['maybe', '', null, 1]) {
    const res = await call(tokenA, {
      path: `/api/approvals/${gated.approval.id}/decide`,
      method: 'POST',
      body: { decision },
    });
    assert.equal(res.status, 400, JSON.stringify(decision));
  }
  assert.equal((await call(tokenA, { path: '/api/approvals/missing' })).status, 404);
  assert.equal((await call(tokenA, { path: '/api/approvals?status=bogus' })).status, 400);
  assert.equal((await call(tokenA, { path: '/api/approvals?limit=abc' })).status, 400);
});
