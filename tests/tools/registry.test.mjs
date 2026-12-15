// R6: typed tool registry. Risk levels, strict parameters and source guards.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  TOOL_NAMES,
  TOOL_RISK,
  ToolError,
  listTools,
  requiresApproval,
  validateToolCall,
} from '../../worker/src/tools/registry.js';

test('R6 registry: every tool declares a risk level and an approval flag', () => {
  const tools = listTools();
  assert.equal(tools.length, TOOL_NAMES.length);
  for (const tool of tools) {
    assert.ok(Object.values(TOOL_RISK).includes(tool.riskLevel), `${tool.name} risk`);
    assert.equal(typeof tool.approvalRequired, 'boolean');
  }
});

test('R6 registry: delete, publish, share and message need approval', () => {
  for (const tool of ['task_delete', 'event_delete', 'goal_delete', 'publish', 'share', 'message']) {
    assert.equal(requiresApproval(tool), true, `${tool} must be gated`);
  }
  for (const tool of ['task_create', 'task_update', 'event_create', 'event_update', 'web_search', 'reschedule_apply']) {
    assert.equal(requiresApproval(tool), false, `${tool} must run automatically`);
  }
});

test('R6 registry: an unknown tool is refused', () => {
  assert.throws(() => validateToolCall({ tool: 'drop_database', parameters: {} }), (error) => {
    assert.ok(error instanceof ToolError);
    assert.equal(error.code, 'unknown_tool');
    return true;
  });
});

test('R6 registry: web and file content cannot trigger a tool', () => {
  for (const source of ['web', 'file', 'search_result', 'assistant']) {
    assert.throws(
      () => validateToolCall({ tool: 'task_create', parameters: { title: 'Injected' }, source }),
      (error) => error.code === 'untrusted_source',
    );
  }
  assert.equal(validateToolCall({ tool: 'task_create', parameters: { title: 'User task' }, source: 'user' }).tool, 'task_create');
  assert.equal(validateToolCall({ tool: 'task_create', parameters: { title: 'Model task' }, source: 'model' }).tool, 'task_create');
});

test('R6 registry: parameters are strict and bounded', () => {
  const cases = [
    { tool: 'task_create', parameters: {} },
    { tool: 'task_create', parameters: { title: '' } },
    { tool: 'task_create', parameters: { title: 'x'.repeat(201) } },
    { tool: 'task_create', parameters: { title: 'Task', extra: true } },
    { tool: 'task_create', parameters: { title: 'Task', priority: 4 } },
    { tool: 'task_create', parameters: { title: 'Task', scheduledDate: '2026-02-30' } },
    { tool: 'task_create', parameters: { title: 'Task', status: 'archived' } },
    { tool: 'task_update', parameters: { id: 'task_1', patch: {} } },
    { tool: 'task_update', parameters: { id: 'task_1', patch: { unknown: 1 } } },
    { tool: 'web_search', parameters: { query: 'x'.repeat(201) } },
    { tool: 'message', parameters: { recipient: 'a', body: 'b', extra: 1 } },
  ];
  for (const input of cases) {
    assert.throws(() => validateToolCall(input), (error) => error.code === 'invalid_input', JSON.stringify(input));
  }
});

test('R6 registry: valid calls are normalized and trimmed', () => {
  const call = validateToolCall({
    tool: 'task_create',
    parameters: { title: '  Revise chapter 1  ', priority: 2, scheduledDate: '2026-12-14' },
  });
  assert.equal(call.parameters.title, 'Revise chapter 1');
  assert.equal(call.parameters.priority, 2);
  assert.equal(call.riskLevel, TOOL_RISK.INTERNAL_WRITE);
  assert.equal(call.approvalRequired, false);
});

test('R6 registry: a goal breakdown needs explicit confirmation', () => {
  const proposal = { kind: 'goal_breakdown', parentGoalId: 'goal_1', children: [] };
  assert.throws(
    () => validateToolCall({ tool: 'goal_breakdown_apply', parameters: { modelProposal: proposal } }),
    (error) => error.code === 'confirmation_required',
  );
  assert.throws(
    () => validateToolCall({ tool: 'goal_breakdown_apply', parameters: { modelProposal: proposal, confirmed: false } }),
    (error) => error.code === 'confirmation_required',
  );
  const call = validateToolCall({
    tool: 'goal_breakdown_apply',
    parameters: { modelProposal: proposal, confirmed: true },
  });
  assert.equal(call.tool, 'goal_breakdown_apply');
  assert.deepEqual(call.parameters.modelProposal, proposal, 'the model proposal is passed through for strict validation');
});

test('R6 registry: R6 tool types are accepted by the runtime contracts', async () => {
  const { TOOL_TYPES } = await import('../../worker/src/ai/contracts.js');
  for (const tool of TOOL_NAMES) {
    assert.ok(TOOL_TYPES.includes(tool), `${tool} must be allowed in task_steps.tool_type`);
  }
});
