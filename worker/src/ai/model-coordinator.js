// Model Coordinator — P1.4 Agent Core.
//
// Integrates the Agent Core with the existing P1.3 Smart Router and
// P1.1 provider adapters. Never implements another Router. Never calls
// provider APIs directly. Never exposes API keys.

import {
  selectModel,
  PROVIDER_SECRET_ENV,
} from './router.js';
import { getModel, CAPABILITY_SUPPORTED } from './registry.js';
import { createAdapter } from './index.js';
import {
  AiProviderError,
  ERROR_CODES,
  MissingApiKeyError,
  TimeoutError,
  ProviderUnavailableError,
  InvalidProviderResponseError,
  normalizeUsage,
  normalizeFinishReason,
  sanitizeErrorForLog,
} from './contract.js';
import {
  validateModelResult,
  createAgentError,
  AGENT_ERROR_CODES,
  REQUEST_LIMITS,
} from './contracts.js';

const DEFAULT_MAX_TOKENS = 1000;
const DEFAULT_TEMPERATURE = 0.7;

// Capabilities that improve quality but must never make a request fail.
const PREFERENCE_CAPABILITIES = new Set(['reasoning']);

/**
 * Splits requested capabilities into hard requirements and preferences.
 * At least one hard requirement is always kept so the router can select.
 * @param {string[]} capabilities
 * @returns {{ required: string[], preferred: string[] }}
 */
function splitCapabilities(capabilities) {
  const required = [];
  const preferred = [];
  for (const capability of capabilities) {
    if (PREFERENCE_CAPABILITIES.has(capability)) {
      preferred.push(capability);
    } else {
      required.push(capability);
    }
  }
  return { required: required.length > 0 ? required : ['text'], preferred };
}

/** True when the registry marks the candidate as supporting the capability. */
function supportsCapability(candidate, capability) {
  const model = getModel(candidate.provider, candidate.modelId);
  return model?.capabilities?.[capability]?.state === CAPABILITY_SUPPORTED;
}

/**
 * Builds a normalized AiRequest for the provider adapter.
 * @param {object} params
 * @returns {object}
 */
function buildAiRequest({ model, messages, options = {}, requestId } = {}) {
  return {
    ...(model ? { model } : {}),
    messages: messages || [],
    options: {
      maxTokens: typeof options.maxTokens === 'number' ? options.maxTokens : DEFAULT_MAX_TOKENS,
      temperature: typeof options.temperature === 'number' ? options.temperature : DEFAULT_TEMPERATURE,
      stream: false,
      ...(typeof options.thinkingLevel === 'string' ? { thinkingLevel: options.thinkingLevel } : {}),
      requestId,
    },
  };
}

/**
 * Coordinates a model call through the existing Router and adapter.
 *
 * @param {object} params
 * @param {string[]} params.capabilities - Required capabilities for model selection.
 * @param {object} params.env - Worker environment (for credentials).
 * @param {object} params.messages - Normalized messages for the model.
 * @param {object} [params.options] - Request options.
 * @param {string} [params.requestId] - Request ID for tracing.
 * @returns {object} Validated ModelResult or unavailability result.
 */
