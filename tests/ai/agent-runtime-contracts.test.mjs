import test from 'node:test';
import assert from 'node:assert/strict';

import {
  TASK_RUN_STATUS,
  TASK_STEP_STATUS,
  APPROVAL_STATUS,
  TOOL_RISK_LEVELS,
  EXECUTION_LIMITS,
  TASK_STATE_TRANSITIONS,
  canTransitionTaskStatus,
  assertTaskStatusTransition,
  validateTaskRun,
  validateTaskStep,
  validateApprovalRecord,
  validateIdempotencyKey,
  validateAgentRequest,
} from '../../worker/src/ai/contracts.js';

const NOW = '2026-12-12T12:00:00.000Z';

test('P1.7.0 status and risk enums contain expected values', () => {
  assert.deepEqual(Object.values(TASK_RUN_STATUS), [
    'pending', 'running', 'waiting_approval', 'completed', 'failed', 'cancelled',
  ]);
  assert.deepEqual(Object.values(TASK_STEP_STATUS), [
    'pending', 'running', 'waiting_approval', 'completed', 'failed', 'cancelled',
  ]);
  assert.deepEqual(Object.values(TOOL_RISK_LEVELS), [
    'safe_read', 'internal_write', 'sensitive_external',
  ]);
  assert.equal(APPROVAL_STATUS.PENDING, 'pending');
  assert.ok(Object.isFrozen(TASK_STATE_TRANSITIONS));
});

test('execution state machine allows valid transitions and rejects invalid ones', () => {
  assert.equal(canTransitionTaskStatus('pending', 'running'), true);
  assert.equal(canTransitionTaskStatus('pending', 'waiting_approval'), true);
  assert.equal(canTransitionTaskStatus('running', 'waiting_approval'), true);
  assert.equal(canTransitionTaskStatus('running', 'completed'), true);
  assert.equal(canTransitionTaskStatus('waiting_approval', 'running'), true);
  assert.equal(canTransitionTaskStatus('waiting_approval', 'cancelled'), true);

  // Invalid / terminal transitions
  assert.equal(canTransitionTaskStatus('pending', 'completed'), false);
  assert.equal(canTransitionTaskStatus('completed', 'running'), false);
  assert.equal(canTransitionTaskStatus('failed', 'pending'), false);
  assert.equal(canTransitionTaskStatus('cancelled', 'running'), false);
  assert.equal(canTransitionTaskStatus('unknown', 'running'), false);

  assert.throws(
    () => assertTaskStatusTransition('completed', 'running', 'task_run'),
    /invalid task_run transition/,
  );
});

test('validateTaskRun accepts valid records and rejects invalid ones', () => {
  const valid = validateTaskRun({
    id: 'run_1',
    userId: 'user_1',
    conversationId: 'conv_1',
    requestId: 'req_1',
    objective: 'Plan weekend study schedule',
    idempotencyKey: 'idem:run:1',
    createdAt: NOW,
  });
  assert.equal(valid.status, 'pending');
  assert.equal(valid.maxSteps, EXECUTION_LIMITS.maxStepsPerRun);
  assert.equal(valid.stepCount, 0);

  assert.throws(() => validateTaskRun({ id: 'run_1', userId: 'u', objective: 'x', status: 'bogus', createdAt: NOW }));
  assert.throws(() => validateTaskRun({ id: 'run_1', userId: 'u', objective: 'x', maxSteps: 99, createdAt: NOW }));
  assert.throws(() => validateTaskRun({ id: 'run_1', userId: 'u', objective: 'x', deadlineMs: 500, createdAt: NOW }));
  assert.throws(() => validateTaskRun({ id: 'run_1', userId: 'u', objective: 'x', idempotencyKey: 'bad key!', createdAt: NOW }));
});

test('validateTaskStep accepts valid records and rejects invalid ones', () => {
  const step = validateTaskStep({
    id: 'step_1',
    userId: 'user_1',
    runId: 'run_1',
    stepOrder: 0,
    description: 'Search local notes',
    type: 'memory_retrieval',
    riskLevel: TOOL_RISK_LEVELS.SAFE_READ,
    parameters: { query: 'exam' },
    createdAt: NOW,
  });
  assert.equal(step.status, 'pending');
  assert.equal(step.maxAttempts, EXECUTION_LIMITS.maxAttemptsPerStep);
  assert.deepEqual(step.dependsOn, []);

  assert.throws(() => validateTaskStep({
    id: 'step_1', userId: 'u', runId: 'r', description: 'd', type: 'invalid_type', createdAt: NOW,
  }));
  assert.throws(() => validateTaskStep({
    id: 'step_1', userId: 'u', runId: 'r', description: 'd', type: 'reasoning', riskLevel: 'root', createdAt: NOW,
  }));
  assert.throws(() => validateTaskStep({
    id: 'step_1', userId: 'u', runId: 'r', description: 'd', type: 'reasoning', parameters: ['bad'], createdAt: NOW,
  }));
});

test('validateApprovalRecord validates risk levels and status', () => {
  const approval = validateApprovalRecord({
    id: 'appr_1',
    userId: 'user_1',
    runId: 'run_1',
    stepId: 'step_1',
    actionType: 'memory_write',
    riskLevel: TOOL_RISK_LEVELS.INTERNAL_WRITE,
    summary: 'Save preferred study time',
    requestedAt: NOW,
  });
  assert.equal(approval.status, 'pending');

  assert.throws(() => validateApprovalRecord({
    id: 'appr_1', userId: 'u', runId: 'r', stepId: 's', actionType: 'x', riskLevel: 'unsafe', summary: 'y', requestedAt: NOW,
  }));
  assert.throws(() => validateApprovalRecord({
    id: 'appr_1', userId: 'u', runId: 'r', stepId: 's', actionType: 'x', riskLevel: 'safe_read', summary: '', requestedAt: NOW,
  }));
});

test('validateIdempotencyKey handles null/empty and rejects unsafe chars', () => {
  assert.equal(validateIdempotencyKey(undefined), null);
  assert.equal(validateIdempotencyKey(''), null);
  assert.equal(validateIdempotencyKey('abc-123_456:789.0'), 'abc-123_456:789.0');
  assert.throws(() => validateIdempotencyKey('has space'));
});

test('validateAgentRequest preserves P1.6 shape and accepts optional P1.7.0 fields', () => {
  const basic = validateAgentRequest({ userId: 'u1', message: 'hi', requestId: 'r1' });
  assert.equal('runId' in basic, false);
  assert.equal('conversationHistory' in basic, false);
  assert.equal('deadlineMs' in basic, false);

  const extended = validateAgentRequest({
    userId: 'u1',
    message: 'follow up',
    requestId: 'r2',
    conversationId: 'conv_1',
    runId: 'run_1',
    conversationHistory: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }],
    deadlineMs: 20_000,
  });
  assert.equal(extended.runId, 'run_1');
  assert.equal(extended.conversationHistory.length, 2);
  assert.equal(extended.deadlineMs, 20_000);

  assert.throws(() => validateAgentRequest({
    userId: 'u1', message: 'hi', conversationHistory: [{ role: 'hacker', content: 'x' }],
  }));
  assert.throws(() => validateAgentRequest({
    userId: 'u1', message: 'hi', deadlineMs: 999_999,
  }));
});
