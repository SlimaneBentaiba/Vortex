// R4: planner repository against a REAL local D1 database (workerd via Wrangler).
// Covers goals, tasks, events and habits. Nothing here contacts Cloudflare.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { createPlannerRepository } from '../../worker/src/planner/repository.js';
import { startLocalD1, d1Available } from './d1-env.mjs';

const NOW = '2026-12-14T10:00:00.000Z';

let seq = 0;
const nextId = (prefix) => `${prefix}_${++seq}`;

if (!d1Available) {
  test('R4 planner repository on real local D1', { skip: 'wrangler is not installed (run npm install); D1 behaviour was NOT verified' }, () => {});
} else {
  let env;
  before(async () => { env = await startLocalD1(); });
  after(async () => { await env?.stop(); });

  let repo;
  beforeEach(async () => {
    await env.reset();
    seq = 0;
    repo = createPlannerRepository(env.db, { now: () => NOW, newId: nextId });
  });

  const goal = (over = {}) => ({
    level: 'year', title: 'Pass the exam', periodStart: '2026-01-01', periodEnd: '2026-12-31', ...over,
  });
  const task = (over = {}) => ({ title: 'Revise chapter 1', scheduledDate: '2026-12-14', ...over });
  const event = (over = {}) => ({
    title: 'Exam', startsAt: '2027-01-20T08:00:00.000Z', endsAt: '2027-01-20T10:00:00.000Z', ...over,
  });
  const habit = (over = {}) => ({ title: 'Train', cadence: 'weekly', targetPerPeriod: 3, ...over });

  const expectCode = async (promise, code) => {
    await assert.rejects(promise, (err) => {
      assert.equal(err.code, code);
      assert.doesNotMatch(err.message, /sqlite|D1_ERROR|constraint failed/i);
      return true;
    });
  };

  // ---- Goals ----

  test('R4: createGoal stores a user-scoped goal and listGoals isolates users', async () => {
    const created = await repo.createGoal('u1', goal({ id: 'g1' }));
    assert.equal(created.id, 'g1');
    assert.equal(created.userId, 'u1');
    assert.equal(created.status, 'active');
    assert.deepEqual(await repo.getGoal('u2', 'g1'), null);
    await repo.createGoal('u2', goal({ id: 'g2' }));
    assert.deepEqual((await repo.listGoals('u1')).map((g) => g.id), ['g1']);
  });

  test('R4: a child goal must use the level directly below its parent', async () => {
    await repo.createGoal('u1', goal({ id: 'year' }));
    const month = await repo.createGoal('u1', goal({
      id: 'month', level: 'month', parentId: 'year', title: 'January', periodStart: '2026-01-01', periodEnd: '2026-01-31',
    }));
    assert.equal(month.parentId, 'year');
    await expectCode(repo.createGoal('u1', goal({
      id: 'bad', level: 'week', parentId: 'year', title: 'Bad', periodStart: '2026-01-05', periodEnd: '2026-01-11',
    })), 'invalid_input');
    await expectCode(repo.createGoal('u1', goal({ id: 'orphan', level: 'month', parentId: 'missing' })), 'not_found');
  });

  test('R4: the goal tree refuses cycles and cross-user parents', async () => {
    await repo.createGoal('u1', goal({ id: 'y' }));
    await repo.createGoal('u1', goal({ id: 'm', level: 'month', parentId: 'y', title: 'M', periodStart: '2026-01-01', periodEnd: '2026-01-31' }));
    await repo.createGoal('u1', goal({ id: 'w', level: 'week', parentId: 'm', title: 'W', periodStart: '2026-01-05', periodEnd: '2026-01-11' }));
    await expectCode(repo.updateGoal('u1', 'y', { parentId: 'w' }), 'cycle');
    await expectCode(repo.updateGoal('u1', 'm', { parentId: 'm' }), 'cycle');

    await repo.createGoal('u2', goal({ id: 'other-year' }));
    await expectCode(repo.updateGoal('u1', 'm', { parentId: 'other-year' }), 'not_found');
  });

  test('R4: deleting a goal with children or linked tasks is refused', async () => {
    await repo.createGoal('u1', goal({ id: 'y' }));
    await repo.createGoal('u1', goal({ id: 'm', level: 'month', parentId: 'y', title: 'M', periodStart: '2026-01-01', periodEnd: '2026-01-31' }));
    await expectCode(repo.deleteGoal('u1', 'y'), 'referenced');
    await repo.deleteGoal('u1', 'm');
    await repo.createGoal('u1', goal({ id: 'm2', level: 'month', parentId: 'y', title: 'M2', periodStart: '2026-02-01', periodEnd: '2026-02-28' }));
    await repo.createTask('u1', task({ goalId: 'y' }));
    await expectCode(repo.deleteGoal('u1', 'y'), 'referenced');
  });

  // ---- Tasks ----

  test('R4: tasks support quick capture, planning, updating and user isolation', async () => {
    const captured = await repo.captureTask('u1', { title: 'Call the dentist' });
    assert.equal(captured.isInbox, true);
    assert.equal(captured.status, 'todo');
    assert.deepEqual((await repo.listTasks('u1', { inbox: true })).map((t) => t.id), [captured.id]);

    const planned = await repo.updateTask('u1', captured.id, {
      isInbox: 0, scheduledDate: '2026-12-15', priority: 2,
    });
    assert.equal(planned.isInbox, false);
    assert.equal(planned.priority, 2);
    assert.deepEqual((await repo.listTasks('u1', { date: '2026-12-15' })).map((t) => t.id), [captured.id]);
    assert.deepEqual(await repo.listTasks('u2', { date: '2026-12-15' }), []);

    const done = await repo.updateTask('u1', captured.id, { status: 'done' });
    assert.equal(done.completedAt, NOW);
  });

  test('R4: task validation rejects bad priorities, dates and cross-user goals', async () => {
    await expectCode(repo.createTask('u1', task({ priority: 4 })), 'invalid_input');
    await expectCode(repo.createTask('u1', task({ priority: 0 })), 'invalid_input');
    await expectCode(repo.createTask('u1', task({ scheduledDate: '2026-02-30' })), 'invalid_input');
    await expectCode(repo.createTask('u1', task({ title: '  ' })), 'invalid_input');
    await repo.createGoal('u2', goal({ id: 'other' }));
    await expectCode(repo.createTask('u1', task({ goalId: 'other' })), 'not_found');
  });

  test('R4: listTasks returns a bounded ordered day list', async () => {
    await repo.createTask('u1', task({ id: 't1', title: 'One' }));
    await repo.createTask('u1', task({ id: 't2', title: 'Two', priority: 1 }));
    await repo.createTask('u1', task({ id: 't3', title: 'Later', scheduledDate: '2026-12-16' }));
    const day = await repo.listTasks('u1', { date: '2026-12-14' });
    assert.deepEqual(day.map((t) => t.id), ['t2', 't1']);
    const limited = await repo.listTasks('u1', { date: '2026-12-14', limit: 1 });
    assert.deepEqual(limited.map((t) => t.id), ['t2']);
  });

  // ---- Events ----

  test('R4: events are created, listed by range and updated per user', async () => {
    const created = await repo.createEvent('u1', event({ id: 'e1' }));
    assert.equal(created.title, 'Exam');
    const inRange = await repo.listEvents('u1', { from: '2027-01-01T00:00:00.000Z', to: '2027-02-01T00:00:00.000Z' });
    assert.deepEqual(inRange.map((e) => e.id), ['e1']);
    const outOfRange = await repo.listEvents('u1', { from: '2026-01-01T00:00:00.000Z', to: '2026-02-01T00:00:00.000Z' });
    assert.deepEqual(outOfRange, []);
    assert.deepEqual(await repo.listEvents('u2', { from: '2027-01-01T00:00:00.000Z', to: '2027-02-01T00:00:00.000Z' }), []);

    const moved = await repo.updateEvent('u1', 'e1', { title: 'Exam day', startsAt: '2027-01-20T09:00:00.000Z', endsAt: '2027-01-20T11:00:00.000Z' });
    assert.equal(moved.title, 'Exam day');
    assert.equal(moved.startsAt, '2027-01-20T09:00:00.000Z');
  });

  test('R4: event validation rejects an end before the start and invalid dates', async () => {
    await expectCode(repo.createEvent('u1', event({ endsAt: '2027-01-20T07:00:00.000Z' })), 'invalid_input');
    await expectCode(repo.createEvent('u1', event({ startsAt: 'not-a-date' })), 'invalid_input');
    await expectCode(repo.createEvent('u1', event({ recurrence: 'hourly' })), 'invalid_input');
  });

  // ---- Habits ----

  test('R4: habit check-ins are idempotent and isolated by user', async () => {
    const created = await repo.createHabit('u1', habit({ id: 'h1', goalId: null }));
    assert.equal(created.targetPerPeriod, 3);
    const first = await repo.checkInHabit('u1', 'h1', '2026-12-14');
    const second = await repo.checkInHabit('u1', 'h1', '2026-12-14');
    assert.equal(second.doneAt, first.doneAt);
    assert.equal((await repo.listHabitEntries('u1', 'h1', { from: '2026-12-01', to: '2026-12-31' })).length, 1);
    assert.deepEqual(await repo.listHabitEntries('u2', 'h1', { from: '2026-12-01', to: '2026-12-31' }), []);
    await expectCode(repo.checkInHabit('u2', 'h1', '2026-12-14'), 'not_found');
  });

  test('R4: deleting a habit removes its entries', async () => {
    await repo.createHabit('u1', habit({ id: 'h1' }));
    await repo.checkInHabit('u1', 'h1', '2026-12-14');
    assert.equal(await repo.deleteHabit('u1', 'h1'), true);
    const row = await env.db.prepare('SELECT COUNT(*) AS n FROM habit_entries WHERE user_id = ?').bind('u1').first();
    assert.equal(Number(row.n), 0);
  });

  test('R4: habit validation rejects a bad cadence, target and user-scoped goal', async () => {
    await expectCode(repo.createHabit('u1', habit({ cadence: 'monthly' })), 'invalid_input');
    await expectCode(repo.createHabit('u1', habit({ targetPerPeriod: 8 })), 'invalid_input');
    await repo.createGoal('u2', goal({ id: 'other' }));
    await expectCode(repo.createHabit('u1', habit({ goalId: 'other' })), 'not_found');
  });
}
