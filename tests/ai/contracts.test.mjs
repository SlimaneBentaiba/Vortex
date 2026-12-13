// Agent Core contracts tests — P1.4.
// No network, no real secrets. Deterministic validation tests only.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  validateAgentRequest,
  validateIntentResult,
  validateContextResult,
  validateTaskPlan,
  validatePlanStep,
  validateToolRequest,
  validateModelResult,
  validateAgentError,
  validateAgentResult,
  createAgentError,
  AGENT_ERROR_CODES,
  AGENT_STATUS,
  INTENT_CATEGORIES,
  PLAN_STEP_TYPES,
  REQUEST_LIMITS,
  CAPABILITY_NAMES,
} from '../../worker/src/ai/contracts.js';

// ---- AGENT_ERROR_CODES ----

test('AGENT_ERROR_CODES has expected values', () => {
  assert.equal(AGENT_ERROR_CODES.INVALID_REQUEST, 'invalid_request');
  assert.equal(AGENT_ERROR_CODES.NO_ELIGIBLE_MODEL, 'no_eligible_model');
  assert.equal(AGENT_ERROR_CODES.TOOL_PLANNING_FAILURE, 'tool_planning_failure');
});

test('AGENT_STATUS has expected values', () => {
  assert.equal(AGENT_STATUS.COMPLETED, 'completed');
  assert.equal(AGENT_STATUS.CLARIFICATION_NEEDED, 'clarification_needed');
  assert.equal(AGENT_STATUS.UNAVAILABLE, 'unavailable');
  assert.equal(AGENT_STATUS.ERROR, 'error');
});

// ---- validateAgentRequest ----

test('validateAgentRequest normalizes a valid request', () => {
  const result = validateAgentRequest({
    userId: 'user_123',
    message: 'hello',
    requestId: 'req_1',
  });
  assert.equal(result.userId, 'user_123');
  assert.equal(result.message, 'hello');
  assert.equal(result.requestId, 'req_1');
  assert.deepEqual(result.capabilities, ['text']);
  assert.equal(result.agentId, null);
  assert.equal(result.conversationId, null);
});

test('validateAgentRequest requires userId and message', () => {
  assert.throws(() => validateAgentRequest({}), /userId/);
  assert.throws(() => validateAgentRequest({ userId: 'u' }), /message/);
});

test('validateAgentRequest rejects empty message', () => {
  assert.throws(() => validateAgentRequest({ userId: 'u', message: '   ' }), /message/);
});

test('validateAgentRequest rejects capabilities over limit', () => {
  assert.throws(() =>
    validateAgentRequest({
      userId: 'u',
      message: 'hi',
      capabilities: ['text', 'vision', 'streaming', 'reasoning', 'tool_calling', 'extra'],
    }),
    /capabilities/
  );
});

// ---- validateIntentResult ----

test('validateIntentResult normalizes a valid intent', () => {
  const result = validateIntentResult({
    category: 'question',
    confidence: 0.8,
    objective: 'What is the capital of France?',
    mainTask: 'Answer capital question',
    entities: ['France'],
    requiredCapabilities: ['text'],
    memoryRelevant: false,
    toolsMayBeRequired: false,
    clarificationNeeded: false,
  });
  assert.equal(result.category, 'question');
  assert.equal(result.confidence, 0.8);
  assert.equal(result.clarificationNeeded, false);
});

test('validateIntentResult rejects invalid category', () => {
  assert.throws(() =>
    validateIntentResult({ category: 'not_a_category', confidence: 0, objective: 'x' }),
    /category/
  );
});

test('validateIntentResult clamps confidence out of range', () => {
  assert.throws(() =>
    validateIntentResult({ category: 'question', confidence: 1.5, objective: 'x' }),
    /confidence/
  );
});

// ---- validateContextResult ----

test('validateContextResult normalizes a valid context', () => {
  const result = validateContextResult({
    memories: [{ id: 'm1', type: 'note', title: 't', content: 'c' }],
    totalRetrieved: 1,
    truncated: false,
    restrictedExcluded: false,
    source: 'memory_core',
  });
  assert.equal(result.totalRetrieved, 1);
  assert.equal(result.source, 'memory_core');
});

test('validateContextResult rejects invalid source', () => {
  assert.throws(() =>
    validateContextResult({ memories: [], source: 'db' }),
    /source/
  );
});

// ---- validateTaskPlan / validatePlanStep ----

test('validateTaskPlan normalizes a valid plan', () => {
  const result = validateTaskPlan({
    id: 'plan_1',
    steps: [
      { id: 's1', description: 'd', type: 'reasoning', status: 'pending' },
    ],
    status: 'pending',
  });
  assert.equal(result.id, 'plan_1');
  assert.equal(result.steps.length, 1);
  assert.equal(result.steps[0].type, 'reasoning');
});

