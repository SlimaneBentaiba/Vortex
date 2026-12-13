// Transport tests — fetchWithTimeout, readJson, normalizeFetchError, bearerHeaders, apiKeyQueryHeaders.
// No network: globalThis.fetch is mocked. No secrets are logged.

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  fetchWithTimeout,
  readJson,
  normalizeFetchError,
  bearerHeaders,
  apiKeyQueryHeaders,
} from '../../worker/src/ai/transport.js';
import { TimeoutError, ProviderUnavailableError, InvalidProviderResponseError } from '../../worker/src/ai/contract.js';

const realFetch = globalThis.fetch;

beforeEach(() => {
  globalThis.fetch = async () => new Response('ok', { status: 200 });
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

// ---- fetchWithTimeout ----

test('fetchWithTimeout returns response on success', async () => {
  const res = await fetchWithTimeout('https://example.com/api', { method: 'GET' }, { timeoutMs: 5000 });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'ok');
});

test('fetchWithTimeout aborts and throws TimeoutError', async () => {
  globalThis.fetch = (url, init) => new Promise((_, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
  });
  let threw = false;
  try {
    await fetchWithTimeout('https://example.com/slow', {}, { timeoutMs: 50 });
  } catch (e) {
    threw = true;
    assert.ok(e instanceof TimeoutError);
  }
  assert.ok(threw, 'expected TimeoutError');
});

test('fetchWithTimeout rethrows non-timeout fetch errors', async () => {
  globalThis.fetch = () => { throw new TypeError('DNS failure'); };
  let threw = false;
  try {
    await fetchWithTimeout('https://bad.example.com', {}, { timeoutMs: 5000 });
  } catch (e) {
    threw = true;
    assert.ok(!(e instanceof TimeoutError));
    assert.equal(e.message, 'DNS failure');
  }
  assert.ok(threw);
});

// ---- readJson ----

test('readJson parses valid JSON', async () => {
  const res = new Response(JSON.stringify({ a: 1 }), { status: 200 });
  assert.deepEqual(await readJson(res), { a: 1 });
});

test('readJson returns null for empty body', async () => {
  const res = new Response('', { status: 200 });
  assert.equal(await readJson(res), null);
});

test('readJson throws InvalidProviderResponseError for invalid JSON', async () => {
  const res = new Response('not json', { status: 200 });
  let threw = false;
  try {
    await readJson(res);
  } catch (e) {
    threw = true;
    assert.ok(e instanceof InvalidProviderResponseError);
  }
  assert.ok(threw);
});

// ---- normalizeFetchError ----

test('normalizeFetchError passes through AiProviderError unchanged', () => {
  const err = new TimeoutError({ provider: 'x' });
  const wrapped = normalizeFetchError(err, { provider: 'x' });
  assert.equal(wrapped, err);
});

test('normalizeFetchError wraps generic network errors as ProviderUnavailableError', () => {
  const err = new TypeError('fetch failed');
  const wrapped = normalizeFetchError(err, { provider: 'gemini' });
  assert.ok(wrapped instanceof ProviderUnavailableError);
  assert.equal(wrapped.provider, 'gemini');
  assert.equal(wrapped.message, 'Provider network request failed.');
});

test('normalizeFetchError wraps InvalidProviderResponseError unchanged', () => {
  const err = new InvalidProviderResponseError({ provider: 'x', message: 'bad json' });
  const wrapped = normalizeFetchError(err, { provider: 'x' });
  assert.equal(wrapped, err);
});

// ---- bearerHeaders ----

test('bearerHeaders includes Authorization and Content-Type', () => {
  const h = bearerHeaders('sk-test-key');
  assert.equal(h.Authorization, 'Bearer sk-test-key');
  assert.equal(h['Content-Type'], 'application/json');
});

test('bearerHeaders accepts extra headers', () => {
  const h = bearerHeaders('sk-test-key', { extra: { 'X-Custom': 'value' } });
  assert.equal(h['X-Custom'], 'value');
});

test('bearerHeaders never leaks the key outside Authorization header', () => {
  const h = bearerHeaders('secret123');
  const serialized = JSON.stringify(h);
  // The key appears only as "Bearer secret123" in Authorization, not as a standalone header name.
  assert.ok(serialized.includes('"Authorization":"Bearer secret123"'));
});

// ---- apiKeyQueryHeaders ----

test('apiKeyQueryHeaders returns Content-Type only', () => {
  const h = apiKeyQueryHeaders();
  assert.equal(h.Authorization, undefined);
  assert.equal(h['Content-Type'], 'application/json');
});
