// Task planner tests — P1.4.
// No network. Deterministic planning tests only.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildTaskPlan, validatePlanDependencies, capabilitiesFromPlan } from '../../worker/src/ai/task-planner.js';
import { validateTaskPlan, REQUEST_LIMITS } from '../../worker/src/ai/contracts.js';

const INTENT_QUESTION = {
  category: 'question',
  confidence: 0.8,
  objective: 'What is the capital of France?',
  mainTask: 'Answer capital question',
  entities: [],
  requiredCapabilities: ['text'],
  memoryRelevant: false,
  toolsMayBeRequired: false,
  clarificationNeeded: false,
  clarificationReason: null,
};

const CONTEXT_EMPTY = { memories: [], totalRetrieved: 0, truncated: false, restrictedExcluded: false, source: 'none' };

// ---- buildTaskPlan ----

test('buildTaskPlan creates a plan with a reasoning step', () => {
  const plan = buildTaskPlan({ intent: INTENT_QUESTION, context: CONTEXT_EMPTY, toolRequests: [] });
  assert.ok(plan.id.startsWith('plan_'));
  assert.equal(plan.status, 'pending');
  assert.ok(plan.steps.length >= 1);
  const mainStep = plan.steps[plan.steps.length - 1];
  assert.equal(mainStep.type, 'reasoning');
  assert.equal(mainStep.status, 'pending');
  assert.equal(mainStep.externalExecutionRequired, false);
});

test('buildTaskPlan adds clarification step when needed', () => {
  const intent = { ...INTENT_QUESTION, clarificationNeeded: true, clarificationReason: 'unclear' };
  const plan = buildTaskPlan({ intent, context: CONTEXT_EMPTY, toolRequests: [] });
  assert.equal(plan.status, 'clarification_needed');
  const clarStep = plan.steps.find((s) => s.type === 'clarification');
  assert.ok(clarStep);
  assert.equal(clarStep.status, 'pending');
  const mainStep = plan.steps[plan.steps.length - 1];
  assert.equal(mainStep.status, 'skipped');
});

test('buildTaskPlan adds memory_retrieval step when memory relevant', () => {
  const intent = { ...INTENT_QUESTION, category: 'personal_memory', memoryRelevant: true };
  const context = { ...CONTEXT_EMPTY, memories: [{ id: 'm1', type: 'note', title: 'T', content: 'C' }] };
  const plan = buildTaskPlan({ intent, context, toolRequests: [] });
  const memStep = plan.steps.find((s) => s.type === 'memory_retrieval');
  assert.ok(memStep);
});

test('buildTaskPlan adds tool_request steps from toolRequests', () => {
  const toolRequests = [{ id: 't1', type: 'web_search', description: 'Search', authorizationRequired: true, parameters: {} }];
  const plan = buildTaskPlan({ intent: INTENT_QUESTION, context: CONTEXT_EMPTY, toolRequests });
  const toolStep = plan.steps.find((s) => s.type === 'tool_request');
  assert.ok(toolStep);
  assert.equal(toolStep.externalExecutionRequired, true);
});

test('buildTaskPlan rejects missing intent', () => {
  let err = null;
  try {
    buildTaskPlan({});
  } catch (e) {
    err = e;
  }
  assert.ok(err);
  assert.match(err.message, /Intent result is required/);
});

// ---- validatePlanDependencies ----

test('validatePlanDependencies returns true for valid deps', () => {
  const plan = {
    id: 'p',
    steps: [
      { id: 's1', description: 'd', type: 'reasoning', dependsOn: [], status: 'pending' },
      { id: 's2', description: 'd', type: 'reasoning', dependsOn: ['s1'], status: 'pending' },
    ],
    status: 'pending',
  };
  assert.equal(validatePlanDependencies(plan), true);
});

test('validatePlanDependencies returns false for missing dep', () => {
  const plan = {
    id: 'p',
    steps: [
      { id: 's1', description: 'd', type: 'reasoning', dependsOn: ['s_missing'], status: 'pending' },
    ],
    status: 'pending',
  };
  assert.equal(validatePlanDependencies(plan), false);
});

test('validatePlanDependencies returns false for self-dependency', () => {
  const plan = {
    id: 'p',
    steps: [
      { id: 's1', description: 'd', type: 'reasoning', dependsOn: ['s1'], status: 'pending' },
    ],
    status: 'pending',
  };
  assert.equal(validatePlanDependencies(plan), false);
});

// ---- capabilitiesFromPlan ----

