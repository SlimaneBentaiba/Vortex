// Planner rules (R4). Pure code only: no database and no model calls.
//
// Decision 13: progress, overload, conflicts, streaks and review numbers are
// computed by code. The model may only word a result or propose a breakdown.
//
// Local dates are the dates the user experiences in Africa/Algiers (UTC+1, no
// daylight saving). Timestamps are ISO-8601 UTC strings.

export const ALGIERS_OFFSET_MINUTES = 60;
const OFFSET_MS = ALGIERS_OFFSET_MINUTES * 60_000;
const DAY_MS = 86_400_000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_RECURRENCE_OCCURRENCES = 100;
const WEEKDAYS = 7;

function pad2(value) {
  return String(value).padStart(2, '0');
}

function parseDateParts(value) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) {
    throw new RangeError('A real local date is required (YYYY-MM-DD).');
  }
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (utc.getUTCFullYear() !== year || utc.getUTCMonth() !== month - 1 || utc.getUTCDate() !== day) {
    throw new RangeError('A real local date is required (YYYY-MM-DD).');
  }
  return { year, month, day };
}

function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function dayIndex(value) {
  const { year, month, day } = parseDateParts(value);
  return Math.floor(Date.UTC(year, month - 1, day) / DAY_MS);
}

function dateFromDayIndex(index) {
  const date = new Date(index * DAY_MS);
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
}

/** Local (Africa/Algiers) calendar date of an ISO timestamp. */
export function localDateOf(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) throw new RangeError('A valid ISO date-time is required.');
  return new Date(t + OFFSET_MS).toISOString().slice(0, 10);
}

/** Local time of day (HH:MM) of an ISO timestamp. */
export function localTimeOf(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) throw new RangeError('A valid ISO date-time is required.');
  return new Date(t + OFFSET_MS).toISOString().slice(11, 16);
}

/** UTC ISO timestamp of a local date and time. */
export function localDateTimeToIso(date, time = '00:00') {
  const { year, month, day } = parseDateParts(date);
  if (typeof time !== 'string' || !/^\d{2}:\d{2}$/.test(time)) {
    throw new RangeError('A local time is required (HH:MM).');
  }
  const [hours, minutes] = time.split(':').map(Number);
  if (hours > 23 || minutes > 59) throw new RangeError('A local time is required (HH:MM).');
  return new Date(Date.UTC(year, month - 1, day, hours, minutes) - OFFSET_MS).toISOString();
}

/** First instant (UTC ISO) of a local date. */
export function localDayStart(date) {
  return localDateTimeToIso(date, '00:00');
}

/** Half-open UTC range [from, to) that covers one local day. */
export function localDayRange(date) {
  return {
    from: localDayStart(date),
    to: localDayStart(addLocalDays(date, 1)),
  };
}

export function addLocalDays(date, count) {
  parseDateParts(date);
  if (!Number.isInteger(count)) throw new RangeError('A whole number of days is required.');
  return dateFromDayIndex(dayIndex(date) + count);
}

/** Half-open UTC range [from, to) that covers one local month. */
export function monthRange(month) {
  if (typeof month !== 'string' || !/^\d{4}-\d{2}$/.test(month)) {
    throw new RangeError('A month is required (YYYY-MM).');
  }
  const year = Number(month.slice(0, 4));
  const monthNumber = Number(month.slice(5, 7));
  if (monthNumber < 1 || monthNumber > 12) throw new RangeError('A valid month is required (YYYY-MM).');
  const nextYear = monthNumber === 12 ? year + 1 : year;
  const nextMonth = monthNumber === 12 ? 1 : monthNumber + 1;
  return {
    from: localDayStart(`${year}-${pad2(monthNumber)}-01`),
    to: localDayStart(`${nextYear}-${pad2(nextMonth)}-01`),
  };
}

function isOpen(task) {
  return task && task.status !== 'done' && task.status !== 'cancelled';
}

function priorityRank(task) {
  return task.priority === null || task.priority === undefined ? 4 : task.priority;
}

