// Weekly, monthly and yearly reviews (R5). Pure code only.
//
// The numbers come from rules and the text from fixed templates. No task or
// goal title goes into a notification and no model is called.

import { localDateOf, goalProgress, addLocalDays } from '../planner/rules.js';

const TASK_ACTIVE = (task) => task && task.status !== 'cancelled';

function parseDateParts(value) {
  const [y, m, d] = value.split('-').map(Number);
  return { y, m, d };
}

function lastDayOfMonth(localDate) {
  const { y, m } = parseDateParts(localDate);
  const day = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${localDate.slice(0, 8)}${String(day).padStart(2, '0')}`;
}

/** The local date range covered by a review sent on `localDate`. */
export function periodRange(kind, localDate) {
  const { y, m, d } = parseDateParts(localDate);
  const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  if (kind === 'weekly_review') {
    const daysSinceMonday = weekday === 0 ? 6 : weekday - 1;
    const start = addLocalDays(localDate, -daysSinceMonday);
    return { from: start, to: localDate };
  }
  if (kind === 'monthly_review') {
    return { from: `${localDate.slice(0, 7)}-01`, to: lastDayOfMonth(localDate) };
  }
  if (kind === 'yearly_review') {
    const year = localDate.slice(0, 4);
    return { from: `${year}-01-01`, to: `${year}-12-31` };
  }
  throw new RangeError('Unknown review kind.');
}

function dateFraction(start, end, at) {
  const s = Date.parse(`${start}T00:00:00Z`);
  const e = Date.parse(`${end}T00:00:00Z`);
  const t = Date.parse(`${at}T00:00:00Z`);
  if (![s, e, t].every(Number.isFinite) || e <= s) return 0;
  return Math.min(1, Math.max(0, (t - s) / (e - s)));
}

function percent(done, total) {
  return total === 0 ? 0 : Math.round((done / total) * 100);
}

function summarize({ tasks = [], goals = [] }, from, to, localDate) {
  const planned = tasks.filter((task) => TASK_ACTIVE(task)
    && typeof task.scheduledDate === 'string'
    && task.scheduledDate >= from && task.scheduledDate <= to);
  const done = planned.filter((task) => task.status === 'done').length;
  const slipped = planned.filter((task) => task.status !== 'done' && task.scheduledDate < localDate).length;

  const activeGoals = goals.filter((goal) => goal && goal.status !== 'archived' && goal.status !== 'completed');
  let behind = 0;
  for (const goal of activeGoals) {
    const progress = goalProgress(goals, tasks, goal.id);
    const expected = dateFraction(goal.periodStart, goal.periodEnd, localDate) * 100;
    if (progress.percent + 10 < expected) behind += 1;
  }
  return {
    planned: planned.length,
    done,
    percent: percent(done, planned.length),
    slipped,
    goalsActive: activeGoals.length,
    goalsBehind: behind,
  };
}

/**
 * Build a short review notification from rules.
 *
 * @param {object} params
 * @param {'weekly_review'|'monthly_review'|'yearly_review'} params.kind
 * @param {string} params.now - ISO timestamp of the send.
 * @param {object[]} [params.tasks]
 * @param {object[]} [params.goals]
 * @returns {{title: string, body: string, numbers: object}}
 */
export function buildReview({ kind, now, tasks = [], goals = [] } = {}) {
  if (!['weekly_review', 'monthly_review', 'yearly_review'].includes(kind)) {
    throw new RangeError('Unknown review kind.');
  }
  if (typeof now !== 'string' || !Number.isFinite(Date.parse(now))) {
    throw new RangeError('A valid ISO date-time is required.');
  }
  const localDate = localDateOf(now);
  const { from, to } = periodRange(kind, localDate);
  const numbers = summarize({ tasks, goals }, from, to, localDate);

  if (kind === 'weekly_review') {
    return {
      title: 'Weekly review',
      body: `Weekly review: ${numbers.done} of ${numbers.planned} planned tasks done (${numbers.percent}%). `
        + `Slipped: ${numbers.slipped}. Goals: ${numbers.goalsBehind} of ${numbers.goalsActive} behind. `
        + 'Plan next week?',
      numbers,
    };
  }
  if (kind === 'monthly_review') {
    return {
      title: 'Monthly review',
      body: `Monthly review: ${numbers.done} of ${numbers.planned} tasks done (${numbers.percent}%). `
        + `Slipped: ${numbers.slipped}. Goals: ${numbers.goalsBehind} of ${numbers.goalsActive} behind.`,
      numbers,
    };
  }
  return {
    title: 'Yearly review',
    body: `Yearly review: ${numbers.done} of ${numbers.planned} tasks done (${numbers.percent}%). `
      + `Goals: ${numbers.goalsBehind} of ${numbers.goalsActive} behind.`,
    numbers,
  };
}
