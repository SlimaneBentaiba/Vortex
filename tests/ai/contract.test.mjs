// Contract tests — normalized types, error classes, and helper functions.
// No network, no secrets.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ERROR_CODES,
  AiProviderError,
  MissingApiKeyError,
  AuthFailureError,
  RateLimitError,
  ProviderUnavailableError,
  TimeoutError,
  InvalidRequestError,
  InvalidProviderResponseError,
  normalizeUsage,
  normalizeFinishReason,
  errorForStatus,
  sanitizeErrorForLog,
} from '../../worker/src/ai/contract.js';

// ---- ERROR_CODES ----

test('ERROR_CODES contains all required codes', () => {
  assert.equal(ERROR_CODES.MISSING_API_KEY, 'missing_api_key');
  assert.equal(ERROR_CODES.AUTH_FAILURE, 'auth_failure');
  assert.equal(ERROR_CODES.RATE_LIMIT, 'rate_limit');
  assert.equal(ERROR_CODES.PROVIDER_UNAVAILABLE, 'provider_unavailable');
  assert.equal(ERROR_CODES.TIMEOUT, 'timeout');
  assert.equal(ERROR_CODES.INVALID_REQUEST, 'invalid_request');
  assert.equal(ERROR_CODES.INVALID_PROVIDER_RESPONSE, 'invalid_provider_response');
  assert.equal(ERROR_CODES.UNKNOWN_PROVIDER_ERROR, 'unknown_provider_error');
});

// ---- AiProviderError (base) ----

test('AiProviderError serializes safe fields only', () => {
  const e = new AiProviderError({
    code: ERROR_CODES.AUTH_FAILURE,
    message: 'Provider authentication failed.',
    provider: 'gemini',
    statusCode: 401,
    retryAfter: null,
    cause: new Error('boom'),
  });
  const json = e.toJSON();
  assert.equal(json.error, 'auth_failure');
  assert.equal(json.message, 'Provider authentication failed.');
  assert.equal(json.provider, 'gemini');
  assert.equal(json.statusCode, 401);
  // Cause must never be serialized (it may contain secrets or internals).
  assert.equal(json.cause, undefined);
  assert.equal(e.name, 'AiProviderError');
});

// ---- Subclass errors ----

test('MissingApiKeyError defaults', () => {
  const e = new MissingApiKeyError({ provider: 'groq' });
  assert.equal(e.code, 'missing_api_key');
  assert.equal(e.provider, 'groq');
  assert.equal(e.statusCode, null);
});

test('AuthFailureError defaults', () => {
  const e = new AuthFailureError({ provider: 'nvidia' });
  assert.equal(e.code, 'auth_failure');
  assert.equal(e.statusCode, 401);
});

test('RateLimitError with retryAfter', () => {
  const e = new RateLimitError({ provider: 'openrouter', retryAfter: 30 });
  assert.equal(e.code, 'rate_limit');
  assert.equal(e.statusCode, 429);
  assert.equal(e.retryAfter, 30);
});

test('ProviderUnavailableError defaults', () => {
  const e = new ProviderUnavailableError({ provider: 'gemini' });
  assert.equal(e.code, 'provider_unavailable');
  assert.equal(e.statusCode, 503);
});

test('TimeoutError defaults', () => {
  const e = new TimeoutError({ provider: 'groq' });
  assert.equal(e.code, 'timeout');
  assert.equal(e.statusCode, 504);
});

test('InvalidRequestError defaults', () => {
  const e = new InvalidRequestError({ provider: 'nvidia' });
  assert.equal(e.code, 'invalid_request');
  assert.equal(e.statusCode, 400);
});

test('InvalidProviderResponseError defaults', () => {
  const e = new InvalidProviderResponseError({ provider: 'openrouter' });
  assert.equal(e.code, 'invalid_provider_response');
  assert.equal(e.statusCode, 502);
});

// ---- normalizeUsage ----

test('normalizeUsage returns nulls for missing fields', () => {
  const u = normalizeUsage({});
  assert.deepEqual(u, { promptTokens: null, completionTokens: null, totalTokens: null });
});

test('normalizeUsage passes through numbers', () => {
  const u = normalizeUsage({ promptTokens: 10, completionTokens: 20, totalTokens: 30 });
  assert.deepEqual(u, { promptTokens: 10, completionTokens: 20, totalTokens: 30 });
});

test('normalizeUsage ignores non-number fields', () => {
  const u = normalizeUsage({ promptTokens: '10', completionTokens: null, totalTokens: undefined });
  assert.deepEqual(u, { promptTokens: null, completionTokens: null, totalTokens: null });
});

// ---- normalizeFinishReason ----

test('normalizeFinishReason maps known values', () => {
  assert.equal(normalizeFinishReason('stop'), 'stop');
  assert.equal(normalizeFinishReason('STOP'), 'stop');
  assert.equal(normalizeFinishReason('length'), 'length');
  assert.equal(normalizeFinishReason('max_tokens'), 'length');
  assert.equal(normalizeFinishReason('tool_calls'), 'tool_calls');
  assert.equal(normalizeFinishReason('safety'), 'content_filter');
  assert.equal(normalizeFinishReason('content_filter'), 'content_filter');
});

test('normalizeFinishReason returns null for unknown/empty', () => {
  assert.equal(normalizeFinishReason(null), null);
  assert.equal(normalizeFinishReason(undefined), null);
  assert.equal(normalizeFinishReason(''), null);
  assert.equal(normalizeFinishReason('unknown_reason'), null);
});

// ---- errorForStatus ----

test('errorForStatus maps HTTP statuses to error classes', () => {
  const s400 = errorForStatus(400, { provider: 'x' });
  assert.equal(s400.code, 'invalid_request');
  assert.equal(s400.statusCode, 400);

  const s401 = errorForStatus(401, { provider: 'x' });
  assert.equal(s401.code, 'auth_failure');

  const s403 = errorForStatus(403, { provider: 'x' });
  assert.equal(s403.code, 'auth_failure');

  const s429 = errorForStatus(429, { provider: 'x' });
  assert.equal(s429.code, 'rate_limit');

  const s503 = errorForStatus(503, { provider: 'x' });
  assert.equal(s503.code, 'provider_unavailable');

  const s999 = errorForStatus(999, { provider: 'x' });
  assert.equal(s999.code, 'provider_unavailable');
});

// ---- sanitizeErrorForLog ----

test('sanitizeErrorForLog returns safe fields only for AiProviderError', () => {
  const e = new RateLimitError({ provider: 'groq', retryAfter: 10 });
  const safe = sanitizeErrorForLog(e);
  assert.equal(safe.error, 'rate_limit');
  assert.equal(safe.provider, 'groq');
  assert.equal(safe.retryAfter, 10);
  // No cause, no stack, no internals.
  assert.equal(safe.cause, undefined);
  assert.equal(safe.stack, undefined);
});

test('sanitizeErrorForLog handles non-AiProviderError', () => {
  const safe = sanitizeErrorForLog(new Error('boom'));
  assert.equal(safe.error, 'unknown_provider_error');
  assert.equal(safe.message, 'Unexpected error.');
});
