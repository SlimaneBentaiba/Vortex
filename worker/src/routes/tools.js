// Tools API (R6): list the typed registry, execute a tool, list the audit log
// and undo an automatic action. Every route is authenticated and user scoped.
//
// Gated tools return 202 with an approval request. They never run here.

import { requireAuth } from '../lib/auth.js';
import { json, readJsonBody } from '../lib/http.js';
import { listTools } from '../tools/registry.js';
import { createToolExecutor, ToolExecutionError } from '../tools/executor.js';

function badRequest(message) {
  return json({ error: 'invalid_input', message }, 400);
}

function handleError(error) {
  if (error instanceof ToolExecutionError) {
    switch (error.code) {
      case 'invalid_input':
      case 'unknown_tool':
      case 'confirmation_required':
        return badRequest(error.message);
      case 'untrusted_source':
        return json({ error: 'untrusted_source', message: 'Web and file content cannot trigger tools.' }, 403);
      case 'not_found':
        return json({ error: 'not_found', message: error.message }, 404);
      case 'conflict':
      case 'state_conflict':
      case 'approval_expired':
        return json({ error: error.code, message: error.message }, 409);
      default:
        return json({ error: 'internal_error', message: 'Tool operation failed.' }, 500);
    }
  }
  return json({ error: 'internal_error', message: 'Tool operation failed.' }, 500);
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

function actionView(action) {
  return {
    id: action.id,
    runId: action.runId,
    stepId: action.stepId,
    toolType: action.toolType,
    riskLevel: action.riskLevel,
    status: action.status,
    summary: action.summary,
    parameters: action.parameters,
    result: action.result,
    undoable: action.status === 'executed' && action.undo !== null,
    idempotencyKey: action.idempotencyKey,
    createdAt: action.createdAt,
    undoneAt: action.undoneAt,
  };
}

async function handleListTools(user, request, env) {
  return json({ tools: listTools() });
}

async function handleExecute(user, request, env) {
  const parsed = await readObject(request);
  if (parsed.error) return parsed.error;
  const { tool, idempotencyKey, source = 'user', confirmed } = parsed.input;
  let parameters = parsed.input.parameters;
  if (parameters === undefined) parameters = {};
  if (confirmed !== undefined && parameters && typeof parameters === 'object'
    && !Array.isArray(parameters) && parameters.confirmed === undefined) {
    parameters = { ...parameters, confirmed };
  }
  const executor = createToolExecutor(env.DB);
  const result = await executor.execute(user.uid, {
    tool, parameters, idempotencyKey, source,
  });
  if (result.status === 'approval_required') {
    return json({
      status: result.status,
      approval: result.approval,
      runId: result.runId,
      stepId: result.stepId,
    }, 202);
  }
  return json({
    status: result.status,
    action: result.action ? actionView(result.action) : null,
    result: result.result ?? result.action?.result ?? null,
  });
}

async function handleListActions(user, request, env) {
  const url = new URL(request.url);
  const limit = integerQuery(url, 'limit', { fallback: 50, min: 1, max: 100 });
  if (limit.error) return limit.error;
  const status = url.searchParams.get('status') || null;
  const executor = createToolExecutor(env.DB);
  const actions = await executor.listActions(user.uid, { status, limit: limit.value });
  return json({ actions: actions.map(actionView) });
}

async function handleUndo(user, request, env, params) {
  const executor = createToolExecutor(env.DB);
  const result = await executor.undo(user.uid, params.id);
  return json({ status: result.status, action: actionView(result.action) });
}

export const toolRoutes = [
  {
    path: '/api/tools',
    methods: {
      GET: (request, env) => withAuth(request, env, handleListTools),
    },
  },
  {
    path: '/api/tools/execute',
    methods: {
      POST: (request, env) => withAuth(request, env, handleExecute),
    },
  },
  {
    path: '/api/tools/actions',
    methods: {
      GET: (request, env) => withAuth(request, env, handleListActions),
    },
  },
  {
    path: '/api/tools/actions/:id/undo',
    methods: {
      POST: (request, env, ctx, params) => withAuth(request, env, (user) => handleUndo(user, request, env, params)),
    },
  },
];
