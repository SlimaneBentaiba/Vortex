// Natural-language planning proposals (R4).
//
// This module is deterministic: it makes NO model call and writes NOTHING.
// Every result is a proposal the user must confirm. Model-produced JSON for a
// goal breakdown is validated strictly before it can be shown or stored.

import { addLocalDays, topPriorities, checkOverload } from './rules.js';
import { isValidLocalDate } from './repository.js';

const MONTHS = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
};
const WEEKDAYS = {
  monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6, sunday: 0,
};
const TASK_VERBS = /^(buy|call|send|write|finish|revise|study|clean|pay|book|email|read|fix|prepare|submit)\b/i;
const EVENT_WORDS = /\b(exam|meeting|appointment|class|birthday|deadline|interview|event)\b/i;
const MAX_BREAKDOWN_CHILDREN = 20;

function pad2(value) {
  return String(value).padStart(2, '0');
}

function todayIndex(date) {
  return Math.floor(Date.parse(`${date}T00:00:00.000Z`) / 86_400_000);
}

function dateFromIndex(index) {
  return new Date(index * 86_400_000).toISOString().slice(0, 10);
}

function buildDate(year, month, day) {
  const value = `${year}-${pad2(month)}-${pad2(day)}`;
  return isValidLocalDate(value) ? value : null;
}

/**
 * Parse a date phrase in English. Returns a local YYYY-MM-DD date or null.
 * A date without a year rolls forward to the next occurrence.
 */
