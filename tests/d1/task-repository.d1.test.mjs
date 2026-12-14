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
}
