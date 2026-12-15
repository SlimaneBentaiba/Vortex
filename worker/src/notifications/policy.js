// Notification policy (R5). Pure code only: no database and no network.
//
// Decides which notification, if any, is due at a given instant. The
// dispatcher runs every 15 minutes, so a slot fires in the first run inside
// its 15-minute window (for example 06:00 to 06:14 for a 06:00 slot).
// Quiet hours and the daily cap are checked here. Reviews count toward the
// cap like any other notification.

import { localDateOf, localTimeOf } from '../planner/rules.js';

export const CRON_WINDOW_MINUTES = 15;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseTime(value, field = 'time') {
  if (typeof value !== 'string' || !TIME_RE.test(value)) {
    throw new RangeError(`${field} must be a local time (HH:MM).`);
  }
  return value;
}

function parseDate(value) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) {
    throw new RangeError('A real local date is required (YYYY-MM-DD).');
  }
  const [y, m, d] = value.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) {
    throw new RangeError('A real local date is required (YYYY-MM-DD).');
  }
  return { y, m, d };
}

/** Local weekday of a YYYY-MM-DD date: 0 = Sunday .. 6 = Saturday. */
export function weekdayOf(date) {
  const { y, m, d } = parseDate(date);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/** True on the last day of a month (for the monthly review). */
export function isLastDayOfMonth(date) {
  const { y, m, d } = parseDate(date);
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return d === days;
}

/** Minutes since local midnight. */
export function minutesOf(time) {
  const clean = parseTime(time);
  const [h, m] = clean.split(':').map(Number);
  return (h * 60) + m;
}

/**
 * Quiet hours may cross midnight (22:00 to 06:00). Equal start and end
 * means no quiet hours.
 */
export function isQuietTime(time, quietStart, quietEnd) {
  const t = minutesOf(time);
  const start = minutesOf(parseTime(quietStart, 'quietStart'));
  const end = minutesOf(parseTime(quietEnd, 'quietEnd'));
  if (start === end) return false;
  if (start < end) return t >= start && t < end;
  return t >= start || t < end;
}

/** True when the local time is inside the slot's delivery window. */
export function slotInWindow(time, slot, windowMinutes = CRON_WINDOW_MINUTES) {
  const t = minutesOf(time);
  const s = minutesOf(parseTime(slot, 'slot'));
  const window = Number.isInteger(windowMinutes) && windowMinutes > 0 ? windowMinutes : CRON_WINDOW_MINUTES;
  const delta = (t - s + 1440) % 1440;
  return delta < window;
}

/** Stable per-user dedupe key. A review is sent once per period. */
export function dedupeKeyFor(kind, localDate) {
  parseDate(localDate);
  if (kind === 'briefing') return `briefing:${localDate}`;
  if (kind === 'weekly_review') return `weekly_review:${localDate}`;
  if (kind === 'monthly_review') return `monthly_review:${localDate.slice(0, 7)}`;
  if (kind === 'yearly_review') return `yearly_review:${localDate.slice(0, 4)}`;
  throw new RangeError('Unknown scheduled notification kind.');
}

/**
 * Scheduled notifications due at `now` (an ISO timestamp), after quiet hours,
 * dedupe and the daily cap.
 *
 * @param {object} settings - Row from notification_settings.
 * @param {{now: string, sentCount?: number, alreadySent?: Iterable<string>}} state
 * @returns {{kind: string, localDate: string, slot: string, dedupeKey: string}[]}
 */
export function dueNotifications(settings, { now, sentCount = 0, alreadySent = [] } = {}) {
  if (!settings || typeof settings !== 'object') throw new RangeError('Settings are required.');
  if (typeof now !== 'string' || !Number.isFinite(Date.parse(now))) {
    throw new RangeError('A valid ISO date-time is required.');
  }
  const localDate = localDateOf(now);
  const localTime = localTimeOf(now);

  if (isQuietTime(localTime, settings.quietStart, settings.quietEnd)) return [];

  const used = Number.isFinite(sentCount) && sentCount > 0 ? Math.floor(sentCount) : 0;
  const remaining = Math.max(0, (Number.isInteger(settings.dailyCap) ? settings.dailyCap : 4) - used);
  if (remaining === 0) return [];
  const sent = new Set(alreadySent ?? []);

  const candidates = [];
  const weekday = weekdayOf(localDate);

  if (settings.briefingEnabled) {
    const slot = settings.briefingWeekdayTimes?.[String(weekday)];
    if (slot && slotInWindow(localTime, slot)) {
      candidates.push({ kind: 'briefing', slot, order: 0 });
    }
  }
  if (settings.weeklyReviewEnabled && weekday === 0) {
    const slot = settings.weeklyReviewTime ?? settings.reviewTime;
    if (slot && slotInWindow(localTime, slot)) {
      candidates.push({ kind: 'weekly_review', slot, order: 1 });
    }
  }
  if (settings.monthlyReviewEnabled && isLastDayOfMonth(localDate)) {
    const slot = settings.reviewTime;
    if (slot && slotInWindow(localTime, slot)) {
      candidates.push({ kind: 'monthly_review', slot, order: 2 });
    }
  }
  if (settings.yearlyReviewEnabled && localDate.endsWith('-12-31')) {
    const slot = settings.reviewTime;
    if (slot && slotInWindow(localTime, slot)) {
      candidates.push({ kind: 'yearly_review', slot, order: 3 });
    }
  }

  return candidates
    .map((item) => ({ ...item, dedupeKey: dedupeKeyFor(item.kind, localDate) }))
    .filter((item) => !sent.has(item.dedupeKey))
    .sort((a, b) => (minutesOf(a.slot) - minutesOf(b.slot)) || (a.order - b.order))
    .slice(0, remaining)
    .map(({ kind, slot, dedupeKey }) => ({ kind, localDate, slot, dedupeKey }));
}
