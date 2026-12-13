import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateCreate, validateUpdate, validateListFilter, encodeCursor, decodeCursor, isoDateTime, memoryIdOf, validateImportDocument } from '../../worker/src/memory/schema.js';

const now = new Date('2026-12-01T10:00:00Z');
const base = { type: 'personal', title: 't', content: 'c' };

test('schema: accepts a minimal record and applies defaults', () => {
  const v = validateCreate(base, { now });
  assert.deepEqual([v.key, v.tags, v.data, v.sensitivity, v.confidence], [null, [], {}, null, null]);
});

test('schema: rejects impossible dates (no silent rollover)', () => {
  assert.throws(() => isoDateTime('2026-02-30T00:00:00Z', 'x'));
  assert.throws(() => isoDateTime('2026-13-01T00:00:00Z', 'x'));
  assert.equal(isoDateTime('2026-02-28T00:00:00Z', 'x'), '2026-02-28T00:00:00.000Z');
});

test('schema: control characters and oversize text are rejected', () => {
  assert.throws(() => validateCreate({ ...base, title: 'a\u0000b' }, { now }));
  assert.throws(() => validateCreate({ ...base, content: 'x'.repeat(2001) }, { now }));
  assert.doesNotThrow(() => validateCreate({ ...base, content: 'line1\nline2' }, { now }));
  assert.throws(() => validateCreate({ ...base, title: 'a\nb' }, { now }));
});

test('schema: per-type data is whitelisted', () => {
  assert.throws(() => validateCreate({ ...base, data: { category: 'x' } }, { now }));
  assert.throws(() => validateCreate({ ...base, data: { evil: 1 } }, { now }));
  assert.throws(() => validateCreate({ type: 'goal', title: 't', content: 'c', data: { targetDate: '2026-02-30' } }, { now }));
  assert.throws(() => validateCreate({ type: 'knowledge', title: 't', content: 'c', data: { sourceUrl: 'javascript:alert(1)' } }, { now }));
});

test('schema: update rules', () => {
  assert.throws(() => validateUpdate({}, { now, type: 'personal' }));
  assert.throws(() => validateUpdate({ status: 'active' }, { now, type: 'personal' }));
  assert.equal(validateUpdate({ expiresAt: null }, { now, type: 'personal' }).expiresAt, null);
});

test('schema: cursor round trip and tamper rejection', () => {
  const c = encodeCursor('2026-12-01T10:00:00.000Z', 'mem_' + 'a'.repeat(32));
  assert.equal(decodeCursor(c).updatedAt, '2026-12-01T10:00:00.000Z');
  assert.throws(() => decodeCursor('not base64!'));
  assert.throws(() => decodeCursor(btoa('{"u":1}')));
  assert.throws(() => validateListFilter({ limit: 0 }));
});

test('schema: ids and import documents are strict', () => {
  assert.throws(() => memoryIdOf('mem_ABC'));
  assert.throws(() => validateImportDocument({ format: 'vortex-memory-export', formatVersion: 1, memories: 'x' }));
  assert.throws(() => validateImportDocument({ format: 'vortex-memory-export', formatVersion: 1, memories: [], extra: 1 }));
  assert.deepEqual(validateImportDocument({ format: 'vortex-memory-export', formatVersion: 1, memories: [] }).memories, []);
});
