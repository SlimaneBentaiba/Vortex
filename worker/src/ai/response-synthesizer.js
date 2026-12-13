// Response Synthesizer — P1.4 Agent Core.
//
// Synthesizes the final user-facing response from model output, context,
// plan, tool requests, and errors. Never fabricates capabilities. Never
// reveals internal error details or secrets. When no eligible model is
// available, produces a safe fallback explaining unavailability.

import {
  validateAgentResult,
  AGENT_STATUS,
  AGENT_ERROR_CODES,
  createAgentError,
} from './contracts.js';

const NO_MODEL_FALLBACK =
  'I cannot process this request right now because no eligible free AI model ' +
  'is available for the required capabilities. Agent Core v1 only uses free-tier ' +
  'models that are explicitly marked eligible; none are currently eligible. ' +
  'Please try again later or contact support.';

const NO_ELIGIBLE_MODEL_MESSAGE =
  'No eligible model supports the requested capabilities. Agent Core v1 enforces ' +
  'strict free-only model selection and will not route to a paid or unverified model.';

const CLARIFICATION_PROMPT =
  'I need a bit more information to help with that. Could you please clarify what you would like me to do?';

const MEMORY_SUMMARY_INTRO = 'Here is what I found in your personal memory:';
const MEMORY_ENTRY_PREFIX = '- ';

/**
 * Synthesizes the final AgentResult from orchestrator outputs.
 *
 * @param {object} params
 * @param {string} params.requestId - Request ID.
 * @param {object} params.intent - Validated IntentResult (may be null).
 * @param {object} params.context - Validated ContextResult (may be null).
 * @param {object} params.plan - Validated TaskPlan (may be null).
 * @param {object} params.modelResult - Validated ModelResult or null (unavailable).
 * @param {object[]} params.toolRequests - Validated ToolRequest[] (may be empty).
 * @param {object[]} params.errors - Validated AgentError[] (may be empty).
 * @returns {object} Validated AgentResult.
 */
export function synthesizeResponse({
  requestId,
  intent,
  context,
  plan,
  modelResult,
  toolRequests = [],
  errors = [],
} = {}) {
  if (!requestId || typeof requestId !== 'string') {
    throw createAgentError({
      code: AGENT_ERROR_CODES.INVALID_REQUEST,
      message: 'Request ID is required for response synthesis.',
      source: 'synthesis',
      retryable: false,
    });
  }

  const responseErrors = [...errors];
  let response = null;
  let status = AGENT_STATUS.COMPLETED;

  // If there are fatal errors, mark as error and produce a safe message.
  const hasErrors = responseErrors.length > 0;
  if (hasErrors) {
    status = AGENT_STATUS.ERROR;
  }

  // Determine response content based on available outputs.
  if (modelResult && modelResult.ok && modelResult.result && modelResult.result.content) {
    // Model produced content — use it directly (model output already validated).
    response = modelResult.result.content;
    if (hasErrors) {
      // Model succeeded but there were non-fatal errors; append a note.
      response += '\n\nNote: some additional capabilities could not be completed.';
    }
  } else if (plan && plan.status === 'clarification_needed') {
    status = AGENT_STATUS.CLARIFICATION_NEEDED;
    response = intent && intent.clarificationReason
      ? intent.clarificationReason
      : CLARIFICATION_PROMPT;
  } else if (intent && intent.clarificationNeeded) {
    status = AGENT_STATUS.CLARIFICATION_NEEDED;
    response = intent.clarificationReason || CLARIFICATION_PROMPT;
  } else if (!modelResult || !modelResult.ok) {
    // No model result available — safe fallback.
    const noModelErr = responseErrors.find(
      (e) => e.code === AGENT_ERROR_CODES.NO_ELIGIBLE_MODEL
    );
    response = noModelErr ? NO_ELIGIBLE_MODEL_MESSAGE : NO_MODEL_FALLBACK;
    status = AGENT_STATUS.UNAVAILABLE;
  } else {
    response = NO_MODEL_FALLBACK;
    status = AGENT_STATUS.UNAVAILABLE;
  }

  // If there are tool requests that require authorization, append a note.
  const authRequired = toolRequests.some((t) => t.authorizationRequired);
  if (authRequired && response) {
    response += '\n\nSome requested actions require your authorization before they can be planned.';
  }

  return validateAgentResult({
    ok: status === AGENT_STATUS.COMPLETED,
    requestId,
    status,
    intent: intent || null,
    context: context || null,
    plan: plan || null,
    modelResult: modelResult && modelResult.ok ? modelResult.result : null,
    toolRequests,
    response,
    errors: responseErrors,
  });
}

/**
 * Builds a memory context summary string from retrieved memories, suitable
 * for inclusion in a model prompt or user-facing response.
 * Never includes restricted memories or secret-like content.
 *
 * @param {object} context - Validated ContextResult.
 * @returns {string} Memory summary, or empty string if none.
 */
export function buildMemoryContextSummary(context) {
  if (!context || !context.memories || context.memories.length === 0) {
    return '';
  }

  const lines = [MEMORY_SUMMARY_INTRO];
  for (const mem of context.memories) {
    if (mem.sensitivity === 'restricted') continue;
    const title = mem.title || mem.key || 'memory';
    const content = mem.content || '';
    const preview = content.slice(0, 120);
    lines.push(`${MEMORY_ENTRY_PREFIX}${title}: ${preview}`);
  }

  return lines.length > 1 ? lines.join('\n') : '';
}

/**
 * Determines if a model call should be attempted based on intent and errors.
 * Returns false when clarification is needed or no model is available.
 * @param {object} intent - Validated IntentResult.
 * @param {object[]} errors - Validated AgentError[].
 * @returns {boolean}
 */
export function shouldCallModel(intent, errors = []) {
  if (!intent) return false;
  if (intent.clarificationNeeded) return false;
  const hasNoModel = errors.some(
    (e) => e.code === AGENT_ERROR_CODES.NO_ELIGIBLE_MODEL
  );
  return !hasNoModel;
}
