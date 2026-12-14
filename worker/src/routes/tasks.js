// Tasks API — authenticated, user-scoped tasks, quick capture and My Day (R4).
//
// My Day never returns more than 3 priorities. The remaining open items are
// counted, not shown, until they are done or the user asks for the full list.

import { requireAuth } from '../lib/auth.js';
import { json, readJsonBody } from '../lib/http.js';
import { createPlannerRepository, PlannerError } from '../planner/repository.js';
import { topPriorities, checkOverload, localDateOf } from '../planner/rules.js';

const MAX_AVAILABLE_MINUTES = 1440;

function repoFor(env) {
  return createPlannerRepository(env.DB);
}

function taskView(row) {
  return {
    id: row.id,
    title: row.title,
    notes: row.notes,
    status: row.status,
    priority: row.priority,
    goalId: row.goalId,
    isInbox: row.isInbox,
    scheduledDate: row.scheduledDate,
    startAt: row.startAt,
    endsAt: row.endsAt,
    estimateMinutes: row.estimateMinutes,
    dueAt: row.dueAt,
    completedAt: row.completedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function badRequest(message) {
  return json({ error: 'invalid_input', message }, 400);
}

function notFound() {
  return json({ error: 'not_found', message: 'Task not found.' }, 404);
}

function handleError(error) {
  if (error instanceof PlannerError) {
    switch (error.code) {
      case 'invalid_input': return badRequest(error.message);
      case 'not_found': return notFound();
      case 'conflict': return json({ error: 'conflict', message: 'Task could not be saved.' }, 409);
      default: return json({ error: 'internal_error', message: 'Task operation failed.' }, 500);
    }
  }
  return json({ error: 'internal_error', message: 'Task operation failed.' }, 500);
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

function integerQuery(url, name, { fallback = null, min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (!url.searchParams.has(name)) return { value: fallback };
  const raw = url.searchParams.get(name);
  if (!/^\d+$/.test(raw)) return { error: badRequest(`${name} must be an integer.`) };
  const value = Number(raw);
  if (value < min || value > max) return { error: badRequest(`${name} is out of range.`) };
  return { value };
}

async function handleList(user, request, env) {
  const url = new URL(request.url);
  const limit = integerQuery(url, 'limit', { fallback: 50, min: 1, max: 100 });
  if (limit.error) return limit.error;
  let inbox = null;
  if (url.searchParams.has('inbox')) {
    const raw = url.searchParams.get('inbox');
    if (raw !== 'true' && raw !== 'false') return badRequest('inbox must be true or false.');
    inbox = raw === 'true';
  }
  const tasks = await repoFor(env).listTasks(user.uid, {
    date: url.searchParams.get('date') || null,
    from: url.searchParams.get('from') || null,
    to: url.searchParams.get('to') || null,
    status: url.searchParams.get('status') || null,
    goalId: url.searchParams.get('goalId') || null,
    inbox,
    limit: limit.value,
  });
  return json({ tasks: tasks.map(taskView) });
}

async function handleCreate(user, request, env) {
  const parsed = await readObject(request);
  if (parsed.error) return parsed.error;
  const task = await repoFor(env).createTask(user.uid, parsed.input);
  return json({ task: taskView(task) }, 201);
}

async function handleCapture(user, request, env) {
  const parsed = await readObject(request);
  if (parsed.error) return parsed.error;
  const task = await repoFor(env).captureTask(user.uid, parsed.input);
  return json({ task: taskView(task) }, 201);
}

async function handleGet(user, request, env, params) {
  const task = await repoFor(env).getTask(user.uid, params.id);
  if (!task) return notFound();
  return json({ task: taskView(task) });
}

async function handleUpdate(user, request, env, params) {
  const parsed = await readObject(request);
  if (parsed.error) return parsed.error;
  const task = await repoFor(env).updateTask(user.uid, params.id, parsed.input);
  if (!task) return notFound();
  return json({ task: taskView(task) });
}

async function handleDelete(user, request, env, params) {
  const deleted = await repoFor(env).deleteTask(user.uid, params.id);
  if (!deleted) return notFound();
  return json({ deleted: true });
}

async function handleToday(user, request, env) {
  const url = new URL(request.url);
  const date = url.searchParams.get('date') || localDateOf(new Date().toISOString());
  const available = integerQuery(url, 'availableMinutes', { fallback: 480, min: 1, max: MAX_AVAILABLE_MINUTES });
  if (available.error) return available.error;

  const repo = repoFor(env);
  const [tasks, inbox] = await Promise.all([
    repo.listTasks(user.uid, { date, limit: 100 }),
    repo.listTasks(user.uid, { inbox: true, limit: 100 }),
  ]);
  const open = tasks.filter((task) => task.status !== 'done' && task.status !== 'cancelled');
  const priorities = topPriorities(tasks, 3);
  const overload = checkOverload(tasks, { availableMinutes: available.value });

  return json({
    date,
    priorities: priorities.map(taskView),
    hiddenCount: Math.max(0, open.length - priorities.length),
    openCount: open.length,
    inboxCount: inbox.length,
    overload,
  });
}

export const taskRoutes = [
  {
    path: '/api/tasks',
    methods: {
      GET: (request, env) => withAuth(request, env, handleList),
      POST: (request, env) => withAuth(request, env, handleCreate),
    },
  },
  {
    path: '/api/tasks/capture',
    methods: {
      POST: (request, env) => withAuth(request, env, handleCapture),
    },
  },
  {
    path: '/api/tasks/today',
    methods: {
      GET: (request, env) => withAuth(request, env, handleToday),
    },
  },
  {
    path: '/api/tasks/:id',
    methods: {
      GET: (request, env, ctx, params) => withAuth(request, env, (user) => handleGet(user, request, env, params)),
      PATCH: (request, env, ctx, params) => withAuth(request, env, (user) => handleUpdate(user, request, env, params)),
      DELETE: (request, env, ctx, params) => withAuth(request, env, (user) => handleDelete(user, request, env, params)),
    },
  },
];
