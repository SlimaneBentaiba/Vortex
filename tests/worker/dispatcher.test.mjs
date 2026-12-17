// R5 dispatcher tests against a REAL local D1 with a fake clock and fake push.
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../../worker/src/index.js';
import { dispatchNotifications } from '../../worker/src/notifications/dispatcher.js';
import { createNotificationsRepository } from '../../worker/src/notifications/repository.js';
import { createPlannerRepository } from '../../worker/src/planner/repository.js';
import { toBase64Url, fromBase64Url } from '../../worker/src/notifications/webpush.js';
import { localDateTimeToIso } from '../../worker/src/planner/rules.js';
import { startLocalD1, d1Available } from '../d1/d1-env.mjs';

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

async function newSubscription() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return {
    endpoint: 'https://push.example/send/abc123',
    p256dh: toBase64Url(pub),
    auth: toBase64Url(crypto.getRandomValues(new Uint8Array(16))),
    userAgent: 'Test',
  };
}

before(async () => { if (d1Available) d1 = await startLocalD1(); });
after(async () => { if (d1) await d1.stop(); });

let repo;
let planner;
let sub;
let realFetch;
let pushCalls;

beforeEach(async () => {
  realFetch = globalThis.fetch;
  pushCalls = [];
  if (!d1) return;
  await d1.reset();
  repo = createNotificationsRepository(d1.db);
  planner = createPlannerRepository(d1.db);
  sub = await newSubscription();
  await repo.addSubscription('u1', sub);
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

function makeFetch({ weather = { temperature: 14, weather_code: 1 }, pushStatus = 201 } = {}) {
  return async (url, options = {}) => {
    if (String(url).startsWith('https://api.open-meteo.com/')) {
      return new Response(JSON.stringify({ current: weather }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    pushCalls.push({ url: String(url), options });
    return new Response(null, { status: pushStatus });
  };
}

const ENV = () => ({ DB: d1.db, ...VAPID });
const iso = localDateTimeToIso;

test('the Worker exports a scheduled handler', () => {
  assert.equal(typeof worker.scheduled, 'function');
});

test('Monday 06:00 sends one encrypted briefing and a repeat run sends nothing', { skip: d1Skip }, async () => {
  const now = iso('2026-12-14', '06:00');
  const fetchImpl = makeFetch();
  const first = await dispatchNotifications(ENV(), { now, fetchImpl });
  assert.equal(first.sent, 1);
  assert.equal(pushCalls.length, 1);
  const { url, options } = pushCalls[0];
  assert.equal(url, sub.endpoint);
  assert.equal(options.method, 'POST');
  assert.match(options.headers.Authorization, /^vapid t=.+, k=.+$/);
  assert.equal(options.headers['Content-Encoding'], 'aes128gcm');
  assert.ok(options.body instanceof Uint8Array && options.body.length > 100);

  const log = await repo.listNotifications('u1', { localDate: '2026-12-14' });
  assert.equal(log.length, 1);
  assert.equal(log[0].kind, 'briefing');
  assert.equal(log[0].slot, '06:00');
  assert.equal(log[0].status, 'sent');
  assert.equal(log[0].sentAt, now);

  const second = await dispatchNotifications(ENV(), { now: iso('2026-12-14', '06:07'), fetchImpl });
  assert.equal(second.sent, 0);
  assert.equal(pushCalls.length, 1, 'the retried cron must not send twice');
  assert.equal((await repo.listNotifications('u1', { localDate: '2026-12-14' })).length, 1);
});

test('quiet hours and the daily cap block all sends', { skip: d1Skip }, async () => {
  const quiet = await dispatchNotifications(ENV(), { now: iso('2026-12-14', '23:00'), fetchImpl: makeFetch() });
  assert.equal(quiet.sent, 0);
  assert.equal(pushCalls.length, 0);
  assert.equal((await repo.countNotifications('u1', '2026-12-14')), 0);

  await repo.updateSettings('u1', { dailyCap: 1 });
  await repo.recordNotification('u1', {
    kind: 'reminder', localDate: '2026-12-14', slot: '06:00', dedupeKey: 'reminder:2026-12-14:06:00', status: 'sent',
  });
  const capped = await dispatchNotifications(ENV(), { now: iso('2026-12-14', '06:00'), fetchImpl: makeFetch() });
  assert.equal(capped.sent, 0);
  assert.equal(pushCalls.length, 0);
  assert.equal(await repo.countNotifications('u1', '2026-12-14'), 1);
});

test('the Sunday review arrives once at 18:00', { skip: d1Skip }, async () => {
  const now = iso('2026-12-13', '18:00');
  const fetchImpl = makeFetch();
  const sunday = await dispatchNotifications(ENV(), { now, fetchImpl });
  assert.equal(sunday.sent, 1);
  const log = await repo.listNotifications('u1', { localDate: '2026-12-13' });
  assert.deepEqual(log.map((n) => [n.kind, n.slot, n.dedupeKey]), [['weekly_review', '18:00', 'weekly_review:2026-12-13']]);
  assert.equal(pushCalls.length, 1);

  const again = await dispatchNotifications(ENV(), { now: iso('2026-12-13', '18:15'), fetchImpl });
  assert.equal(again.sent, 0);
  assert.equal(pushCalls.length, 1);
  // Monday 18:00 is not a review day.
  const monday = await dispatchNotifications(ENV(), { now: iso('2026-12-14', '18:00'), fetchImpl });
  assert.equal(monday.sent, 0);
});

test('without a subscription or VAPID keys nothing is logged', { skip: d1Skip }, async () => {
  await repo.deleteSubscription('u1', (await repo.listSubscriptions('u1'))[0].id);
  const noSub = await dispatchNotifications(ENV(), { now: iso('2026-12-14', '06:00'), fetchImpl: makeFetch() });
  assert.equal(noSub.sent, 0);
  assert.equal(await repo.countNotifications('u1', '2026-12-14'), 0);

  await repo.addSubscription('u1', sub);
  const noVapid = await dispatchNotifications({ DB: d1.db }, { now: iso('2026-12-14', '06:00'), fetchImpl: makeFetch() });
  assert.equal(noVapid.sent, 0);
  assert.equal(await repo.countNotifications('u1', '2026-12-14'), 0);
});

test('push failures are counted and a failed send is recorded once', { skip: d1Skip }, async () => {
  const now = iso('2026-12-14', '06:00');
  const failed = await dispatchNotifications(ENV(), { now, fetchImpl: makeFetch({ pushStatus: 500 }) });
  assert.equal(failed.failed, 1);
  const log = await repo.listNotifications('u1', { localDate: '2026-12-14' });
  assert.equal(log[0].status, 'failed');
  assert.equal(log[0].sentAt, null);
  const active = await repo.listSubscriptions('u1', { activeOnly: false });
  assert.equal(active[0].failureCount, 1);

  const retry = await dispatchNotifications(ENV(), { now, fetchImpl: makeFetch() });
  assert.equal(retry.sent, 0, 'the failed send is not retried in the same slot');
  assert.equal(pushCalls.length, 1);
});

test('a reminder fires within 10 minutes of a task start', { skip: d1Skip }, async () => {
  const start = iso('2026-12-14', '14:30');
  await planner.createTask('u1', {
    title: 'SECRET-TASK', status: 'todo', scheduledDate: '2026-12-14',
    startAt: start, endsAt: iso('2026-12-14', '15:00'),
  });
  const reminder = await dispatchNotifications(ENV(), { now: iso('2026-12-14', '14:20'), fetchImpl: makeFetch() });
  assert.equal(reminder.sent, 1);
  const log = await repo.listNotifications('u1', { localDate: '2026-12-14' });
  assert.equal(log.length, 1);
  assert.equal(log[0].kind, 'reminder');
  assert.equal(log[0].dedupeKey, 'reminder:2026-12-14:14:15');
});

test('a missed task creates one reschedule proposal and one notification', { skip: d1Skip }, async () => {
  await planner.createTask('u1', {
    id: 't1', title: 'SECRET-MISSED', status: 'todo', scheduledDate: '2026-12-10',
  });
  const first = await dispatchNotifications(ENV(), { now: iso('2026-12-14', '10:00'), fetchImpl: makeFetch() });
  assert.equal(first.sent, 1);
  const proposals = await repo.listProposals('u1');
  assert.equal(proposals.length, 1);
  assert.equal(proposals[0].taskId, 't1');
  assert.equal(proposals[0].fromDate, '2026-12-10');
  assert.equal(proposals[0].toDate, '2026-12-19');
  const log = await repo.listNotifications('u1', { localDate: '2026-12-14' });
  assert.equal(log.length, 1);
  assert.equal(log[0].kind, 'proposal');

  const second = await dispatchNotifications(ENV(), { now: iso('2026-12-14', '10:15'), fetchImpl: makeFetch() });
  assert.equal(second.sent, 0);
  assert.equal((await repo.listProposals('u1')).length, 1, 'no duplicate proposal');
  assert.equal(pushCalls.length, 1);
});

test('the nightly inbox batch sends counts only at 21:00', { skip: d1Skip }, async () => {
  await planner.createTask('u1', { title: 'SECRET-INBOX today', isInbox: true });
  const early = await dispatchNotifications(ENV(), { now: iso('2026-12-14', '20:00'), fetchImpl: makeFetch() });
  assert.equal(early.sent, 0);
  const night = await dispatchNotifications(ENV(), { now: iso('2026-12-14', '21:00'), fetchImpl: makeFetch() });
  assert.equal(night.sent, 1);
  const log = await repo.listNotifications('u1', { localDate: '2026-12-14' });
  assert.equal(log[0].kind, 'inbox');
  assert.equal(log[0].dedupeKey, 'inbox:2026-12-14');
});

test('users only receive their own notifications', { skip: d1Skip }, async () => {
  const otherSub = await newSubscription();
  otherSub.endpoint = 'https://push.example/send/other';
  await repo.addSubscription('u2', otherSub);
  await repo.updateSettings('u2', { briefingEnabled: false, weeklyReviewEnabled: false, monthlyReviewEnabled: false, yearlyReviewEnabled: false });
  await dispatchNotifications(ENV(), { now: iso('2026-12-14', '06:00'), fetchImpl: makeFetch() });
  assert.deepEqual(pushCalls.map((c) => c.url), [sub.endpoint]);
  assert.deepEqual(await repo.listNotifications('u2'), []);
  assert.equal((await repo.listNotifications('u1')).length, 1);
});