test('validateTaskPlan rejects too many steps', () => {
  const steps = Array.from({ length: REQUEST_LIMITS.maxPlanSteps + 1 }, (_, i) => ({
    id: `s${i}`,
    description: 'd',
    type: 'reasoning',
    status: 'pending',
  }));
  assert.throws(() => validateTaskPlan({ id: 'p', steps, status: 'pending' }), /steps/);
});

// ---- validateToolRequest ----

test('validateToolRequest normalizes a valid tool request', () => {
  const result = validateToolRequest({
    id: 't1',
    type: 'web_search',
    description: 'Search the web',
    authorizationRequired: true,
    parameters: {},
  });
  assert.equal(result.type, 'web_search');
  assert.equal(result.authorizationRequired, true);
});

// ---- validateModelResult ----

test('validateModelResult normalizes a valid model result', () => {
  const result = validateModelResult({
    provider: 'gemini',
    model: 'gemini-2.5-flash-preview',
    content: 'hello',
    usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
    durationMs: 100,
    finishReason: 'stop',
  });
  assert.equal(result.provider, 'gemini');
  assert.equal(result.content, 'hello');
  assert.deepEqual(result.usage, { promptTokens: 10, completionTokens: 5, totalTokens: 15 });
});

test('validateModelResult accepts null content', () => {
  const result = validateModelResult({ provider: 'p', model: 'm', content: null });
  assert.equal(result.content, null);
});

// ---- validateAgentError ----

test('validateAgentError normalizes a valid error', () => {
  const result = validateAgentError({
    code: AGENT_ERROR_CODES.PROVIDER_UNAVAILABLE,
    message: 'Provider down',
    source: 'model',
    retryable: true,
  });
  assert.equal(result.code, AGENT_ERROR_CODES.PROVIDER_UNAVAILABLE);
  assert.equal(result.retryable, true);
});

test('validateAgentError rejects invalid source', () => {
  assert.throws(() =>
    validateAgentError({ code: 'invalid_request', message: 'x', source: 'not_a_source' }),
    /errorSource/
  );
});

// ---- validateAgentResult ----

test('validateAgentResult normalizes a complete result', () => {
  const result = validateAgentResult({
    ok: true,
    requestId: 'req_1',
    status: AGENT_STATUS.COMPLETED,
    response: 'hello',
    toolRequests: [],
    errors: [],
  });
  assert.equal(result.ok, true);
  assert.equal(result.status, AGENT_STATUS.COMPLETED);
  assert.equal(result.response, 'hello');
});

test('validateAgentResult rejects too many tool requests', () => {
  const trs = Array.from({ length: REQUEST_LIMITS.maxToolRequests + 1 }, (_, i) => ({
    id: `t${i}`,
    type: 'web_search',
    description: 'd',
  }));
  assert.throws(() =>
    validateAgentResult({ ok: true, requestId: 'r', status: 'completed', toolRequests: trs }),
    /toolRequests/
  );
});

// ---- createAgentError ----

test('createAgentError creates a safe error object', () => {
  const err = createAgentError({
    code: AGENT_ERROR_CODES.INTERNAL_ERROR,
    message: 'Something failed',
    source: 'internal',
    retryable: false,
  });
  assert.equal(err.code, AGENT_ERROR_CODES.INTERNAL_ERROR);
  assert.equal(err.message, 'Something failed');
  assert.equal(err.source, 'internal');
  assert.equal(err.retryable, false);
});

test('createAgentError defaults message when missing', () => {
  const err = createAgentError({ code: 'invalid_request', source: 'internal' });
  assert.equal(err.message, 'Operation failed.');
});

// ---- INTENT_CATEGORIES / PLAN_STEP_TYPES / CAPABILITY_NAMES ----

test('INTENT_CATEGORIES includes expected categories', () => {
  assert.ok(INTENT_CATEGORIES.includes('question'));
  assert.ok(INTENT_CATEGORIES.includes('research'));
  assert.ok(INTENT_CATEGORIES.includes('other'));
});

test('PLAN_STEP_TYPES includes expected types', () => {
  assert.ok(PLAN_STEP_TYPES.includes('reasoning'));
  assert.ok(PLAN_STEP_TYPES.includes('tool_request'));
  assert.ok(PLAN_STEP_TYPES.includes('clarification'));
});

test('CAPABILITY_NAMES includes expected capabilities', () => {
  assert.ok(CAPABILITY_NAMES.includes('text'));
  assert.ok(CAPABILITY_NAMES.includes('tool_calling'));
});
