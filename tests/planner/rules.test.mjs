// R4: planner rules are pure code. The model never computes these numbers.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  ALGIERS_OFFSET_MINUTES,
  localDateOf,
  localDayStart,
  localDayRange,
  addLocalDays,
  monthRange,
  topPriorities,
  goalProgress,
  checkOverload,
  habitStreak,
  expandRecurrence,
} from '../../worker/src/planner/rules.js';

// ---- Dates and the Africa/Algiers timezone (UTC+1, no DST) ----

test('R4 rules: Algiers is UTC+1 and a UTC evening is the next local date', () => {
  assert.equal(ALGIERS_OFFSET_MINUTES, 60);
  assert.equal(localDateOf('2027-01-19T22:59:59.000Z'), '2027-01-19');
  assert.equal(localDateOf('2027-01-19T23:00:00.000Z'), '2027-01-20');
  assert.equal(localDateOf('2027-01-20T08:00:00.000Z'), '2027-01-20');
});

test('R4 rules: a local day maps to the correct UTC range', () => {
  assert.equal(localDayStart('2027-01-20'), '2027-01-19T23:00:00.000Z');
  assert.deepEqual(localDayRange('2027-01-20'), {
    from: '2027-01-19T23:00:00.000Z',
    to: '2027-01-20T23:00:00.000Z',
  });
  assert.equal(addLocalDays('2026-12-31', 1), '2027-01-01');
  assert.equal(addLocalDays('2026-12-01', -1), '2026-11-30');
});

test('R4 rules: monthRange covers the whole local month', () => {
  assert.deepEqual(monthRange('2027-01'), {
    from: '2026-12-31T23:00:00.000Z',
    to: '2027-01-31T23:00:00.000Z',
  });
  assert.deepEqual(monthRange('2027-02'), {
    from: '2027-01-31T23:00:00.000Z',
    to: '2027-02-28T23:00:00.000Z',
  });
});

test('R4 rules: invalid local dates are rejected loudly', () => {
  assert.throws(() => localDayStart('2026-02-30'), /date/i);
  assert.throws(() => localDayStart('20-01-2027'), /date/i);
  assert.throws(() => monthRange('2027-13'), /month/i);
  assert.throws(() => localDateOf('not-a-date'), /date/i);
});

// ---- My Day: at most 3 priorities ----

test('R4 rules: topPriorities returns at most 3 open tasks, highest priority first', () => {
  const tasks = [
    { id: 'a', priority: null, status: 'todo' },
    { id: 'b', priority: 2, status: 'todo' },
    { id: 'c', priority: 1, status: 'todo' },
    { id: 'd', priority: 1, status: 'todo' },
    { id: 'e', priority: 3, status: 'done' },
    { id: 'f', priority: 1, status: 'cancelled' },
  ];
  assert.deepEqual(topPriorities(tasks).map((t) => t.id), ['c', 'd', 'b']);
  assert.equal(topPriorities([...tasks, { id: 'g', priority: 1, status: 'todo' }]).length, 3);
  assert.deepEqual(topPriorities([]), []);
});

// ---- Goal progress ----

test('R4 rules: goal progress rolls tasks up the goal tree', () => {
  const goals = [
    { id: 'y', parentId: null, level: 'year', title: 'Pass the exam' },
    { id: 'm', parentId: 'y', level: 'month', title: 'January' },
    { id: 'w', parentId: 'm', level: 'week', title: 'Week 1' },
  ];
  const tasks = [
    { id: 't1', goalId: 'y', status: 'done' },
    { id: 't2', goalId: 'm', status: 'todo' },
    { id: 't3', goalId: 'w', status: 'done' },
    { id: 't4', goalId: 'w', status: 'cancelled' },
  ];
  const progress = goalProgress(goals, tasks, 'y');
  assert.equal(progress.total, 3);
  assert.equal(progress.done, 2);
  assert.equal(progress.percent, 67);
  assert.deepEqual(progress.children.map((c) => c.goalId), ['m']);
  assert.equal(progress.children[0].total, 2);
  assert.equal(progress.children[0].done, 1);
  assert.equal(progress.children[0].percent, 50);
});

test('R4 rules: goal progress survives a cycle-shaped input and empty goals', () => {
  const goals = [
    { id: 'a', parentId: 'b', level: 'month', title: 'A' },
    { id: 'b', parentId: 'a', level: 'year', title: 'B' },
  ];
  const progress = goalProgress(goals, [], 'a');
  assert.equal(progress.total, 0);
  assert.equal(progress.percent, 0);
  assert.deepEqual(goalProgress(goals, [], 'missing'), { goalId: 'missing', total: 0, done: 0, percent: 0, children: [] });
  assert.deepEqual(topPriorities(null), []);
});

// ---- Overload ----

