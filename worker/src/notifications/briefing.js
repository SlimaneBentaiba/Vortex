// Morning briefing builder (R5). Pure code only: no database, no model call.
//
// The briefing shows counts and times only. It never contains task, event or
// habit titles, as decided for R5. Each chosen section becomes one short line.

import { localDateOf, localTimeOf, localDayRange, topPriorities } from '../planner/rules.js';

const SECTION_ORDER = ['priorities', 'events', 'habits', 'weather', 'inbox'];
const WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function isOpen(task) {
  return task && task.status !== 'done' && task.status !== 'cancelled';
}

function dayTitle(localDate) {
  const [y, m, d] = localDate.split('-').map(Number);
  const weekday = WEEKDAY_NAMES[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  return `${weekday} ${d} ${MONTH_NAMES[m - 1]}`;
}

function prioritiesLine(tasks, localDate) {
  const open = tasks.filter((task) => isOpen(task) && (!task.scheduledDate || task.scheduledDate === localDate));
  const top = topPriorities(open, 3);
  if (open.length === 0) return 'Tasks: none open today.';
  if (open.length > top.length) {
    return `Tasks: ${open.length} open, top ${top.length} are priorities.`;
  }
  return `Tasks: ${open.length} open today.`;
}

function eventsLine(events, now, localDate) {
  const { from, to } = localDayRange(localDate);
  const fromMs = Date.parse(from);
  const toMs = Date.parse(to);
  const today = events.filter((event) => {
    const start = Date.parse(event.startsAt ?? '');
    const end = Date.parse(event.endsAt ?? '');
    if (!Number.isFinite(start) || !Number.isFinite(end)) return false;
    return end > fromMs && start < toMs;
  });
  if (today.length === 0) return 'Events: none today.';
  const nowMs = Date.parse(now);
  const upcoming = today
    .filter((event) => (event.allDay ? Date.parse(localDayRange(localDate).to) : Date.parse(event.endsAt)) > nowMs)
    .sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt));
  if (upcoming.length === 0) return `Events: ${today.length} today, all finished.`;
  const next = upcoming[0];
  const time = next.allDay ? 'all day' : `at ${localTimeOf(next.startsAt)}`;
  return `Events: ${today.length} today, next ${time}.`;
}

function habitsLine(habits) {
  const list = habits.filter((habit) => habit && habit.status !== 'paused');
  if (list.length === 0) return 'Habits: none yet.';
  const done = list.filter((habit) => habit.targetMet === true).length;
  return `Habits: ${done} of ${list.length} done.`;
}

function weatherLine(weather) {
  if (!weather || weather.ok !== true) return 'Weather: not available.';
  const where = weather.place ? `${weather.place}, ` : '';
  return `Weather: ${where}${weather.temperature}${weather.unit ?? '°C'}, ${weather.condition}.`;
}

function inboxLine(inboxCount) {
  const count = Number.isFinite(inboxCount) && inboxCount > 0 ? Math.floor(inboxCount) : 0;
  return count === 0 ? 'Inbox: empty.' : `Inbox: ${count} item${count === 1 ? '' : 's'} waiting.`;
}

/**
 * Build the morning briefing text from code-computed counts.
 *
 * @param {object} params
 * @param {object} params.settings - notification_settings row (briefingSections is used).
 * @param {string} params.now - ISO timestamp of the send.
 * @param {object[]} [params.tasks] - The user's tasks.
 * @param {object[]} [params.events] - Events (recurrence already expanded by the caller).
 * @param {object[]} [params.habits] - Habits with targetMet for today.
 * @param {number} [params.inboxCount]
 * @param {object|null} [params.weather] - Result of fetchWeather.
 * @returns {{title: string, body: string, sections: {section: string, text: string}[]}}
 */
export function buildBriefing({
  settings, now, tasks = [], events = [], habits = [], inboxCount = 0, weather = null,
} = {}) {
  if (!settings || typeof settings !== 'object') throw new RangeError('Settings are required.');
  if (typeof now !== 'string' || !Number.isFinite(Date.parse(now))) {
    throw new RangeError('A valid ISO date-time is required.');
  }
  const localDate = localDateOf(now);
  const chosen = Array.isArray(settings.briefingSections) && settings.briefingSections.length > 0
    ? settings.briefingSections
    : SECTION_ORDER;
  const builders = {
    priorities: () => prioritiesLine(tasks, localDate),
    events: () => eventsLine(events, now, localDate),
    habits: () => habitsLine(habits),
    weather: () => weatherLine(weather),
    inbox: () => inboxLine(inboxCount),
  };
  const sections = [];
  const seen = new Set();
  for (const key of chosen) {
    if (seen.has(key) || !builders[key]) continue;
    seen.add(key);
    sections.push({ section: key, text: builders[key]() });
  }
  return {
    title: `Morning briefing, ${dayTitle(localDate)}`,
    body: sections.map((item) => item.text).join('\n'),
    sections,
  };
}
