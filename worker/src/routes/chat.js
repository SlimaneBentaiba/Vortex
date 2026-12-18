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
import { consumeChatRateLimit } from '../lib/chat-rate-limit.js';
import { runAgent } from '../ai/agent-core.js';
import { createTaskRepository } from '../ai/task-repository.js';
import { detectMemoryProposal } from '../ai/memory-proposal.js';
import { AGENT_STATUS, AGENT_ERROR_CODES } from '../ai/contracts.js';
import { selectModel, PROVIDER_SECRET_ENV } from '../ai/router.js';
import { handleTargetChat } from '../target/chat.js';
import { handleDriveChat } from '../drive/chat.js';

const MAX_MESSAGE_LENGTH = 4000;
const CONVERSATION_ID_RE = /^[A-Za-z0-9_.:-]{1,100}$/;
const CONVERSATION_TITLE_LENGTH = 60;

const PROVIDER_FAILURE_CODES = new Set([
  AGENT_ERROR_CODES.PROVIDER_TIMEOUT,
  AGENT_ERROR_CODES.PROVIDER_UNAVAILABLE,
  AGENT_ERROR_CODES.INVALID_PROVIDER_RESPONSE,
  AGENT_ERROR_CODES.INVALID_MODEL_OUTPUT,
]);

function hasConfiguredProviderKey(env) {
  return Object.values(PROVIDER_SECRET_ENV).some((name) => {
    const value = env?.[name];
    return typeof value === 'string' && value.trim().length > 0;
  });
}

/**
 * Maps an unavailable Agent Core result to a stable public error code.
 * Messages are inspected only for the safe provider rate-limit marker; user
 * content and provider response bodies are never involved.
 * @param {object} result - AgentResult.
 * @param {object} env - Worker environment.
 * @returns {string|null} Stable error code, or null when unknown.
 */
export function classifyModelFailure(result, env) {
  const errors = Array.isArray(result?.errors) ? result.errors : [];

  if (errors.some((error) => /rate.?limit/i.test(error?.message || ''))) {
    return 'rate_limited';
  }
  if (errors.some((error) => PROVIDER_FAILURE_CODES.has(error?.code))) {
    return 'providers_failed';
  }
  if (errors.some((error) => error?.code === AGENT_ERROR_CODES.NO_ELIGIBLE_MODEL)) {
    return hasConfiguredProviderKey(env) ? 'no_capable_model' : 'no_key';
  }
  return null;
}

function logModelFailure(code, env, status) {
  let provider = 'none';
  try {
    const selection = selectModel({ capabilities: ['text'], env });
    if (selection.ok) provider = selection.selection.provider;
  } catch {
    provider = 'none';
  }
  // Never log user content, provider response bodies, or credentials.
  console.error('Chat model unavailable:', { code, provider, status });
}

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

function conversationNotFound() {
  return json({ error: 'not_found', message: 'Conversation not found.' }, 404);
}

function titleFromMessage(message) {
  return message.trim().replace(/\s+/g, ' ').slice(0, CONVERSATION_TITLE_LENGTH);
}

