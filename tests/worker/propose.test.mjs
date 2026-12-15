// R4 proposal API tests — the endpoint proposes and never stores.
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

const call = (token, { path = '/api/planner/propose', method = 'POST', body } = {}) => {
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

test('POST /api/planner/propose requires auth', { skip: d1Skip }, async () => {
  const res = await call(null, { body: { text: 'exam on 20 January' } });
  assert.equal(res.status, 401);
});

test('a natural-language proposal is returned but nothing is stored', { skip: d1Skip }, async () => {
  const token = await sign({ payload: { sub: 'uid-user-a' } });
  const res = await call(token, { body: { text: 'exam on 20 January', date: '2026-12-14' } });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.proposal.kind, 'event');
  assert.equal(body.proposal.requiresConfirmation, true);
  assert.equal(body.proposal.proposal.date, '2027-01-20');

  const count = await d1.db.prepare('SELECT COUNT(*) AS n FROM events WHERE user_id = ?').bind('uid-user-a').first();
  assert.equal(Number(count.n), 0, 'the proposal endpoint must never write');
});

test('plan my day uses the user tasks and keeps the top-3 limit', { skip: d1Skip }, async () => {
  const token = await sign({ payload: { sub: 'uid-user-a' } });
  const repo = createPlannerRepository(d1.db);
  const date = '2026-12-14';
  for (const [index, priority] of [1, 2, 3, null].entries()) {
    await repo.createTask('uid-user-a', {
      title: `Task ${index}`, scheduledDate: date, priority, estimateMinutes: 100,
    });
  }
  await repo.createTask('uid-user-b', { title: 'Other user task', scheduledDate: date, priority: 1 });

  const res = await call(token, { body: { text: 'plan my day', date, availableMinutes: 240 } });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.proposal.kind, 'day_plan');
  assert.equal(body.proposal.proposal.priorities.length, 3);
  assert.ok(body.proposal.proposal.priorities.every((task) => task.id !== 'uid-user-b'));
  assert.equal(body.proposal.proposal.overload.overloaded, true);
});

test('a model goal breakdown is validated strictly and never stored', { skip: d1Skip }, async () => {
  const token = await sign({ payload: { sub: 'uid-user-a' } });
  const valid = {
    kind: 'goal_breakdown',
    parentGoalId: 'goal_1',
    children: [{ level: 'month', title: 'January', periodStart: '2027-01-01', periodEnd: '2027-01-31' }],
  };
  const res = await call(token, { body: { modelProposal: valid } });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.proposal.kind, 'goal_breakdown');
  assert.equal(body.proposal.requiresConfirmation, true);

  const count = await d1.db.prepare('SELECT COUNT(*) AS n FROM goals WHERE user_id = ?').bind('uid-user-a').first();
  assert.equal(Number(count.n), 0, 'model JSON is not stored before approval');
});

test('R6 apply: a goal breakdown is saved only after confirmation and is undoable', { skip: d1Skip }, async () => {
  const tokenA = await sign({ payload: { sub: 'uid-user-a' } });
  const tokenB = await sign({ payload: { sub: 'uid-user-b' } });
  const repo = createPlannerRepository(d1.db);
  const parent = await repo.createGoal('uid-user-a', {
    level: 'year', title: 'Learn English', periodStart: '2027-01-01', periodEnd: '2027-12-31',
  });
  const modelProposal = {
    kind: 'goal_breakdown',
    parentGoalId: parent.id,
    children: [
      { level: 'month', title: 'January', periodStart: '2027-01-01', periodEnd: '2027-01-31' },
      { level: 'month', title: 'February', periodStart: '2027-02-01', periodEnd: '2027-02-28' },
    ],
  };
  const path = '/api/planner/proposals/apply';

  const unconfirmed = await call(tokenA, { path, body: { modelProposal } });
  assert.equal(unconfirmed.status, 400);
  assert.equal((await unconfirmed.json()).error, 'confirmation_required');
  assert.equal((await repo.listGoals('uid-user-a', { level: 'month' })).length, 0, 'nothing stored before confirmation');

  const otherUser = await call(tokenB, { path, body: { modelProposal, confirmed: true } });
  assert.equal(otherUser.status, 404, 'another user cannot attach goals to this parent');
  assert.equal((await repo.listGoals('uid-user-a', { level: 'month' })).length, 0);

  const invalid = await call(tokenA, {
    path,
    body: { modelProposal: { ...modelProposal, children: [{ level: 'decade', title: 'X', periodStart: '2027-01-01', periodEnd: '2027-12-31' }] }, confirmed: true },
  });
  assert.equal(invalid.status, 400);
  assert.doesNotMatch((await invalid.json()).message, /sqlite|D1_ERROR|constraint failed/i);
  assert.equal((await repo.listGoals('uid-user-a', { level: 'month' })).length, 0);

  const applied = await call(tokenA, { path, body: { modelProposal, confirmed: true } });
  assert.equal(applied.status, 200);
  const body = await applied.json();
  assert.equal(body.status, 'applied');
  assert.equal(body.action.toolType, 'goal_breakdown_apply');
  assert.equal(body.action.undoable, true);
  assert.equal(body.result.created.length, 2);
  assert.equal((await repo.listGoals('uid-user-a', { level: 'month' })).length, 2);

  const undone = await worker.fetch(
    new Request(`http://worker.test/api/tools/actions/${body.action.id}/undo`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'CF-Connecting-IP': '203.0.113.1' },
    }),
    { ...ENV, DB: d1.db },
    {},
  );
  assert.equal(undone.status, 200);
  assert.equal((await repo.listGoals('uid-user-a', { level: 'month' })).length, 0, 'undo removes the created goals');
});

test('invalid input and invalid model JSON return safe 400 errors', { skip: d1Skip }, async () => {
  const token = await sign({ payload: { sub: 'uid-user-a' } });
  const cases = [
    {},
    { text: '' },
    { text: 42 },
    { text: 'x', date: '2026-02-30' },
    { modelProposal: 'not json' },
    { modelProposal: { kind: 'goal_breakdown', parentGoalId: 'g', children: [] } },
    { modelProposal: { kind: 'goal_breakdown', parentGoalId: 'g', children: [{ level: 'decade', title: 'X', periodStart: '2027-01-01', periodEnd: '2027-01-31' }] } },
  ];
  for (const body of cases) {
    const res = await call(token, { body });
    assert.equal(res.status, 400, JSON.stringify(body));
    const parsed = await res.json();
    assert.equal(parsed.error, 'invalid_input');
    assert.doesNotMatch(parsed.message, /sqlite|D1_ERROR|constraint failed/i);
  }
});
