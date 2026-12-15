// Proactive insights (R5): reminders, delays, schedule conflicts and missed
// tasks. Pure code only: no database, no model call.
//
// Notification text shows counts and times only. Task and event titles never
// enter a notification. A missed task becomes a reschedule proposal only;
// applying it is R6.

import { localDateOf, localTimeOf, addLocalDays } from '../planner/rules.js';

const OPEN_STATUS = new Set(['todo', 'doing']);
const REMINDER_WINDOW_MINUTES = 15;

function isOpen(task) {
  return task && (OPEN_STATUS.has(task.status) || task.status === undefined);
}

function timeOf(iso) {
  const t = Date.parse(iso ?? '');
  return Number.isFinite(t) ? t : null;
}

/** Start of the 15-minute window that contains a local HH:MM time. */
export function windowSlot(localTime, windowMinutes = REMINDER_WINDOW_MINUTES) {
  if (typeof localTime !== 'string' || !/^([01]\d|2[0-3]):([0-5]\d)$/.test(localTime)) {
    throw new RangeError('A local time is required (HH:MM).');
  }
  const [h, m] = localTime.split(':').map(Number);
  const size = Number.isInteger(windowMinutes) && windowMinutes > 0 ? windowMinutes : 15;
  const slotMinutes = Math.floor((h * 60 + m) / size) * size;
  const hh = String(Math.floor(slotMinutes / 60) % 24).padStart(2, '0');
  const mm = String(slotMinutes % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

/** Next Saturday strictly after `localDate` (today Saturday moves a week ahead). */
export function nextSaturday(localDate) {
  if (typeof localDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(localDate)) {
    throw new RangeError('A local date is required (YYYY-MM-DD).');
  }
  const day = new Date(`${localDate}T00:00:00Z`).getUTCDay();
  const delta = ((6 - day + 7) % 7) || 7;
  return addLocalDays(localDate, delta);
}

/** Open tasks whose planned date is before today. */
export function findDelays(tasks, localDate) {
  if (!Array.isArray(tasks)) return [];
  return tasks.filter((task) => isOpen(task)
    && typeof task.scheduledDate === 'string'
    && task.scheduledDate < localDate);
}

/** Open tasks and events that start inside the reminder window [now, now + lead]. */
export function findReminders({ now, tasks = [], events = [], leadMinutes = REMINDER_WINDOW_MINUTES } = {}) {
  const nowMs = Date.parse(now);
  if (!Number.isFinite(nowMs)) throw new RangeError('A valid ISO date-time is required.');
  const lead = Number.isFinite(leadMinutes) && leadMinutes >= 0 ? leadMinutes : REMINDER_WINDOW_MINUTES;
  const until = nowMs + lead * 60_000;
  const reminders = [];
  for (const task of tasks) {
    if (!isOpen(task)) continue;
    const start = timeOf(task.startAt);
    if (start !== null && start >= nowMs && start <= until) {
      reminders.push({ kind: 'task', id: task.id, startsAt: task.startAt, localTime: localTimeOf(task.startAt) });
    }
  }
  for (const event of events) {
    const start = timeOf(event.startsAt);
    if (start !== null && start >= nowMs && start <= until) {
      reminders.push({ kind: 'event', id: event.id, startsAt: event.startsAt, localTime: localTimeOf(event.startsAt) });
    }
  }
  return reminders.sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt));
}

/** Pairs of timed items whose intervals overlap (half-open intervals). */
export function findConflicts({ tasks = [], events = [] } = {}) {
  const timed = [];
  for (const task of tasks) {
    if (!isOpen(task)) continue;
    const start = timeOf(task.startAt);
    const end = timeOf(task.endsAt);
    if (start !== null && end !== null && end > start) timed.push({ id: task.id, kind: 'task', start, end });
  }
  for (const event of events) {
    const start = timeOf(event.startsAt);
    const end = timeOf(event.endsAt);
    if (start !== null && end !== null && end > start) timed.push({ id: event.id, kind: 'event', start, end });
  }
  timed.sort((a, b) => a.start - b.start);
  const pairs = [];
  for (let i = 0; i < timed.length; i += 1) {
    for (let j = i + 1; j < timed.length; j += 1) {
      if (timed[j].start >= timed[i].end) break;
      pairs.push({
        a: { id: timed[i].id, kind: timed[i].kind },
        b: { id: timed[j].id, kind: timed[j].kind },
        start: new Date(Math.max(timed[i].start, timed[j].start)).toISOString(),
        end: new Date(Math.min(timed[i].end, timed[j].end)).toISOString(),
      });
    }
  }
  return pairs;
}

/**
 * Reschedule proposals for missed tasks (open, planned before today).
 * The text uses dates only, never the task title.
 */
export function buildProposals({ now, tasks = [], limit = 5 } = {}) {
  const nowMs = Date.parse(now);
  if (!Number.isFinite(nowMs)) throw new RangeError('A valid ISO date-time is required.');
  const localDate = localDateOf(now);
  const target = nextSaturday(localDate);
  const max = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 20) : 5;
  return findDelays(tasks, localDate)
    .slice()
    .sort((a, b) => (a.scheduledDate === b.scheduledDate
      ? String(a.id).localeCompare(String(b.id))
      : String(a.scheduledDate).localeCompare(String(b.scheduledDate))))
    .slice(0, max)
    .filter((task) => task.scheduledDate !== target)
    .map((task) => ({
      taskId: task.id,
      kind: 'reschedule',
      fromDate: task.scheduledDate,
      toDate: target,
      reason: `Missed on ${task.scheduledDate}. Move to ${target}?`,
    }));
}

/**
 * Build one reminder notification when items start soon. Delays and conflicts
 * are added as counts. Returns null when nothing starts soon.
 *
 * @returns {{title: string, body: string, localDate: string, slot: string, dedupeKey: string,
 *   reminders: object[], delays: object[], conflicts: object[]} | null}
 */
export function buildReminder({ now, tasks = [], events = [], leadMinutes = REMINDER_WINDOW_MINUTES } = {}) {
  const nowMs = Date.parse(now);
  if (!Number.isFinite(nowMs)) throw new RangeError('A valid ISO date-time is required.');
  const localDate = localDateOf(now);
  const localTime = localTimeOf(now);
  const reminders = findReminders({ now, tasks, events, leadMinutes });
  if (reminders.length === 0) return null;

  const delays = findDelays(tasks, localDate);
  const conflicts = findConflicts({ tasks, events });
  const times = [...new Set(reminders.map((item) => item.localTime))];
  const lines = [`Reminder: ${reminders.length} item${reminders.length === 1 ? '' : 's'} at ${times.join(', ')}.`];
  if (delays.length > 0) lines.push(`Overdue: ${delays.length} task${delays.length === 1 ? '' : 's'}.`);
  if (conflicts.length > 0) lines.push(`Schedule conflicts: ${conflicts.length} pair${conflicts.length === 1 ? '' : 's'}.`);

  const slot = windowSlot(localTime);
  return {
    title: 'Reminder',
    body: lines.join('\n'),
    localDate,
    slot,
    dedupeKey: `reminder:${localDate}:${slot}`,
    reminders,
    delays,
    conflicts,
  };
}
