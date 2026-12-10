// Gemini adapter tests — mocked fetch, deterministic, no real API calls.
// Covers: request construction, auth header, success, missing key, 400/401/403/429/500/503,
// timeout, invalid JSON, unexpected structure, missing usage, secret redaction.

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createAdapter } from '../../../worker/src/ai/providers/gemini.js';

const realFetch = globalThis.fetch;
let captured;
let failStatus;
let failBody;
let neverResolve;

const SUCCESS_BODY = JSON.stringify({
  candidates: [{ content: { parts: [{ text: 'Hello!' }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
  model: 'gemini-3.8-flash',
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
        const onAbort = () => {}; // fetch already responded; abort is a no-op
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
  model: 'gemini-3.8-flash',
  messages: [{ role: 'user', content: 'Say hello' }],
  options: { maxTokens: 100, temperature: 0.7 },
};

async function makeAdapter(secret = 'test-gemini-key') {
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
  assert.equal(res.provider, 'gemini');
  assert.equal(res.model, 'gemini-3.8-flash');
  assert.equal(res.actualModel, 'gemini-3.8-flash');
  assert.equal(res.content, 'Hello!');
  assert.deepEqual(res.usage, { promptTokens: 10, completionTokens: 5, totalTokens: 15 });
  assert.ok(typeof res.durationMs === 'number' && res.durationMs >= 0);
  assert.equal(res.finishReason, 'stop');
});

test('content is empty string when candidate has no text', async () => {
  const body = JSON.stringify({ candidates: [{ content: { parts: [] }, finishReason: 'STOP' }], usageMetadata: {}, model: 'gemini-3.8-flash' });
  globalThis.fetch = async (url, init) => new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } });
  const adapter = await makeAdapter();
  const res = await adapter.send(REQUEST);
  assert.equal(res.content, '');
});

test('missing usage metadata is null, not fabricated', async () => {
  const body = JSON.stringify({ candidates: [{ content: { parts: [{ text: 'hi' }] } }] });
  globalThis.fetch = async (url, init) => new Response(body, { status: 200 });
  const adapter = await makeAdapter();
  const res = await adapter.send(REQUEST);
  assert.deepEqual(res.usage, { promptTokens: null, completionTokens: null, totalTokens: null });
  assert.equal(res.finishReason, null);
});

// ---- Request construction: URL, auth, body ----

test('request URL includes model path and API key as query param', async () => {
  const adapter = await makeAdapter();
  await adapter.send(REQUEST);
  assert.ok(captured.url.includes('/models/gemini-3.8-flash:generateContent'));
  assert.ok(captured.url.includes('key=test-gemini-key'));
});

test('request body uses Gemini format (contents/parts, role mapping)', async () => {
  const adapter = await makeAdapter();
  await adapter.send(REQUEST);
  const body = JSON.parse(captured.init.body);
  assert.ok(Array.isArray(body.contents));
  assert.equal(body.contents[0].role, 'user');
  assert.equal(body.contents[0].parts[0].text, 'Say hello');
  assert.equal(body.generationConfig.maxOutputTokens, 100);
  assert.equal(body.generationConfig.temperature, 0.7);
});

test('assistant role is mapped to model', async () => {
  const adapter = await makeAdapter();
  await adapter.send({ ...REQUEST, messages: [{ role: 'assistant', content: 'I am a bot' }] });
  const body = JSON.parse(captured.init.body);
  assert.equal(body.contents[0].role, 'model');
});

test('system role is mapped to user', async () => {
  const adapter = await makeAdapter();
  await adapter.send({ ...REQUEST, messages: [{ role: 'system', content: 'You are helpful' }] });
  const body = JSON.parse(captured.init.body);
  assert.equal(body.contents[0].role, 'user');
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

test('no candidates throws InvalidProviderResponseError', async () => {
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
  const adapter = await makeAdapter('super-secret-key-12345');
  try {
    await adapter.send(REQUEST);
    assert.fail('should have thrown');
  } catch (e) {
    const serialized = JSON.stringify(e);
    assert.ok(!serialized.includes('super-secret-key-12345'), 'API key leaked in error: ' + serialized);
  }
});

// ---- getModels ----

test('getModels returns both model configs', () => {
  const adapter = createAdapter({ secret: 'key' });
  const models = adapter.getModels();
  assert.equal(models.length, 2);
  const ids = models.map((m) => m.id);
  assert.ok(ids.includes('gemini-4-hydrogen'));
  assert.ok(ids.includes('gemini-3.8-flash'));
  for (const m of models) assert.equal(m.verified, true);
});

// ---- providerId and modelIds ----

test('providerId and modelIds are correct', () => {
  const adapter = createAdapter({ secret: 'key' });
  assert.equal(adapter.providerId, 'gemini');
  assert.deepEqual(adapter.modelIds, ['gemini-4-hydrogen', 'gemini-3.8-flash']);
});
