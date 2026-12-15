// R5: notifications repository against a REAL local D1 database (workerd via Wrangler).
// Covers settings, push subscriptions, the idempotent send log and proposals.
// Nothing here contacts Cloudflare.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { createNotificationsRepository } from '../../worker/src/notifications/repository.js';
import { createPlannerRepository } from '../../worker/src/planner/repository.js';
import { startLocalD1, d1Available } from './d1-env.mjs';

const NOW = '2026-12-14T10:00:00.000Z';
const ENDPOINT = 'https://push.example/send/abc123';
const KEY = 'BOrT8Yt3p2wZ0k4mN6qR8sV1xY5aC7eG9jL2hK4fD6';

let seq = 0;
const nextId = (prefix) => `${prefix}_${++seq}`;

if (!d1Available) {
  test('R5 notifications repository on real local D1', { skip: 'wrangler is not installed (run npm install); D1 behaviour was NOT verified' }, () => {});
} else {
  let env;
  before(async () => { env = await startLocalD1(); });
  after(async () => { await env?.stop(); });

  let repo;
  let tasks;
  beforeEach(async () => {
    await env.reset();
    seq = 0;
    repo = createNotificationsRepository(env.db, { now: () => NOW, newId: nextId });
    tasks = createPlannerRepository(env.db, { now: () => NOW, newId: nextId });
  });

  const expectCode = async (promise, code) => {
    await assert.rejects(promise, (err) => {
      assert.equal(err.code, code);
      assert.doesNotMatch(err.message, /sqlite|D1_ERROR|constraint failed/i);
      return true;
    });
  };

  // ---- Settings ----

  test('R5: settings return the approved defaults without a stored row', async () => {
    const settings = await repo.getSettings('u1');
    assert.equal(settings.userId, 'u1');
    assert.equal(settings.timezone, 'Africa/Algiers');
    assert.equal(settings.briefingEnabled, true);
    assert.equal(settings.dailyCap, 4);
    assert.equal(settings.quietStart, '22:00');
    assert.equal(settings.quietEnd, '06:00');
    assert.equal(settings.weeklyReviewTime, '18:00');
    assert.equal(settings.briefingWeekdayTimes['0'], '06:00');
    assert.deepEqual(settings.briefingSections, ['priorities', 'events', 'habits', 'weather', 'inbox']);

    const other = await repo.getSettings('u2');
    other.briefingSections.length = 1;
    assert.equal((await repo.getSettings('u1')).briefingSections.length, 5, 'defaults must not be shared');
  });

  test('R5: updating settings persists a partial patch and merges weekday times per user', async () => {
    const saved = await repo.updateSettings('u1', {
      dailyCap: 2,
      briefingWeekdayTimes: { 0: '09:00', 1: '07:00' },
      briefingSections: ['priorities', 'weather'],
      weatherPlace: 'Oran',
      weatherLat: 35.69,
      weatherLon: -0.63,
    });
    assert.equal(saved.dailyCap, 2);
    assert.equal(saved.briefingWeekdayTimes['0'], '09:00');
    assert.equal(saved.briefingWeekdayTimes['1'], '07:00');
    assert.equal(saved.briefingWeekdayTimes['2'], '06:00');
    assert.deepEqual(saved.briefingSections, ['priorities', 'weather']);
    assert.equal(saved.weatherPlace, 'Oran');

    const reloaded = await repo.getSettings('u1');
    assert.equal(reloaded.dailyCap, 2);
    assert.equal(reloaded.briefingWeekdayTimes['0'], '09:00');

    const other = await repo.getSettings('u2');
    assert.equal(other.dailyCap, 4);
    assert.equal(other.briefingWeekdayTimes['0'], '06:00');
  });

  test('R5: settings validation rejects bad times, sections, caps and time zones', async () => {
    await expectCode(repo.updateSettings('u1', { briefingWeekdayTimes: { 0: '24:00' } }), 'invalid_input');
    await expectCode(repo.updateSettings('u1', { briefingWeekdayTimes: { 9: '06:00' } }), 'invalid_input');
    await expectCode(repo.updateSettings('u1', { briefingSections: ['email'] }), 'invalid_input');
    await expectCode(repo.updateSettings('u1', { briefingSections: ['events', 'events'] }), 'invalid_input');
    await expectCode(repo.updateSettings('u1', { briefingSections: [] }), 'invalid_input');
    await expectCode(repo.updateSettings('u1', { dailyCap: 0 }), 'invalid_input');
    await expectCode(repo.updateSettings('u1', { dailyCap: 21 }), 'invalid_input');
    await expectCode(repo.updateSettings('u1', { quietStart: '9:00' }), 'invalid_input');
    await expectCode(repo.updateSettings('u1', { timezone: 'Europe/Paris' }), 'invalid_input');
    await expectCode(repo.updateSettings('u1', { userId: 'u2' }), 'invalid_input');
    assert.equal((await repo.getSettings('u1')).dailyCap, 4, 'rejected patches must store nothing');
  });

  // ---- Push subscriptions ----

  test('R5: a subscription is created, re-subscribed by endpoint, listed and deleted per user', async () => {
    const created = await repo.addSubscription('u1', {
      endpoint: ENDPOINT, p256dh: KEY, auth: 'auth-key-123', userAgent: 'Android',
    });
    assert.equal(created.userId, 'u1');
    assert.equal(created.failureCount, 0);
    assert.equal(created.disabledAt, null);

    // The same browser subscribes again with fresh keys: same row, keys replaced.
    const again = await repo.addSubscription('u1', {
      endpoint: ENDPOINT, p256dh: `${KEY}x`, auth: 'auth-key-456',
    });
    assert.equal(again.id, created.id);
    assert.equal(again.auth, 'auth-key-456');
    assert.equal(again.userAgent, null);
    assert.equal((await repo.listSubscriptions('u1')).length, 1);

    assert.deepEqual(await repo.listSubscriptions('u2'), []);
    assert.equal(await repo.deleteSubscription('u2', created.id), false);
    assert.equal(await repo.deleteSubscription('u1', created.id), true);
    assert.deepEqual(await repo.listSubscriptions('u1'), []);
  });

  test('R5: five failed deliveries disable an endpoint and a success re-enables it', async () => {
    const sub = await repo.addSubscription('u1', { endpoint: ENDPOINT, p256dh: KEY, auth: 'auth-key-123' });
    for (let i = 0; i < 4; i += 1) {
      const row = await repo.recordDeliveryResult('u1', sub.id, { ok: false });
      assert.equal(row.disabledAt, null, `failure ${i + 1} must not disable yet`);
    }
    const expired = await repo.recordDeliveryResult('u1', sub.id, { ok: false });
    assert.equal(expired.failureCount, 5);
    assert.equal(expired.disabledAt, NOW);
    assert.deepEqual(await repo.listSubscriptions('u1'), []);
    assert.equal((await repo.listSubscriptions('u1', { activeOnly: false })).length, 1);

    const recovered = await repo.recordDeliveryResult('u1', sub.id, { ok: true });
    assert.equal(recovered.failureCount, 0);
    assert.equal(recovered.disabledAt, null);
    assert.equal(recovered.lastSuccessAt, NOW);
    assert.equal((await repo.listSubscriptions('u1')).length, 1);
    assert.equal(await repo.recordDeliveryResult('u2', sub.id, { ok: true }), null);
  });

  test('R5: subscription validation rejects insecure or malformed input', async () => {
    await expectCode(repo.addSubscription('u1', { endpoint: 'http://push.example/abc', p256dh: KEY, auth: 'auth-key-123' }), 'invalid_input');
    await expectCode(repo.addSubscription('u1', { endpoint: 'not a url', p256dh: KEY, auth: 'auth-key-123' }), 'invalid_input');
    await expectCode(repo.addSubscription('u1', { endpoint: ENDPOINT, p256dh: 'short', auth: 'auth-key-123' }), 'invalid_input');
    await expectCode(repo.addSubscription('u1', { endpoint: ENDPOINT, p256dh: KEY, auth: 'bad key!' }), 'invalid_input');
  });

  // ---- Send log ----

  test('R5: a dedupe key sends once per user and counts toward the day', async () => {
    const key = 'briefing:2026-12-14:06:00';
    const first = await repo.recordNotification('u1', {
      kind: 'briefing', localDate: '2026-12-14', slot: '06:00', dedupeKey: key, status: 'sent', sentAt: NOW,
    });
    assert.equal(first.created, true);
    assert.equal(first.entry.status, 'sent');

    const second = await repo.recordNotification('u1', {
      kind: 'briefing', localDate: '2026-12-14', slot: '06:00', dedupeKey: key, status: 'sent', sentAt: NOW,
    });
    assert.equal(second.created, false, 'a retried cron must not send twice');
    assert.equal(second.entry.id, first.entry.id);
    assert.equal(await repo.hasNotification('u1', key), true);
    assert.equal(await repo.countNotifications('u1', '2026-12-14'), 1);
    assert.equal(await repo.countNotifications('u1', '2026-12-15'), 0);

    const otherUser = await repo.recordNotification('u2', {
      kind: 'briefing', localDate: '2026-12-14', slot: '06:00', dedupeKey: key, status: 'sent',
    });
    assert.equal(otherUser.created, true, 'the same key belongs to each user separately');
    assert.equal(await repo.countNotifications('u1', '2026-12-14'), 1);
    assert.equal(await repo.countNotifications('u2', '2026-12-14'), 1);
  });

  test('R5: the send log rejects invalid kinds, dates, slots and keys', async () => {
    const base = { kind: 'briefing', localDate: '2026-12-14', slot: '06:00', dedupeKey: 'briefing:2026-12-14:06:00' };
    await expectCode(repo.recordNotification('u1', { ...base, kind: 'spam' }), 'invalid_input');
    await expectCode(repo.recordNotification('u1', { ...base, localDate: '2026-02-30' }), 'invalid_input');
    await expectCode(repo.recordNotification('u1', { ...base, slot: '6:00' }), 'invalid_input');
    await expectCode(repo.recordNotification('u1', { ...base, dedupeKey: 'bad key' }), 'invalid_input');
    await expectCode(repo.recordNotification('u1', { ...base, status: 'unknown' }), 'invalid_input');
    await expectCode(repo.countNotifications('u1', 'nope'), 'invalid_input');
  });

  test('R5: the send log lists newest first and isolates users', async () => {
    await repo.recordNotification('u1', {
      kind: 'briefing', localDate: '2026-12-14', slot: '06:00', dedupeKey: 'briefing:2026-12-14:06:00', sentAt: NOW,
    });
    await repo.recordNotification('u1', {
      kind: 'weekly_review', localDate: '2026-12-13', slot: '18:00', dedupeKey: 'weekly:2026-12-13', sentAt: NOW,
    });
    const list = await repo.listNotifications('u1');
    assert.equal(list.length, 2);
    assert.deepEqual(await repo.listNotifications('u2'), []);
    assert.deepEqual((await repo.listNotifications('u1', { localDate: '2026-12-13' })).map((n) => n.kind), ['weekly_review']);
  });

  // ---- Proposals ----

  test('R5: a reschedule proposal is user scoped and follows its task', async () => {
    const task = await tasks.createTask('u1', { id: 't1', title: 'Train', scheduledDate: '2026-12-14' });
    const proposal = await repo.createProposal('u1', {
      taskId: task.id, fromDate: '2026-12-14', toDate: '2026-12-19', reason: 'missed twice',
    });
    assert.equal(proposal.status, 'proposed');
    assert.equal(proposal.taskId, 't1');
    assert.deepEqual((await repo.listProposals('u1')).map((p) => p.id), [proposal.id]);
    assert.deepEqual(await repo.listProposals('u2'), []);
    assert.equal(await repo.getProposal('u2', proposal.id), null);

    await tasks.deleteTask('u1', 't1');
    assert.equal(await repo.getProposal('u1', proposal.id), null, 'the proposal must go with its task');
  });

  test('R5: a proposal rejects another user\'s task and impossible dates', async () => {
    await tasks.createTask('u1', { id: 't1', title: 'Private', scheduledDate: '2026-12-14' });
    await expectCode(repo.createProposal('u2', {
      taskId: 't1', fromDate: '2026-12-14', toDate: '2026-12-19', reason: 'x',
    }), 'referenced');
    await expectCode(repo.createProposal('u1', {
      taskId: 't1', fromDate: '2026-12-14', toDate: '2026-12-14', reason: 'x',
    }), 'invalid_input');
    await expectCode(repo.createProposal('u1', {
      taskId: 't1', fromDate: '2026-02-30', toDate: '2026-03-01', reason: 'x',
    }), 'invalid_input');
    await expectCode(repo.createProposal('u1', {
      taskId: 't1', fromDate: '2026-12-14', toDate: '2026-12-19', reason: '',
    }), 'invalid_input');
    await expectCode(repo.createProposal('u1', {
      taskId: 't1', fromDate: '2026-12-14', toDate: '2026-12-19', reason: 'x', kind: 'delete',
    }), 'invalid_input');
  });

  test('R5: proposals can be listed by status', async () => {
    const task = await tasks.createTask('u1', { id: 't1', title: 'Train', scheduledDate: '2026-12-14' });
    await repo.createProposal('u1', { taskId: task.id, fromDate: '2026-12-14', toDate: '2026-12-19', reason: 'x' });
    assert.equal((await repo.listProposals('u1', { status: 'proposed' })).length, 1);
    assert.deepEqual(await repo.listProposals('u1', { status: 'accepted' }), []);
    await expectCode(repo.listProposals('u1', { status: 'spam' }), 'invalid_input');
  });
}
