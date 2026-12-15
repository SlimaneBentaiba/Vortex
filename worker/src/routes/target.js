// Target (Tracker) API (R8a read-only + R8b confirmation-gated todo writes).
//
// Read routes:
//   GET /api/target/status  - configuration flag; never contacts Target.
//   GET /api/target/profile - reads the single allowlisted Target document.
// Write routes (only todosByDate/todosMonthly + updatedAt, R8b):
//   POST /api/target/todos/propose - read-only preview; never writes.
//   POST /api/target/todos         - confirmed apply (X-Confirm: true).
//   POST /api/target/todos/undo    - confirmed undo (X-Confirm: true).
// The connector is scoped by the server-side TARGET_UID and TARGET_PROJECT_ID;
// the client cannot choose a document path. Journal fields are excluded.

import { requireAuth } from '../lib/auth.js';
import { json, readJsonBody } from '../lib/http.js';
import { TargetError, targetConfig } from '../target/auth.js';
import { readTargetProfile } from '../target/firestore.js';
import { proposeTargetTodo, applyTargetTodo, undoTargetTodo } from '../target/writes.js';

function badRequest(message) {
  return json({ error: 'invalid_input', message }, 400);
}

function confirmationRequired() {
  return json({
    error: 'confirmation_required',
    message: 'Explicit confirmation required (header X-Confirm: true).',
  }, 400);
}

function isConfirmed(request) {
  return request.headers.get('x-confirm') === 'true';
}

function handleError(error) {
  if (error instanceof TargetError) {
    switch (error.code) {
      case 'not_configured':
        return json({ error: 'target_not_configured', message: error.message }, 503);
      case 'auth_failed':
        return json({ error: 'target_auth_failed', message: error.message }, 502);
      case 'not_found':
        return json({ error: 'target_not_found', message: error.message }, 404);
      case 'invalid_input':
        return badRequest(error.message);
      case 'conflict':
        return json({ error: 'target_conflict', message: error.message }, 409);
      default:
        return json({ error: 'target_unavailable', message: 'Target is unavailable right now.' }, 502);
    }
  }
  return json({ error: 'internal_error', message: 'Target operation failed.' }, 500);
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
  if (!contentType.includes('application/json')) {
    return { error: badRequest('Content-Type must be application/json.') };
  }
  let input;
  try {
    input = await readJsonBody(request);
  } catch {
    return { error: badRequest('Invalid JSON body.') };
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { error: badRequest('Request body must be a JSON object.') };
  }
  return { input };
}

async function handleStatus(user, request, env) {
  let configured = true;
  try { targetConfig(env); } catch { configured = false; }
  return json({ configured, readOnly: true });
}

async function handleProfile(user, request, env) {
  const profile = await readTargetProfile(env);
  return json({ readOnly: true, profile });
}

async function handlePropose(user, request, env) {
  const parsed = await readObject(request);
  if (parsed.error) return parsed.error;
  const proposal = await proposeTargetTodo(env, parsed.input);
  return json(proposal);
}

async function handleApply(user, request, env) {
  if (!isConfirmed(request)) return confirmationRequired();
  const parsed = await readObject(request);
  if (parsed.error) return parsed.error;
  const body = parsed.input;
  const options = {};
  let operation = body;
  if (Object.prototype.hasOwnProperty.call(body, 'expectedUpdateTime')) {
    options.expectedUpdateTime = body.expectedUpdateTime;
    operation = { ...body };
    delete operation.expectedUpdateTime;
  }
  const result = await applyTargetTodo(env, operation, options);
  return json(result);
}

async function handleUndo(user, request, env) {
  if (!isConfirmed(request)) return confirmationRequired();
  const parsed = await readObject(request);
  if (parsed.error) return parsed.error;
  const body = parsed.input;
  for (const name of Object.keys(body)) {
    if (name !== 'undoToken') return badRequest(`${name} is not supported.`);
  }
  if (typeof body.undoToken !== 'string' || body.undoToken.length === 0) {
    return badRequest('undoToken is required.');
  }
  const result = await undoTargetTodo(env, body.undoToken);
  return json(result);
}

export const targetRoutes = [
  {
    path: '/api/target/status',
    methods: {
      GET: (request, env) => withAuth(request, env, handleStatus),
    },
  },
  {
    path: '/api/target/profile',
    methods: {
      GET: (request, env) => withAuth(request, env, handleProfile),
    },
  },
  {
    path: '/api/target/todos/propose',
    methods: {
      POST: (request, env) => withAuth(request, env, handlePropose),
    },
  },
  {
    path: '/api/target/todos',
    methods: {
      POST: (request, env) => withAuth(request, env, handleApply),
    },
  },
  {
    path: '/api/target/todos/undo',
    methods: {
      POST: (request, env) => withAuth(request, env, handleUndo),
    },
  },
];