test('R4 rules: overload compares planned minutes with available hours', () => {
  const tasks = [
    { id: 'big', status: 'todo', priority: 1, estimateMinutes: 120 },
    { id: 'small', status: 'todo', priority: null, estimateMinutes: 30 },
    { id: 'done', status: 'done', priority: 1, estimateMinutes: 60 },
  ];
  const plan = checkOverload(tasks, { availableMinutes: 120 });
  assert.equal(plan.plannedMinutes, 150);
  assert.equal(plan.excessMinutes, 30);
  assert.equal(plan.overloaded, true);
  // The least important item that frees enough time is proposed to move.
  assert.deepEqual(plan.moveCandidates, ['small']);

  const fine = checkOverload(tasks.slice(0, 1), { availableMinutes: 120 });
  assert.equal(fine.overloaded, false);
  assert.equal(fine.excessMinutes, 0);
  assert.deepEqual(fine.moveCandidates, []);
});

test('R4 rules: a time block without an estimate counts by its duration', () => {
  const tasks = [{
    id: 'block', status: 'todo', priority: 2,
    startAt: '2026-12-14T09:00:00.000Z', endsAt: '2026-12-14T10:30:00.000Z',
  }];
  const plan = checkOverload(tasks, { availableMinutes: 60 });
  assert.equal(plan.plannedMinutes, 90);
  assert.equal(plan.excessMinutes, 30);
});

// ---- Habit streaks ----

test('R4 rules: a daily streak counts consecutive days and keeps today optional', () => {
  const entries = ['2026-12-10', '2026-12-11', '2026-12-12', '2026-12-13', '2026-12-14']
    .map((entryDate) => ({ entryDate }));
  const streak = habitStreak(entries, { today: '2026-12-14', cadence: 'daily' });
  assert.equal(streak.current, 5);
  assert.equal(streak.best, 5);

  const notYetToday = habitStreak(entries.slice(0, 4), { today: '2026-12-14', cadence: 'daily' });
  assert.equal(notYetToday.current, 4, 'an unfinished today does not break the streak');

  const gap = habitStreak(
    ['2026-12-10', '2026-12-11', '2026-12-13', '2026-12-14'].map((entryDate) => ({ entryDate })),
    { today: '2026-12-14', cadence: 'daily' },
  );
  assert.equal(gap.current, 2);
  assert.equal(gap.best, 2);
});

test('R4 rules: a weekly streak counts consecutive weeks that met the target', () => {
  // 2026-12-07 and 2026-12-14 are Mondays.
  const entries = [
    '2026-12-01', '2026-12-02', '2026-12-03',
    '2026-12-08', '2026-12-09', '2026-12-10',
    '2026-12-15',
  ].map((entryDate) => ({ entryDate }));
  const streak = habitStreak(entries, { today: '2026-12-15', cadence: 'weekly', targetPerPeriod: 3 });
  assert.equal(streak.current, 2);
  assert.equal(streak.best, 2);
  const none = habitStreak([], { today: '2026-12-15', cadence: 'weekly', targetPerPeriod: 3 });
  assert.deepEqual(none, { current: 0, best: 0 });
});

// ---- Recurrence ----

test('R4 rules: weekly recurrence expands in local time and stays bounded', () => {
  const event = {
    id: 'e1', title: 'Training',
    startsAt: '2027-01-20T08:00:00.000Z', endsAt: '2027-01-20T09:00:00.000Z',
    recurrence: 'weekly',
  };
  const occurrences = expandRecurrence(event, { from: '2027-01-19T23:00:00.000Z', to: '2027-02-10T23:00:00.000Z' });
  assert.deepEqual(occurrences.map((o) => o.startsAt), [
    '2027-01-20T08:00:00.000Z',
    '2027-01-27T08:00:00.000Z',
    '2027-02-03T08:00:00.000Z',
    '2027-02-10T08:00:00.000Z',
  ]);
  assert.equal(occurrences[0].endsAt, '2027-01-20T09:00:00.000Z');
  assert.equal(expandRecurrence(event, { from: '2027-01-01T00:00:00.000Z', to: '2028-01-01T00:00:00.000Z', limit: 5 }).length, 5);
});

test('R4 rules: monthly recurrence clamps the day at the end of a short month', () => {
  const event = {
    id: 'e2', title: 'Rent',
    startsAt: '2027-01-31T09:00:00.000Z', endsAt: '2027-01-31T10:00:00.000Z',
    recurrence: 'monthly',
  };
  const occurrences = expandRecurrence(event, { from: '2027-01-01T00:00:00.000Z', to: '2027-04-01T00:00:00.000Z' });
  assert.deepEqual(occurrences.map((o) => localDateOf(o.startsAt)), ['2027-01-31', '2027-02-28', '2027-03-31']);
});

test('R4 rules: a non-recurring event is returned only when it overlaps the range', () => {
  const event = {
    id: 'e3', title: 'Exam',
    startsAt: '2027-01-20T08:00:00.000Z', endsAt: '2027-01-20T10:00:00.000Z',
    recurrence: 'none',
  };
  assert.equal(expandRecurrence(event, { from: '2027-01-01T00:00:00.000Z', to: '2027-02-01T00:00:00.000Z' }).length, 1);
  assert.deepEqual(expandRecurrence(event, { from: '2027-02-01T00:00:00.000Z', to: '2027-03-01T00:00:00.000Z' }), []);
  assert.throws(() => expandRecurrence({ ...event, recurrence: 'hourly' }, {
    from: '2027-01-01T00:00:00.000Z', to: '2027-02-01T00:00:00.000Z',
  }), /recurrence/i);
});
