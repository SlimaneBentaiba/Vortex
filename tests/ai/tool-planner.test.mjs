// Tool planner tests — P1.4.
// No network. Tool planning is description-only; no execution.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planTools, buildToolRequest, anyToolRequiresAuthorization } from '../../worker/src/ai/tool-planner.js';
import { validateToolRequest } from '../../worker/src/ai/contracts.js';

const INTENT_NO_TOOLS = {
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

const INTENT_WITH_TOOLS = {
  ...INTENT_NO_TOOLS,
  category: 'digital_actions',
  toolsMayBeRequired: true,
  mainTask: 'Search the web for info',
};

// ---- planTools ----

test('planTools returns empty when no intent', () => {
  let err = null;
  try {
    planTools({});
  } catch (e) {
    err = e;
  }
  assert.ok(err);
  assert.match(err.message, /Intent result is required/);
});

test('planTools returns empty when toolsMayBeRequired is false', () => {
  const result = planTools({ intent: INTENT_NO_TOOLS, message: 'hello' });
  assert.deepEqual(result, []);
});

test('planTools returns empty when clarification is needed', () => {
  const intent = { ...INTENT_WITH_TOOLS, clarificationNeeded: true };
  const result = planTools({ intent, message: 'search web' });
  assert.deepEqual(result, []);
});

test('planTools creates web_search tool request from keywords', () => {
  const result = planTools({ intent: INTENT_WITH_TOOLS, message: 'search the web for info' });
  assert.ok(result.length >= 1);
  const web = result.find((t) => t.type === 'web_search');
  assert.ok(web);
  assert.equal(web.authorizationRequired, true);
});

test('planTools validates tool requests via contracts', () => {
  const result = planTools({ intent: INTENT_WITH_TOOLS, message: 'create a task' });
  for (const tr of result) {
    assert.equal(typeof tr.id, 'string');
    assert.equal(typeof tr.type, 'string');
    assert.equal(typeof tr.description, 'string');
    assert.equal(typeof tr.authorizationRequired, 'boolean');
  }
});

test('planTools does not create duplicate tool types', () => {
  const result = planTools({ intent: INTENT_WITH_TOOLS, message: 'search and search again' });
  const types = result.map((t) => t.type);
  assert.deepEqual(types, [...new Set(types)]);
});

// ---- buildToolRequest ----

test('buildToolRequest creates a tool request shape', () => {
  const tr = buildToolRequest({ type: 'web_search', description: 'Search web' });
  assert.equal(tr.type, 'web_search');
  assert.equal(tr.description, 'Search web');
  assert.equal(tr.authorizationRequired, true);
  assert.deepEqual(tr.parameters, {});
  assert.ok(tr.id.startsWith('tool_'));
});

// ---- anyToolRequiresAuthorization ----

test('anyToolRequiresAuthorization returns true when any requires auth', () => {
  const trs = [
    { id: 't1', type: 'web_search', description: 'd', authorizationRequired: false, parameters: {} },
    { id: 't2', type: 'calendar_lookup', description: 'd', authorizationRequired: true, parameters: {} },
  ];
  assert.equal(anyToolRequiresAuthorization(trs), true);
});

test('anyToolRequiresAuthorization returns false when none require auth', () => {
  const trs = [
    { id: 't1', type: 'web_search', description: 'd', authorizationRequired: false, parameters: {} },
  ];
  assert.equal(anyToolRequiresAuthorization(trs), false);
});

test('anyToolRequiresAuthorization returns false for empty list', () => {
  assert.equal(anyToolRequiresAuthorization([]), false);
});

// ---- Tool contract security tests ----

test('validateToolRequest accepts known tool type', () => {
  const result = validateToolRequest({
    id: 't1',
    type: 'web_search',
    description: 'Search the web',
    parameters: {},
  });
  assert.equal(result.type, 'web_search');
  assert.equal(result.authorizationRequired, true);
});

test('validateToolRequest rejects unknown tool type', () => {
  assert.throws(() =>
    validateToolRequest({
      id: 't1',
      type: 'rm_rf_slash',
      description: 'Delete everything',
      parameters: {},
    }),
    /not_allowed/
  );
});

test('validateToolRequest forces authorizationRequired to true', () => {
  const result = validateToolRequest({
    id: 't1',
    type: 'web_search',
    description: 'Search the web',
    authorizationRequired: false,
    parameters: {},
  });
  assert.equal(result.authorizationRequired, true);
});

test('validateToolRequest rejects malformed parameters (non-object)', () => {
  assert.throws(() =>
    validateToolRequest({
      id: 't1',
      type: 'web_search',
      description: 'Search the web',
      parameters: 'not an object',
    }),
    /parameters/
  );
});

test('validateToolRequest rejects array parameters', () => {
  assert.throws(() =>
    validateToolRequest({
      id: 't1',
      type: 'web_search',
      description: 'Search the web',
      parameters: [1, 2, 3],
    }),
    /parameters/
  );
});

test('validateToolRequest rejects oversized parameter string', () => {
  const longString = 'x'.repeat(501);
  assert.throws(() =>
    validateToolRequest({
      id: 't1',
      type: 'web_search',
      description: 'Search the web',
      parameters: { query: longString },
    }),
    /string_too_long/
  );
});

test('validateToolRequest rejects too many parameter keys', () => {
  const params = {};
  for (let i = 0; i < 21; i += 1) {
    params[`key${i}`] = `value${i}`;
  }
  assert.throws(() =>
    validateToolRequest({
      id: 't1',
      type: 'web_search',
      description: 'Search the web',
      parameters: params,
    }),
    /too_many_keys/
  );
});

test('validateToolRequest rejects unsupported parameter type (function)', () => {
  assert.throws(() =>
    validateToolRequest({
      id: 't1',
      type: 'web_search',
      description: 'Search the web',
      parameters: { fn: () => {} },
    }),
    /unsupported_type/
  );
});
