// Context manager tests — P1.4.
// No network. Uses a mock Memory Core service.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { retrieveContext, emptyContext, isMemoryVisibleInContext } from '../../worker/src/ai/context-manager.js';

function makeMemoryService(items = []) {
  return {
    async list(actor, filter) {
      return { items, nextCursor: null };
    },
  };
}

const ACTOR_USER = { userId: 'user_1', kind: 'user' };
const ACTOR_AGENT = { userId: 'user_1', kind: 'agent', agent: 'agent_1', allowSensitive: false };
// ---- retrieveContext ----

test('retrieveContext returns empty context when no service', async () => {
  let err = null;
  try {
    await retrieveContext({});
  } catch (e) {
    err = e;
  }
  assert.ok(err);
  assert.match(err.message, /Memory service is not available/);
});

test('retrieveContext requires an actor', async () => {
  const svc = makeMemoryService();
  let err = null;
  try {
    await retrieveContext({ memoryService: svc });
  } catch (e) {
    err = e;
  }
  assert.ok(err);
  assert.match(err.message, /Actor is required/);
});

test('retrieveContext maps memory records to agent-safe views', async () => {
  const items = [
    {
      id: 'm1', type: 'note', key: 'k1', title: 'T', content: 'C',
      tags: [], sensitivity: 'normal', source: 'user_stated', confidence: 1,
      verification: 'confirmed', updatedAt: '2026-01-01T00:00:00Z', version: 1,
      status: 'active',
    },
  ];
  const svc = makeMemoryService(items);
  const result = await retrieveContext({ memoryService: svc, actor: ACTOR_AGENT, query: 'hello', nowIso: '2026-01-01T00:00:00Z' });
  assert.equal(result.source, 'memory_core');
  assert.equal(result.totalRetrieved, 1);
  assert.equal(result.memories[0].id, 'm1');
  assert.equal(result.memories[0].title, 'T');
  assert.equal(result.restrictedExcluded, false);
});

test('retrieveContext keeps memories in the real agent view shape (no status)', async () => {
  const items = [
    {
      id: 'm1', type: 'note', key: 'k1', title: 'T', content: 'C', data: {},
      tags: [], trust: 'confirmed', source: 'user_stated', confidence: 1,
      sensitivity: 'normal', observedAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z', version: 1,
    },
  ];
  const svc = makeMemoryService(items);
  const result = await retrieveContext({ memoryService: svc, actor: ACTOR_AGENT, query: 'hello', nowIso: '2026-01-01T00:00:00Z' });
  assert.equal(result.totalRetrieved, 1);
  assert.equal(result.memories[0].id, 'm1');
  assert.equal(result.memories[0].trust, 'confirmed');
});

test('retrieveContext does not pass the message as q and fetches a bounded active set', async () => {
  let receivedFilter = null;
  const svc = {
    async list(actor, filter) {
      receivedFilter = filter;
      return { items: [], nextCursor: null };
    },
  };
  await retrieveContext({ memoryService: svc, actor: ACTOR_AGENT, query: 'find me', nowIso: '2026-01-01T00:00:00Z' });
  assert.equal(receivedFilter.q, undefined);
  assert.equal(receivedFilter.status, 'active');
  assert.equal(receivedFilter.includeExpired, false);
  assert.ok(Number.isInteger(receivedFilter.limit));
  assert.ok(receivedFilter.limit > 0 && receivedFilter.limit <= 50);
});

test('retrieveContext ranks memories locally by word overlap', async () => {
  const items = [
    { id: 'm-unrelated', title: 'Taxes', content: 'Tax filing notes', tags: [], sensitivity: 'normal', trust: 'confirmed' },
    { id: 'm-partial', title: 'Coffee', content: 'Coffee is nice', tags: [], sensitivity: 'normal', trust: 'confirmed' },
    { id: 'm-best', title: 'Morning routine', content: 'Coffee every morning routine', tags: [], sensitivity: 'normal', trust: 'confirmed' },
  ];
  const svc = makeMemoryService(items);
  const result = await retrieveContext({ memoryService: svc, actor: ACTOR_AGENT, query: 'coffee routine', nowIso: '2026-01-01T00:00:00Z' });
  assert.deepEqual(result.memories.map((m) => m.id), ['m-best', 'm-partial', 'm-unrelated']);
});

