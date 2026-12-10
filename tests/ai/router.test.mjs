// Smart AI Router tests (P1.3).
// No network, no real API keys. Uses mock env values for credential checks only.
// Verifies strict free-only enforcement, credential checks, capability matching,
// and deterministic ranking across all seven registered models.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  selectModel,
  PROVIDER_SECRET_ENV,
} from '../../worker/src/ai/router.js';
import { listModels } from '../../worker/src/ai/registry.js';

const FULL_ENV = {
  [PROVIDER_SECRET_ENV.gemini]: 'test-gemini-key',
  [PROVIDER_SECRET_ENV.groq]: 'test-groq-key',
  [PROVIDER_SECRET_ENV.nvidia]: 'test-nvidia-key',
  [PROVIDER_SECRET_ENV.openrouter]: 'test-openrouter-key',
};

const NO_ENV = {};

// ---- Selection with freeTierEligible === true ----

test('selects first eligible model in registry order for text when all keys configured', () => {
  const result = selectModel({ capabilities: ['text'], env: FULL_ENV });
  assert.equal(result.ok, true);
  assert.equal(result.selection.provider, 'gemini');
  assert.equal(result.selection.modelId, 'gemini-4-hydrogen');
  assert.equal(result.selection.freeTierEligible, true);
  assert.equal(result.alternatives.length, 6);
  assert.equal(result.excluded.length, 0);
  assert.equal(result.considered.length, 7);
});

test('selects nemotron for reasoning capability when all keys configured', () => {
  const result = selectModel({ capabilities: ['text', 'reasoning'], env: FULL_ENV });
  assert.equal(result.ok, true);
  assert.equal(result.selection.provider, 'nvidia');
  assert.equal(result.selection.modelId, 'nvidia/nemotron-3.5-bolt-e4b');
  assert.equal(result.alternatives.length, 0);
  assert.equal(result.excluded.length, 6);
});

test('missing API key excludes models without credentials', () => {
  const result = selectModel({ capabilities: ['text'], env: NO_ENV });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'no_eligible_model');
  for (const c of result.considered) {
    assert.equal(c.eligible, false);
    assert.ok(c.reasons.some((r) => r.includes('credentials not configured')));
  }
});

test('whitespace-only API key treated as missing credentials', () => {
  const whitespaceEnv = {
    [PROVIDER_SECRET_ENV.gemini]: '   ',
    [PROVIDER_SECRET_ENV.groq]: 'test-groq-key',
    [PROVIDER_SECRET_ENV.nvidia]: 'test-nvidia-key',
    [PROVIDER_SECRET_ENV.openrouter]: 'test-openrouter-key',
  };
  const result = selectModel({ capabilities: ['text'], env: whitespaceEnv });
  assert.equal(result.ok, true);
  assert.equal(result.selection.provider, 'groq');
  assert.equal(result.selection.modelId, 'openai/gpt-oss-120b');
  const geminiEntries = result.excluded.filter((c) => c.provider === 'gemini');
  assert.equal(geminiEntries.length, 2);
  for (const g of geminiEntries) {
    assert.ok(
      g.reasons.some((r) => r.includes('credentials not configured')),
      'whitespace-only key should be treated as missing',
    );
  }
});

test('every required capability must be explicitly supported', () => {
  const result = selectModel({ capabilities: ['text', 'vision'], env: FULL_ENV });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'no_eligible_model');
  assert.equal(result.requiredCapabilities.length, 2);
});

// ---- No eligible model (capability mismatch) ----

test('vision + streaming: no single model supports both, returns no eligible model', () => {
  const result = selectModel({ capabilities: ['vision', 'streaming'], env: FULL_ENV });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'no_eligible_model');
  assert.ok(result.message.includes('vision'));
  assert.ok(result.message.includes('streaming'));
  assert.equal(result.considered.length, 7);
  for (const c of result.considered) {
    assert.equal(c.eligible, false);
  }
});

test('tool_calling (unknown for all models) returns no eligible model', () => {
  const result = selectModel({ capabilities: ['tool_calling'], env: FULL_ENV });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'no_eligible_model');
  assert.ok(result.message.includes('tool_calling'));
  for (const c of result.considered) {
    assert.equal(c.eligible, false);
    assert.ok(c.reasons.some((r) => r.includes('tool_calling')));
  }
});

// ---- Unknown capabilities must never be accepted ----

test('unknown capability throws', () => {
  assert.throws(() => selectModel({ capabilities: ['telepathy'], env: FULL_ENV }), /unknown capability/);
});

// ---- Invalid task requirements fail safely ----

test('empty capabilities array throws', () => {
  assert.throws(() => selectModel({ capabilities: [], env: FULL_ENV }), /non-empty array/);
});

test('non-array capabilities throws', () => {
  assert.throws(() => selectModel({ capabilities: 'text', env: FULL_ENV }), /non-empty array/);
  assert.throws(() => selectModel({ capabilities: null, env: FULL_ENV }), /non-empty array/);
});

