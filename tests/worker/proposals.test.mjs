// R6 reschedule proposal tests — accept applies with undo, dismiss settles,
// replay and user isolation are enforced.
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../../worker/src/index.js';
import { resetKeyCache } from '../../worker/src/lib/jwt.js';
import { resetRateLimits } from '../../worker/src/lib/rate-limit.js';
import { resetChatRateLimits } from '../../worker/src/lib/chat-rate-limit.js';
import { createPlannerRepository } from '../../worker/src/planner/repository.js';
import { createNotificationsRepository } from '../../worker/src/notifications/repository.js';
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

const call = (token, { path = '/api/notifications/proposals', method = 'GET', body } = {}) => {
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

async function seedProposal(userId, toDate = '2026-12-19') {
  const planner = createPlannerRepository(d1.db);
  const notifications = createNotificationsRepository(d1.db);
  const task = await planner.createTask(userId, { title: 'Training', scheduledDate: '2026-12-14' });
  const proposal = await notifications.createProposal(userId, {
    taskId: task.id,
    kind: 'reschedule',
    fromDate: '2026-12-14',
    toDate,
    reason: 'missed twice',
  });
  return { task, proposal };
}

test('R6 proposals API: requires auth', { skip: d1Skip }, async () => {
  assert.equal((await call(null, { path: '/api/notifications/proposals/x/accept', method: 'POST' })).status, 401);
  assert.equal((await call(null, { path: '/api/notifications/proposals/x/dismiss', method: 'POST' })).status, 401);
});

test('R6 proposals API: accept moves the task and can be undone', { skip: d1Skip }, async () => {
  const token = await sign({ payload: { sub: 'uid-user-a' } });
  const { task, proposal } = await seedProposal('uid-user-a');

  const accepted = await call(token, {
    path: `/api/notifications/proposals/${proposal.id}/accept`,
    method: 'POST',
  });
  assert.equal(accepted.status, 200);
  const body = await accepted.json();
  assert.equal(body.status, 'accepted');
  assert.equal(body.proposal.status, 'accepted');
  assert.equal(body.action.toolType, 'reschedule_apply');
  assert.equal(body.action.undoable, true);
  assert.equal(body.result.task.scheduledDate, '2026-12-19');

  const planner = createPlannerRepository(d1.db);
  assert.equal((await planner.getTask('uid-user-a', task.id)).scheduledDate, '2026-12-19');

  const replay = await call(token, {
    path: `/api/notifications/proposals/${proposal.id}/accept`,
    method: 'POST',
  });
  assert.equal(replay.status, 409);

  const undone = await call(token, {
    path: `/api/tools/actions/${body.action.id}/undo`,
    method: 'POST',
  });
  assert.equal(undone.status, 200);
  assert.equal((await planner.getTask('uid-user-a', task.id)).scheduledDate, '2026-12-14');
  const notifications = createNotificationsRepository(d1.db);
  assert.equal((await notifications.getProposal('uid-user-a', proposal.id)).status, 'proposed');
});

test('R6 proposals API: dismiss settles the proposal without moving the task', { skip: d1Skip }, async () => {
  const token = await sign({ payload: { sub: 'uid-user-a' } });
  const { task, proposal } = await seedProposal('uid-user-a');

  const dismissed = await call(token, {
    path: `/api/notifications/proposals/${proposal.id}/dismiss`,
    method: 'POST',
  });
  assert.equal(dismissed.status, 200);
  const body = await dismissed.json();
  assert.equal(body.status, 'dismissed');
  assert.equal(body.proposal.status, 'dismissed');

  const planner = createPlannerRepository(d1.db);
  assert.equal((await planner.getTask('uid-user-a', task.id)).scheduledDate, '2026-12-14');

  const again = await call(token, {
    path: `/api/notifications/proposals/${proposal.id}/dismiss`,
    method: 'POST',
  });
  assert.equal(again.status, 409);
});

test('R6 proposals API: accept and dismiss are user scoped', { skip: d1Skip }, async () => {
  const tokenA = await sign({ payload: { sub: 'uid-user-a' } });
  const tokenB = await sign({ payload: { sub: 'uid-user-b' } });
  const { proposal } = await seedProposal('uid-user-a');

  for (const action of ['accept', 'dismiss']) {
    const res = await call(tokenB, {
      path: `/api/notifications/proposals/${proposal.id}/${action}`,
      method: 'POST',
    });
    assert.equal(res.status, 404, action);
  }
  const missing = await call(tokenA, {
    path: '/api/notifications/proposals/missing/accept',
    method: 'POST',
  });
  assert.equal(missing.status, 404);
});