test('capabilitiesFromPlan returns text by default', () => {
  const plan = { id: 'p', steps: [], status: 'pending' };
  assert.deepEqual(capabilitiesFromPlan(plan), ['text']);
});

test('capabilitiesFromPlan includes step capabilities', () => {
  const plan = {
    id: 'p',
    steps: [
      { id: 's1', description: 'd', type: 'reasoning', requiredCapability: 'reasoning', dependsOn: [], status: 'pending' },
    ],
    status: 'pending',
  };
  assert.ok(capabilitiesFromPlan(plan).includes('reasoning'));
  assert.ok(capabilitiesFromPlan(plan).includes('text'));
});

// ---- validateTaskPlan dependency graph tests ----

test('validateTaskPlan accepts valid linear dependency chain', () => {
  const plan = {
    id: 'p',
    steps: [
      { id: 's1', description: 'd', type: 'reasoning', dependsOn: [], status: 'pending' },
      { id: 's2', description: 'd', type: 'reasoning', dependsOn: ['s1'], status: 'pending' },
      { id: 's3', description: 'd', type: 'reasoning', dependsOn: ['s2'], status: 'pending' },
    ],
    status: 'pending',
  };
  const result = validateTaskPlan(plan);
  assert.equal(result.steps.length, 3);
});

test('validateTaskPlan accepts valid independent steps', () => {
  const plan = {
    id: 'p',
    steps: [
      { id: 's1', description: 'd', type: 'reasoning', dependsOn: [], status: 'pending' },
      { id: 's2', description: 'd', type: 'reasoning', dependsOn: [], status: 'pending' },
    ],
    status: 'pending',
  };
  const result = validateTaskPlan(plan);
  assert.equal(result.steps.length, 2);
});

test('validateTaskPlan rejects missing dependency', () => {
  assert.throws(() =>
    validateTaskPlan({
      id: 'p',
      steps: [{ id: 's1', description: 'd', type: 'reasoning', dependsOn: ['s_missing'], status: 'pending' }],
      status: 'pending',
    }),
    /missing_dependency/
  );
});

test('validateTaskPlan rejects self-dependency', () => {
  assert.throws(() =>
    validateTaskPlan({
      id: 'p',
      steps: [{ id: 's1', description: 'd', type: 'reasoning', dependsOn: ['s1'], status: 'pending' }],
      status: 'pending',
    }),
    /self_dependency/
  );
});

test('validateTaskPlan rejects two-step cycle', () => {
  assert.throws(() =>
    validateTaskPlan({
      id: 'p',
      steps: [
        { id: 's1', description: 'd', type: 'reasoning', dependsOn: ['s2'], status: 'pending' },
        { id: 's2', description: 'd', type: 'reasoning', dependsOn: ['s1'], status: 'pending' },
      ],
      status: 'pending',
    }),
    /circular_dependency/
  );
});

test('validateTaskPlan rejects three-step cycle', () => {
  assert.throws(() =>
    validateTaskPlan({
      id: 'p',
      steps: [
        { id: 's1', description: 'd', type: 'reasoning', dependsOn: ['s2'], status: 'pending' },
        { id: 's2', description: 'd', type: 'reasoning', dependsOn: ['s3'], status: 'pending' },
        { id: 's3', description: 'd', type: 'reasoning', dependsOn: ['s1'], status: 'pending' },
      ],
      status: 'pending',
    }),
    /circular_dependency/
  );
});

test('validateTaskPlan rejects duplicate dependency', () => {
  assert.throws(() =>
    validateTaskPlan({
      id: 'p',
      steps: [{ id: 's1', description: 'd', type: 'reasoning', dependsOn: ['s2', 's2'], status: 'pending' }],
      status: 'pending',
    }),
    /duplicate_dependency/
  );
});

test('validateTaskPlan rejects malformed dependency identifier', () => {
  assert.throws(() =>
    validateTaskPlan({
      id: 'p',
      steps: [{ id: 's1', description: 'd', type: 'reasoning', dependsOn: [123], status: 'pending' }],
      status: 'pending',
    }),
    /dependsOn/
  );
});

test('validateTaskPlan enforces maximum plan-step limit', () => {
  const steps = Array.from({ length: REQUEST_LIMITS.maxPlanSteps + 1 }, (_, i) => ({
    id: `s${i}`,
    description: 'd',
    type: 'reasoning',
    dependsOn: [],
    status: 'pending',
  }));
  assert.throws(() => validateTaskPlan({ id: 'p', steps, status: 'pending' }), /steps/);
});