export async function coordinateModel({ capabilities, env, messages, options, requestId, tier } = {}) {
  if (!capabilities || !Array.isArray(capabilities) || capabilities.length === 0) {
    return {
      ok: false,
      error: createAgentError({
        code: AGENT_ERROR_CODES.INVALID_REQUEST,
        message: 'Capabilities are required for model coordination.',
        source: 'model',
        retryable: false,
      }),
    };
  }

  // Step 1: Select a model through the existing Router. Preference-only
  // capabilities are removed so they cannot cause a no-eligible-model result.
  const { required, preferred } = splitCapabilities(capabilities);
  let selection;
  try {
    selection = selectModel({ capabilities: required, env, tier });
  } catch (error) {
    return {
      ok: false,
      error: createAgentError({
        code: AGENT_ERROR_CODES.INTERNAL_ERROR,
        message: 'Model selection failed.',
        source: 'model',
        retryable: false,
      }),
    };
  }

  // Step 2: Handle no eligible model — do not fabricate, do not fall back to paid.
  if (!selection.ok) {
    return {
      ok: false,
      error: createAgentError({
        code: AGENT_ERROR_CODES.NO_ELIGIBLE_MODEL,
        message: selection.message || 'No eligible free model supports the required capabilities.',
        source: 'model',
        retryable: false,
      }),
      routerResult: {
        requiredCapabilities: selection.requiredCapabilities,
        considered: selection.considered,
      },
    };
  }

  const MAX_FALLBACK_ATTEMPTS = 3;
  const TOTAL_BUDGET_MS = 25_000;
  const startedAt = Date.now();
  let candidates = [selection.selection, ...(selection.alternatives || [])];

  // Prefer candidates that support preference-only capabilities, keeping the
  // router's order within each group. Missing support is never a failure.
  if (preferred.length > 0) {
    const preferredCandidates = [];
    const otherCandidates = [];
    for (const candidate of candidates) {
      if (preferred.every((capability) => supportsCapability(candidate, capability))) {
        preferredCandidates.push(candidate);
      } else {
        otherCandidates.push(candidate);
      }
    }
    candidates = [...preferredCandidates, ...otherCandidates];
  }

  const failedProviders = new Set();
  let attempts = 0;
  let lastFailure = null;

  for (const candidate of candidates) {
    const { provider, modelId } = candidate;
    if (failedProviders.has(provider)) continue;
    if (attempts >= MAX_FALLBACK_ATTEMPTS) break;
    if (attempts > 0 && Date.now() - startedAt >= TOTAL_BUDGET_MS) break;
    attempts += 1;

    // Step 3: Create adapter through the existing factory.
    let adapter;
    try {
      adapter = createAdapter(provider, env);
    } catch (error) {
      if (error instanceof MissingApiKeyError) {
        failedProviders.add(provider);
        lastFailure = {
          ok: false,
          error: createAgentError({
            code: AGENT_ERROR_CODES.PROVIDER_UNAVAILABLE,
            message: `Provider ${provider} is not configured.`,
            source: 'model',
            retryable: false,
          }),
        };
      } else {
        lastFailure = {
          ok: false,
          error: createAgentError({
            code: AGENT_ERROR_CODES.INTERNAL_ERROR,
            message: `Failed to create provider adapter for ${provider}.`,
            source: 'model',
            retryable: false,
          }),
        };
      }
      continue;
    }

    // Step 4: Build and send the request through the adapter.
    const aiRequest = buildAiRequest({ model: modelId, messages, options, requestId });
    let modelResponse;
    try {
      modelResponse = await adapter.send(aiRequest);
    } catch (error) {
      lastFailure = handleProviderError(error, provider);
      if (error instanceof AiProviderError) {
        if (error.code === ERROR_CODES.AUTH_FAILURE || error.code === ERROR_CODES.MISSING_API_KEY) {
          failedProviders.add(provider);
        }
        if (error.code === ERROR_CODES.INVALID_REQUEST && candidates.length === 1) {
          break;
        }
      }
      continue;
    }

    // Step 5: Validate and normalize the model output. Model output is untrusted.
    try {
      return {
        ok: true,
        result: validateModelResult({
          provider,
          model: modelId,
          actualModel: modelResponse.actualModel,
          content: modelResponse.content,
          usage: modelResponse.usage,
          durationMs: modelResponse.durationMs,
          finishReason: modelResponse.finishReason,
        }),
      };
    } catch (error) {
      lastFailure = {
        ok: false,
        error: createAgentError({
          code: AGENT_ERROR_CODES.INVALID_MODEL_OUTPUT,
          message: 'Model response failed validation.',
          source: 'model',
          retryable: false,
        }),
      };
      continue;
    }
  }

  return lastFailure || {
    ok: false,
    error: createAgentError({
      code: AGENT_ERROR_CODES.PROVIDER_UNAVAILABLE,
      message: 'All eligible models failed.',
      source: 'model',
      retryable: true,
    }),
  };
}

/**
 * Converts a provider error into a safe Agent Core error result.
 * Never leaks API keys or internal stack traces.
 * @param {Error} error - Provider error.
 * @param {string} provider - Provider ID.
 * @returns {object} Error result.
 */
