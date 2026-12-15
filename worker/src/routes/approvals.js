// Approvals API (R6): list pending approval requests and approve or deny them.
// Every route is authenticated and user scoped. A gated tool never runs here
// until the user approves it; a second decision is refused.

import { requireAuth } from '../lib/auth.js';
import { json, readJsonBody } from '../lib/http.js';
import { createToolExecutor, ToolExecutionError } from '../tools/executor.js';

function badRequest(message) {
  return json({ error: 'invalid_input', message }, 400);
}

function handleError(error) {
  if (error instanceof ToolExecutionError) {
    switch (error.code) {
      case 'invalid_input':
      case 'unknown_tool':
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
        return json({ error: 'internal_error', message: 'Approval operation failed.' }, 500);
    }
  }
  return json({ error: 'internal_error', message: 'Approval operation failed.' }, 500);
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

function integerQuery(url, name, { fallback = 50, min = 1, max = 100 } = {}) {
  if (!url.searchParams.has(name)) return { value: fallback };
  const raw = url.searchParams.get(name);
  if (!/^\d+$/.test(raw)) return { error: badRequest(`${name} must be an integer.`) };
  const value = Number(raw);
  if (value < min || value > max) return { error: badRequest(`${name} is out of range.`) };
  return { value };
}

function approvalView(approval) {
  return {
    id: approval.id,
    runId: approval.runId,
    stepId: approval.stepId,
    actionType: approval.actionType,
    riskLevel: approval.riskLevel,
    summary: approval.summary,
    parameters: approval.parameters,
    status: approval.status,
    requestedAt: approval.requestedAt,
    expiresAt: approval.expiresAt,
    decidedAt: approval.decidedAt,
  };
}

function actionSummary(action) {
  if (!action) return null;
  return {
    id: action.id,
    toolType: action.toolType,
    riskLevel: action.riskLevel,
    status: action.status,
    summary: action.summary,
    createdAt: action.createdAt,
  };
}

async function handleList(user, request, env) {
  const url = new URL(request.url);
  const limit = integerQuery(url, 'limit');
  if (limit.error) return limit.error;
  const status = url.searchParams.get('status') || null;
  const runId = url.searchParams.get('runId') || null;
  const statuses = new Set(['pending', 'approved', 'denied', 'expired', 'cancelled']);
  if (status !== null && !statuses.has(status)) {
    return badRequest('status is not valid.');
  }
  const executor = createToolExecutor(env.DB);
  const approvals = await executor.listApprovals(user.uid, { status, runId, limit: limit.value });
  return json({ approvals: approvals.map(approvalView) });
}

async function handleGet(user, request, env, params) {
  const executor = createToolExecutor(env.DB);
  const approval = await executor.getApproval(user.uid, params.id);
  if (!approval) return json({ error: 'not_found', message: 'Approval not found.' }, 404);
  return json({ approval: approvalView(approval) });
}

async function handleDecide(user, request, env, params) {
  const parsed = await readObject(request);
  if (parsed.error) return parsed.error;
  const decision = parsed.input.decision;
  if (decision !== 'approve' && decision !== 'deny') {
    return badRequest('decision must be approve or deny.');
  }
  const executor = createToolExecutor(env.DB);
  const result = await executor.decideApproval(user.uid, params.id, decision);
  return json({
    status: result.status,
    approval: approvalView(result.approval),
    action: actionSummary(result.action),
    result: result.result ?? null,
  });
}

export const approvalRoutes = [
  {
    path: '/api/approvals',
    methods: {
      GET: (request, env) => withAuth(request, env, handleList),
    },
  },
  {
    path: '/api/approvals/:id/decide',
    methods: {
      POST: (request, env, ctx, params) => withAuth(request, env, (user) => handleDecide(user, request, env, params)),
    },
  },
  {
    path: '/api/approvals/:id',
    methods: {
      GET: (request, env, ctx, params) => withAuth(request, env, (user, req, e) => handleGet(user, req, e, params)),
    },
  },
];