/** My Day: at most three open priorities, highest priority first. */
export function topPriorities(tasks, max = 3) {
  if (!Array.isArray(tasks)) return [];
  const limit = Number.isInteger(max) && max > 0 ? max : 3;
  return tasks
    .filter(isOpen)
    .map((task, index) => ({ task, index }))
    .sort((a, b) => (priorityRank(a.task) - priorityRank(b.task)) || (a.index - b.index))
    .slice(0, limit)
    .map(({ task }) => task);
}

function taskMillis(task) {
  if (Number.isInteger(task.estimateMinutes) && task.estimateMinutes > 0) {
    return task.estimateMinutes * 60_000;
  }
  const start = Date.parse(task.startAt ?? '');
  const end = Date.parse(task.endsAt ?? '');
  if (Number.isFinite(start) && Number.isFinite(end) && end > start) return end - start;
  return 0;
}

/**
 * Compare the planned minutes of a day with the available minutes.
 * The move proposal is code-driven: least important open items come first.
 */
export function checkOverload(tasks, { availableMinutes = 480 } = {}) {
  const open = Array.isArray(tasks) ? tasks.filter(isOpen) : [];
  const plannedMinutes = Math.round(open.reduce((sum, task) => sum + taskMillis(task), 0) / 60_000);
  const available = Number.isFinite(availableMinutes) && availableMinutes > 0 ? availableMinutes : 480;
  const excessMinutes = Math.max(0, plannedMinutes - available);
  const ordered = open
    .map((task, index) => ({ task, index }))
    .sort((a, b) => (priorityRank(b.task) - priorityRank(a.task)) || (a.index - b.index));
  const moveCandidates = [];
  let freed = 0;
  for (const { task } of ordered) {
    if (freed >= excessMinutes) break;
    moveCandidates.push(task.id);
    freed += Math.round(taskMillis(task) / 60_000);
  }
  return { overloaded: excessMinutes > 0, plannedMinutes, excessMinutes, moveCandidates };
}

function childGoals(goals, parentId) {
  return goals.filter((goal) => (goal.parentId ?? null) === parentId);
}

function collectGoalTasks(goals, tasks, goalId, seen) {
  if (seen.has(goalId)) return [];
  seen.add(goalId);
  const own = tasks.filter((task) => task.goalId === goalId && task.status !== 'cancelled');
  const nested = childGoals(goals, goalId)
    .flatMap((child) => collectGoalTasks(goals, tasks, child.id, seen));
  return [...own, ...nested];
}

/**
 * Progress for one goal, rolled up through its subtree.
 * Cancelled tasks are ignored; percent is rounded to a whole number.
 */
export function goalProgress(goals, tasks, goalId) {
  const list = Array.isArray(goals) ? goals : [];
  const taskList = Array.isArray(tasks) ? tasks : [];
  if (!list.some((goal) => goal.id === goalId)) {
    return { goalId, total: 0, done: 0, percent: 0, children: [] };
  }
  const summarize = (id, seen) => {
    const collected = collectGoalTasks(list, taskList, id, seen);
    const done = collected.filter((task) => task.status === 'done').length;
    const total = collected.length;
    return {
      goalId: id,
      total,
      done,
      percent: total === 0 ? 0 : Math.round((done / total) * 100),
    };
  };
  const root = summarize(goalId, new Set());
  const children = childGoals(list, goalId).map((child) => {
    const summary = summarize(child.id, new Set());
    return { ...summary, title: child.title, level: child.level };
  });
  return { ...root, children };
}

/**
 * Habit streak in completed periods (days or weeks).
 * An unfinished current period does not break the streak.
 */
