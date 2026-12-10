// Capability Registry tests — P1.2.
// No network, no secrets. Verifies registry structure, capability states,
// immutability, and consistency with P1.1 adapter model configurations.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  listModels,
  getModel,
  getModelIdsByProvider,
  findModelsByCapability,
  getCapability,
  modelIdMatchesAdapter,
  getCapabilityNames,
  CAPABILITY_SUPPORTED,
  CAPABILITY_UNSUPPORTED,
  CAPABILITY_UNKNOWN,
  EVIDENCE_DIAGNOSTIC,
  EVIDENCE_IMPLEMENTATION,
} from '../../worker/src/ai/registry.js';
import { MODELS as GEMINI_MODELS } from '../../worker/src/ai/providers/gemini.js';
import { MODELS as GROQ_MODELS } from '../../worker/src/ai/providers/groq.js';
import { MODELS as NVIDIA_MODELS } from '../../worker/src/ai/providers/nvidia.js';
import { MODELS as OPENROUTER_MODELS } from '../../worker/src/ai/providers/openrouter.js';

const ALL_ADAPTER_MODELS = [
  ...GEMINI_MODELS,
  ...GROQ_MODELS,
  ...NVIDIA_MODELS,
  ...OPENROUTER_MODELS,
];

// ---- Capability names ----

test('getCapabilityNames returns the five tracked capabilities', () => {
  const names = getCapabilityNames();
  assert.deepEqual(names.sort(), ['reasoning', 'streaming', 'text', 'tool_calling', 'vision']);
});

// ---- All seven models registered ----

test('all seven model targets are registered', () => {
  const models = listModels();
  assert.equal(models.length, 7);
  const ids = models.map((m) => `${m.provider}|${m.modelId}`).sort();
  assert.deepEqual(ids, [
    'gemini|gemini-3.8-flash',
    'gemini|gemini-4-hydrogen',
    'groq|openai/gpt-oss-120b',
    'groq|qwen/qwen3.8-27b',
    'nvidia|mistral-large-4',
    'nvidia|nvidia/nemotron-3.5-bolt-e4b',
    'openrouter|openrouter/free',
  ]);
});

// ---- Model IDs match adapter configurations ----

test('every registered model ID matches a P1.1 adapter configuration', () => {
  const models = listModels();
  for (const m of models) {
    assert.ok(modelIdMatchesAdapter(m.provider, m.modelId), `${m.provider}|${m.modelId} not in adapter config`);
  }
});

test('every adapter model configuration is represented in the registry', () => {
  const models = listModels();
  const registryKeys = new Set(models.map((m) => `${m.provider}|${m.modelId}`));
  for (const m of ALL_ADAPTER_MODELS) {
    assert.ok(registryKeys.has(`${m.provider}|${m.id}`), `${m.provider}|${m.id} missing from registry`);
  }
});

// ---- getModel lookup ----

test('getModel returns a deep copy for an existing model', () => {
  const m = getModel('nvidia', 'nvidia/nemotron-3.5-bolt-e4b');
  assert.ok(m);
  assert.equal(m.provider, 'nvidia');
  assert.equal(m.modelId, 'nvidia/nemotron-3.5-bolt-e4b');
  assert.equal(m.verified, true);
});

test('getModel returns undefined for unknown provider/model', () => {
  assert.equal(getModel('nope', 'x'), undefined);
  assert.equal(getModel('nvidia', 'does-not-exist'), undefined);
  assert.equal(getModel('gemini', ''), undefined);
});

test('getModelIdsByProvider returns correct IDs per provider', () => {
  assert.deepEqual(getModelIdsByProvider('gemini').sort(), ['gemini-3.8-flash', 'gemini-4-hydrogen']);
  assert.deepEqual(getModelIdsByProvider('groq').sort(), ['openai/gpt-oss-120b', 'qwen/qwen3.8-27b']);
  assert.deepEqual(getModelIdsByProvider('nvidia').sort(), ['mistral-large-4', 'nvidia/nemotron-3.5-bolt-e4b']);
  assert.deepEqual(getModelIdsByProvider('openrouter'), ['openrouter/free']);
  assert.deepEqual(getModelIdsByProvider('nonexistent'), []);
});

// ---- Capability states ----