test('retrieveContext normalizes Arabic before local ranking', async () => {
  const items = [
    { id: 'm-unrelated', title: 'Taxes', content: 'Tax filing notes', tags: [], sensitivity: 'normal', trust: 'confirmed' },
    { id: 'm-alef', title: 'أَحْمَد', content: '', tags: [], sensitivity: 'normal', trust: 'confirmed' },
    { id: 'm-hamza', title: 'إبراهيم', content: '', tags: [], sensitivity: 'normal', trust: 'confirmed' },
    { id: 'm-madda', title: 'آمنة', content: '', tags: [], sensitivity: 'normal', trust: 'confirmed' },
    { id: 'm-alef-maqsura', title: 'مصطفى', content: '', tags: [], sensitivity: 'normal', trust: 'confirmed' },
  ];
  const svc = makeMemoryService(items);
  const result = await retrieveContext({
    memoryService: svc,
    actor: ACTOR_AGENT,
    query: 'احمد ابراهيم امنه مصطفي',
    nowIso: '2026-01-01T00:00:00Z',
  });
  assert.deepEqual(result.memories.map((m) => m.id), ['m-alef', 'm-hamza', 'm-madda', 'm-alef-maqsura', 'm-unrelated']);
});

test('retrieveContext returns at most maxContextMemories after ranking', async () => {
  const items = Array.from({ length: 12 }, (_, i) => ({
    id: `m-${i}`,
    title: i === 11 ? 'Coffee' : `Memory ${i}`,
    content: '',
    tags: [],
    sensitivity: 'normal',
    trust: 'confirmed',
  }));
  const svc = makeMemoryService(items);
  const result = await retrieveContext({ memoryService: svc, actor: ACTOR_AGENT, query: 'coffee', nowIso: '2026-01-01T00:00:00Z' });
  assert.equal(result.memories.length, 10);
  assert.equal(result.memories[0].id, 'm-11');
});

test('retrieveContext rejects user actor', async () => {
  const svc = makeMemoryService();
  let err = null;
  try {
    await retrieveContext({ memoryService: svc, actor: ACTOR_USER, nowIso: '2026-01-01T00:00:00Z' });
  } catch (e) {
    err = e;
  }
  assert.ok(err);
  assert.match(err.message, /trusted agent actor/);
});

test('retrieveContext wraps MemoryError as CONTEXT_FAILURE', async () => {
  const svc = {
    async list() {
      const e = new Error('db down');
      e.name = 'MemoryError';
      e.code = 'unavailable';
      throw e;
    },
  };
  let err = null;
  try {
    await retrieveContext({ memoryService: svc, actor: ACTOR_AGENT, nowIso: '2026-01-01T00:00:00Z' });
  } catch (e) {
    err = e;
  }
  assert.ok(err);
  assert.equal(err.code, 'context_failure');
});

// ---- emptyContext ----

test('emptyContext returns a valid empty context', () => {
  const result = emptyContext();
  assert.deepEqual(result.memories, []);
  assert.equal(result.totalRetrieved, 0);
  assert.equal(result.truncated, false);
  assert.equal(result.restrictedExcluded, false);
  assert.equal(result.source, 'none');
});

// ---- isMemoryVisibleInContext ----

test('isMemoryVisibleInContext excludes restricted for agents', () => {
  assert.equal(isMemoryVisibleInContext({ sensitivity: 'restricted', status: 'active', trust: 'confirmed' }, 'agent'), false);
});

test('isMemoryVisibleInContext excludes sensitive for agents without allowSensitive', () => {
  assert.equal(isMemoryVisibleInContext({ sensitivity: 'sensitive', status: 'active', trust: 'confirmed' }, 'agent', false), false);
});

