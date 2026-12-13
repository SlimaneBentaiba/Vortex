// Response synthesizer tests — P1.4.
// No network. Deterministic response synthesis tests.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { synthesizeResponse, buildMemoryContextSummary, shouldCallModel } from '../../worker/src/ai/response-synthesizer.js';
import { AGENT_STATUS, AGENT_ERROR_CODES } from '../../worker/src/ai/contracts.js';

const REQUEST_ID = 'req_1';
const INTENT = {
  category: 'question',
  confidence: 0.8,
  objective: 'What is 2+2?',
  mainTask: 'Answer math',
  entities: [],
  requiredCapabilities: ['text'],
  memoryRelevant: false,
  toolsMayBeRequired: false,
  clarificationNeeded: false,
  clarificationReason: null,
};

const CONTEXT = { memories: [], totalRetrieved: 0, truncated: false, restrictedExcluded: false, source: 'none' };
const PLAN = { id: 'plan_1', steps: [], status: 'pending' };

// ---- synthesizeResponse ----

test('synthesizeResponse uses model content when available', () => {
  const modelResult = {
    ok: true,
    result: { provider: 'gemini', model: 'm', content: 'The answer is 4.', usage: null, durationMs: 100, finishReason: 'stop', error: null },
  };
  const result = synthesizeResponse({ requestId: REQUEST_ID, intent: INTENT, context: CONTEXT, plan: PLAN, modelResult });
  assert.equal(result.status, AGENT_STATUS.COMPLETED);
  assert.equal(result.ok, true);
  assert.equal(result.response, 'The answer is 4.');
});

test('synthesizeResponse marks clarification_needed when plan says so', () => {
  const plan = { id: 'plan_1', steps: [], status: 'clarification_needed' };
  const intent = { ...INTENT, clarificationNeeded: true, clarificationReason: 'Please clarify.' };
  const result = synthesizeResponse({ requestId: REQUEST_ID, intent, context: CONTEXT, plan });
  assert.equal(result.status, AGENT_STATUS.CLARIFICATION_NEEDED);
  assert.equal(result.ok, false);
  assert.equal(result.response, 'Please clarify.');
});

test('synthesizeResponse returns unavailable when no model result', () => {
  const result = synthesizeResponse({ requestId: REQUEST_ID, intent: INTENT, context: CONTEXT, plan: PLAN, modelResult: null });
  assert.equal(result.status, AGENT_STATUS.UNAVAILABLE);
  assert.equal(result.ok, false);
  assert.ok(result.response.includes('no eligible free AI model'));
});

test('synthesizeResponse requires requestId', () => {
  let err = null;
  try {
    synthesizeResponse({});
  } catch (e) {
    err = e;
  }
  assert.ok(err);
  assert.match(err.message, /Request ID is required/);
});

test('synthesizeResponse appends auth note when tool requests require authorization', () => {
  const modelResult = { ok: true, result: { provider: 'p', model: 'm', content: 'done', usage: null, durationMs: 1, finishReason: 'stop', error: null } };
  const toolRequests = [{ id: 't1', type: 'web_search', description: 'Search', authorizationRequired: true, parameters: {} }];
  const result = synthesizeResponse({ requestId: REQUEST_ID, intent: INTENT, context: CONTEXT, plan: PLAN, modelResult, toolRequests });
  assert.ok(result.response.includes('authorization'));
});

// ---- buildMemoryContextSummary ----

test('buildMemoryContextSummary returns empty for no context', () => {
  assert.equal(buildMemoryContextSummary(null), '');
  assert.equal(buildMemoryContextSummary({ memories: [], totalRetrieved: 0, truncated: false, restrictedExcluded: false, source: 'none' }), '');
});

test('buildMemoryContextSummary lists memories excluding restricted', () => {
  const context = {
    memories: [
      { id: 'm1', type: 'note', title: 'T1', content: 'Content one', sensitivity: 'normal', trust: 'confirmed' },
      { id: 'm2', type: 'note', title: 'T2', content: 'Secret', sensitivity: 'restricted', trust: 'confirmed' },
    ],
    totalRetrieved: 2,
    truncated: false,
    restrictedExcluded: true,
    source: 'memory_core',
  };
  const summary = buildMemoryContextSummary(context);
  assert.ok(summary.includes('T1'));
  assert.ok(summary.includes('Content one'));
  assert.ok(!summary.includes('T2'));
  assert.ok(!summary.includes('Secret'));
});

// ---- shouldCallModel ----

test('shouldCallModel returns false when clarification needed', () => {
  const intent = { ...INTENT, clarificationNeeded: true };
  assert.equal(shouldCallModel(intent, []), false);
});

test('shouldCallModel returns false when no_eligible_model error exists', () => {
  const errors = [{ code: AGENT_ERROR_CODES.NO_ELIGIBLE_MODEL, message: 'x', source: 'model', retryable: false }];
  assert.equal(shouldCallModel(INTENT, errors), false);
});

test('shouldCallModel returns true when no blockers', () => {
  assert.equal(shouldCallModel(INTENT, []), true);
});

test('shouldCallModel returns false when no intent', () => {
  assert.equal(shouldCallModel(null, []), false);
});
