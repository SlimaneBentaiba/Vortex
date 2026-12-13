// Model coordinator tests — P1.4.
// No network. Tests router integration and error handling.
// All freeTierEligible is null, so no eligible model exists in this env.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { coordinateModel, analyzeIntent, selectModel } from '../../worker/src/ai/model-coordinator.js';

const EMPTY_ENV = {};

// ---- coordinateModel ----

test('coordinateModel requires capabilities', async () => {
  const result = await coordinateModel({ capabilities: [], env: EMPTY_ENV, messages: [] });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'invalid_request');
});

test('coordinateModel returns no_eligible_model when none eligible', async () => {
  const result = await coordinateModel({
    capabilities: ['text'],
    env: EMPTY_ENV,
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'no_eligible_model');
  assert.ok(result.routerResult);
  assert.ok(Array.isArray(result.routerResult.considered));
});

test('coordinateModel requires env for model calls', async () => {
  const result = await coordinateModel({
    capabilities: ['text'],
    env: undefined,
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'no_eligible_model');
});

test('coordinateModel treats reasoning as a preference, not a hard requirement', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    candidates: [{
      content: { parts: [{ text: 'Here is your plan.' }] },
      finishReason: 'STOP',
    }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4, totalTokenCount: 14 },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });

  try {
    const result = await coordinateModel({
      capabilities: ['text', 'reasoning'],
      env: { GEMINI_API_KEY: 'test-gemini-key' },
      messages: [{ role: 'user', content: 'plan my week' }],
      tier: 'complex',
    });
    assert.equal(result.ok, true);
    assert.equal(result.result.provider, 'gemini');
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ---- selectModel re-export ----

test('selectModel is re-exported from model-coordinator', () => {
  assert.equal(typeof selectModel, 'function');
  const result = selectModel({ capabilities: ['text'], env: EMPTY_ENV });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'no_eligible_model');
});

// ---- analyzeIntent ----

test('analyzeIntent requires a message', async () => {
  const result = await analyzeIntent({ env: EMPTY_ENV });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'invalid_request');
});

test('analyzeIntent returns no_eligible_model when no model available', async () => {
  const result = await analyzeIntent({ message: 'hello', env: EMPTY_ENV });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'no_eligible_model');
});
