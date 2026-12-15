// R5 acceptance — the roadmap criteria, end to end on a REAL local D1 with a
// fake clock and a fake push service.
//
// 1. 7 mornings delivered once at the configured time.
// 2. Changing a time takes effect the next day.
// 3. A Sunday review arrives once.
// 4. Notifications never exceed the daily cap; quiet hours block sends.
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { dispatchNotifications } from '../../worker/src/notifications/dispatcher.js';
import { createNotificationsRepository } from '../../worker/src/notifications/repository.js';
import { createPlannerRepository } from '../../worker/src/planner/repository.js';
import { toBase64Url, fromBase64Url } from '../../worker/src/notifications/webpush.js';
import { localDateTimeToIso } from '../../worker/src/planner/rules.js';
import { startLocalD1, d1Available } from './d1-env.mjs';

const d1Skip = d1Available ? false : 'Wrangler unavailable; real local D1 not verified';
let d1;

const vapidPair = await crypto.subtle.generateKey(
  { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'],
);
const vapidJwk = await crypto.subtle.exportKey('jwk', vapidPair.privateKey);
const VAPID = {
  VAPID_PUBLIC_KEY: toBase64Url(new Uint8Array(await crypto.subtle.exportKey('raw', vapidPair.publicKey))),
  VAPID_PRIVATE_KEY: toBase64Url(fromBase64Url(vapidJwk.d)),
  VAPID_SUBJECT: 'mailto:owner@example.com',
};

async function newSubscription(endpoint) {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return {
    endpoint,
    p256dh: toBase64Url(pub),
    auth: toBase64Url(crypto.getRandomValues(new Uint8Array(16))),
  };
}

let repo;
let planner;
let pushCalls;

before(async () => { if (d1Available) d1 = await startLocalD1(); });
after(async () => { if (d1) await d1.stop(); });

beforeEach(async () => {
  await d1.reset();
  repo = createNotificationsRepository(d1.db);
  planner = createPlannerRepository(d1.db);
  await repo.addSubscription('uid-owner', await newSubscription('https://push.example/send/owner'));
  pushCalls = [];
});

afterEach(() => {});

function fakeFetch() {
  return async (url, options = {}) => {
    if (String(url).startsWith('https://api.open-meteo.com/')) {
      return new Response(JSON.stringify({ current: { temperature_2m: 15, weather_code: 0 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    pushCalls.push(String(url));
    return new Response(null, { status: 201 });
  };
}

const ENV = () => ({ DB: d1.db, ...VAPID });
const iso = localDateTimeToIso;

test('R5 acceptance: 7 mornings arrive once and the Sunday review arrives once', { skip: d1Skip }, async () => {
  const fetchImpl = fakeFetch();
  const dates = [
    '2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17',
    '2026-12-18', '2026-12-19', '2026-12-20',
  ];

  for (const date of dates) {
    // Two cron runs inside the 06:00 window: the retry must send nothing.
    await dispatchNotifications(ENV(), { now: iso(date, '06:00'), fetchImpl });
    await dispatchNotifications(ENV(), { now: iso(date, '06:07'), fetchImpl });
    const logs = await repo.listNotifications('uid-owner', { localDate: date });
    assert.equal(logs.filter((n) => n.kind === 'briefing').length, 1, `one briefing on ${date}`);
  }

  // Sunday 18:00 review, repeated at 18:07.
  await dispatchNotifications(ENV(), { now: iso('2026-12-20', '18:00'), fetchImpl });
  await dispatchNotifications(ENV(), { now: iso('2026-12-20', '18:07'), fetchImpl });

  const all = await repo.listNotifications('uid-owner', { limit: 100 });
  assert.equal(all.filter((n) => n.kind === 'briefing').length, 7);
  assert.equal(all.filter((n) => n.kind === 'weekly_review').length, 1);
  assert.equal(all.length, 8);
  assert.equal(pushCalls.length, 8, 'one push per delivered notification');
  assert.ok(all.every((n) => n.status === 'sent'));
});

test('R5 acceptance: changing a time takes effect next day', { skip: d1Skip }, async () => {
  const fetchImpl = fakeFetch();

  // Monday briefing goes out at the default 06:00.
  await dispatchNotifications(ENV(), { now: iso('2026-12-14', '06:00'), fetchImpl });
  assert.equal((await repo.listNotifications('uid-owner', { localDate: '2026-12-14' })).length, 1);

  // At 07:00 the user moves every briefing to 09:00.
  const allAtNine = { 0: '09:00', 1: '09:00', 2: '09:00', 3: '09:00', 4: '09:00', 5: '09:00', 6: '09:00' };
  await repo.updateSettings('uid-owner', { briefingWeekdayTimes: allAtNine });

  // Same day: no second briefing, even at the new time.
  const sameDay = await dispatchNotifications(ENV(), { now: iso('2026-12-14', '09:00'), fetchImpl });
  assert.equal(sameDay.sent, 0);
  assert.equal((await repo.listNotifications('uid-owner', { localDate: '2026-12-14' })).length, 1);

  // Next day: nothing at the old 06:00, one briefing at the new 09:00.
  const oldTime = await dispatchNotifications(ENV(), { now: iso('2026-12-15', '06:00'), fetchImpl });
  assert.equal(oldTime.sent, 0);
  const newTime = await dispatchNotifications(ENV(), { now: iso('2026-12-15', '09:00'), fetchImpl });
  assert.equal(newTime.sent, 1);
  const again = await dispatchNotifications(ENV(), { now: iso('2026-12-15', '09:07'), fetchImpl });
  assert.equal(again.sent, 0);

  const tuesday = await repo.listNotifications('uid-owner', { localDate: '2026-12-15' });
  assert.deepEqual(tuesday.map((n) => [n.kind, n.slot]), [['briefing', '09:00']]);
});

test('R5 acceptance: the daily cap holds across reviews, proposals and inbox', { skip: d1Skip }, async () => {
  const fetchImpl = fakeFetch();
  await repo.updateSettings('uid-owner', {
    dailyCap: 2,
    weeklyReviewTime: '06:00',
  });
  await planner.createTask('uid-owner', {
    id: 'missed-1', title: 'Missed task', status: 'todo', scheduledDate: '2026-12-10',
  });
  await planner.createTask('uid-owner', { title: 'Inbox item', isInbox: true });

  // Sunday 06:00: briefing and weekly review are due together; the cap is 2.
  await dispatchNotifications(ENV(), { now: iso('2026-12-13', '06:00'), fetchImpl });
  // 21:00: the inbox batch and the missed-task proposal must not push past the cap.
  await dispatchNotifications(ENV(), { now: iso('2026-12-13', '21:00'), fetchImpl });

  const logs = await repo.listNotifications('uid-owner', { localDate: '2026-12-13' });
  assert.equal(logs.length, 2, 'notifications never exceed the daily cap');
  assert.deepEqual(logs.map((n) => n.kind).sort(), ['briefing', 'weekly_review']);
  assert.equal(await repo.countNotifications('uid-owner', '2026-12-13'), 2);
  assert.equal(pushCalls.length, 2);
});

test('R5 acceptance: quiet hours block every notification kind', { skip: d1Skip }, async () => {
  const fetchImpl = fakeFetch();
  await planner.createTask('uid-owner', {
    title: 'Late task', status: 'todo', scheduledDate: '2026-12-14',
    startAt: iso('2026-12-14', '23:05'), endsAt: iso('2026-12-14', '23:30'),
  });
  await planner.createTask('uid-owner', {
    title: 'Old task', status: 'todo', scheduledDate: '2026-12-10',
  });
  const quiet = await dispatchNotifications(ENV(), { now: iso('2026-12-14', '23:00'), fetchImpl });
  assert.equal(quiet.sent, 0);
  assert.equal(quiet.failed, 0);
  assert.equal(pushCalls.length, 0);
  assert.equal((await repo.listNotifications('uid-owner')).length, 0);
  assert.deepEqual(await repo.listProposals('uid-owner'), [], 'no proposal is created during quiet hours');
});

test('R5 acceptance: another user receives none of the owner notifications', { skip: d1Skip }, async () => {
  const fetchImpl = fakeFetch();
  await repo.addSubscription('uid-other', await newSubscription('https://push.example/send/other'));
  await repo.updateSettings('uid-other', {
    briefingEnabled: false, weeklyReviewEnabled: false,
    monthlyReviewEnabled: false, yearlyReviewEnabled: false,
  });
  await dispatchNotifications(ENV(), { now: iso('2026-12-14', '06:00'), fetchImpl });
  assert.deepEqual(pushCalls, ['https://push.example/send/owner']);
  assert.deepEqual(await repo.listNotifications('uid-other'), []);
  assert.equal((await repo.listNotifications('uid-owner')).length, 1);
});
