// AI Provider Adapter contract — shared interface, error classes, and normalized types.
//
// All seven adapters expose the same internal interface. The Router (P1.2) will
// depend only on this contract, never on provider-specific shapes.

// ---- Normalized request ----

/**
 * @typedef {object} AiMessage
 * @property {'user' | 'assistant' | 'system'} role
 * @property {string} content
 */

/**
 * @typedef {object} AiRequest
 * @property {AiMessage[]} messages
 * @property {object} [options]
 * @property {number} [options.maxTokens]
 * @property {number} [options.temperature]
 * @property {boolean} [options.stream]   // P1.1 adapters may reject/ignore streaming
 * @property {string} [options.requestId] // for tracing, never logged with secrets
 */

// ---- Normalized response ----

/**
 * @typedef {object} AiUsage
 * @property {number|null} promptTokens
 * @property {number|null} completionTokens
 * @property {number|null} totalTokens
 */

/**
 * @typedef {object} NormalizedAiResponse
 * @property {string} provider           // provider id (e.g. 'gemini', 'groq')
 * @property {string} model              // requested model id
 * @property {string|null} actualModel   // actual model used by provider (null if unknown)
 * @property {string} content            // assistant text content (may be empty)
 * @property {AiUsage|null} usage        // normalized usage metadata (null if unavailable)
 * @property {number} durationMs         // wall-clock time for the request
 * @property {string|null} finishReason  // e.g. 'stop', 'length', 'tool_calls' (null if unknown)
 */

// ---- Error codes ----

export const ERROR_CODES = {
  MISSING_API_KEY: 'missing_api_key',
  AUTH_FAILURE: 'auth_failure',
  RATE_LIMIT: 'rate_limit',
  PROVIDER_UNAVAILABLE: 'provider_unavailable',
  TIMEOUT: 'timeout',
  INVALID_REQUEST: 'invalid_request',
  INVALID_PROVIDER_RESPONSE: 'invalid_provider_response',
  UNKNOWN_PROVIDER_ERROR: 'unknown_provider_error',
};

// ---- Error classes ----

export class AiProviderError extends Error {
  constructor({ code, message, provider, statusCode = null, retryAfter = null, cause } = {}) {
    super(message);
    this.name = 'AiProviderError';
    this.code = code ?? ERROR_CODES.UNKNOWN_PROVIDER_ERROR;
    this.provider = provider ?? null;
    this.statusCode = statusCode;
    this.retryAfter = retryAfter;
    this.cause = cause ?? null;
  }

  toJSON() {
    const out = { error: this.code, message: this.message };
    if (this.provider) out.provider = this.provider;
    if (this.statusCode !== null) out.statusCode = this.statusCode;
    if (this.retryAfter !== null) out.retryAfter = this.retryAfter;
    return out;
  }
}

export class MissingApiKeyError extends AiProviderError {
  constructor({ provider, message = 'Provider API key is not configured.' } = {}) {
    super({ code: ERROR_CODES.MISSING_API_KEY, message, provider });
    this.name = 'MissingApiKeyError';
  }
}

export class AuthFailureError extends AiProviderError {
  constructor({ provider, message = 'Provider authentication failed.' } = {}) {
    super({ code: ERROR_CODES.AUTH_FAILURE, message, provider, statusCode: 401 });
    this.name = 'AuthFailureError';
  }
}

export class RateLimitError extends AiProviderError {
  constructor({ provider, message = 'Provider rate limit exceeded.', retryAfter = null } = {}) {
    super({ code: ERROR_CODES.RATE_LIMIT, message, provider, statusCode: 429, retryAfter });
    this.name = 'RateLimitError';
  }
}

export class ProviderUnavailableError extends AiProviderError {
  constructor({ provider, message = 'Provider is temporarily unavailable.' } = {}) {
    super({ code: ERROR_CODES.PROVIDER_UNAVAILABLE, message, provider, statusCode: 503 });
    this.name = 'ProviderUnavailableError';
  }
}

export class TimeoutError extends AiProviderError {
  constructor({ provider, message = 'Provider request timed out.' } = {}) {
    super({ code: ERROR_CODES.TIMEOUT, message, provider, statusCode: 504 });
    this.name = 'TimeoutError';
  }
}

export class InvalidRequestError extends AiProviderError {
  constructor({ provider, message = 'Invalid request to provider.' } = {}) {
    super({ code: ERROR_CODES.INVALID_REQUEST, message, provider, statusCode: 400 });
    this.name = 'InvalidRequestError';
  }
}

export class InvalidProviderResponseError extends AiProviderError {
  constructor({ provider, message = 'Invalid or unexpected response from provider.' } = {}) {
    super({ code: ERROR_CODES.INVALID_PROVIDER_RESPONSE, message, provider, statusCode: 502 });
    this.name = 'InvalidProviderResponseError';
  }
}

// ---- Adapter interface ----

/**
 * @typedef {object} AiAdapter
 * @property {string} providerId
 * @property {string[]} modelIds
 * @property {function(object): Promise<NormalizedAiResponse>} send
 * @property {function(): object[]} getModels
 */

/**
 * Build a normalized usage object from provider-specific fields.
 * Missing fields become null (never fabricated).
 */
export function normalizeUsage({ promptTokens = null, completionTokens = null, totalTokens = null } = {}) {
  return {
    promptTokens: typeof promptTokens === 'number' ? promptTokens : null,
    completionTokens: typeof completionTokens === 'number' ? completionTokens : null,
    totalTokens: typeof totalTokens === 'number' ? totalTokens : null,
  };
}

/**
 * Normalize a provider finish reason into a small fixed vocabulary.
 */
export function normalizeFinishReason(reason) {
  if (reason == null) return null;
  const r = String(reason).toLowerCase();
  const map = {
    stop: 'stop',
    end: 'stop',
    length: 'length',
    max_tokens: 'length',
    tool_calls: 'tool_calls',
    content_filter: 'content_filter',
    safety: 'content_filter',
    abort: 'abort',
  };
  return map[r] ?? null;
}

/**
 * Map an HTTP status code to the closest AiProviderError class.
 * Falls back to UNKNOWN_PROVIDER_ERROR for undocumented statuses.
 */
export function errorForStatus(status, { provider, body = null } = {}) {
  switch (status) {
    case 400: return new InvalidRequestError({ provider, message: 'Provider rejected the request.' });
    case 401:
    case 403: return new AuthFailureError({ provider, message: 'Provider authentication failed.' });
    case 429: return new RateLimitError({ provider, message: 'Provider rate limit exceeded.' });
    case 502:
    case 503:
    case 504: return new ProviderUnavailableError({ provider, message: 'Provider is temporarily unavailable.' });
    default: return new ProviderUnavailableError({ provider, message: 'Provider returned an unexpected status.' });
  }
}

/**
 * Sanitize an error for logging: return only safe fields, never the API key,
 * authorization header, or raw provider body.
 */
export function sanitizeErrorForLog(error) {
  if (!(error instanceof AiProviderError)) {
    return { error: ERROR_CODES.UNKNOWN_PROVIDER_ERROR, message: 'Unexpected error.' };
  }
  return {
    error: error.code,
    provider: error.provider,
    statusCode: error.statusCode,
    retryAfter: error.retryAfter,
    message: error.message,
  };
}
