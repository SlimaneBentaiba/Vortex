// AI Provider Index tests — configuredProviders and createAdapter.
// No network, no real secrets. Uses mock credentials only.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PROVIDER_IDS,
  createAdapter,
  configuredProviders,
  allModels,
  MissingApiKeyError,
} from '../../worker/src/ai/index.js';

const EMPTY_ENV = {};
const GEMINI_ONLY_ENV = { GEMINI_API_KEY: 'test-gemini-key' };
const GROQ_ONLY_ENV = { GROQ_API_KEY: 'test-groq-key' };
const NVIDIA_ONLY_ENV = { NVIDIA_API_KEY: 'test-nvidia-key' };
const OPENROUTER_ONLY_ENV = { OPENROUTER_API_KEY: 'test-openrouter-key' };
const MULTI_ENV = {
  GEMINI_API_KEY: 'test-gemini-key',
  GROQ_API_KEY: 'test-groq-key',
  NVIDIA_API_KEY: 'test-nvidia-key',
  OPENROUTER_API_KEY: 'test-openrouter-key',
};
const WHITESPACE_ENV = {
  GEMINI_API_KEY: '   ',
  GROQ_API_KEY: '\t',
  NVIDIA_API_KEY: '  \n  ',
  OPENROUTER_API_KEY: '',
};

// ---- configuredProviders ----

test('configuredProviders returns an empty array when no credentials exist', () => {
  const result = configuredProviders(EMPTY_ENV);
  assert.deepEqual(result, []);
});

test('configuredProviders returns only Gemini when only GEMINI_API_KEY exists', () => {
  const result = configuredProviders(GEMINI_ONLY_ENV);
  assert.deepEqual(result, ['gemini']);
});

test('configuredProviders returns only Groq when only GROQ_API_KEY exists', () => {
  const result = configuredProviders(GROQ_ONLY_ENV);
  assert.deepEqual(result, ['groq']);
});

test('configuredProviders correctly handles NVIDIA credentials', () => {
  const result = configuredProviders(NVIDIA_ONLY_ENV);
  assert.deepEqual(result, ['nvidia']);
});

test('configuredProviders correctly handles OpenRouter credentials', () => {
  const result = configuredProviders(OPENROUTER_ONLY_ENV);
  assert.deepEqual(result, ['openrouter']);
});

test('configuredProviders correctly handles multiple configured providers', () => {
  const result = configuredProviders(MULTI_ENV);
  assert.deepEqual(result.sort(), [...PROVIDER_IDS].sort());
});

test('configuredProviders treats whitespace-only credentials as missing', () => {
  const result = configuredProviders(WHITESPACE_ENV);
  assert.deepEqual(result, []);
});

test('configuredProviders never returns secret values', () => {
  const result = configuredProviders(GEMINI_ONLY_ENV);
  assert.equal(result.length, 1);
  assert.equal(result[0], 'gemini');
  assert.notEqual(result[0], 'test-gemini-key');
  for (const id of result) {
    assert.ok(typeof id === 'string' && id.length > 0);
    assert.notEqual(id, 'test-gemini-key');
    assert.notEqual(id, 'test-groq-key');
    assert.notEqual(id, 'test-nvidia-key');
    assert.notEqual(id, 'test-openrouter-key');
  }
});

test('configuredProviders returns provider IDs, not secrets, for all providers', () => {
  const result = configuredProviders(MULTI_ENV);
  assert.equal(result.length, 4);
  for (const id of result) {
    assert.ok(PROVIDER_IDS.includes(id), `${id} is not a known provider ID`);
    assert.notEqual(id, 'test-gemini-key');
    assert.notEqual(id, 'test-groq-key');
    assert.notEqual(id, 'test-nvidia-key');
    assert.notEqual(id, 'test-openrouter-key');
  }
});

// ---- createAdapter ----

test('createAdapter throws MissingApiKeyError for unknown provider ID', () => {
  assert.throws(
    () => createAdapter('unknown-provider', EMPTY_ENV),
    (err) => err instanceof MissingApiKeyError,
    'expected MissingApiKeyError for unknown provider',
  );
});

test('createAdapter throws MissingApiKeyError with provider name in message', () => {
  assert.throws(
    () => createAdapter('unknown-provider', EMPTY_ENV),
    (err) => err.message.includes('unknown-provider'),
    'expected provider name in error message',
  );
});

test('createAdapter returns an adapter for a known provider with credentials', () => {
  const adapter = createAdapter('gemini', GEMINI_ONLY_ENV);
  assert.ok(adapter);
  assert.equal(adapter.providerId, 'gemini');
  assert.ok(typeof adapter.getModels === 'function');
  assert.ok(typeof adapter.send === 'function');
});

test('createAdapter adapter getModels returns model IDs', () => {
  const adapter = createAdapter('gemini', GEMINI_ONLY_ENV);
  const models = adapter.getModels();
  assert.ok(Array.isArray(models));
  assert.equal(models.length, 2);
  const ids = models.map((m) => m.id).sort();
  assert.deepEqual(ids, ['gemini-3.8-flash', 'gemini-4-hydrogen']);
});

test('createAdapter throws MissingApiKeyError when provider has no credentials', () => {
  assert.throws(
    () => createAdapter('gemini', EMPTY_ENV),
    (err) => err instanceof MissingApiKeyError,
    'expected MissingApiKeyError when gemini has no credentials',
  );
});

// ---- allModels ----

test('allModels returns empty array when no providers configured', () => {
  const result = allModels(EMPTY_ENV);
  assert.deepEqual(result, []);
});

test('allModels returns model configs for configured providers only', () => {
  const result = allModels(GEMINI_ONLY_ENV);
  assert.equal(result.length, 2);
  for (const m of result) {
    assert.equal(m.provider, 'gemini');
  }
});

// ---- PROVIDER_IDS ----

test('PROVIDER_IDS contains all four provider IDs', () => {
  assert.deepEqual(PROVIDER_IDS.sort(), ['gemini', 'groq', 'nvidia', 'openrouter'].sort());
});
