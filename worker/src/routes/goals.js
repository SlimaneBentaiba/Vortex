// Goals API — authenticated, user-scoped goal tree (R4).
//
// Identity is derived only from the verified Firebase ID token. Progress is
// computed by code (worker/src/planner/rules.js), never by the model.

import { requireAuth } from '../lib/auth.js';
import { json, readJsonBody } from '../lib/http.js';
import { createPlannerRepository, PlannerError } from '../planner/repository.js';
import { goalProgress } from '../planner/rules.js';

function repoFor(env) {
  return createPlannerRepository(env.DB);
}

function goalView(row) {
  return {
    id: row.id,
    parentId: row.parentId,
    level: row.level,
    title: row.title,
    periodStart: row.periodStart,
    periodEnd: row.periodEnd,
    status: row.status,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function badRequest(message) {
  return json({ error: 'invalid_input', message }, 400);
}

function notFound() {
  return json({ error: 'not_found', message: 'Goal not found.' }, 404);
}

function handleError(error) {
  if (error instanceof PlannerError) {
    switch (error.code) {
      case 'invalid_input': return badRequest(error.message);
      case 'not_found': return notFound();
      case 'cycle': return badRequest('That change would create a goal cycle.');
      case 'conflict': return json({ error: 'conflict', message: 'Goal could not be saved.' }, 409);
      case 'referenced': return json({ error: 'conflict', message: 'Move or delete the linked items first.' }, 409);
      default: return json({ error: 'internal_error', message: 'Goal operation failed.' }, 500);
    }
  }
  return json({ error: 'internal_error', message: 'Goal operation failed.' }, 500);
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

async function handleList(user, request, env) {
  const url = new URL(request.url);
  const repo = repoFor(env);
  const goals = await repo.listGoals(user.uid, {
    status: url.searchParams.get('status') || null,
    level: url.searchParams.get('level') || null,
  });
  return json({ goals: goals.map(goalView) });
}

async function handleCreate(user, request, env) {
  const parsed = await readObject(request);
  if (parsed.error) return parsed.error;
  const goal = await repoFor(env).createGoal(user.uid, parsed.input);
  return json({ goal: goalView(goal) }, 201);
}

async function handleGet(user, request, env, params) {
  const goal = await repoFor(env).getGoal(user.uid, params.id);
  if (!goal) return notFound();
  return json({ goal: goalView(goal) });
}

async function handleUpdate(user, request, env, params) {
  const parsed = await readObject(request);
  if (parsed.error) return parsed.error;
  const goal = await repoFor(env).updateGoal(user.uid, params.id, parsed.input);
  if (!goal) return notFound();
  return json({ goal: goalView(goal) });
}

async function handleDelete(user, request, env, params) {
  const deleted = await repoFor(env).deleteGoal(user.uid, params.id);
  if (!deleted) return notFound();
  return json({ deleted: true });
}

async function handleProgress(user, request, env, params) {
  const repo = repoFor(env);
  const goal = await repo.getGoal(user.uid, params.id);
  if (!goal) return notFound();
  const [goals, tasks] = await Promise.all([
    repo.listGoals(user.uid),
    repo.listTasks(user.uid, { limit: 100 }),
  ]);
  return json({ progress: goalProgress(goals, tasks, params.id) });
}

export const goalRoutes = [
  {
    path: '/api/goals',
    methods: {
      GET: (request, env) => withAuth(request, env, handleList),
      POST: (request, env) => withAuth(request, env, handleCreate),
    },
  },
  {
    path: '/api/goals/:id',
    methods: {
      GET: (request, env, ctx, params) => withAuth(request, env, (user) => handleGet(user, request, env, params)),
      PATCH: (request, env, ctx, params) => withAuth(request, env, (user) => handleUpdate(user, request, env, params)),
      DELETE: (request, env, ctx, params) => withAuth(request, env, (user) => handleDelete(user, request, env, params)),
    },
  },
  {
    path: '/api/goals/:id/progress',
    methods: {
      GET: (request, env, ctx, params) => withAuth(request, env, (user) => handleProgress(user, request, env, params)),
    },
  },
];
