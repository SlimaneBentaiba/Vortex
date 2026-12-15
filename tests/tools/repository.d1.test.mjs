// R6: tool action repository on a REAL local D1 database.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { createToolRepository, ToolRepositoryError } from '../../worker/src/tools/repository.js';
import { startLocalD1, d1Available } from '../d1/d1-env.mjs';

const d1Skip = d1Available ? false : 'Wrangler unavailable; real local D1 not verified';
let d1;
let repo;

before(async () => { if (d1Available) d1 = await startLocalD1(); });
after(async () => { if (d1) await d1.stop(); });
beforeEach(async () => {
  if (d1) await d1.reset();
  if (d1) repo = createToolRepository(d1.db);
});

const base = {
  toolType: 'task_create',
  riskLevel: 'internal_write',
  summary: 'Create task',
  parameters: { title: 'Revise chapter 1' },
  result: { taskId: 'task_1' },
  undo: { kind: 'delete_task', id: 'task_1' },
};

test('R6 tool repository: records, reads and lists actions per user', { skip: d1Skip }, async () => {
  const { created, action } = await repo.recordAction('u1', base);
  assert.equal(created, true);
  assert.equal(action.toolType, 'task_create');
  assert.deepEqual(action.parameters, { title: 'Revise chapter 1' });
  assert.deepEqual(action.undo, { kind: 'delete_task', id: 'task_1' });
  assert.equal(action.status, 'executed');

  const fetched = await repo.getAction('u1', action.id);
  assert.deepEqual(fetched, action);
  assert.equal(await repo.getAction('u2', action.id), null);

  const list = await repo.listActions('u1');
  assert.deepEqual(list.map((row) => row.id), [action.id]);
  assert.deepEqual(await repo.listActions('u2'), []);
});

test('R6 tool repository: the idempotency key stops a replay', { skip: d1Skip }, async () => {
  const first = await repo.recordAction('u1', { ...base, idempotencyKey: 'key-1' });
  assert.equal(first.created, true);

  const replay = await repo.recordAction('u1', { ...base, idempotencyKey: 'key-1' });
  assert.equal(replay.created, false);
  assert.equal(replay.action.id, first.action.id);

  await assert.rejects(
    () => repo.recordAction('u1', {
      ...base, idempotencyKey: 'key-1', parameters: { title: 'Different task' },
    }),
    (error) => error instanceof ToolRepositoryError && error.code === 'conflict',
  );

  const otherUser = await repo.recordAction('u2', { ...base, idempotencyKey: 'key-1' });
  assert.equal(otherUser.created, true, 'the same key is scoped per user');
});

test('R6 tool repository: undo is allowed once and only from executed', { skip: d1Skip }, async () => {
  const { action } = await repo.recordAction('u1', base);
  const undone = await repo.markUndone('u1', action.id, '2026-12-14T10:00:00.000Z');
  assert.equal(undone.status, 'undone');
  assert.equal(undone.undoneAt, '2026-12-14T10:00:00.000Z');

  await assert.rejects(
    () => repo.markUndone('u1', action.id),
    (error) => error.code === 'state_conflict',
  );
  await assert.rejects(
    () => repo.markUndone('u2', action.id),
    (error) => error.code === 'not_found',
  );
});

test('R6 tool repository: invalid input is refused safely', { skip: d1Skip }, async () => {
  const cases = [
    { ...base, riskLevel: 'root' },
    { ...base, status: 'pending' },
    { ...base, summary: '' },
    { ...base, toolType: 'x'.repeat(101) },
    { ...base, idempotencyKey: 'bad key!' },
    { ...base, parameters: (() => { const value = {}; value.self = value; return value; })() },
  ];
  for (const input of cases) {
    await assert.rejects(
      () => repo.recordAction('u1', input),
      (error) => error instanceof ToolRepositoryError && error.code === 'invalid_input',
    );
  }
  await assert.rejects(
    () => repo.recordAction('', base),
    (error) => error.code === 'invalid_input',
  );
});