test('isMemoryVisibleInContext includes sensitive for agents with allowSensitive and confirmed', () => {
  assert.equal(isMemoryVisibleInContext({ sensitivity: 'sensitive', status: 'active', trust: 'confirmed' }, 'agent', true), true);
});

test('isMemoryVisibleInContext excludes unconfirmed sensitive for agents', () => {
  assert.equal(isMemoryVisibleInContext({ sensitivity: 'sensitive', status: 'active', trust: 'unverified' }, 'agent', true), false);
});

test('isMemoryVisibleInContext includes normal for users', () => {
  assert.equal(isMemoryVisibleInContext({ sensitivity: 'normal', status: 'active', trust: 'confirmed' }, 'user'), true);
});

test('isMemoryVisibleInContext includes normal agent-view memory without status', () => {
  assert.equal(isMemoryVisibleInContext({ sensitivity: 'normal', trust: 'confirmed' }, 'agent'), true);
});

// ---- Security tests ----

test('retrieveContext excludes restricted memory returned by malicious mock', async () => {
  const items = [
    {
      id: 'm1', type: 'note', key: 'k1', title: 'Restricted', content: 'Secret data',
      tags: [], sensitivity: 'restricted', source: 'user_stated', confidence: 1,
      verification: 'confirmed', updatedAt: '2026-01-01T00:00:00Z', version: 1,
      status: 'active',
    },
  ];
  const svc = makeMemoryService(items);
  const result = await retrieveContext({ memoryService: svc, actor: ACTOR_AGENT, nowIso: '2026-01-01T00:00:00Z' });
  assert.equal(result.memories.length, 0);
  assert.equal(result.restrictedExcluded, true);
});

test('retrieveContext excludes sensitive memory when allowSensitive is false', async () => {
  const items = [
    {
      id: 'm1', type: 'note', key: 'k1', title: 'Sensitive', content: 'Private data',
      tags: [], sensitivity: 'sensitive', source: 'user_stated', confidence: 1,
      verification: 'confirmed', updatedAt: '2026-01-01T00:00:00Z', version: 1,
      status: 'active',
    },
  ];
  const svc = makeMemoryService(items);
  const actorNoSensitive = { ...ACTOR_AGENT, allowSensitive: false };
  const result = await retrieveContext({ memoryService: svc, actor: actorNoSensitive, nowIso: '2026-01-01T00:00:00Z' });
  assert.equal(result.memories.length, 0);
});

test('retrieveContext excludes sensitive memory when unconfirmed even with allowSensitive', async () => {
  const items = [
    {
      id: 'm1', type: 'note', key: 'k1', title: 'Sensitive', content: 'Private data', data: {},
      tags: [], trust: 'unverified', source: 'ai_inferred', confidence: 0.5,
      sensitivity: 'sensitive', observedAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z', version: 1,
    },
  ];
  const svc = makeMemoryService(items);
  const actorSensitive = { ...ACTOR_AGENT, allowSensitive: true };
  const result = await retrieveContext({ memoryService: svc, actor: actorSensitive, nowIso: '2026-01-01T00:00:00Z' });
  assert.equal(result.memories.length, 0);
});

test('retrieveContext includes sensitive memory when allowSensitive is true and confirmed', async () => {
  const items = [
    {
      id: 'm1', type: 'note', key: 'k1', title: 'Sensitive', content: 'Private data', data: {},
      tags: [], trust: 'confirmed', source: 'user_stated', confidence: 1,
      sensitivity: 'sensitive', observedAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z', version: 1,
    },
  ];
  const svc = makeMemoryService(items);
  const actorSensitive = { ...ACTOR_AGENT, allowSensitive: true };
  const result = await retrieveContext({ memoryService: svc, actor: actorSensitive, nowIso: '2026-01-01T00:00:00Z' });
  assert.equal(result.memories.length, 1);
  assert.equal(result.memories[0].title, 'Sensitive');
});