test('text capability is supported for all seven models (implementation evidence)', () => {
  const models = listModels();
  for (const m of models) {
    assert.equal(m.capabilities.text.state, CAPABILITY_SUPPORTED);
    assert.equal(m.capabilities.text.evidence, EVIDENCE_IMPLEMENTATION);
    assert.ok(typeof m.capabilities.text.source === 'string' && m.capabilities.text.source.length > 0);
  }
});

test('text evidence is implementation, not diagnostic', () => {
  const models = listModels();
  for (const m of models) {
    assert.notEqual(m.capabilities.text.evidence, EVIDENCE_DIAGNOSTIC);
  }
});

test('unknown capabilities remain unknown (never defaulted to supported)', () => {
  const models = listModels();
  for (const m of models) {
    for (const capName of ['vision', 'streaming', 'reasoning', 'tool_calling']) {
      const cap = m.capabilities[capName];
      // Only Nemotron's streaming and reasoning are diagnosis-backed and supported.
      const diagnosedSupported =
        (m.provider === 'nvidia' && m.modelId === 'nvidia/nemotron-3.5-bolt-e4b' && capName === 'streaming') ||
        (m.provider === 'nvidia' && m.modelId === 'nvidia/nemotron-3.5-bolt-e4b' && capName === 'reasoning');
      if (diagnosedSupported) {
        assert.equal(cap.state, CAPABILITY_SUPPORTED);
      } else {
        assert.equal(cap.state, CAPABILITY_UNKNOWN, `${m.provider}|${m.modelId} ${capName} should be unknown`);
      }
    }
  }
});

test('mistral-large-4 vision is unknown (no exact model ID match with diagnostic)', () => {
  const cap = getCapability('nvidia', 'mistral-large-4', 'vision');
  assert.ok(cap);
  assert.equal(cap.state, CAPABILITY_UNKNOWN);
});

test('openrouter/free reasoning is unknown (dynamic route, not guaranteed)', () => {
  const cap = getCapability('openrouter', 'openrouter/free', 'reasoning');
  assert.ok(cap);
  assert.equal(cap.state, CAPABILITY_UNKNOWN);
});

test('nemotron streaming is supported with diagnostic evidence', () => {
  const cap = getCapability('nvidia', 'nvidia/nemotron-3.5-bolt-e4b', 'streaming');
  assert.ok(cap);
  assert.equal(cap.state, CAPABILITY_SUPPORTED);
  assert.equal(cap.evidence, EVIDENCE_DIAGNOSTIC);
});

test('nemotron reasoning is supported with diagnostic evidence', () => {
  const cap = getCapability('nvidia', 'nvidia/nemotron-3.5-bolt-e4b', 'reasoning');
  assert.ok(cap);
  assert.equal(cap.state, CAPABILITY_SUPPORTED);
  assert.equal(cap.evidence, EVIDENCE_DIAGNOSTIC);
});

test('no capability is unsupported (no explicit unsupported claims in P1.2)', () => {
  const models = listModels();
  for (const m of models) {
    for (const capName of getCapabilityNames()) {
      assert.notEqual(m.capabilities[capName].state, CAPABILITY_UNSUPPORTED);
    }
  }
});

test('findModelsByCapability supported for text returns all seven', () => {
  const results = findModelsByCapability('text', CAPABILITY_SUPPORTED);
  assert.equal(results.length, 7);
});

test('findModelsByCapability supported for vision returns none (no exact match)', () => {
  const results = findModelsByCapability('vision', CAPABILITY_SUPPORTED);
  assert.deepEqual(results, []);
});

test('findModelsByCapability supported for streaming returns only nemotron', () => {
  const results = findModelsByCapability('streaming', CAPABILITY_SUPPORTED);
  assert.deepEqual(results, [{ provider: 'nvidia', modelId: 'nvidia/nemotron-3.5-bolt-e4b' }]);
});

test('findModelsByCapability supported for reasoning returns only nemotron', () => {
  const results = findModelsByCapability('reasoning', CAPABILITY_SUPPORTED);
  assert.deepEqual(results, [{ provider: 'nvidia', modelId: 'nvidia/nemotron-3.5-bolt-e4b' }]);
});

test('findModelsByCapability returns empty for unknown capability name', () => {
  assert.deepEqual(findModelsByCapability('telepathy', CAPABILITY_SUPPORTED), []);
});

