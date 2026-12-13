// OpenRouter adapter tests — mocked fetch, deterministic, no real API calls.
// Covers: request construction, bearer auth header, success, missing key, 400/401/403/429/500/503,
// timeout, invalid JSON, unexpected structure, missing usage, secret redaction.
// actualModel is populated from the provider response (never hardcoded).

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createAdapter } from '../../../worker/src/ai/providers/openrouter.js';

const realFetch = globalThis.fetch;
let captured;
let failStatus;
let failBody;
let neverResolve;

const SUCCESS_BODY = JSON.stringify({
  id: 'gen-test',
  model: 'recursive/flint-v1.1:free',
  choices: [{ message: { role: 'assistant', content: 'Hello!' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
});

beforeEach(() => {
  captured = null;
  failStatus = null;
  failBody = null;
  neverResolve = false;
  globalThis.fetch = async (url, init) => {
    captured = { url: String(url), init };
    if (init?.signal) {
      if (neverResolve) {
        return new Promise((_, reject) => {
          const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
          init.signal.addEventListener('abort', onAbort, { once: true });
        });
      }
      return new Promise((resolve) => {
        const onAbort = () => {};
        init.signal.addEventListener('abort', onAbort, { once: true });
        setTimeout(() => {
          init.signal.removeEventListener('abort', onAbort);
          if (failStatus) {
            resolve(new Response(JSON.stringify(failBody ?? {}), { status: failStatus }));
            return;
          }
          resolve(new Response(SUCCESS_BODY, { status: 200, headers: { 'Content-Type': 'application/json' } }));
        }, 0);
      });
    }
    if (failStatus) return new Response(JSON.stringify(failBody ?? {}), { status: failStatus });
    return new Response(SUCCESS_BODY, { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
});

afterEach(() => { globalThis.fetch = realFetch; });

const REQUEST = {
  model: 'openrouter/free',
  messages: [{ role: 'user', content: 'Say hello' }],
  options: { maxTokens: 100, temperature: 0.7 },
};

async function makeAdapter(secret = 'test-openrouter-key') {
  return createAdapter({ secret, timeoutMs: 5000 });
}

// ---- Missing API key ----

test('missing API key throws MissingApiKeyError', () => {
  assert.throws(() => createAdapter({ secret: undefined }), (e) => e.code === 'missing_api_key');
  assert.throws(() => createAdapter({ secret: '' }), (e) => e.code === 'missing_api_key');
  assert.throws(() => createAdapter({}), (e) => e.code === 'missing_api_key');
});

// ---- Successful response ----

test('successful response is normalized correctly', async () => {
  const adapter = await makeAdapter();
  const res = await adapter.send(REQUEST);
  assert.equal(res.provider, 'openrouter');
  assert.equal(res.model, 'openrouter/free');
  assert.equal(res.actualModel, 'recursive/flint-v1.1:free');
  assert.equal(res.content, 'Hello!');
  assert.deepEqual(res.usage, { promptTokens: 10, completionTokens: 5, totalTokens: 15 });
  assert.ok(typeof res.durationMs === 'number' && res.durationMs >= 0);
  assert.equal(res.finishReason, 'stop');
});

test('actualModel is null when provider omits model field', async () => {
  const body = JSON.stringify({ id: 'gen-test', choices: [{ message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }] });
  globalThis.fetch = async () => new Response(body, { status: 200 });
  const adapter = await makeAdapter();
  const res = await adapter.send(REQUEST);
  assert.equal(res.actualModel, null);
});

test('missing usage metadata is null, not fabricated', async () => {
  const body = JSON.stringify({ id: 'gen-test', model: 'recursive/flint-v1.1:free', choices: [{ message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }] });
  globalThis.fetch = async () => new Response(body, { status: 200 });
  const adapter = await makeAdapter();
  const res = await adapter.send(REQUEST);
  assert.deepEqual(res.usage, { promptTokens: null, completionTokens: null, totalTokens: null });
});

// ---- Request construction: URL, bearer auth, body ----

test('request URL is the OpenRouter chat completions endpoint', async () => {
  const adapter = await makeAdapter();
  await adapter.send(REQUEST);
  assert.ok(captured.url.includes('/openrouter.ai/api/v1/chat/completions'));
});

test('request uses Bearer authorization header', async () => {
  const adapter = await makeAdapter();
  await adapter.send(REQUEST);
  assert.equal(captured.init.headers.Authorization, 'Bearer test-openrouter-key');
});

test('request body uses OpenAI-compatible format', async () => {
  const adapter = await makeAdapter();
  await adapter.send(REQUEST);
  const body = JSON.parse(captured.init.body);
  assert.equal(body.model, 'openrouter/free');
  assert.equal(body.stream, false);
  assert.equal(body.messages[0].role, 'user');
  assert.equal(body.messages[0].content, 'Say hello');
  assert.equal(body.max_tokens, 100);
  assert.equal(body.temperature, 0.7);
});

test('request includes OpenRouter-recommended headers', async () => {
  const adapter = await makeAdapter();
  await adapter.send(REQUEST);
  assert.equal(captured.init.headers['HTTP-Referer'], 'https://vortex.local');
  assert.equal(captured.init.headers['X-Title'], 'VORTEX');
});

// ---- HTTP error mapping ----

test('HTTP 400 -> InvalidRequestError', async () => {
  failStatus = 400;
  const adapter = await makeAdapter();
  await assert.rejects(adapter.send(REQUEST), (e) => e.code === 'invalid_request' && e.statusCode === 400);
});

test('HTTP 401 -> AuthFailureError', async () => {
  failStatus = 401;
  const adapter = await makeAdapter();
  await assert.rejects(adapter.send(REQUEST), (e) => e.code === 'auth_failure' && e.statusCode === 401);
});

test('HTTP 403 -> AuthFailureError', async () => {
  failStatus = 403;
  const adapter = await makeAdapter();
  await assert.rejects(adapter.send(REQUEST), (e) => e.code === 'auth_failure' && e.statusCode === 401);
});

test('HTTP 429 -> RateLimitError', async () => {
  failStatus = 429;
  const adapter = await makeAdapter();
  await assert.rejects(adapter.send(REQUEST), (e) => e.code === 'rate_limit' && e.statusCode === 429);
});

test('HTTP 500 -> ProviderUnavailableError', async () => {
  failStatus = 500;
  const adapter = await makeAdapter();
  await assert.rejects(adapter.send(REQUEST), (e) => e.code === 'provider_unavailable' && e.statusCode === 503);
});

test('HTTP 503 -> ProviderUnavailableError', async () => {
  failStatus = 503;
  const adapter = await makeAdapter();
  await assert.rejects(adapter.send(REQUEST), (e) => e.code === 'provider_unavailable' && e.statusCode === 503);
});

// ---- Invalid JSON ----

test('invalid JSON body throws InvalidProviderResponseError', async () => {
  globalThis.fetch = async () => new Response('not json', { status: 200 });
  const adapter = await makeAdapter();
  await assert.rejects(adapter.send(REQUEST), (e) => e.code === 'invalid_provider_response');
});

// ---- Unexpected response structure ----

test('no choices throws InvalidProviderResponseError', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({}), { status: 200 });
  const adapter = await makeAdapter();
  await assert.rejects(adapter.send(REQUEST), (e) => e.code === 'invalid_provider_response');
});

// ---- Timeout ----

test('request timeout throws TimeoutError', async () => {
  neverResolve = true;
  const adapter = await makeAdapter();
  await assert.rejects(adapter.send(REQUEST, { timeoutMs: 50 }), (e) => e.code === 'timeout');
});

// ---- Secret redaction ----

test('error messages never contain the API key', async () => {
  failStatus = 401;
  const adapter = await makeAdapter('super-secret-openrouter-key-12345');
  try {
    await adapter.send(REQUEST);
    assert.fail('should have thrown');
  } catch (e) {
    const serialized = JSON.stringify(e);
    assert.ok(!serialized.includes('super-secret-openrouter-key-12345'), 'API key leaked in error: ' + serialized);
  }
});

// ---- getModels ----

test('getModels returns one model config, verified true', () => {
  const adapter = createAdapter({ secret: 'key' });
  const models = adapter.getModels();
  assert.equal(models.length, 1);
  assert.equal(models[0].id, 'openrouter/free');
  assert.equal(models[0].verified, true);
});

// ---- providerId and modelIds ----

test('providerId and modelIds are correct', () => {
  const adapter = createAdapter({ secret: 'key' });
  assert.equal(adapter.providerId, 'openrouter');
  assert.deepEqual(adapter.modelIds, ['openrouter/free']);
});
