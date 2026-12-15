// R5: weekly, monthly and yearly review tests (rules and templates only).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildReview, periodRange } from '../../worker/src/notifications/reviews.js';
import { localDateTimeToIso } from '../../worker/src/planner/rules.js';

const at = (date, time = '18:00') => localDateTimeToIso(date, time);

test('R5 reviews: weekly range is Monday to Sunday', () => {
  assert.deepEqual(periodRange('weekly_review', '2026-12-13'), { from: '2026-12-07', to: '2026-12-13' });
  assert.deepEqual(periodRange('weekly_review', '2026-12-14'), { from: '2026-12-14', to: '2026-12-14' });
  assert.deepEqual(periodRange('monthly_review', '2026-02-15'), { from: '2026-02-01', to: '2026-02-28' });
  assert.deepEqual(periodRange('yearly_review', '2026-12-31'), { from: '2026-01-01', to: '2026-12-31' });
  assert.throws(() => periodRange('reminder', '2026-12-13'), RangeError);
});

test('R5 reviews: weekly review counts planned, done and slipped tasks', () => {
  const tasks = [
    { id: 't1', title: 'SECRET-A', status: 'done', scheduledDate: '2026-12-07', goalId: 'g1' },
    { id: 't2', title: 'SECRET-B', status: 'done', scheduledDate: '2026-12-09', goalId: 'g1' },
    { id: 't3', title: 'SECRET-C', status: 'todo', scheduledDate: '2026-12-10', goalId: 'g1' },
    { id: 't4', title: 'SECRET-D', status: 'todo', scheduledDate: '2026-12-13' },
    { id: 't5', title: 'Cancelled', status: 'cancelled', scheduledDate: '2026-12-11' },
    { id: 't6', title: 'Next week', status: 'todo', scheduledDate: '2026-12-14' },
  ];
  const goals = [{
    id: 'g1', level: 'year', title: 'SECRET-GOAL', parentId: null,
    periodStart: '2026-01-01', periodEnd: '2026-12-31', status: 'active',
  }];
  const review = buildReview({
    kind: 'weekly_review', now: at('2026-12-13'), tasks, goals,
  });
  assert.equal(review.title, 'Weekly review');
  assert.equal(review.numbers.planned, 4);
  assert.equal(review.numbers.done, 2);
  assert.equal(review.numbers.percent, 50);
  assert.equal(review.numbers.slipped, 1, 't3 was planned before today and is still open');
  assert.equal(review.numbers.goalsActive, 1);
  assert.equal(review.numbers.goalsBehind, 1, '50% done with ~95% of the year gone');
  assert.equal(
    review.body,
    'Weekly review: 2 of 4 planned tasks done (50%). Slipped: 1. Goals: 1 of 1 behind. Plan next week?',
  );
  for (const secret of ['SECRET-A', 'SECRET-B', 'SECRET-C', 'SECRET-D', 'SECRET-GOAL']) {
    assert.ok(!review.body.includes(secret), `review must not include ${secret}`);
  }
});

test('R5 reviews: an on-track goal is not counted as behind', () => {
  const local = '2026-06-30';
  const goals = [{
    id: 'g1', level: 'month', title: 'June', parentId: null,
    periodStart: '2026-06-01', periodEnd: '2026-06-30', status: 'active',
  }];
  const tasks = [
    { id: 't1', title: 'A', status: 'done', scheduledDate: '2026-06-02', goalId: 'g1' },
    { id: 't2', title: 'B', status: 'todo', scheduledDate: '2026-06-20', goalId: 'g1' },
    { id: 't3', title: 'C', status: 'todo', scheduledDate: '2026-06-25', goalId: 'g1' },
  ];
  const review = buildReview({ kind: 'monthly_review', now: at(local), tasks, goals });
  assert.equal(review.numbers.goalsBehind, 1, '33% done at the very end of the month is behind');
  const half = buildReview({
    kind: 'monthly_review',
    now: at('2026-06-13'),
    tasks: tasks.map((task) => ({ ...task, scheduledDate: task.scheduledDate.replace('2026-06', '2026-06') })),
    goals,
  });
  assert.equal(half.numbers.goalsBehind, 0, '33% done near mid-month with 50% time is within 10 points');
});

test('R5 reviews: monthly and yearly reviews use their period bounds', () => {
  const tasks = [
    { id: 't1', status: 'done', scheduledDate: '2026-01-10' },
    { id: 't2', status: 'done', scheduledDate: '2026-12-02' },
    { id: 't3', status: 'todo', scheduledDate: '2026-12-10' },
    { id: 't4', status: 'done', scheduledDate: '2025-12-31' },
  ];
  const goals = [
    { id: 'g1', level: 'year', parentId: null, periodStart: '2026-01-01', periodEnd: '2026-12-31', status: 'active' },
    { id: 'g2', level: 'year', parentId: null, periodStart: '2026-01-01', periodEnd: '2026-12-31', status: 'completed' },
  ];
  const monthly = buildReview({
    kind: 'monthly_review', now: at('2026-12-31'), tasks, goals,
  });
  assert.equal(monthly.numbers.planned, 2);
  assert.equal(monthly.numbers.done, 1);
  assert.equal(monthly.numbers.slipped, 1);
  assert.equal(monthly.numbers.goalsActive, 1, 'completed and archived goals are ignored');
  assert.match(monthly.body, /^Monthly review: 1 of 2 tasks done \(50%\)\./);

  const yearly = buildReview({
    kind: 'yearly_review', now: at('2026-12-31'), tasks, goals,
  });
  assert.equal(yearly.title, 'Yearly review');
  assert.equal(yearly.numbers.planned, 3, 't4 belongs to 2025');
  assert.equal(yearly.numbers.done, 2);
  assert.match(yearly.body, /^Yearly review: 2 of 3 tasks done \(67%\)\./);
  assert.ok(!yearly.body.includes('Plan next week'));
});

test('R5 reviews: empty data and bad input are safe', () => {
  const review = buildReview({ kind: 'weekly_review', now: at('2026-12-13') });
  assert.equal(review.body, 'Weekly review: 0 of 0 planned tasks done (0%). Slipped: 0. Goals: 0 of 0 behind. Plan next week?');
  assert.throws(() => buildReview({ kind: 'reminder', now: at('2026-12-13') }), RangeError);
  assert.throws(() => buildReview({ kind: 'weekly_review', now: 'bad' }), RangeError);
});
