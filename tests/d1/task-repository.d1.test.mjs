// R2: task repository against a REAL local D1 database (workerd via Wrangler).
// Nothing here contacts Cloudflare; the database is local and temporary.
//
// Covers conversations and messages (R2 task 2). Later R2 tasks extend this file.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { createTaskRepository } from '../../worker/src/ai/task-repository.js';
import { startLocalD1, d1Available } from './d1-env.mjs';

const NOW = '2026-12-14T10:00:00.000Z';

let seq = 0;
const nextId = (prefix) => `${prefix}_${++seq}`;

if (!d1Available) {
  test('R2 task repository on real local D1', { skip: 'wrangler is not installed (run npm install); D1 behaviour was NOT verified' }, () => {});
} else {
  let env;
  before(async () => { env = await startLocalD1(); });
  after(async () => { await env?.stop(); });

  let repo;
  beforeEach(async () => {
    await env.reset();
    seq = 0;
    repo = createTaskRepository(env.db, { now: () => NOW, newId: nextId });
  });

  const count = async (table) =>
    Number((await env.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first()).n);

  // ---- Conversations: create / get ----

  test('R2: createConversation stores the row and returns a normalized record', async () => {
    const conv = await repo.createConversation('u1', { id: 'c1', title: '  First chat  ' });
    assert.deepEqual(conv, {
      userId: 'u1', id: 'c1', title: 'First chat',
      createdAt: NOW, updatedAt: NOW, archivedAt: null,
    });
    assert.equal(await count('conversations'), 1);
    assert.deepEqual(await repo.getConversation('u1', 'c1'), conv);
  });

  test('R2: createConversation defaults the title and generates an id', async () => {
    const conv = await repo.createConversation('u1');
    assert.equal(conv.title, 'New chat');
    assert.match(conv.id, /^conv_\d+$/);
  });

  test('R2: duplicate conversation id is a normalized conflict, not a raw SQL error', async () => {
    await repo.createConversation('u1', { id: 'c1' });
    await assert.rejects(() => repo.createConversation('u1', { id: 'c1' }), (err) => {
      assert.equal(err.code, 'conflict');
      assert.doesNotMatch(err.message, /UNIQUE|sqlite|constraint/i);
      return true;
    });
    assert.equal(await count('conversations'), 1);
  });

  test('R2: getConversation is user scoped and returns null for another user', async () => {
    await repo.createConversation('u1', { id: 'c1' });
    await repo.createConversation('u2', { id: 'c1' });
    assert.equal((await repo.getConversation('u1', 'c1')).userId, 'u1');
    assert.equal((await repo.getConversation('u2', 'c1')).userId, 'u2');
    assert.equal(await repo.getConversation('u3', 'c1'), null);
    assert.equal(await repo.getConversation('u1', 'missing'), null);
  });

  // ---- Conversations: list ----

  test('R2: listConversations returns only the user rows, newest updated first', async () => {
    await repo.createConversation('u1', { id: 'old', title: 'old', createdAt: '2026-12-01T00:00:00.000Z' });
    await repo.createConversation('u1', { id: 'new', title: 'new', createdAt: '2026-12-02T00:00:00.000Z' });
    await repo.createConversation('u2', { id: 'other' });

    const list = await repo.listConversations('u1');
    assert.deepEqual(list.map((c) => c.id), ['new', 'old']);
    assert.deepEqual(await repo.listConversations('u3'), []);
  });

  test('R2: listConversations hides archived rows unless includeArchived is set', async () => {
    await repo.createConversation('u1', { id: 'a' });
    await repo.createConversation('u1', { id: 'b' });
    await repo.archiveConversation('u1', 'a', '2026-12-14T11:00:00.000Z');

    assert.deepEqual((await repo.listConversations('u1')).map((c) => c.id), ['b']);
    const all = await repo.listConversations('u1', { includeArchived: true });
    assert.deepEqual(all.map((c) => c.id).sort(), ['a', 'b']);
    assert.equal(all.find((c) => c.id === 'a').archivedAt, '2026-12-14T11:00:00.000Z');
  });

  test('R2: listConversations respects the limit and clamps bad values', async () => {
    for (const id of ['c1', 'c2', 'c3']) await repo.createConversation('u1', { id, createdAt: NOW });
    assert.equal((await repo.listConversations('u1', { limit: 2 })).length, 2);
    assert.equal((await repo.listConversations('u1', { limit: 0 })).length, 3);
    assert.equal((await repo.listConversations('u1', { limit: 500 })).length, 3);
  });

  // ---- Conversations: archive / delete ----

  test('R2: archiveConversation updates the timestamp and reports whether a row changed', async () => {
    await repo.createConversation('u1', { id: 'c1' });
    assert.equal(await repo.archiveConversation('u1', 'c1', '2026-12-14T12:00:00.000Z'), true);
    const archived = await repo.getConversation('u1', 'c1');
    assert.equal(archived.archivedAt, '2026-12-14T12:00:00.000Z');
    assert.equal(archived.updatedAt, '2026-12-14T12:00:00.000Z');
    assert.equal(await repo.archiveConversation('u1', 'missing'), false);
    assert.equal(await repo.archiveConversation('u2', 'c1'), false);
  });

  test('R2: deleteConversation removes the row, returns true once, then false', async () => {
    await repo.createConversation('u1', { id: 'c1' });
    assert.equal(await repo.deleteConversation('u1', 'c1'), true);
    assert.equal(await repo.getConversation('u1', 'c1'), null);
    assert.equal(await repo.deleteConversation('u1', 'c1'), false);
    assert.equal(await repo.deleteConversation('u2', 'c1'), false);
  });

  test('R2: deleting a conversation cascades its messages and leaves other users untouched', async () => {
    await repo.createConversation('u1', { id: 'c1' });
    await repo.createConversation('u2', { id: 'c1' });
    await repo.appendMessage('u1', { id: 'm1', conversationId: 'c1', role: 'user', content: 'hi' });
    await repo.appendMessage('u1', { id: 'm2', conversationId: 'c1', role: 'assistant', content: 'yo' });
    await repo.appendMessage('u2', { id: 'm3', conversationId: 'c1', role: 'user', content: 'other' });

    assert.equal(await repo.deleteConversation('u1', 'c1'), true);
    assert.equal(await count('messages'), 1);
    assert.equal((await repo.listMessages('u2', 'c1')).length, 1);
    const { results } = await env.db.prepare('PRAGMA foreign_key_check').all();
    assert.deepEqual(results, []);
  });

  test('R2: deleting a conversation detaches (never deletes) its task runs', async () => {
    await repo.createConversation('u1', { id: 'c1' });
    await repo.createTaskRun('u1', { id: 'r1', conversationId: 'c1', objective: 'o' });
    await repo.createTaskStep('u1', { id: 's1', runId: 'r1', description: 'd', type: 'reasoning' });

    assert.equal(await repo.deleteConversation('u1', 'c1'), true);
    const run = await repo.getTaskRun('u1', 'r1');
    assert.ok(run, 'run must survive conversation deletion');
    assert.equal(run.userId, 'u1');
    assert.equal(run.conversationId, null);
    assert.equal((await repo.listTaskSteps('u1', 'r1')).length, 1, 'steps must survive');
    assert.equal(await count('task_runs'), 1);
  });

  test('R2: detach trigger is scoped to the deleted user and conversation', async () => {
    await repo.createConversation('u1', { id: 'c1' });
    await repo.createConversation('u1', { id: 'c2' });
    await repo.createConversation('u2', { id: 'c1' });
    await repo.createTaskRun('u1', { id: 'r_keep', conversationId: 'c2', objective: 'o' });
    await repo.createTaskRun('u2', { id: 'r_other', conversationId: 'c1', objective: 'o' });

    assert.equal(await repo.deleteConversation('u1', 'c1'), true);
    assert.equal((await repo.getTaskRun('u1', 'r_keep')).conversationId, 'c2');
    assert.equal((await repo.getTaskRun('u2', 'r_other')).conversationId, 'c1');
  });

  // ---- Messages: create / chronology / limit ----

  test('R2: appendMessage stores the row and bumps the conversation updated_at', async () => {
    await repo.createConversation('u1', { id: 'c1', createdAt: '2026-12-14T09:00:00.000Z' });
    const msg = await repo.appendMessage('u1', {
      id: 'm1', conversationId: 'c1', role: 'user', content: 'hello',
      provider: 'groq', model: 'm', requestId: 'req1', createdAt: '2026-12-14T09:30:00.000Z',
    });
    assert.deepEqual(msg, {
      userId: 'u1', id: 'm1', conversationId: 'c1', role: 'user', content: 'hello',
      provider: 'groq', model: 'm', requestId: 'req1', createdAt: '2026-12-14T09:30:00.000Z',
    });
    assert.equal((await repo.getConversation('u1', 'c1')).updatedAt, '2026-12-14T09:30:00.000Z');
    assert.equal(await count('messages'), 1);
  });

  test('R2: listMessages returns newest rows in chronological order', async () => {
    await repo.createConversation('u1', { id: 'c1' });
    for (let i = 1; i <= 5; i += 1) {
      const hh = String(9 + i).padStart(2, '0');
      await repo.appendMessage('u1', {
        id: `m${i}`, conversationId: 'c1', role: 'user', content: `msg ${i}`,
        createdAt: `2026-12-14T${hh}:00:00.000Z`,
      });
    }
    const all = await repo.listMessages('u1', 'c1');
    assert.deepEqual(all.map((m) => m.id), ['m1', 'm2', 'm3', 'm4', 'm5']);
  });

  test('R2: listMessages default limit is the newest 20 messages (oldest dropped)', async () => {
    await repo.createConversation('u1', { id: 'c1' });
    for (let i = 1; i <= 25; i += 1) {
      await repo.appendMessage('u1', {
        id: `m${i}`, conversationId: 'c1', role: 'user', content: `msg ${i}`,
        createdAt: `2026-12-14T${String(9 + Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00.000Z`,
      });
    }
    const recent = await repo.listMessages('u1', 'c1');
    assert.equal(recent.length, 20);
    assert.deepEqual(recent.map((m) => m.id), Array.from({ length: 20 }, (_, i) => `m${i + 6}`));
  });

  test('R2: listMessages honours a custom limit and clamps invalid values', async () => {
    await repo.createConversation('u1', { id: 'c1' });
    for (let i = 1; i <= 5; i += 1) {
      await repo.appendMessage('u1', {
        id: `m${i}`, conversationId: 'c1', role: 'user', content: 'x',
        createdAt: `2026-12-14T${String(8 + i).padStart(2, '0')}:00:00.000Z`,
      });
    }
    assert.deepEqual((await repo.listMessages('u1', 'c1', { limit: 2 })).map((m) => m.id), ['m4', 'm5']);
    assert.equal((await repo.listMessages('u1', 'c1', { limit: 0 })).length, 5);
    assert.equal((await repo.listMessages('u1', 'c1', { limit: 1000 })).length, 5);
  });

  test('R2: listMessages is user scoped and needs no existing conversation row', async () => {
    await repo.createConversation('u1', { id: 'c1' });
    await repo.createConversation('u2', { id: 'c1' });
    await repo.appendMessage('u1', { id: 'm1', conversationId: 'c1', role: 'user', content: 'hi' });
    assert.deepEqual(await repo.listMessages('u2', 'c1'), []);
    assert.deepEqual(await repo.listMessages('u3', 'none'), []);
  });

  // ---- Validation ----

  test('R2: conversation input is validated (blank/oversized title, bad id)', async () => {
    await assert.rejects(() => repo.createConversation('u1', { title: '   ' }), (e) => e.code === 'invalid_input');
    await assert.rejects(() => repo.createConversation('u1', { title: 'x'.repeat(201) }), (e) => e.code === 'invalid_input');
    await assert.rejects(() => repo.createConversation('u1', { id: 'bad id!' }), (e) => e.code === 'invalid_input');
    await assert.rejects(() => repo.createConversation(''), (e) => e.code === 'invalid_input');
    assert.equal(await count('conversations'), 0);
  });

  test('R2: message input is validated (role, content, conversationId)', async () => {
    await repo.createConversation('u1', { id: 'c1' });
    await assert.rejects(
      () => repo.appendMessage('u1', { conversationId: 'c1', role: 'tool', content: 'x' }),
      /Invalid message role/,
    );
    await assert.rejects(
      () => repo.appendMessage('u1', { conversationId: 'c1', role: 'user', content: '' }),
      (e) => e.code === 'invalid_input',
    );
    await assert.rejects(
      () => repo.appendMessage('u1', { conversationId: 'c1', role: 'user', content: 'x'.repeat(8001) }),
      (e) => e.code === 'invalid_input',
    );
    await assert.rejects(
      () => repo.appendMessage('u1', { role: 'user', content: 'x' }),
      (e) => e.code === 'invalid_input',
    );
    await assert.rejects(
      () => repo.appendMessage('u1', { conversationId: 'bad id!', role: 'user', content: 'x' }),
      (e) => e.code === 'invalid_input',
    );
    assert.equal(await count('messages'), 0);
  });

  test('R2: appendMessage to a missing or foreign conversation is not_found', async () => {
    await repo.createConversation('u2', { id: 'c1' });
    await assert.rejects(
      () => repo.appendMessage('u1', { conversationId: 'c1', role: 'user', content: 'x' }),
      (e) => e.code === 'not_found',
    );
    await assert.rejects(
      () => repo.appendMessage('u1', { conversationId: 'nope', role: 'user', content: 'x' }),
      (e) => e.code === 'not_found',
    );
    assert.equal(await count('messages'), 0);
  });

  // ---- User isolation ----

  test('R2: conversations and messages stay isolated per user', async () => {
    await repo.createConversation('u1', { id: 'c1' });
    await repo.createConversation('u2', { id: 'c2' });
    await repo.appendMessage('u1', { id: 'm1', conversationId: 'c1', role: 'user', content: 'u1' });
    await repo.appendMessage('u2', { id: 'm2', conversationId: 'c2', role: 'user', content: 'u2' });

    assert.equal((await repo.listConversations('u1')).length, 1);
    assert.equal((await repo.listConversations('u2')).length, 1);
    assert.equal(await repo.getConversation('u1', 'c2'), null);
    assert.deepEqual(await repo.listMessages('u1', 'c2'), []);
    assert.deepEqual((await repo.listMessages('u2', 'c2')).map((m) => m.content), ['u2']);
    assert.equal(await repo.deleteConversation('u1', 'c2'), false);
  });

  // ---- Task runs: create / read / list ----

  test('R2: createTaskRun starts pending with a zero counter and ignores caller lifecycle fields', async () => {
    const run = await repo.createTaskRun('u1', {
      id: 'r1', objective: 'do it', maxSteps: 5,
      status: 'completed', stepCount: 9, startedAt: 'x', completedAt: 'y',
    });
    assert.equal(run.status, 'pending');
    assert.equal(run.stepCount, 0);
    assert.equal(run.maxSteps, 5);
    assert.equal(run.startedAt, null);
    assert.equal(run.completedAt, null);
    assert.equal(run.error, null);
    assert.equal(run.createdAt, NOW);
    const row = await env.db.prepare("SELECT status, step_count FROM task_runs WHERE user_id='u1' AND id='r1'").first();
    assert.deepEqual({ ...row }, { status: 'pending', step_count: 0 });
  });

  test('R2: createTaskRun validates its input and rejects an unknown conversation', async () => {
    await assert.rejects(() => repo.createTaskRun('u1', { id: 'r1' }), (e) => e.code === 'invalid_input');
    await assert.rejects(() => repo.createTaskRun('u1', { id: 'r1', objective: 'x'.repeat(501) }), (e) => e.code === 'invalid_input');
    await assert.rejects(() => repo.createTaskRun('u1', { id: 'bad id!', objective: 'o' }), (e) => e.code === 'invalid_input');
    await assert.rejects(() => repo.createTaskRun('u1', { id: 'r1', objective: 'o', maxSteps: 21 }), (e) => e.code === 'invalid_input');
    await assert.rejects(() => repo.createTaskRun('u1', { id: 'r2', objective: 'o', conversationId: 'nope' }), (e) => {
      assert.equal(e.code, 'integrity_error');
      assert.doesNotMatch(e.message, /FOREIGN KEY|constraint|sqlite/i);
      return true;
    });
    assert.equal(await count('task_runs'), 0);
  });

  test('R2: listTaskRuns filters by status, orders newest first and is user scoped', async () => {
    await repo.createTaskRun('u1', { id: 'a', objective: 'o', createdAt: '2026-12-01T00:00:00.000Z' });
    await repo.createTaskRun('u1', { id: 'b', objective: 'o', createdAt: '2026-12-02T00:00:00.000Z' });
    await repo.createTaskRun('u1', { id: 'c', objective: 'o', createdAt: '2026-12-03T00:00:00.000Z' });
    await repo.transitionTaskRunStatus('u1', 'b', 'running');
    await repo.createTaskRun('u2', { id: 'other', objective: 'o' });

    assert.deepEqual((await repo.listTaskRuns('u1')).map((r) => r.id), ['b', 'c', 'a']);
    assert.deepEqual((await repo.listTaskRuns('u1', { status: 'running' })).map((r) => r.id), ['b']);
    assert.deepEqual(await repo.listTaskRuns('u1', { status: 'failed' }), []);
    assert.deepEqual(await repo.listTaskRuns('u3'), []);
    assert.equal((await repo.listTaskRuns('u1', { limit: 2 })).length, 2);
    assert.equal(await repo.getTaskRun('u2', 'a'), null);
  });

  // ---- Task runs: transitions ----

  test('R2: run transitions move through the state machine and stamp times', async () => {
    await repo.createTaskRun('u1', { id: 'r1', objective: 'o' });
    const running = await repo.transitionTaskRunStatus('u1', 'r1', 'running');
    assert.equal(running.status, 'running');
    assert.equal(running.startedAt, NOW);
    assert.equal(running.completedAt, null);

    const done = await repo.transitionTaskRunStatus('u1', 'r1', 'completed');
    assert.equal(done.status, 'completed');
    assert.equal(done.completedAt, NOW);
    assert.equal((await repo.getTaskRun('u1', 'r1')).status, 'completed');
  });

  test('R2: invalid or skipped run transitions are rejected and change nothing', async () => {
    await repo.createTaskRun('u1', { id: 'r1', objective: 'o' });
    await assert.rejects(() => repo.transitionTaskRunStatus('u1', 'r1', 'completed'), (e) => e.code === 'invalid_input');
    await repo.transitionTaskRunStatus('u1', 'r1', 'running');
    await repo.transitionTaskRunStatus('u1', 'r1', 'completed');
    await assert.rejects(() => repo.transitionTaskRunStatus('u1', 'r1', 'running'), (e) => e.code === 'invalid_input');
    assert.equal((await repo.getTaskRun('u1', 'r1')).status, 'completed');
  });

  test('R2: transitioning a missing or foreign run returns null', async () => {
    await repo.createTaskRun('u1', { id: 'r1', objective: 'o' });
    assert.equal(await repo.transitionTaskRunStatus('u2', 'r1', 'running'), null);
    assert.equal(await repo.transitionTaskRunStatus('u1', 'missing', 'running'), null);
    assert.equal((await repo.getTaskRun('u1', 'r1')).status, 'pending');
  });

  // ---- Task steps: counter and max_steps triggers ----

  test('R2: step insert moves the run counter atomically', async () => {
    await repo.createTaskRun('u1', { id: 'r1', objective: 'o', maxSteps: 3 });
    await repo.createTaskStep('u1', { id: 's1', runId: 'r1', description: 'd', type: 'reasoning' });
    await repo.createTaskStep('u1', { id: 's2', runId: 'r1', stepOrder: 1, description: 'd', type: 'reasoning' });
    assert.equal((await repo.getTaskRun('u1', 'r1')).stepCount, 2);
    assert.equal(await count('task_steps'), 2);
  });

  test('R2: max_steps is enforced by the database and the counter never overshoots', async () => {
    await repo.createTaskRun('u1', { id: 'r1', objective: 'o', maxSteps: 2 });
    await repo.createTaskStep('u1', { id: 's1', runId: 'r1', description: 'd', type: 'reasoning' });
    await repo.createTaskStep('u1', { id: 's2', runId: 'r1', stepOrder: 1, description: 'd', type: 'reasoning' });
    await assert.rejects(
      () => repo.createTaskStep('u1', { id: 's3', runId: 'r1', stepOrder: 2, description: 'd', type: 'reasoning' }),
      (e) => e.code === 'limit_exceeded' && e.message === 'Run has reached its maximum number of steps.',
    );
    await assert.rejects(async () => env.db.prepare(
      `INSERT INTO task_steps (user_id, id, run_id, step_order, description, type, status, created_at, updated_at)
       VALUES ('u1', 'raw', 'r1', 9, 'd', 'reasoning', 'pending', ?, ?)`,
    ).bind(NOW, NOW).run(), /max_steps_exceeded/);
    await assert.rejects(
      () => env.db.prepare("UPDATE task_runs SET step_count = 99 WHERE user_id='u1' AND id='r1'").run(),
      /max_steps_exceeded/,
    );
    assert.equal((await repo.getTaskRun('u1', 'r1')).stepCount, 2);
    assert.equal(await count('task_steps'), 2);
  });

  test('R2: creating a step on a missing/foreign run is not_found; a raw FK insert fails cleanly', async () => {
    await repo.createTaskRun('u2', { id: 'r1', objective: 'o' });
    await assert.rejects(() => repo.createTaskStep('u1', { runId: 'r1', description: 'd', type: 'reasoning' }), (e) => e.code === 'not_found');
    await assert.rejects(() => repo.createTaskStep('u1', { runId: 'nope', description: 'd', type: 'reasoning' }), (e) => e.code === 'not_found');
    await assert.rejects(async () => env.db.prepare(
      `INSERT INTO task_steps (user_id, id, run_id, step_order, description, type, status, created_at, updated_at)
       VALUES ('u1', 'raw', 'nope', 0, 'd', 'reasoning', 'pending', ?, ?)`,
    ).bind(NOW, NOW).run(), /FOREIGN KEY/);
    assert.equal(await count('task_steps'), 0);
  });

  // ---- Task steps: transitions ----

  test('R2: step transitions count attempts and store results', async () => {
    await repo.createTaskRun('u1', { id: 'r1', objective: 'o' });
    await repo.createTaskStep('u1', { id: 's1', runId: 'r1', description: 'd', type: 'reasoning', maxAttempts: 2 });
    const running = await repo.transitionTaskStepStatus('u1', 's1', 'running');
    assert.equal(running.attemptCount, 1);
    assert.equal(running.startedAt, NOW);
    const done = await repo.transitionTaskStepStatus('u1', 's1', 'completed', { result: { ok: true } });
    assert.equal(done.status, 'completed');
    assert.deepEqual(done.result, { ok: true });
    assert.equal(done.completedAt, NOW);
    assert.deepEqual((await repo.getTaskStep('u1', 's1')).result, { ok: true });
  });

  test('R2: step attempt budget is enforced across retries', async () => {
    await repo.createTaskRun('u1', { id: 'r1', objective: 'o' });
    await repo.createTaskStep('u1', { id: 's1', runId: 'r1', description: 'd', type: 'reasoning', maxAttempts: 1 });
    await repo.transitionTaskStepStatus('u1', 's1', 'running');
    await repo.transitionTaskStepStatus('u1', 's1', 'failed');
    await assert.rejects(
      () => repo.transitionTaskStepStatus('u1', 's1', 'running'),
      (e) => e.code === 'invalid_input' || e.code === 'limit_exceeded',
    );
    assert.equal((await repo.getTaskStep('u1', 's1')).status, 'failed');
  });

  test('R2: invalid step transitions and unknown patch fields are rejected', async () => {
    await repo.createTaskRun('u1', { id: 'r1', objective: 'o' });
    await repo.createTaskStep('u1', { id: 's1', runId: 'r1', description: 'd', type: 'reasoning' });
    await assert.rejects(() => repo.transitionTaskStepStatus('u1', 's1', 'completed'), (e) => e.code === 'invalid_input');
    for (const patch of [{ attemptCount: 2 }, { status: 'completed' }, { bogus: 1 }]) {
      await assert.rejects(() => repo.transitionTaskStepStatus('u1', 's1', 'running', patch), (e) => e.code === 'invalid_patch');
    }
    assert.equal((await repo.getTaskStep('u1', 's1')).status, 'pending');
    assert.equal(await repo.transitionTaskStepStatus('u1', 'missing', 'running'), null);
    assert.equal(await repo.transitionTaskStepStatus('u2', 's1', 'running'), null);
  });

  // ---- 0005 terminal-run guards ----

  test('R2: a terminal run rejects new steps and step transitions (repo and database)', async () => {
    await repo.createTaskRun('u1', { id: 'r1', objective: 'o' });
    await repo.createTaskStep('u1', { id: 's1', runId: 'r1', description: 'd', type: 'reasoning' });
    await repo.transitionTaskRunStatus('u1', 'r1', 'running');
    await repo.transitionTaskRunStatus('u1', 'r1', 'cancelled');

    await assert.rejects(
      () => repo.createTaskStep('u1', { id: 's2', runId: 'r1', stepOrder: 1, description: 'd', type: 'reasoning' }),
      (e) => e.code === 'run_terminal',
    );
    await assert.rejects(async () => env.db.prepare(
      `INSERT INTO task_steps (user_id, id, run_id, step_order, description, type, status, created_at, updated_at)
       VALUES ('u1', 'raw', 'r1', 2, 'd', 'reasoning', 'pending', ?, ?)`,
    ).bind(NOW, NOW).run(), /run_terminal/);

    await assert.rejects(
      () => repo.transitionTaskStepStatus('u1', 's1', 'running'),
      (e) => e.code === 'run_terminal',
    );
    await assert.rejects(
      () => env.db.prepare("UPDATE task_steps SET status='running' WHERE user_id='u1' AND id='s1'").run(),
      /run_terminal/,
    );
    assert.equal((await repo.getTaskStep('u1', 's1')).status, 'pending');
  });

  test('R2: only the system may cancel a step inside a terminal run, not the repository', async () => {
    await repo.createTaskRun('u1', { id: 'r1', objective: 'o' });
    await repo.createTaskStep('u1', { id: 's1', runId: 'r1', description: 'd', type: 'reasoning' });
    await repo.transitionTaskRunStatus('u1', 'r1', 'running');
    await repo.transitionTaskStepStatus('u1', 's1', 'running');
    await repo.transitionTaskRunStatus('u1', 'r1', 'failed');

    // The public repository refuses every step transition once the run is terminal.
    await assert.rejects(
      () => repo.transitionTaskStepStatus('u1', 's1', 'cancelled'),
      (e) => e.code === 'run_terminal',
    );
    assert.equal((await repo.getTaskStep('u1', 's1')).status, 'running');

    // 0005 still permits the system cancel path at the database level.
    await env.db.prepare("UPDATE task_steps SET status='cancelled' WHERE user_id='u1' AND id='s1'").run();
    assert.equal((await repo.getTaskStep('u1', 's1')).status, 'cancelled');
  });

  test('R2: a terminal run cancels its waiting_approval steps only', async () => {
    await repo.createTaskRun('u1', { id: 'r1', objective: 'o' });
    await repo.createTaskStep('u1', { id: 'waiting', runId: 'r1', stepOrder: 0, description: 'd', type: 'tool_request' });
    await repo.createTaskStep('u1', { id: 'pending', runId: 'r1', stepOrder: 1, description: 'd', type: 'reasoning' });
    await repo.transitionTaskStepStatus('u1', 'waiting', 'waiting_approval');
    await repo.createTaskRun('u1', { id: 'r2', objective: 'o' });
    await repo.createTaskStep('u1', { id: 'other', runId: 'r2', description: 'd', type: 'tool_request' });
    await repo.transitionTaskStepStatus('u1', 'other', 'waiting_approval');

    await repo.transitionTaskRunStatus('u1', 'r1', 'running');
    await repo.transitionTaskRunStatus('u1', 'r1', 'completed');
    assert.equal((await repo.getTaskStep('u1', 'waiting')).status, 'cancelled');
    assert.equal((await repo.getTaskStep('u1', 'pending')).status, 'pending');
    assert.equal((await repo.getTaskStep('u1', 'other')).status, 'waiting_approval');
  });

  // ---- Approvals: lifecycle ----

  test('R2: approval is created pending for a waiting step and ignores caller decision metadata', async () => {
    await repo.createTaskRun('u1', { id: 'r1', objective: 'o' });
    await repo.createTaskStep('u1', { id: 's1', runId: 'r1', description: 'd', type: 'tool_request' });
    await repo.transitionTaskStepStatus('u1', 's1', 'waiting_approval');
    const a = await repo.createApprovalRequest('u1', {
      id: 'a1', runId: 'r1', stepId: 's1', actionType: 'send_email', riskLevel: 'sensitive_external',
      summary: 'Send the draft', status: 'approved', decidedBy: 'attacker', decidedAt: '2000-01-01T00:00:00.000Z',
    });
    assert.equal(a.status, 'pending');
    assert.equal(a.decidedBy, null);
    assert.equal(a.decidedAt, null);
    const row = await env.db.prepare("SELECT status, decided_by FROM approval_requests WHERE user_id='u1' AND id='a1'").first();
    assert.deepEqual({ ...row }, { status: 'pending', decided_by: null });
  });

  test('R2: approval can only be requested for a waiting step in an active run', async () => {
    const input = { id: 'a1', runId: 'r1', stepId: 's1', actionType: 'x', riskLevel: 'internal_write', summary: 's' };
    await repo.createTaskRun('u1', { id: 'r1', objective: 'o' });
    await repo.createTaskStep('u1', { id: 's1', runId: 'r1', description: 'd', type: 'tool_request' });
    await assert.rejects(() => repo.createApprovalRequest('u1', input), (e) => e.code === 'step_not_waiting_approval');
    await repo.transitionTaskStepStatus('u1', 's1', 'waiting_approval');
    await repo.createApprovalRequest('u1', input);
    await repo.transitionTaskRunStatus('u1', 'r1', 'running');
    await repo.transitionTaskRunStatus('u1', 'r1', 'cancelled');
    await assert.rejects(
      () => repo.createApprovalRequest('u1', { ...input, id: 'a2' }),
      (e) => e.code === 'run_terminal',
    );
    assert.equal(await count('approval_requests'), 1);
  });

  test('R2: decideApprovalRequest records the authenticated user and refuses a second decision', async () => {
    await repo.createTaskRun('u1', { id: 'r1', objective: 'o' });
    await repo.createTaskStep('u1', { id: 's1', runId: 'r1', description: 'd', type: 'tool_request' });
    await repo.transitionTaskStepStatus('u1', 's1', 'waiting_approval');
    await repo.createApprovalRequest('u1', { id: 'a1', runId: 'r1', stepId: 's1', actionType: 'x', riskLevel: 'safe_read', summary: 's' });

    const d = await repo.decideApprovalRequest('u1', 'a1', 'approved');
    assert.equal(d.status, 'approved');
    assert.equal(d.decidedBy, 'u1');
    assert.equal(d.decidedAt, NOW);
    const row = await env.db.prepare("SELECT status, decided_by FROM approval_requests WHERE user_id='u1' AND id='a1'").first();
    assert.deepEqual({ ...row }, { status: 'approved', decided_by: 'u1' });

    await assert.rejects(() => repo.decideApprovalRequest('u1', 'a1', 'denied'), /already finalized/);
    await assert.rejects(() => repo.decideApprovalRequest('u1', 'a1', 'expired'), (e) => e.code === 'invalid_decision');
    assert.equal(await repo.decideApprovalRequest('u2', 'a1', 'approved'), null);
  });

  test('R2: an expired approval is refused and persisted as expired with no decider', async () => {
    const clock = { t: NOW };
    const timed = createTaskRepository(env.db, { now: () => clock.t, newId: nextId });
    await timed.createTaskRun('u1', { id: 'r1', objective: 'o' });
    await timed.createTaskStep('u1', { id: 's1', runId: 'r1', description: 'd', type: 'tool_request' });
    await timed.transitionTaskStepStatus('u1', 's1', 'waiting_approval');
    await timed.createApprovalRequest('u1', {
      id: 'a1', runId: 'r1', stepId: 's1', actionType: 'x', riskLevel: 'safe_read', summary: 's',
      expiresAt: '2026-12-14T10:05:00.000Z',
    });
    clock.t = '2026-12-14T10:05:00.000Z';
    await assert.rejects(() => timed.decideApprovalRequest('u1', 'a1', 'approved'), (e) => e.code === 'approval_expired');
    const row = await env.db.prepare("SELECT status, decided_by FROM approval_requests WHERE user_id='u1' AND id='a1'").first();
    assert.deepEqual({ ...row }, { status: 'expired', decided_by: null });
  });

  test('R2: a non-future or invalid expiresAt is rejected at creation', async () => {
    await repo.createTaskRun('u1', { id: 'r1', objective: 'o' });
    await repo.createTaskStep('u1', { id: 's1', runId: 'r1', description: 'd', type: 'tool_request' });
    await repo.transitionTaskStepStatus('u1', 's1', 'waiting_approval');
    const base = { id: 'a1', runId: 'r1', stepId: 's1', actionType: 'x', riskLevel: 'safe_read', summary: 's' };
    for (const bad of ['not a date', '2026-12-14T09:00:00.000Z', NOW]) {
      await assert.rejects(() => repo.createApprovalRequest('u1', { ...base, expiresAt: bad }), (e) => e.code === 'invalid_patch');
    }
    assert.equal(await count('approval_requests'), 0);
  });

  test('R2: expireDueApprovals expires only due pending rows and is user/run scoped', async () => {
    const clock = { t: NOW };
    const timed = createTaskRepository(env.db, { now: () => clock.t, newId: nextId });
    await timed.createTaskRun('u1', { id: 'r1', objective: 'o' });
    await timed.createTaskStep('u1', { id: 's1', runId: 'r1', description: 'd', type: 'tool_request' });
    await timed.transitionTaskStepStatus('u1', 's1', 'waiting_approval');
    const base = { runId: 'r1', stepId: 's1', actionType: 'x', riskLevel: 'safe_read', summary: 's' };
    await timed.createApprovalRequest('u1', { ...base, id: 'due', expiresAt: '2026-12-14T10:01:00.000Z' });
    await timed.createApprovalRequest('u1', { ...base, id: 'later', expiresAt: '2026-12-14T11:00:00.000Z' });
    await timed.createApprovalRequest('u1', { ...base, id: 'never' });

    clock.t = '2026-12-14T10:30:00.000Z';
    assert.equal(await timed.expireDueApprovals('u2'), 0);
    assert.equal(await timed.expireDueApprovals('u1', { runId: 'other' }), 0);
    assert.equal(await timed.expireDueApprovals('u1', { runId: 'r1' }), 1);
    assert.equal((await timed.getApprovalRequest('u1', 'due')).status, 'expired');
    assert.equal((await timed.getApprovalRequest('u1', 'later')).status, 'pending');
    assert.equal((await timed.getApprovalRequest('u1', 'never')).status, 'pending');
    assert.equal(await timed.expireDueApprovals('u1'), 0, 'already expanded rows are not counted twice');
  });

  test('R2: a terminal run cancels its pending approvals and they can no longer be decided', async () => {
    await repo.createTaskRun('u1', { id: 'r1', objective: 'o' });
    await repo.createTaskStep('u1', { id: 's1', runId: 'r1', description: 'd', type: 'tool_request' });
    await repo.transitionTaskStepStatus('u1', 's1', 'waiting_approval');
    await repo.createApprovalRequest('u1', { id: 'p1', runId: 'r1', stepId: 's1', actionType: 'x', riskLevel: 'safe_read', summary: 's' });
    await repo.transitionTaskRunStatus('u1', 'r1', 'running');
    assert.equal((await repo.getApprovalRequest('u1', 'p1')).status, 'pending');
    await repo.transitionTaskRunStatus('u1', 'r1', 'completed');
    const p1 = await repo.getApprovalRequest('u1', 'p1');
    assert.equal(p1.status, 'cancelled');
    assert.equal(p1.decidedBy, null);
    assert.ok(p1.decidedAt);
    await assert.rejects(() => repo.decideApprovalRequest('u1', 'p1', 'approved'), /already finalized/);
    assert.equal(await count('approval_requests'), 1);
  });

  test('R2: listApprovalRequests filters by status and run, newest first, per user', async () => {
    await repo.createTaskRun('u1', { id: 'r1', objective: 'o' });
    await repo.createTaskStep('u1', { id: 's1', runId: 'r1', description: 'd', type: 'tool_request' });
    await repo.transitionTaskStepStatus('u1', 's1', 'waiting_approval');
    const base = { runId: 'r1', stepId: 's1', actionType: 'x', riskLevel: 'safe_read', summary: 's' };
    await repo.createApprovalRequest('u1', { ...base, id: 'a1', requestedAt: '2026-12-14T09:00:00.000Z' });
    await repo.createApprovalRequest('u1', { ...base, id: 'a2', requestedAt: '2026-12-14T10:00:00.000Z' });
    await repo.decideApprovalRequest('u1', 'a1', 'approved');

    assert.deepEqual((await repo.listApprovalRequests('u1')).map((a) => a.id), ['a2', 'a1']);
    assert.deepEqual((await repo.listApprovalRequests('u1', { status: 'pending' })).map((a) => a.id), ['a2']);
    assert.deepEqual((await repo.listApprovalRequests('u1', { runId: 'r1' })).map((a) => a.id), ['a2', 'a1']);
    assert.deepEqual(await repo.listApprovalRequests('u2'), []);
  });

  // ---- Foreign-key integrity and normalized errors ----

  test('R2: the database rejects an approval whose step belongs to another run or user', async () => {
    await repo.createTaskRun('u1', { id: 'rA', objective: 'o' });
    await repo.createTaskStep('u1', { id: 'sA', runId: 'rA', description: 'd', type: 'tool_request' });
    await repo.transitionTaskStepStatus('u1', 'sA', 'waiting_approval');
    await repo.createTaskRun('u1', { id: 'rB', objective: 'o' });
    await assert.rejects(
      () => repo.createApprovalRequest('u1', { id: 'x', runId: 'rB', stepId: 'sA', actionType: 'x', riskLevel: 'safe_read', summary: 's' }),
      (e) => e.code === 'not_found',
    );
    await assert.rejects(async () => env.db.prepare(
      `INSERT INTO approval_requests (user_id, id, run_id, step_id, action_type, risk_level, summary, status, requested_at)
       VALUES ('u1', 'rawB', 'rB', 'sA', 'x', 'safe_read', 's', 'pending', ?)`,
    ).bind(NOW).run(), /FOREIGN KEY/);
    await assert.rejects(async () => env.db.prepare(
      `INSERT INTO approval_requests (user_id, id, run_id, step_id, action_type, risk_level, summary, status, requested_at)
       VALUES ('u2', 'rawU', 'rA', 'sA', 'x', 'safe_read', 's', 'pending', ?)`,
    ).bind(NOW).run(), /FOREIGN KEY/);
    assert.equal(await count('approval_requests'), 0);
  });

  test('R2: database errors are normalized to stable codes without SQL text or a cause', async () => {
    const noSql = (e) => !/UNIQUE|FOREIGN KEY|constraint|SQLITE|sqlite|task_runs\.|task_steps\./i.test(e.message);
    await repo.createConversation('u1', { id: 'c1' });
    await assert.rejects(() => repo.createConversation('u1', { id: 'c1' }), (e) => e.code === 'conflict' && noSql(e) && e.cause === undefined);
    await assert.rejects(
      () => repo.createTaskRun('u1', { id: 'r1', objective: 'o', conversationId: 'nope' }),
      (e) => e.code === 'integrity_error' && noSql(e) && e.cause === undefined,
    );
    await repo.createTaskRun('u1', { id: 'r2', objective: 'o' });
    await assert.rejects(() => repo.createTaskRun('u1', { id: 'r2', objective: 'o' }), (e) => e.code === 'conflict' && noSql(e));
  });

  test('R2: runs, steps and approvals stay isolated per user', async () => {
    await repo.createTaskRun('u1', { id: 'r1', objective: 'o' });
    await repo.createTaskStep('u1', { id: 's1', runId: 'r1', description: 'd', type: 'tool_request' });
    await repo.transitionTaskStepStatus('u1', 's1', 'waiting_approval');
    await repo.createApprovalRequest('u1', { id: 'a1', runId: 'r1', stepId: 's1', actionType: 'x', riskLevel: 'safe_read', summary: 's' });

    assert.equal(await repo.getTaskRun('u2', 'r1'), null);
    assert.deepEqual(await repo.listTaskRuns('u2'), []);
    assert.equal(await repo.getTaskStep('u2', 's1'), null);
    assert.deepEqual(await repo.listTaskSteps('u2', 'r1'), []);
    assert.equal(await repo.getApprovalRequest('u2', 'a1'), null);
    assert.deepEqual(await repo.listApprovalRequests('u2'), []);
    await assert.rejects(() => repo.createTaskStep('u2', { runId: 'r1', description: 'd', type: 'reasoning' }), (e) => e.code === 'not_found');
  });

  // ---- Concurrency and idempotency on real local D1 ----

  const noSqlText = (e) => !/UNIQUE|FOREIGN KEY|constraint|SQLITE|sqlite|task_runs\.|task_steps\./i.test(e.message);

  async function waiting(r, user = 'u1', runId = 'r1', stepId = 's1', runOpts = {}) {
    await r.createTaskRun(user, { id: runId, objective: 'o', ...runOpts });
    await r.createTaskStep(user, { id: stepId, runId, description: 'd', type: 'tool_request' });
    await r.transitionTaskStepStatus(user, stepId, 'waiting_approval');
  }
  const approvalInput = (o = {}) => ({ id: 'a1', runId: 'r1', stepId: 's1', actionType: 'x', riskLevel: 'safe_read', summary: 's', ...o });

  test('R2: same idempotency key with the same request yields one run for concurrent callers', async () => {
    const res = await Promise.allSettled([
      repo.createTaskRun('u1', { id: 'a', objective: 'plan', idempotencyKey: 'k' }),
      repo.createTaskRun('u1', { id: 'b', objective: 'plan', idempotencyKey: 'k' }),
      repo.createTaskRun('u1', { id: 'c', objective: 'plan', idempotencyKey: 'k' }),
    ]);
    assert.ok(res.every((r) => r.status === 'fulfilled'), JSON.stringify(res.map((r) => r.reason?.message)));
    assert.equal(new Set(res.map((r) => r.value.id)).size, 1);
    assert.equal(await count('task_runs'), 1);
    const row = await env.db.prepare("SELECT length(request_fingerprint) AS l FROM task_runs WHERE user_id='u1'").first();
    assert.equal(Number(row.l), 64);
  });

  test('R2: same idempotency key with a different request is an idempotency_conflict', async () => {
    await repo.createConversation('u1', { id: 'c1' });
    const first = await repo.createTaskRun('u1', { id: 'a', objective: 'send email', idempotencyKey: 'k' });
    for (const diff of [{ objective: 'delete all' }, { maxSteps: 3 }, { conversationId: 'c1' }]) {
      await assert.rejects(
        () => repo.createTaskRun('u1', { id: 'x', objective: 'send email', idempotencyKey: 'k', ...diff }),
        (e) => e.code === 'idempotency_conflict' && noSqlText(e),
      );
    }
    assert.equal(await count('task_runs'), 1);
    assert.equal((await repo.findTaskRunByIdempotencyKey('u1', 'k')).id, first.id);
    assert.equal(await repo.findTaskRunByIdempotencyKey('u2', 'k'), null);
  });

  test('R2: concurrent same key with different requests lets exactly one win', async () => {
    const res = await Promise.allSettled([
      repo.createTaskRun('u1', { id: 'a', objective: 'one', idempotencyKey: 'k' }),
      repo.createTaskRun('u1', { id: 'b', objective: 'two', idempotencyKey: 'k' }),
      repo.createTaskRun('u1', { id: 'c', objective: 'three', idempotencyKey: 'k' }),
    ]);
    const ok = res.filter((r) => r.status === 'fulfilled');
    assert.equal(ok.length, 1);
    for (const bad of res.filter((r) => r.status === 'rejected')) {
      assert.equal(bad.reason.code, 'idempotency_conflict');
      assert.ok(noSqlText(bad.reason));
    }
    assert.equal(await count('task_runs'), 1);
    assert.equal((await repo.getTaskRun('u1', ok[0].value.id)).objective, ok[0].value.objective);
  });

  test('R2: concurrent step creation cannot overshoot max_steps', async () => {
    await repo.createTaskRun('u1', { id: 'r1', objective: 'o', maxSteps: 3 });
    const res = await Promise.allSettled([0, 1, 2, 3, 4, 5].map((i) =>
      repo.createTaskStep('u1', { id: `s${i}`, runId: 'r1', stepOrder: i, description: 'd', type: 'reasoning' })));
    assert.equal(res.filter((r) => r.status === 'fulfilled').length, 3);
    for (const bad of res.filter((r) => r.status === 'rejected')) assert.equal(bad.reason.code, 'limit_exceeded');
    const run = await repo.getTaskRun('u1', 'r1');
    assert.equal(run.stepCount, 3);
    assert.equal(await count('task_steps'), 3);
    assert.ok(run.stepCount <= run.maxSteps);
  });

  test('R2: an idempotent step retry still works after the budget is exhausted', async () => {
    await repo.createTaskRun('u1', { id: 'r1', objective: 'o', maxSteps: 1 });
    const first = await repo.createTaskStep('u1', { id: 's1', runId: 'r1', description: 'd', type: 'reasoning', idempotencyKey: 'sk' });
    const again = await repo.createTaskStep('u1', { id: 's2', runId: 'r1', description: 'd', type: 'reasoning', idempotencyKey: 'sk' });
    assert.equal(again.id, first.id);
    assert.equal(await count('task_steps'), 1);
    assert.equal((await repo.getTaskRun('u1', 'r1')).stepCount, 1);
  });

  test('R2: concurrent approve/deny lets exactly one decision win', async () => {
    await waiting(repo);
    await repo.createApprovalRequest('u1', approvalInput());
    const res = await Promise.allSettled([
      repo.decideApprovalRequest('u1', 'a1', 'approved'),
      repo.decideApprovalRequest('u1', 'a1', 'denied'),
    ]);
    const ok = res.filter((r) => r.status === 'fulfilled');
    assert.equal(ok.length, 1, 'exactly one decision may succeed');
    const bad = res.find((r) => r.status === 'rejected');
    assert.equal(bad.reason.code, 'state_conflict');
    const persisted = await repo.getApprovalRequest('u1', 'a1');
    assert.equal(persisted.status, ok[0].value.status);
    assert.equal(persisted.decidedBy, 'u1');
    assert.notEqual(persisted.status, 'pending');
  });

  test('R2: concurrent run cancel and step transition leave a consistent state', async () => {
    await repo.createTaskRun('u1', { id: 'r1', objective: 'o' });
    await repo.createTaskStep('u1', { id: 's1', runId: 'r1', description: 'd', type: 'reasoning' });
    await repo.transitionTaskRunStatus('u1', 'r1', 'running');

    const res = await Promise.allSettled([
      repo.transitionTaskRunStatus('u1', 'r1', 'cancelled'),
      repo.transitionTaskStepStatus('u1', 's1', 'running'),
    ]);
    for (const bad of res.filter((r) => r.status === 'rejected')) {
      assert.ok(['run_terminal', 'state_conflict'].includes(bad.reason.code), bad.reason.code);
      assert.ok(noSqlText(bad.reason));
    }
    assert.equal((await repo.getTaskRun('u1', 'r1')).status, 'cancelled');
    assert.ok(['running', 'cancelled', 'pending'].includes((await repo.getTaskStep('u1', 's1')).status));
    assert.equal(await count('approval_requests'), 0);
  });

  test('R2: concurrent expire and decide never leave the approval pending', async () => {
    const clock = { t: NOW };
    const timed = createTaskRepository(env.db, { now: () => clock.t, newId: nextId });
    await waiting(timed);
    await timed.createApprovalRequest('u1', approvalInput({ expiresAt: '2026-12-14T10:01:00.000Z' }));

    clock.t = '2026-12-14T10:02:00.000Z';
    const res = await Promise.allSettled([
      timed.decideApprovalRequest('u1', 'a1', 'approved'),
      timed.expireDueApprovals('u1'),
    ]);
    const decided = res[0].status === 'fulfilled';
    for (const bad of res.filter((r) => r.status === 'rejected')) {
      assert.ok(['approval_expired', 'state_conflict'].includes(bad.reason.code), bad.reason.code);
    }
    const persisted = await timed.getApprovalRequest('u1', 'a1');
    assert.notEqual(persisted.status, 'pending');
    assert.equal(persisted.status, decided ? 'approved' : 'expired');
    if (decided) assert.equal(persisted.decidedBy, 'u1');
    else assert.equal(persisted.decidedBy, null);
  });

  test('R2: concurrent decide and run-cancel never leave a decidable approval', async () => {
    await waiting(repo);
    await repo.createApprovalRequest('u1', approvalInput());
    const res = await Promise.allSettled([
      repo.decideApprovalRequest('u1', 'a1', 'approved'),
      repo.transitionTaskRunStatus('u1', 'r1', 'cancelled'),
    ]);
    for (const bad of res.filter((r) => r.status === 'rejected')) {
      assert.ok(['run_terminal', 'state_conflict'].includes(bad.reason.code), bad.reason.code);
    }
    assert.equal((await repo.getTaskRun('u1', 'r1')).status, 'cancelled');
    assert.notEqual((await repo.getApprovalRequest('u1', 'a1')).status, 'pending');
  });

  test('R2: two concurrent conversation deletes detach the run exactly once and stay consistent', async () => {
    await repo.createConversation('u1', { id: 'c1' });
    await repo.createTaskRun('u1', { id: 'r1', conversationId: 'c1', objective: 'o' });
    const res = await Promise.allSettled([
      repo.deleteConversation('u1', 'c1'),
      repo.deleteConversation('u1', 'c1'),
    ]);
    assert.ok(res.every((r) => r.status === 'fulfilled'));
    assert.equal(res.filter((r) => r.value === true).length, 1, 'only one delete may report a change');
    const run = await repo.getTaskRun('u1', 'r1');
    assert.equal(run.userId, 'u1');
    assert.equal(run.conversationId, null);
    const { results } = await env.db.prepare('PRAGMA foreign_key_check').all();
    assert.deepEqual(results, []);
  });
}