function logPersistenceFailure(error) {
  // Never log message content or raw storage messages.
  const code = typeof error?.code === 'string' && error.code ? error.code : 'storage_error';
  console.error('Chat persistence failed:', code);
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

  // ---- Per-user rate limit (in-memory, per isolate) ----
  const rateLimit = consumeChatRateLimit(userId);
  if (!rateLimit.allowed) {
    return json(
      {
        error: 'rate_limit_exceeded',
        message: 'Too many chat messages. Please slow down and try again later.',
        retryAfter: rateLimit.retryAfter,
      },
      429,
      { 'Retry-After': String(rateLimit.retryAfter) },
    );
  }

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

  const trimmedMessage = message.trim();
  const memoryProposal = detectMemoryProposal(trimmedMessage);

  // ---- Validate optional conversation id ----
  const requestedConversationId = input.conversationId;
  if (
    requestedConversationId !== undefined
    && requestedConversationId !== null
    && (typeof requestedConversationId !== 'string' || !CONVERSATION_ID_RE.test(requestedConversationId))
  ) {
    return badRequest('conversationId must be a valid id.');
  }

  // ---- Persist conversation and user message (best effort) ----
  // A storage problem must not discard a valid model answer (same resilience rule
  // as context retrieval in R0 task 3). Nothing is logged beyond a stable code.
  let repo = null;
  let conversationId = null;
  let userMessageId = null;
  let conversationHistory = [];
  if (env?.DB) {
    try {
      repo = createTaskRepository(env.DB);
      if (requestedConversationId) {
        const existing = await repo.getConversation(userId, requestedConversationId);
        if (!existing) return conversationNotFound();
        conversationId = existing.id;
      } else {
        const created = await repo.createConversation(userId, {
          title: titleFromMessage(trimmedMessage),
        });
        conversationId = created.id;
      }
      // Load prior turns before storing the current message so it is not sent twice.
      const previousMessages = await repo.listMessages(userId, conversationId);
      conversationHistory = previousMessages.map(({ role, content }) => ({ role, content }));
      const userMessage = await repo.appendMessage(userId, {
        conversationId,
        role: 'user',
        content: trimmedMessage,
        requestId,
      });
      userMessageId = userMessage.id;
    } catch (error) {
      logPersistenceFailure(error);
      repo = null;
      conversationId = null;
      userMessageId = null;
      conversationHistory = [];
    }
  }

  // ---- Build Agent Core request ----
  const agentRequest = {
    userId,
    message: trimmedMessage,
    requestId,
    capabilities: ['text'],
    ...(conversationId ? { conversationId } : {}),
    conversationHistory,
  };

  // ---- Run Agent Core ----
  // Deterministic Target read/propose intents short-circuit the model so the
  // answer uses real data or a confirmation card and never invents Target state.
  const memoryService = getService(env);
  let result = null;
  let targetProposal = null;
  let driveProposal = null;
  try {
    const targetChat = await handleTargetChat({ env, message: trimmedMessage });
    if (targetChat && targetChat.handled) {
      targetProposal = targetChat.targetProposal || null;
      result = {
        ok: true,
        requestId,
        status: AGENT_STATUS.COMPLETED,
        response: targetChat.response,
        errors: [],
        toolRequests: [],
        modelResult: null,
      };
    }
  } catch {
    result = null;
  }
  if (!result) {
    try {
      const driveChat = await handleDriveChat({ env, userId, message: trimmedMessage });
      if (driveChat && driveChat.handled) {
        driveProposal = driveChat.driveProposal || null;
        result = {
          ok: true,
          requestId,
          status: AGENT_STATUS.COMPLETED,
          response: driveChat.response,
          errors: [],
          toolRequests: [],
          modelResult: null,
        };
      }
    } catch {
      result = null;
    }
  }
  if (!result) {
    try {
      result = await runAgent(agentRequest, {
        memoryService,
        actor,
        env,
      });
    } catch {
      return serverError();
    }
  }

  // ---- Persist the assistant reply ----
  // Only real answers (completed or clarification) are stored; unavailable/error
  // fallbacks are not conversation turns.
  let assistantMessageId = null;
  if (
    repo
    && conversationId
    && result.response
    && (result.status === AGENT_STATUS.COMPLETED || result.status === AGENT_STATUS.CLARIFICATION_NEEDED)
  ) {
    try {
      const assistantMessage = await repo.appendMessage(userId, {
        conversationId,
        role: 'assistant',
        content: result.response,
        provider: result.modelResult?.provider ?? null,
        model: result.modelResult?.actualModel || result.modelResult?.model || null,
        requestId: result.requestId || requestId,
      });
      assistantMessageId = assistantMessage.id;
    } catch (error) {
      logPersistenceFailure(error);
    }
  }

  // ---- Map AgentResult to API response ----
  let httpStatus = 200;
  let stableError = null;
  if (result.status === AGENT_STATUS.UNAVAILABLE) {
    httpStatus = 503;
    stableError = classifyModelFailure(result, env);
    if (stableError) logModelFailure(stableError, env, httpStatus);
  } else if (result.status === AGENT_STATUS.ERROR) {
    httpStatus = 500;
  }

  return json({
    ok: result.ok,
    requestId: result.requestId,
    status: result.status,
    ...(conversationId ? { conversationId } : {}),
    ...(userMessageId ? { userMessageId } : {}),
    ...(assistantMessageId ? { assistantMessageId } : {}),
    ...(memoryProposal ? { memoryProposal } : {}),
    ...(targetProposal ? { targetProposal } : {}),
    ...(driveProposal ? { driveProposal } : {}),
    response: result.response || null,
    ...(stableError ? { error: stableError } : {}),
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
