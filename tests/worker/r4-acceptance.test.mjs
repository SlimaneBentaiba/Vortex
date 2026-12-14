// R4 acceptance — the roadmap criteria, end to end against a REAL local D1.
//
// 1. "exam on 20 January" appears in the month view.
// 2. A day plan can be edited and no longer overloads the day.
// 3. A yearly goal shows its children and computed progress.
// 4. My Day never shows more than 3 priorities.
// Every path is user-scoped.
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

const call = (token, { path, method = 'GET', body } = {}) => {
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

test('R4 acceptance: exam on 20 January appears in the month view', { skip: d1Skip }, async () => {
  const token = await sign('uid-owner');
  const proposal = await (await call(token, {
    path: '/api/planner/propose', method: 'POST', body: { text: 'exam on 20 January', date: '2026-12-14' },
  })).json();
  assert.equal(proposal.proposal.kind, 'event');
  assert.equal(proposal.proposal.proposal.date, '2027-01-20');

  // The user confirms: only now is the event written.
  const created = await call(token, {
    path: '/api/events',
    method: 'POST',
    body: {
      title: proposal.proposal.proposal.title,
      startsAt: '2027-01-19T23:00:00.000Z',
      endsAt: '2027-01-20T23:00:00.000Z',
      allDay: true,
    },
  });
  assert.equal(created.status, 201);

  const month = await (await call(token, { path: '/api/events?month=2027-01' })).json();
  assert.equal(month.events.length, 1);
  assert.equal(month.events[0].occurrenceDate, '2027-01-20');
  assert.equal(month.events[0].title, 'Exam');
});

test('R4 acceptance: a yearly goal shows children and computed progress', { skip: d1Skip }, async () => {
  const token = await sign('uid-owner');
  const year = (await (await call(token, {
    path: '/api/goals',
    method: 'POST',
    body: { level: 'year', title: 'Pass the exam', periodStart: '2026-01-01', periodEnd: '2026-12-31' },
  })).json()).goal;
  const month = (await (await call(token, {
    path: '/api/goals',
    method: 'POST',
    body: { level: 'month', title: 'January', periodStart: '2026-01-01', periodEnd: '2026-01-31', parentId: year.id },
  })).json()).goal;
  await call(token, {
    path: '/api/goals',
    method: 'POST',
    body: { level: 'week', title: 'Week 1', periodStart: '2026-01-05', periodEnd: '2026-01-11', parentId: month.id },
  });

  await call(token, { path: '/api/tasks', method: 'POST', body: { title: 'Revise', goalId: year.id, status: 'todo', scheduledDate: '2026-01-05' } });
  await call(token, { path: '/api/tasks', method: 'POST', body: { title: 'Mock exam', goalId: month.id, status: 'done', scheduledDate: '2026-01-12' } });

  const progress = await (await call(token, { path: `/api/goals/${year.id}/progress` })).json();
  assert.equal(progress.progress.total, 2);
  assert.equal(progress.progress.done, 1);
  assert.equal(progress.progress.percent, 50);
  assert.equal(progress.progress.children.length, 1);
  assert.equal(progress.progress.children[0].goalId, month.id);
});

test('R4 acceptance: My Day never shows more than 3 priorities', { skip: d1Skip }, async () => {
  const token = await sign('uid-owner');
  const date = '2026-12-14';
  for (const [index, priority] of [1, 2, 3, null].entries()) {
    await call(token, {
      path: '/api/tasks', method: 'POST',
      body: { title: `Task ${index}`, scheduledDate: date, priority, estimateMinutes: 30 },
    });
  }
  const today = await (await call(token, { path: `/api/tasks/today?date=${date}` })).json();
  assert.equal(today.priorities.length, 3);
  assert.equal(today.hiddenCount, 1);
  assert.equal(today.openCount, 4);
});

test('R4 acceptance: an overloaded day plan can be edited until it fits', { skip: d1Skip }, async () => {
  const token = await sign('uid-owner');
  const date = '2026-12-14';
  const first = (await (await call(token, {
    path: '/api/tasks', method: 'POST',
    body: { title: 'Long block', scheduledDate: date, priority: 1, estimateMinutes: 100 },
  })).json()).task;
  await call(token, {
    path: '/api/tasks', method: 'POST',
    body: { title: 'Second block', scheduledDate: date, priority: 2, estimateMinutes: 100 },
  });

  const plan = (await (await call(token, {
    path: '/api/planner/propose', method: 'POST',
    body: { text: 'plan my day', date, availableMinutes: 120 },
  })).json()).proposal;
  assert.equal(plan.proposal.overload.overloaded, true);
  assert.equal(plan.proposal.overload.excessMinutes, 80);

  const edited = await call(token, {
    path: `/api/tasks/${first.id}`, method: 'PATCH', body: { estimateMinutes: 20 },
  });
  assert.equal(edited.status, 200);

  const after = await (await call(token, { path: `/api/tasks/today?date=${date}&availableMinutes=120` })).json();
  assert.equal(after.overload.overloaded, false);
  assert.equal(after.overload.plannedMinutes, 120);
});

test('R4 acceptance: another user sees none of the plans', { skip: d1Skip }, async () => {
  const owner = await sign('uid-owner');
  const other = await sign('uid-other');
  await call(owner, { path: '/api/tasks', method: 'POST', body: { title: 'Private', scheduledDate: '2026-12-14', priority: 1 } });
  await call(owner, { path: '/api/goals', method: 'POST', body: { level: 'year', title: 'Private goal', periodStart: '2026-01-01', periodEnd: '2026-12-31' } });

  assert.deepEqual((await (await call(other, { path: '/api/tasks?date=2026-12-14' })).json()).tasks, []);
  assert.deepEqual((await (await call(other, { path: '/api/goals' })).json()).goals, []);
  assert.deepEqual((await (await call(other, { path: '/api/events?month=2026-12' })).json()).events, []);
  assert.deepEqual((await (await call(other, { path: '/api/habits' })).json()).habits, []);
  assert.deepEqual((await (await call(other, { path: '/api/tasks/today?date=2026-12-14' })).json()).priorities, []);
});
