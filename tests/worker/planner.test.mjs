// R4 events and habits API tests — month range, recurrence expansion and streaks.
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

const call = (token, { path, method = 'GET', body, headers = {} } = {}) => {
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

const EXAM = {
  title: 'Exam',
  startsAt: '2027-01-20T08:00:00.000Z',
  endsAt: '2027-01-20T10:00:00.000Z',
};

test('event and habit routes require auth', { skip: d1Skip }, async () => {
  assert.equal((await call(null, { path: '/api/events' })).status, 401);
  assert.equal((await call(null, { path: '/api/habits' })).status, 401);
});

test('an exam on 20 January appears in the month view and is user scoped', { skip: d1Skip }, async () => {
  const tokenA = await sign({ payload: { sub: 'uid-user-a' } });
  const tokenB = await sign({ payload: { sub: 'uid-user-b' } });

  const created = await call(tokenA, { path: '/api/events', method: 'POST', body: { ...EXAM, userId: 'uid-user-b' } });
  assert.equal(created.status, 201);
  const event = (await created.json()).event;
  assert.equal(event.title, 'Exam');
  assert.equal(event.userId, undefined);

  const month = await call(tokenA, { path: '/api/events?month=2027-01' });
  assert.equal(month.status, 200);
  const monthBody = await month.json();
  assert.deepEqual(monthBody.events.map((e) => e.id), [event.id]);
  assert.equal(monthBody.events[0].occurrenceDate, '2027-01-20');

  const emptyMonth = await (await call(tokenA, { path: '/api/events?month=2027-02' })).json();
  assert.deepEqual(emptyMonth.events, []);
  const otherUser = await (await call(tokenB, { path: '/api/events?month=2027-01' })).json();
  assert.deepEqual(otherUser.events, []);
});

test('a recurring event is expanded inside the month and stays bounded', { skip: d1Skip }, async () => {
  const tokenA = await sign({ payload: { sub: 'uid-user-a' } });
  const event = (await (await call(tokenA, {
    path: '/api/events', method: 'POST', body: { ...EXAM, title: 'Training', recurrence: 'weekly' },
  })).json()).event;

  const month = await (await call(tokenA, { path: '/api/events?month=2027-01' })).json();
  assert.equal(month.events.length, 2, 'Jan 20 and Jan 27');
  assert.deepEqual(month.events.map((e) => e.occurrenceDate), ['2027-01-20', '2027-01-27']);
  assert.ok(month.events.every((e) => e.id === event.id));
});

test('events update, delete and validate per user', { skip: d1Skip }, async () => {
  const tokenA = await sign({ payload: { sub: 'uid-user-a' } });
  const tokenB = await sign({ payload: { sub: 'uid-user-b' } });
  const event = (await (await call(tokenA, { path: '/api/events', method: 'POST', body: EXAM })).json()).event;

  const moved = await call(tokenA, {
    path: `/api/events/${event.id}`, method: 'PATCH', body: { title: 'Exam day' },
  });
  assert.equal(moved.status, 200);
  assert.equal((await moved.json()).event.title, 'Exam day');

  assert.equal((await call(tokenB, {
    path: `/api/events/${event.id}`, method: 'PATCH', body: { title: 'Stolen' },
  })).status, 404);
  assert.equal((await call(tokenB, { path: `/api/events/${event.id}`, method: 'DELETE' })).status, 404);

  for (const body of [{ ...EXAM, endsAt: '2027-01-20T07:00:00.000Z' }, { ...EXAM, startsAt: 'bad' }, { ...EXAM, recurrence: 'hourly' }]) {
    const res = await call(tokenA, { path: '/api/events', method: 'POST', body });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, 'invalid_input');
  }
  const badMonth = await call(tokenA, { path: '/api/events?month=2027-13' });
  assert.equal(badMonth.status, 400);

  assert.equal((await call(tokenA, { path: `/api/events/${event.id}`, method: 'DELETE' })).status, 200);
  assert.equal((await call(tokenA, { path: `/api/events/${event.id}` })).status, 404);
});

test('habits track check-ins, idempotency and a computed streak', { skip: d1Skip }, async () => {
  const tokenA = await sign({ payload: { sub: 'uid-user-a' } });
  const tokenB = await sign({ payload: { sub: 'uid-user-b' } });

  const created = await call(tokenA, {
    path: '/api/habits', method: 'POST', body: { title: 'Train', cadence: 'daily', targetPerPeriod: 1 },
  });
  assert.equal(created.status, 201);
  const habit = (await created.json()).habit;
  assert.equal(habit.userId, undefined);
  assert.deepEqual(habit.streak, { current: 0, best: 0 });

  for (const date of ['2026-12-12', '2026-12-13', '2026-12-14']) {
    const checkin = await call(tokenA, {
      path: `/api/habits/${habit.id}/checkin`, method: 'POST', body: { date },
    });
    assert.equal(checkin.status, 200);
    assert.equal((await checkin.json()).entry.entryDate, date);
  }
  const repeat = await call(tokenA, {
    path: `/api/habits/${habit.id}/checkin`, method: 'POST', body: { date: '2026-12-14' },
  });
  assert.equal(repeat.status, 200);

  const list = await (await call(tokenA, { path: '/api/habits?today=2026-12-14' })).json();
  assert.equal(list.habits.length, 1);
  assert.deepEqual(list.habits[0].streak, { current: 3, best: 3 });
  assert.equal(list.habits[0].entries.length, 3);
  assert.equal(list.habits[0].targetMet, true);

  assert.equal((await call(tokenB, { path: `/api/habits/${habit.id}/checkin`, method: 'POST', body: { date: '2026-12-14' } })).status, 404);
  assert.deepEqual((await (await call(tokenB, { path: '/api/habits' })).json()).habits, []);
});

test('habit and event input validation returns safe 400 errors', { skip: d1Skip }, async () => {
  const tokenA = await sign({ payload: { sub: 'uid-user-a' } });
  for (const body of [{ title: 'x', cadence: 'monthly' }, { title: 'x', targetPerPeriod: 9 }, { title: '' }]) {
    const res = await call(tokenA, { path: '/api/habits', method: 'POST', body });
    assert.equal(res.status, 400, JSON.stringify(body));
    const parsed = await res.json();
    assert.equal(parsed.error, 'invalid_input');
    assert.doesNotMatch(parsed.message, /sqlite|D1_ERROR|constraint failed/i);
  }
  const habit = (await (await call(tokenA, {
    path: '/api/habits', method: 'POST', body: { title: 'Read' },
  })).json()).habit;
  const badDate = await call(tokenA, {
    path: `/api/habits/${habit.id}/checkin`, method: 'POST', body: { date: '2026-02-30' },
  });
  assert.equal(badDate.status, 400);
  const badToday = await call(tokenA, { path: '/api/habits?today=2026-02-30' });
  assert.equal(badToday.status, 400);
});