test('missing capabilities throws', () => {
  assert.throws(() => selectModel({ env: FULL_ENV }), /non-empty array/);
});

// ---- All registered models are confirmed free-tier eligible ----

test('all registered models have freeTierEligible === true', () => {
  for (const m of listModels()) {
    assert.equal(m.freeTierEligible, true, `${m.provider}/${m.modelId} should be free-eligible`);
  }
});

// ---- Deterministic ranking ----

test('deterministic: identical inputs produce identical results', () => {
  const a = selectModel({ capabilities: ['text'], env: FULL_ENV });
  const b = selectModel({ capabilities: ['text'], env: FULL_ENV });
  assert.deepEqual(a, b);

  const c = selectModel({ capabilities: ['vision'], env: FULL_ENV });
  const d = selectModel({ capabilities: ['vision'], env: FULL_ENV });
  assert.deepEqual(c, d);
});

test('deterministic: ordering of capabilities array does not change result', () => {
  const a = selectModel({ capabilities: ['text', 'reasoning'], env: FULL_ENV });
  const b = selectModel({ capabilities: ['reasoning', 'text'], env: FULL_ENV });
  assert.equal(a.ok, b.ok);
  assert.equal(a.selection.provider, b.selection.provider);
  assert.equal(a.selection.modelId, b.selection.modelId);
});

// ---- Results never expose API key values ----

test('selection result never contains API key values', () => {
  const result = selectModel({ capabilities: ['text'], env: FULL_ENV });
  const serialized = JSON.stringify(result);
  for (const key of Object.values(FULL_ENV)) {
    assert.ok(!serialized.includes(key));
  }
});

test('no-eligible-model result never contains API key values', () => {
  const result = selectModel({ capabilities: ['vision'], env: FULL_ENV });
  const serialized = JSON.stringify(result);
  for (const key of Object.values(FULL_ENV)) {
    assert.ok(!serialized.includes(key));
  }
});

// ---- No-eligible-model result is structured and informative ----

test('no-eligible-model result includes ok, error, message, requiredCapabilities, considered', () => {
  const result = selectModel({ capabilities: ['text'], env: NO_ENV });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'no_eligible_model');
  assert.ok(typeof result.message === 'string' && result.message.length > 0);
  assert.ok(result.message.includes('text'));
  assert.deepEqual(result.requiredCapabilities, ['text']);
  assert.equal(result.considered.length, 7);
  for (const c of result.considered) {
    assert.equal(typeof c.provider, 'string');
    assert.equal(typeof c.modelId, 'string');
    assert.equal(typeof c.eligible, 'boolean');
    assert.equal(c.eligible, false);
    assert.ok(Array.isArray(c.reasons) && c.reasons.length > 0);
  }
});

test('no-eligible-model result includes all seven models with reasons', () => {
  const result = selectModel({ capabilities: ['text'], env: NO_ENV });
  const registryIds = new Set(listModels().map((m) => `${m.provider}/${m.modelId}`));
  const consideredIds = new Set(result.considered.map((c) => `${c.provider}/${c.modelId}`));
  for (const id of registryIds) {
    assert.ok(consideredIds.has(id), `${id} not in considered list`);
  }
});

// ---- Registry integration ----

test('all seven models are considered in every selection', () => {
  const result = selectModel({ capabilities: ['text'], env: FULL_ENV });
  assert.equal(result.considered.length, 7);
  const ids = new Set(result.considered.map((c) => `${c.provider}|${c.modelId}`));
  const registryIds = new Set(listModels().map((m) => `${m.provider}|${m.modelId}`));
  for (const id of registryIds) assert.ok(ids.has(id));
});

// ---- No mutation of registry data ----

test('selectModel does not mutate registry data', () => {
  const before = JSON.stringify(listModels());
  selectModel({ capabilities: ['text'], env: FULL_ENV });
  selectModel({ capabilities: ['vision'], env: FULL_ENV });
  selectModel({ capabilities: ['tool_calling'], env: FULL_ENV });
  const after = JSON.stringify(listModels());
  assert.equal(before, after);
});

test('selectModel result objects are independent copies', () => {
  const a = selectModel({ capabilities: ['text'], env: FULL_ENV });
  const b = selectModel({ capabilities: ['text'], env: FULL_ENV });
  assert.notStrictEqual(a, b);
  assert.notStrictEqual(a.considered, b.considered);
});

test('tier=fast prioritizes Groq fast model first when configured', () => {
  const result = selectModel({ capabilities: ['text'], env: FULL_ENV, tier: 'fast' });
  assert.equal(result.ok, true);
  assert.equal(result.selection.provider, 'groq');
  assert.equal(result.selection.modelId, 'qwen/qwen3.8-27b');
});

test('tier=complex prioritizes Gemini 4 Hydrogen first when configured', () => {
  const result = selectModel({ capabilities: ['text'], env: FULL_ENV, tier: 'complex' });
  assert.equal(result.ok, true);
  assert.equal(result.selection.provider, 'gemini');
  assert.equal(result.selection.modelId, 'gemini-4-hydrogen');
});
