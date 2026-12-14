// Events and habits API — authenticated, user-scoped calendar and habits (R4).
//
// Recurrence expansion and habit streaks are computed by code. Nothing here
// calls a model.

import { requireAuth } from '../lib/auth.js';
import { json, readJsonBody } from '../lib/http.js';
import { createPlannerRepository, PlannerError } from '../planner/repository.js';
import {
  expandRecurrence,
  habitStreak,
  localDateOf,
  localDayRange,
  monthRange,
  addLocalDays,
} from '../planner/rules.js';

const MAX_EXPANDED_EVENTS = 500;
const MAX_HABITS = 100;

function repoFor(env) {
  return createPlannerRepository(env.DB);
}

function eventView(row) {
  return {
    id: row.id,
    title: row.title,
    startsAt: row.startsAt,
    endsAt: row.endsAt,
    allDay: row.allDay,
    location: row.location,
    goalId: row.goalId,
    recurrence: row.recurrence,
    ...(row.occurrenceDate ? { occurrenceDate: row.occurrenceDate } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function habitView(row) {
  return {
    id: row.id,
    title: row.title,
    cadence: row.cadence,
    targetPerPeriod: row.targetPerPeriod,
    status: row.status,
    goalId: row.goalId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function badRequest(message) {
  return json({ error: 'invalid_input', message }, 400);
}

function notFound(what) {
  return json({ error: 'not_found', message: `${what} not found.` }, 404);
}

function handleError(error) {
  if (error instanceof PlannerError) {
    switch (error.code) {
      case 'invalid_input': return badRequest(error.message);
      case 'not_found': return notFound('Record');
      case 'conflict': return json({ error: 'conflict', message: 'Record could not be saved.' }, 409);
      case 'referenced': return json({ error: 'conflict', message: 'Move or delete the linked items first.' }, 409);
      default: return json({ error: 'internal_error', message: 'Planner operation failed.' }, 500);
    }
  }
  // Date/range helpers throw RangeError for malformed input.
  if (error instanceof RangeError) return badRequest(error.message);
  return json({ error: 'internal_error', message: 'Planner operation failed.' }, 500);
}

async function withAuth(request, env, handler) {
  const auth = await requireAuth(request, env);
  if (auth.response) return auth.response;
  try {
    return await handler(auth.user, request, env);
  } catch (error) {
    return handleError(error);
  }
}

async function readObject(request) {
  const contentType = request.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) return { error: badRequest('Content-Type must be application/json.') };
  let input;
  try { input = await readJsonBody(request); } catch { return { error: badRequest('Invalid JSON body.') }; }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { error: badRequest('Request body must be a JSON object.') };
  }
  return { input };
}

function eventRange(url) {
  if (url.searchParams.has('month')) return monthRange(url.searchParams.get('month'));
  const from = url.searchParams.get('from');
  const to = url.searchParams.get('to');
  if (from && to) return { from, to };
  return localDayRange(localDateOf(new Date().toISOString()));
}

// ---- Events ----

async function handleListEvents(user, request, env) {
  const url = new URL(request.url);
  const range = eventRange(url);
  const repo = repoFor(env);
  const raw = await repo.listEvents(user.uid, { from: range.from, to: range.to, limit: 100 });
  const expanded = raw
    .flatMap((event) => expandRecurrence(event, range))
    .sort((a, b) => (a.startsAt < b.startsAt ? -1 : a.startsAt > b.startsAt ? 1 : 0))
    .slice(0, MAX_EXPANDED_EVENTS);
  return json({ events: expanded.map(eventView) });
}

async function handleCreateEvent(user, request, env) {
  const parsed = await readObject(request);
  if (parsed.error) return parsed.error;
  const event = await repoFor(env).createEvent(user.uid, parsed.input);
  return json({ event: eventView(event) }, 201);
}

async function handleGetEvent(user, request, env, params) {
  const event = await repoFor(env).getEvent(user.uid, params.id);
  if (!event) return notFound('Event');
  return json({ event: eventView(event) });
}

async function handleUpdateEvent(user, request, env, params) {
  const parsed = await readObject(request);
  if (parsed.error) return parsed.error;
  const event = await repoFor(env).updateEvent(user.uid, params.id, parsed.input);
  if (!event) return notFound('Event');
  return json({ event: eventView(event) });
}

async function handleDeleteEvent(user, request, env, params) {
  const deleted = await repoFor(env).deleteEvent(user.uid, params.id);
  if (!deleted) return notFound('Event');
  return json({ deleted: true });
}

// ---- Habits ----

function currentPeriodCount(entries, today, cadence) {
  if (cadence === 'daily') return entries.filter((entry) => entry.entryDate === today).length;
  const date = new Date(`${today}T00:00:00.000Z`);
  const weekday = (date.getUTCDay() + 6) % 7;
  const weekStart = new Date(date.getTime() - weekday * 86_400_000).toISOString().slice(0, 10);
  const weekEnd = addLocalDays(weekStart, 7);
  return entries.filter((entry) => entry.entryDate >= weekStart && entry.entryDate < weekEnd).length;
}

async function habitWithStreak(repo, userId, habit, { today, from, to }) {
  const entries = await repo.listHabitEntries(userId, habit.id, { from, to, limit: 366 });
  return {
    ...habitView(habit),
    streak: habitStreak(entries, {
      today,
      cadence: habit.cadence,
      targetPerPeriod: habit.targetPerPeriod,
    }),
    entries: entries.map((entry) => ({ entryDate: entry.entryDate, doneAt: entry.doneAt })),
    targetMet: currentPeriodCount(entries, today, habit.cadence) >= habit.targetPerPeriod,
  };
}

async function handleListHabits(user, request, env) {
  const url = new URL(request.url);
  const today = url.searchParams.get('today') || localDateOf(new Date().toISOString());
  const from = url.searchParams.get('from') || addLocalDays(today, -365);
  const to = url.searchParams.get('to') || today;
  const repo = repoFor(env);
  const habits = await repo.listHabits(user.uid, { limit: MAX_HABITS });
  const views = await Promise.all(
    habits.map((habit) => habitWithStreak(repo, user.uid, habit, { today, from, to })),
  );
  return json({ habits: views });
}

async function handleCreateHabit(user, request, env) {
  const parsed = await readObject(request);
  if (parsed.error) return parsed.error;
  const habit = await repoFor(env).createHabit(user.uid, parsed.input);
  return json({ habit: { ...habitView(habit), streak: { current: 0, best: 0 }, entries: [], targetMet: false } }, 201);
}

async function handleGetHabit(user, request, env, params) {
  const repo = repoFor(env);
  const habit = await repo.getHabit(user.uid, params.id);
  if (!habit) return notFound('Habit');
  const url = new URL(request.url);
  const today = url.searchParams.get('today') || localDateOf(new Date().toISOString());
  return json({ habit: await habitWithStreak(repo, user.uid, habit, {
    today, from: addLocalDays(today, -365), to: today,
  }) });
}

async function handleUpdateHabit(user, request, env, params) {
  const parsed = await readObject(request);
  if (parsed.error) return parsed.error;
  const habit = await repoFor(env).updateHabit(user.uid, params.id, parsed.input);
  if (!habit) return notFound('Habit');
  return json({ habit: habitView(habit) });
}

async function handleDeleteHabit(user, request, env, params) {
  const deleted = await repoFor(env).deleteHabit(user.uid, params.id);
  if (!deleted) return notFound('Habit');
  return json({ deleted: true });
}

async function handleCheckIn(user, request, env, params) {
  let input = {};
  try { input = await readJsonBody(request); } catch { input = {}; }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return badRequest('Request body must be a JSON object.');
  const date = input.date || localDateOf(new Date().toISOString());
  const repo = repoFor(env);
  const entry = await repo.checkInHabit(user.uid, params.id, date);
  const habit = await repo.getHabit(user.uid, params.id);
  const today = localDateOf(new Date().toISOString());
  const view = await habitWithStreak(repo, user.uid, habit, {
    today, from: addLocalDays(today, -365), to: today,
  });
  return json({ entry: { entryDate: entry.entryDate, doneAt: entry.doneAt }, habit: view });
}

export const plannerRoutes = [
  {
    path: '/api/events',
    methods: {
      GET: (request, env) => withAuth(request, env, handleListEvents),
      POST: (request, env) => withAuth(request, env, handleCreateEvent),
    },
  },
  {
    path: '/api/events/:id',
    methods: {
      GET: (request, env, ctx, params) => withAuth(request, env, (user) => handleGetEvent(user, request, env, params)),
      PATCH: (request, env, ctx, params) => withAuth(request, env, (user) => handleUpdateEvent(user, request, env, params)),
      DELETE: (request, env, ctx, params) => withAuth(request, env, (user) => handleDeleteEvent(user, request, env, params)),
    },
  },
  {
    path: '/api/habits',
    methods: {
      GET: (request, env) => withAuth(request, env, handleListHabits),
      POST: (request, env) => withAuth(request, env, handleCreateHabit),
    },
  },
  {
    path: '/api/habits/:id',
    methods: {
      GET: (request, env, ctx, params) => withAuth(request, env, (user) => handleGetHabit(user, request, env, params)),
      PATCH: (request, env, ctx, params) => withAuth(request, env, (user) => handleUpdateHabit(user, request, env, params)),
      DELETE: (request, env, ctx, params) => withAuth(request, env, (user) => handleDeleteHabit(user, request, env, params)),
    },
  },
  {
    path: '/api/habits/:id/checkin',
    methods: {
      POST: (request, env, ctx, params) => withAuth(request, env, (user) => handleCheckIn(user, request, env, params)),
    },
  },
];