export function habitStreak(entries, { today, cadence = 'daily', targetPerPeriod = 1 } = {}) {
  if (cadence !== 'daily' && cadence !== 'weekly') throw new RangeError('cadence must be daily or weekly.');
  const target = Number.isInteger(targetPerPeriod) && targetPerPeriod > 0 ? targetPerPeriod : 1;
  const todayIndex = dayIndex(today);
  const dates = [...new Set((Array.isArray(entries) ? entries : [])
    .map((entry) => entry?.entryDate)
    .filter(Boolean))]
    .map((entryDate) => dayIndex(entryDate))
    .sort((a, b) => a - b);
  if (dates.length === 0) return { current: 0, best: 0 };

  const counts = new Map();
  if (cadence === 'daily') {
    for (const index of dates) counts.set(index, 1);
  } else {
    const weekStart = (index) => index - ((new Date(index * DAY_MS).getUTCDay() + 6) % WEEKDAYS);
    for (const index of dates) {
      const week = weekStart(index);
      counts.set(week, (counts.get(week) ?? 0) + 1);
    }
  }

  const periodOf = (index) => (cadence === 'daily' ? index : index - ((new Date(index * DAY_MS).getUTCDay() + 6) % WEEKDAYS));
  const currentPeriod = periodOf(todayIndex);
  const step = cadence === 'daily' ? 1 : WEEKDAYS;
  let cursor = currentPeriod;
  let current = 0;
  let first = true;
  for (let guard = 0; guard < 4000; guard += 1) {
    const met = (counts.get(cursor) ?? 0) >= target;
    if (met) {
      current += 1;
    } else if (!(first && cadence === 'daily') && !(first && cadence === 'weekly')) {
      break;
    }
    first = false;
    cursor -= step;
    if (cursor < (dates[0] ?? 0) - step) break;
  }

  const periods = [...counts.keys()].sort((a, b) => a - b);
  let best = 0;
  let run = 0;
  let previous = null;
  for (const period of periods) {
    if ((counts.get(period) ?? 0) < target) { run = 0; previous = period; continue; }
    run = previous !== null && period - previous === step ? run + 1 : 1;
    best = Math.max(best, run);
    previous = period;
  }

  return { current, best };
}

function addLocalMonths(date, months) {
  const { year, month, day } = parseDateParts(date);
  const total = (year * 12) + (month - 1) + months;
  const nextYear = Math.floor(total / 12);
  const nextMonth = (total % 12) + 1;
  const nextDay = Math.min(day, daysInMonth(nextYear, nextMonth));
  return `${nextYear}-${pad2(nextMonth)}-${pad2(nextDay)}`;
}

/**
 * Expand an event into concrete occurrences inside a half-open UTC range.
 * Occurrences keep the original local time and duration. Bounded and safe.
 */
export function expandRecurrence(event, { from, to, limit = MAX_RECURRENCE_OCCURRENCES } = {}) {
  const recurrence = event?.recurrence ?? 'none';
  if (!['none', 'daily', 'weekly', 'monthly'].includes(recurrence)) {
    throw new RangeError('recurrence is not valid.');
  }
  const startMs = Date.parse(event?.startsAt ?? '');
  const endMs = Date.parse(event?.endsAt ?? '');
  const fromMs = Date.parse(from ?? '');
  const toMs = Date.parse(to ?? '');
  if (![startMs, endMs, fromMs, toMs].every(Number.isFinite) || toMs <= fromMs) {
    throw new RangeError('A valid event and range are required.');
  }
  const max = Number.isInteger(limit) && limit > 0 ? Math.min(limit, MAX_RECURRENCE_OCCURRENCES) : MAX_RECURRENCE_OCCURRENCES;
  const duration = Math.max(0, endMs - startMs);
  const originDate = localDateOf(event.startsAt);
  const originTime = localTimeOf(event.startsAt);

  const occurrences = [];
  for (let index = 0; index < max; index += 1) {
    let occurrenceDate;
    if (recurrence === 'none') {
      occurrenceDate = originDate;
    } else if (recurrence === 'daily') {
      occurrenceDate = addLocalDays(originDate, index);
    } else if (recurrence === 'weekly') {
      occurrenceDate = addLocalDays(originDate, index * 7);
    } else {
      occurrenceDate = addLocalMonths(originDate, index);
    }
    const occurrenceStart = Date.parse(localDateTimeToIso(occurrenceDate, originTime));
    if (occurrenceStart >= toMs) break;
    const occurrenceEnd = occurrenceStart + duration;
    if (occurrenceEnd > fromMs) {
      occurrences.push({
        ...event,
        occurrenceDate,
        startsAt: new Date(occurrenceStart).toISOString(),
        endsAt: new Date(occurrenceEnd).toISOString(),
      });
    }
    if (recurrence === 'none') break;
  }
  return occurrences;
}
