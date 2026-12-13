// Chat API route — POST /api/chat (P1.5).
//
// Connects the frontend chat to the existing Agent Core v1 orchestrator.
// Derives identity exclusively from the verified Firebase ID token — never
// trusts a userId supplied by the frontend. Never executes tools. Never
// exposes provider errors, credentials, or internal stack traces.

import { createMemoryService } from '../memory/service.js';
import { createD1Repository } from '../memory/repositories/d1.js';
import { json, readJsonBody } from '../lib/http.js';
import { requireAuth, __setActorIdentity } from '../lib/auth.js';
import { runAgent } from '../ai/agent-core.js';
import { AGENT_STATUS, AGENT_ERROR_CODES } from '../ai/contracts.js';

const MAX_MESSAGE_LENGTH = 4000;

function getService(env) {
  if (!env || !env.DB) return null;
  return createMemoryService({ repo: createD1Repository(env.DB) });
}

function badRequest(message) {
  return json({ error: 'invalid_input', message }, 400);
}

function unauthorized() {
  return json({ error: 'unauthorized', message: 'Authentication required.' }, 401, {
    'WWW-Authenticate': 'Bearer',
  });
}

function serverError() {
  return json({ error: 'internal_error', message: 'Chat processing failed.' }, 500);
}

function unavailable(message) {
  return json({ error: 'unavailable', message }, 503);
}

/**
 * POST /api/chat
 * Authenticated chat endpoint backed by Agent Core v1.
 * @param {Request} request
 * @param {object} env - Worker environment.
 * @returns {Promise<Response>}
 */
export async function handleChat(request, env) {
  // ---- Authentication ----
  const auth = await requireAuth(request, env);
  if (auth.response) return auth.response;
  __setActorIdentity(request, auth.user);

  const userId = auth.user.uid;
  const requestId = crypto.randomUUID();
  const actor = { kind: 'agent', agent: 'core', userId, requestId };

  // ---- Content type ----
  const contentType = request.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) {
    return badRequest('Content-Type must be application/json.');
  }

  // ---- Request body ----
  let input;
  try {
    input = await readJsonBody(request);
  } catch {
    return badRequest('Invalid JSON body.');
  }

  // ---- Validate message ----
  // JSON.parse also accepts null, arrays, and primitives; reject them before
  // reading properties so malformed payload shapes never become 500 errors.
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return badRequest('Request body must be a JSON object.');
  }
  const message = input.message;
  if (typeof message !== 'string' || message.trim().length === 0) {
    return badRequest('Message is required and must be a non-empty string.');
  }
  if (message.length > MAX_MESSAGE_LENGTH) {
    return badRequest(`Message exceeds ${MAX_MESSAGE_LENGTH} characters.`);
  }

  // ---- Build Agent Core request ----
  const agentRequest = {
    userId,
    message: message.trim(),
    requestId,
    capabilities: ['text'],
  };

  // ---- Run Agent Core ----
  const memoryService = getService(env);
  let result;
  try {
    result = await runAgent(agentRequest, {
      memoryService,
      actor,
      env,
    });
  } catch {
    return serverError();
  }

  // ---- Map AgentResult to API response ----
  let httpStatus = 200;
  if (result.status === AGENT_STATUS.UNAVAILABLE) httpStatus = 503;
  else if (result.status === AGENT_STATUS.ERROR) httpStatus = 500;

  return json({
    ok: result.ok,
    requestId: result.requestId,
    status: result.status,
    response: result.response || null,
    ...(result.modelResult
      ? {
          model: {
            provider: result.modelResult.provider || null,
            model: result.modelResult.actualModel || result.modelResult.model || null,
          },
        }
      : {}),
    errors: result.errors || [],
  }, httpStatus);
}

export const chatRoutes = [
  { path: '/api/chat', methods: { POST: handleChat } },
];