export function parseNaturalDate(text, today) {
  if (!isValidLocalDate(today)) throw new RangeError('A valid today date is required.');
  if (typeof text !== 'string') return null;
  const input = text.trim().toLowerCase();
  if (!input) return null;

  if (/\btoday\b/.test(input)) return today;
  if (/\btomorrow\b/.test(input)) return addLocalDays(today, 1);

  let match = input.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  if (match) return buildDate(Number(match[1]), Number(match[2]), Number(match[3]));

  match = input.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?\b/);
  if (match) {
    const day = Number(match[1]);
    const month = Number(match[2]);
    const currentYear = Number(today.slice(0, 4));
    const year = match[3] ? Number(match[3]) : currentYear;
    const candidate = buildDate(year, month, day);
    if (!candidate) return null;
    if (!match[3] && candidate < today) return buildDate(year + 1, month, day);
    return candidate;
  }

  match = input.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]+)(?:\s+(\d{4}))?\b/);
  if (match && MONTHS[match[2]]) {
    const day = Number(match[1]);
    const month = MONTHS[match[2]];
    const currentYear = Number(today.slice(0, 4));
    const year = match[3] ? Number(match[3]) : currentYear;
    const candidate = buildDate(year, month, day);
    if (!candidate) return null;
    if (!match[3] && candidate < today) return buildDate(year + 1, month, day);
    return candidate;
  }

  match = input.match(/\b([a-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?(?:\s+(\d{4}))?\b/);
  if (match && MONTHS[match[1]]) {
    const month = MONTHS[match[1]];
    const day = Number(match[2]);
    const currentYear = Number(today.slice(0, 4));
    const year = match[3] ? Number(match[3]) : currentYear;
    const candidate = buildDate(year, month, day);
    if (!candidate) return null;
    if (!match[3] && candidate < today) return buildDate(year + 1, month, day);
    return candidate;
  }

  return null;
}

function nextWeekday(today, weekday) {
  const index = todayIndex(today);
  const current = new Date(index * 86_400_000).getUTCDay();
  const delta = (weekday - current + 7) % 7;
  return addLocalDays(today, delta);
}

function titleFrom(text) {
  const cleaned = text
    .replace(/\b(on|at|for|by|the)\b\s*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

function stripDatePhrase(text) {
  return text
    .replace(/\b\d{4}-\d{2}-\d{2}\b/, ' ')
    .replace(/\b\d{1,2}\/\d{1,2}(?:\/\d{4})?\b/, ' ')
    .replace(/\b\d{1,2}(?:st|nd|rd|th)?\s+(?:january|february|march|april|may|june|july|august|september|october|november|december)(?:\s+\d{4})?\b/i, ' ')
    .replace(/\b(?:january|february|march|april|may|june|july|august|september|october|november|december)\s+\d{1,2}(?:st|nd|rd|th)?(?:\s+\d{4})?\b/i, ' ')
    .replace(/\b(today|tomorrow)\b/i, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Turn one message into a planning proposal. Never writes and never calls a model.
 * @param {string} text
 * @param {{today: string, tasks?: object[], availableMinutes?: number}} options
 */
export function parsePlannerProposal(text, { today, tasks = [], availableMinutes = 480 } = {}) {
  if (typeof text !== 'string' || text.trim().length === 0) throw new Error('Text is required.');
  if (!isValidLocalDate(today)) throw new RangeError('A valid today date is required.');
  const input = text.trim();
  const lower = input.toLowerCase();

  if (/\bplan\s+(my|the)\s+day\b/.test(lower)) {
    const priorities = topPriorities(tasks, 3);
    return {
      kind: 'day_plan',
      requiresConfirmation: true,
      proposal: {
        date: today,
        priorities,
        overload: checkOverload(tasks, { availableMinutes }),
      },
    };
  }

  const daily = lower.match(/^(.+?)\s+every\s+day$/);
  if (daily) {
    return {
      kind: 'habit',
      requiresConfirmation: true,
      proposal: { title: titleFrom(daily[1]), cadence: 'daily', targetPerPeriod: 1 },
    };
  }

  const weekly = lower.match(/^(.+?)\s+every\s+(monday|tuesday|wednesday|thursday|friday|saturday|sunday)$/);
  if (weekly) {
    return {
      kind: 'event',
      requiresConfirmation: true,
      proposal: {
        title: titleFrom(weekly[1]),
        date: nextWeekday(today, WEEKDAYS[weekly[2]]),
        recurrence: 'weekly',
      },
    };
  }

  const goal = lower.match(
    /^(?:goal\s*[:\-]\s*|my\s+goal\s+is\s+(?:to\s+)?|my\s+goal\s*[:\-]\s*|goal\s+to\s+|i\s+want\s+to\s+|هدفي\s+(?:هو\s+)?|هدف\s*[:\-]\s*)(.+)$/i,
  );
  if (goal) {
    const goalTitle = titleFrom(stripDatePhrase(goal[1]));
    if (!goalTitle) return { kind: 'none', requiresConfirmation: false, proposal: null };
    const year = Number(today.slice(0, 4));
    return {
      kind: 'goal',
      requiresConfirmation: true,
      proposal: {
        title: goalTitle.slice(0, 200),
        level: 'year',
        periodStart: `${year}-01-01`,
        periodEnd: `${year}-12-31`,
        parentId: null,
      },
    };
  }

  const date = parseNaturalDate(input, today);
  if (!date) {
    return { kind: 'none', requiresConfirmation: false, proposal: null };
  }

  const title = titleFrom(stripDatePhrase(input));
  if (!title) return { kind: 'none', requiresConfirmation: false, proposal: null };

  if (TASK_VERBS.test(title) && !EVENT_WORDS.test(title)) {
    return {
      kind: 'task',
      requiresConfirmation: true,
      proposal: { title, scheduledDate: date },
    };
  }

  return {
    kind: 'event',
    requiresConfirmation: true,
    proposal: { title, date, recurrence: 'none' },
  };
}

function daysBetween(start, end) {
  return Math.round((todayIndex(end) - todayIndex(start)));
}

function validPeriod(level, periodStart, periodEnd) {
  if (!isValidLocalDate(periodStart) || !isValidLocalDate(periodEnd)) return false;
  if (periodEnd < periodStart) return false;
  const days = daysBetween(periodStart, periodEnd) + 1;
  if (level === 'day') return days === 1;
  if (level === 'week') return days >= 1 && days <= 7;
  if (level === 'month') {
    return days >= 1 && days <= 31
      && periodStart.slice(0, 7) === periodEnd.slice(0, 7)
      && periodStart.slice(8, 10) === '01';
  }
  return false;
}

/**
 * Strict validation of model-produced goal breakdown JSON.
 * Returns {ok:true, proposal} or {ok:false, error}. Never throws.
 */
export function validateModelProposal(value) {
  let parsed = value;
  if (typeof value === 'string') {
    try { parsed = JSON.parse(value); } catch { return { ok: false, error: 'Proposal is not valid JSON.' }; }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'Proposal must be a JSON object.' };
  }
  const keys = Object.keys(parsed).sort();
  if (keys.length !== 3 || keys[0] !== 'children' || keys[1] !== 'kind' || keys[2] !== 'parentGoalId') {
    return { ok: false, error: 'Proposal has unsupported fields.' };
  }
  if (parsed.kind !== 'goal_breakdown') return { ok: false, error: 'Unsupported proposal kind.' };
  if (typeof parsed.parentGoalId !== 'string' || !/^[A-Za-z0-9_.:-]{1,100}$/.test(parsed.parentGoalId)) {
    return { ok: false, error: 'parentGoalId is invalid.' };
  }
  if (!Array.isArray(parsed.children) || parsed.children.length < 1 || parsed.children.length > MAX_BREAKDOWN_CHILDREN) {
    return { ok: false, error: `children must contain 1 to ${MAX_BREAKDOWN_CHILDREN} items.` };
  }
  const children = [];
  for (const child of parsed.children) {
    if (!child || typeof child !== 'object' || Array.isArray(child)) {
      return { ok: false, error: 'Each child must be an object.' };
    }
    const childKeys = Object.keys(child).sort();
    if (childKeys.length !== 4
      || childKeys[0] !== 'level' || childKeys[1] !== 'periodEnd'
      || childKeys[2] !== 'periodStart' || childKeys[3] !== 'title') {
      return { ok: false, error: 'A child has unsupported fields.' };
    }
    if (!['month', 'week', 'day'].includes(child.level)) {
      return { ok: false, error: 'A child level is invalid.' };
    }
    if (typeof child.title !== 'string' || child.title.trim().length === 0 || child.title.length > 200) {
      return { ok: false, error: 'A child title is invalid.' };
    }
    if (!validPeriod(child.level, child.periodStart, child.periodEnd)) {
      return { ok: false, error: 'A child period is invalid for its level.' };
    }
    children.push({
      level: child.level,
      title: child.title.trim(),
      periodStart: child.periodStart,
      periodEnd: child.periodEnd,
    });
  }
  return { ok: true, proposal: { kind: 'goal_breakdown', parentGoalId: parsed.parentGoalId, children } };
}
