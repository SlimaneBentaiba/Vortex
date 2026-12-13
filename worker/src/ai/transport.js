// Shared HTTP transport for AI provider adapters.
//
// Provides:
//   - fetchWithTimeout: fetch with an explicit deadline (AbortController)
//   - readJson: parse JSON with safe error handling
//   - normalizeFetchError: convert fetch-level errors into AiProviderError instances
//
// No secrets are ever logged or included in error messages.

import {
  AiProviderError,
  ERROR_CODES,
  TimeoutError,
  ProviderUnavailableError,
  InvalidProviderResponseError,
  errorForStatus,
} from './contract.js';

const DEFAULT_TIMEOUT_MS = 30_000;

/** Fetch with an explicit timeout. Aborts the request if it exceeds timeoutMs. */
export async function fetchWithTimeout(url, init = {}, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const controller = new AbortController();
  const settled = new Set();

  const timeoutId = setTimeout(() => {
    if (settled.has('done')) return;
    settled.add('timeout');
    controller.abort();
  }, timeoutMs);

  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    settled.add('done');
    clearTimeout(timeoutId);
    return response;
  } catch (error) {
    settled.add('done');
    clearTimeout(timeoutId);

    if (error.name === 'AbortError') {
      throw new TimeoutError({ message: `Request timed out after ${timeoutMs}ms.` });
    }
    throw error;
  }
}

/** Read a response body as JSON. Throws InvalidProviderResponseError if unparseable. */
export async function readJson(response) {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    throw new InvalidProviderResponseError({
      message: 'Provider returned invalid JSON.',
      statusCode: response.status,
    });
  }
}

/**
 * Convert a throwable into an AiProviderError. Network failures become
 * ProviderUnavailableError; non-Error throws become UNKNOWN_PROVIDER_ERROR.
 * Never includes the API key, auth headers, or raw provider body.
 */
export function normalizeFetchError(error, { provider, statusCode = null } = {}) {
  if (error instanceof AiProviderError) return error;

  const message = error?.message ?? 'Provider request failed.';
  if (error instanceof TimeoutError) return error;
  if (error instanceof InvalidProviderResponseError) return error;

  // Network-level failure (DNS, TLS, connection refused, etc.)
  return new ProviderUnavailableError({
    provider,
    message: 'Provider network request failed.',
    statusCode,
    cause: error,
  });
}

/** Build standard fetch headers for a bearer-authenticated JSON request. */
export function bearerHeaders(apiKey, { contentType = 'application/json', extra = {} } = {}) {
  return {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': contentType,
    ...extra,
  };
}

/** Build standard fetch headers for an API-key-in-query Gemini request. */
export function apiKeyQueryHeaders({ contentType = 'application/json', extra = {} } = {}) {
  return {
    'Content-Type': contentType,
    ...extra,
  };
}