test('getCapability returns the capability entry with evidence', () => {
  const cap = getCapability('nvidia', 'nvidia/nemotron-3.5-bolt-e4b', 'reasoning');
  assert.ok(cap);
  assert.equal(cap.state, CAPABILITY_SUPPORTED);
  assert.equal(cap.evidence, EVIDENCE_DIAGNOSTIC);
  assert.ok(typeof cap.source === 'string' && cap.source.length > 0);
});

test('getCapability returns unknown state with unverified evidence for undiagnosed capabilities', () => {
  const cap = getCapability('gemini', 'gemini-3.8-flash', 'vision');
  assert.ok(cap);
  assert.equal(cap.state, CAPABILITY_UNKNOWN);
});

test('getCapability returns undefined for unknown model', () => {
  assert.equal(getCapability('gemini', 'does-not-exist', 'text'), undefined);
});

test('getCapability returns undefined for unknown capability name', () => {
  assert.equal(getCapability('gemini', 'gemini-3.8-flash', 'not_a_capability'), undefined);
});

// ---- Missing metadata handled safely ----

test('contextWindow is null (unknown) for all models', () => {
  for (const m of listModels()) {
    assert.equal(m.contextWindow, null);
  }
});

test('maxOutputTokens is null (unknown) for all models', () => {
  for (const m of listModels()) {
    assert.equal(m.maxOutputTokens, null);
  }
});

test('freeTierEligible is true for all models', () => {
  for (const m of listModels()) {
    assert.equal(m.freeTierEligible, true);
  }
});

test('verified flag matches adapter configuration per model', () => {
  const byKey = new Map();
  for (const m of ALL_ADAPTER_MODELS) byKey.set(`${m.provider}|${m.id}`, m.verified);
  for (const m of listModels()) {
    assert.equal(m.verified, byKey.get(`${m.provider}|${m.modelId}`));
  }
});

// ---- Immutability: returned data cannot mutate internal registry ----

test('listModels returned array is a copy; mutating it does not affect internal registry', () => {
  const first = listModels();
  const second = listModels();
  assert.notStrictEqual(first, second, 'listModels should return a new array each call');
  first.push({ provider: 'fake', modelId: 'fake' });
  assert.equal(listModels().length, 7);
});

test('listModels entries are deep copies; mutating an entry does not affect internal registry', () => {
  const m1 = listModels()[0];
  const m2 = listModels()[0];
  assert.notStrictEqual(m1, m2, 'entries should be deep copies');
  m1.contextWindow = 999999;
  m1.capabilities.text.state = 'unsupported';
  const original = listModels()[0];
  assert.equal(original.contextWindow, null);
  assert.equal(original.capabilities.text.state, CAPABILITY_SUPPORTED);
});

test('getModel returned entry is a deep copy; mutating it does not affect internal registry', () => {
  const m1 = getModel('openrouter', 'openrouter/free');
  const m2 = getModel('openrouter', 'openrouter/free');
  assert.notStrictEqual(m1, m2);
  m1.freeTierEligible = false;
  const original = getModel('openrouter', 'openrouter/free');
  assert.equal(original.freeTierEligible, true);
});

test('getCapability returned entry is a deep copy; mutating it does not affect internal registry', () => {
  const c1 = getCapability('nvidia', 'mistral-large-4', 'vision');
  const c2 = getCapability('nvidia', 'mistral-large-4', 'vision');
  assert.notStrictEqual(c1, c2);
  c1.state = 'unsupported';
  const original = getCapability('nvidia', 'mistral-large-4', 'vision');
  assert.equal(original.state, CAPABILITY_UNKNOWN);
});

// ---- modelIdMatchesAdapter ----

test('modelIdMatchesAdapter returns true for real adapter models', () => {
  for (const m of ALL_ADAPTER_MODELS) {
    assert.ok(modelIdMatchesAdapter(m.provider, m.id));
  }
});

test('modelIdMatchesAdapter returns false for fabricated model IDs', () => {
  assert.equal(modelIdMatchesAdapter('gemini', 'gemini-fake-model'), false);
  assert.equal(modelIdMatchesAdapter('fake-provider', 'gemini-3.8-flash'), false);
  assert.equal(modelIdMatchesAdapter('', ''), false);
});