function handleProviderError(error, provider) {
  // AiProviderError instances are already safe and normalized.
  if (error instanceof AiProviderError) {
    let code = AGENT_ERROR_CODES.PROVIDER_UNAVAILABLE;
    let retryable = false;

    switch (error.code) {
      case ERROR_CODES.TIMEOUT:
        code = AGENT_ERROR_CODES.PROVIDER_TIMEOUT;
        retryable = true;
        break;
      case ERROR_CODES.RATE_LIMIT:
        code = AGENT_ERROR_CODES.PROVIDER_UNAVAILABLE;
        retryable = true;
        break;
      case ERROR_CODES.PROVIDER_UNAVAILABLE:
        code = AGENT_ERROR_CODES.PROVIDER_UNAVAILABLE;
        retryable = true;
        break;
      case ERROR_CODES.AUTH_FAILURE:
        code = AGENT_ERROR_CODES.PROVIDER_UNAVAILABLE;
        retryable = false;
        break;
      case ERROR_CODES.INVALID_REQUEST:
        code = AGENT_ERROR_CODES.INVALID_REQUEST;
        retryable = false;
        break;
      case ERROR_CODES.INVALID_PROVIDER_RESPONSE:
        code = AGENT_ERROR_CODES.INVALID_PROVIDER_RESPONSE;
        retryable = false;
        break;
      default:
        code = AGENT_ERROR_CODES.PROVIDER_UNAVAILABLE;
        retryable = false;
    }

    return {
      ok: false,
      error: createAgentError({
        code,
        message: error.message || 'Provider request failed.',
        source: 'model',
        retryable,
      }),
    };
  }

  // TimeoutError from transport.
  if (error instanceof TimeoutError) {
    return {
      ok: false,
      error: createAgentError({
        code: AGENT_ERROR_CODES.PROVIDER_TIMEOUT,
        message: 'Provider request timed out.',
        source: 'model',
        retryable: true,
      }),
    };
  }

  // Generic network or unexpected error — safe message only.
  return {
    ok: false,
    error: createAgentError({
      code: AGENT_ERROR_CODES.PROVIDER_UNAVAILABLE,
      message: 'Provider request failed.',
      source: 'model',
      retryable: false,
    }),
  };
}

/**
 * Analyzes user intent using a model when available.
 * Used by the intent layer for model-based intent classification.
 * @param {object} params
 * @param {string} params.message - User message.
 * @param {object} params.env - Worker environment.
 * @param {string} params.requestId - Request ID.
 * @returns {object} Intent analysis result or unavailability.
 */
export async function analyzeIntent({ message, env, requestId } = {}) {
  if (!message || typeof message !== 'string') {
    return {
      ok: false,
      error: createAgentError({
        code: AGENT_ERROR_CODES.INVALID_REQUEST,
        message: 'Message is required for intent analysis.',
        source: 'intent',
        retryable: false,
      }),
    };
  }

  const messages = [
    { role: 'system', content: 'You are an intent analysis assistant. Classify the user message into one of these categories: general, question, research, planning, personal_memory, task_management, goal_management, habit_management, scheduling, digital_actions, other. Return JSON only: {category, confidence, objective, mainTask, entities, requiredCapabilities, memoryRelevant, toolsMayBeRequired, clarificationNeeded, clarificationReason}. Required capabilities must be from: text, vision, streaming, reasoning, tool_calling.' },
    { role: 'user', content: message },
  ];

  const result = await coordinateModel({
    capabilities: ['text'],
    env,
    messages,
    options: { maxTokens: 1024, temperature: 0.2, thinkingLevel: 'low' },
    requestId,
    tier: 'fast',
  });

  if (!result.ok) {
    return result;
  }

  // Try to parse model output as JSON intent. Model output is untrusted.
  try {
    const raw = (result.result.content || '{}').trim();
    const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
    const parsed = JSON.parse((jsonMatch ? jsonMatch[0] : cleaned) || '{}');
    return {
      ok: true,
      intent: {
        category: typeof parsed.category === 'string' ? parsed.category : 'other',
        confidence: typeof parsed.confidence === 'number' ? parsed.confidence : 0.5,
        objective: typeof parsed.objective === 'string' ? parsed.objective : message.slice(0, 200),
        mainTask: typeof parsed.mainTask === 'string' ? parsed.mainTask : null,
        entities: Array.isArray(parsed.entities) ? parsed.entities : [],
        requiredCapabilities: Array.isArray(parsed.requiredCapabilities) ? parsed.requiredCapabilities : ['text'],
        memoryRelevant: typeof parsed.memoryRelevant === 'boolean' ? parsed.memoryRelevant : false,
        toolsMayBeRequired: typeof parsed.toolsMayBeRequired === 'boolean' ? parsed.toolsMayBeRequired : false,
        clarificationNeeded: typeof parsed.clarificationNeeded === 'boolean' ? parsed.clarificationNeeded : false,
        clarificationReason: typeof parsed.clarificationReason === 'string' ? parsed.clarificationReason : null,
      },
    };
  } catch {
    return {
      ok: false,
      error: createAgentError({
        code: AGENT_ERROR_CODES.INVALID_MODEL_OUTPUT,
        message: 'Intent analysis model returned invalid output.',
        source: 'intent',
        retryable: false,
      }),
    };
  }
}

// Expose Router's selectModel for the Agent Core orchestrator to check eligibility
// without executing a model call.
export { selectModel };
