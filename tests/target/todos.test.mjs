// R8b Target todo write schema tests: strict field allowlist, input
// validation, pure list mutations preserving untouched data, undo plans and
// Firestore PATCH payload shape. No network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TargetError } from '../../worker/src/target/auth.js';
import {
  TARGET_TODO_FIELDS,
  TARGET_WRITE_FIELDS,
  validateTodoOperation,
  extractTodoMap,
  buildTodoWrite,
  buildTodoUndo,
  buildTodoPatch,
} from '../../worker/src/target/todos.js';

const errCode = (code) => (error) => error instanceof TargetError && error.code === code;

const ADD = { field: 'todosByDate', key: '2026-12-15', action: 'add', text: 'Read' };

test('R8b todos: write allowlist is only the two todo maps plus updatedAt', () => {
  assert.deepEqual([...TARGET_TODO_FIELDS], ['todosByDate', 'todosMonthly']);
  assert.deepEqual([...TARGET_WRITE_FIELDS], ['todosByDate', 'todosMonthly', 'updatedAt']);
  assert.equal(Object.isFrozen(TARGET_TODO_FIELDS), true);
  assert.equal(Object.isFrozen(TARGET_WRITE_FIELDS), true);
});

test('R8b todos: non-todo fields and unknown input keys are rejected before any write', () => {
  for (const field of [
    'cycles', 'habits', 'habitsHistory', 'habitsHistoryNegative', 'journalHistory',
    'pastChallenges', 'todos', 'todosLegacy', 'todosMigrated', 'updatedAt',
    'users/target/todosByDate', '__proto__', '',
  ]) {
    assert.throws(
      () => validateTodoOperation({ ...ADD, field }),
      errCode('invalid_input'),
      field,
    );
  }
  for (const extra of [
    { targetUid: 'someone-else' },
    { path: 'users/someone-else' },
    { projectId: 'other-project' },
    { confirmed: true },
    { expectedUpdateTime: '2026-12-15T00:00:00Z' },
    { unknown: 'x' },
  ]) {
    assert.throws(() => validateTodoOperation({ ...ADD, ...extra }), errCode('invalid_input'), JSON.stringify(extra));
    assert.throws(
      () => validateTodoOperation({ field: 'todosByDate', key: '2026-12-15', action: 'toggle', index: 0, ...extra }),
      errCode('invalid_input'),
      JSON.stringify(extra),
    );
  }
});

test('R8b todos: validates and normalizes add, toggle and update operations', () => {
  assert.deepEqual(validateTodoOperation(ADD), {
    field: 'todosByDate', key: '2026-12-15', action: 'add', text: 'Read',
  });
  assert.deepEqual(validateTodoOperation({ ...ADD, text: '  Read  ' }).text, 'Read');
  assert.deepEqual(validateTodoOperation({
    field: 'todosMonthly', key: '2026-12', action: 'add', text: 'Plan',
  }), { field: 'todosMonthly', key: '2026-12', action: 'add', text: 'Plan' });
  assert.deepEqual(validateTodoOperation({
    field: 'todosByDate', key: '2026-12-15', action: 'toggle', index: 0,
  }), { field: 'todosByDate', key: '2026-12-15', action: 'toggle', index: 0 });
  assert.deepEqual(validateTodoOperation({
    field: 'todosByDate', key: '2026-12-15', action: 'update', index: 2, text: '  New text ',
  }), { field: 'todosByDate', key: '2026-12-15', action: 'update', index: 2, text: 'New text' });
  assert.equal(validateTodoOperation({ ...ADD, text: 'x'.repeat(1000) }).text.length, 1000);
});

test('R8b todos: malformed dates, months, text, indexes and actions fail closed', () => {
  const cases = [
    null, [], 'text', 42, {},
    { ...ADD, key: '2026-02-30' },
    { ...ADD, key: '2026-13-01' },
    { ...ADD, key: '2026-1-01' },
    { ...ADD, key: '15-12-2026' },
    { ...ADD, field: 'todosMonthly' },
    { ...ADD, field: 'todosMonthly', key: '2026-13' },
    { ...ADD, field: 'todosMonthly', key: '2026-00' },
    { ...ADD, field: 'todosMonthly', key: '2026-12-01' },
    { ...ADD, action: 'delete' },
    { ...ADD, action: 'ADD' },
    { ...ADD, text: '' },
    { ...ADD, text: '   ' },
    { ...ADD, text: 42 },
    { ...ADD, text: 'x'.repeat(1001) },
    { ...ADD, text: 'line\nbreak' },
    { ...ADD, text: 'null\u0000byte' },
    { ...ADD, index: 0 },
    { field: 'todosByDate', key: '2026-12-15', action: 'toggle' },
    { field: 'todosByDate', key: '2026-12-15', action: 'toggle', index: -1 },
    { field: 'todosByDate', key: '2026-12-15', action: 'toggle', index: 1.5 },
    { field: 'todosByDate', key: '2026-12-15', action: 'toggle', index: '0' },
    { field: 'todosByDate', key: '2026-12-15', action: 'toggle', index: 0, text: 'x' },
    { field: 'todosByDate', key: '2026-12-15', action: 'update', index: 0 },
    { field: 'todosByDate', key: '2026-12-15', action: 'update', index: 0, text: '' },
  ];
  for (const input of cases) {
    assert.throws(() => validateTodoOperation(input), errCode('invalid_input'), JSON.stringify(input));
  }
});

test('R8b todos: extracts only a valid JSON object from the Firestore field shape', () => {
  const map = { '2026-12-15': [{ text: 'Read', done: false, carried: true }] };
  assert.deepEqual(extractTodoMap({}, 'todosByDate'), {});
  assert.deepEqual(
    extractTodoMap({ todosByDate: { stringValue: JSON.stringify(map) } }, 'todosByDate'),
    map,
  );
  for (const bad of [
    { todosByDate: 'plain' },
    { todosByDate: { integerValue: '1' } },
    { todosByDate: { stringValue: '{bad json' } },
    { todosByDate: { stringValue: '[]' } },
    { todosByDate: { stringValue: 'null' } },
  ]) {
    assert.throws(() => extractTodoMap(bad, 'todosByDate'), errCode('invalid_response'), JSON.stringify(bad));
  }
  assert.throws(() => extractTodoMap({}, 'cycles'), errCode('invalid_input'));
});

test('R8b todos: add appends a todo, preserves other dates and records undo data', () => {
  const existing = { '2026-12-14': [{ text: 'Old', done: true, carried: true }] };
  const snapshot = JSON.parse(JSON.stringify(existing));
  const operation = validateTodoOperation(ADD);
  const result = buildTodoWrite({
    currentMap: existing, operation, nowMs: 1_800_000_000_100,
  });

  assert.equal(result.previous, null);
  assert.deepEqual(result.result, {
    field: 'todosByDate', key: '2026-12-15', index: 0, item: { text: 'Read', done: false },
  });
  assert.deepEqual(result.map['2026-12-14'], snapshot['2026-12-14']);
  assert.deepEqual(result.map['2026-12-15'], [{ text: 'Read', done: false }]);
  assert.deepEqual(existing, snapshot, 'input map is not mutated');
  assert.equal(result.updatedAt, 1_800_000_000_100);
  assert.deepEqual(result.undoPlan, {
    kind: 'remove_item',
    field: 'todosByDate',
    key: '2026-12-15',
    index: 0,
    expected: { text: 'Read', done: false },
  });

  const appended = buildTodoWrite({
    currentMap: { '2026-12-15': [{ text: 'First', done: true }] },
    operation,
    nowMs: 1_800_000_000_101,
  });
  assert.equal(appended.result.index, 1);
  assert.deepEqual(appended.map['2026-12-15'], [
    { text: 'First', done: true },
    { text: 'Read', done: false },
  ]);
});

test('R8b todos: toggle and update touch only the targeted item and keep extra properties', () => {
  const currentMap = {
    '2026-12-15': [{ text: 'Read', done: false, carried: true }],
    '2026-12-16': [{ text: 'Other', done: false }],
  };
  const toggle = buildTodoWrite({
    currentMap,
    operation: validateTodoOperation({
      field: 'todosByDate', key: '2026-12-15', action: 'toggle', index: 0,
    }),
    nowMs: 1_800_000_000_200,
  });
  assert.deepEqual(toggle.previous, { text: 'Read', done: false, carried: true });
  assert.deepEqual(toggle.result.item, { text: 'Read', done: true, carried: true });
  assert.deepEqual(toggle.map['2026-12-15'], [{ text: 'Read', done: true, carried: true }]);
  assert.deepEqual(toggle.map['2026-12-16'], [{ text: 'Other', done: false }]);
  assert.deepEqual(toggle.undoPlan, {
    kind: 'restore_item',
    field: 'todosByDate',
    key: '2026-12-15',
    index: 0,
    previous: { text: 'Read', done: false, carried: true },
    written: { text: 'Read', done: true, carried: true },
  });

  const update = buildTodoWrite({
    currentMap: toggle.map,
    operation: validateTodoOperation({
      field: 'todosByDate', key: '2026-12-15', action: 'update', index: 0, text: 'Read more',
    }),
    nowMs: 1_800_000_000_201,
  });
  assert.deepEqual(update.previous, { text: 'Read', done: true, carried: true });
  assert.deepEqual(update.result.item, { text: 'Read more', done: true, carried: true });
  assert.deepEqual(update.undoPlan.previous, { text: 'Read', done: true, carried: true });
  assert.deepEqual(update.undoPlan.written, { text: 'Read more', done: true, carried: true });
});

test('R8b todos: bounds, malformed Target maps and foreign fields fail closed', () => {
  const toggle = validateTodoOperation({
    field: 'todosByDate', key: '2026-12-15', action: 'toggle', index: 2,
  });
  assert.throws(
    () => buildTodoWrite({ currentMap: { '2026-12-15': [{ text: 'A', done: false }] }, operation: toggle, nowMs: 1 }),
    errCode('invalid_input'),
  );
  assert.throws(
    () => buildTodoWrite({ currentMap: { '2026-12-15': 'not-array' }, operation: toggle, nowMs: 1 }),
    errCode('invalid_response'),
  );
  assert.throws(
    () => buildTodoWrite({ currentMap: [], operation: validateTodoOperation(ADD), nowMs: 1 }),
    errCode('invalid_response'),
  );
  const huge = { '2026-12-14': [{ text: 'x'.repeat(600_000), done: false }] };
  assert.throws(
    () => buildTodoWrite({ currentMap: huge, operation: validateTodoOperation(ADD), nowMs: 1 }),
    errCode('invalid_input'),
  );
});

test('R8b todos: undo removes an added item and restores a toggled or edited item', () => {
  const add = buildTodoWrite({
    currentMap: {},
    operation: validateTodoOperation(ADD),
    nowMs: 1_800_000_000_300,
  });
  const undoAdd = buildTodoUndo({
    currentMap: add.map, undoPlan: add.undoPlan, nowMs: 1_800_000_000_301,
  });
  assert.deepEqual(undoAdd.map, {});
  assert.deepEqual(undoAdd.previous, { text: 'Read', done: false });
  assert.deepEqual(undoAdd.result, {
    field: 'todosByDate', key: '2026-12-15', index: 0, item: null,
  });

  const toggle = buildTodoWrite({
    currentMap: { '2026-12-15': [{ text: 'Read', done: false, carried: true }] },
    operation: validateTodoOperation({
      field: 'todosByDate', key: '2026-12-15', action: 'toggle', index: 0,
    }),
    nowMs: 1_800_000_000_302,
  });
  const undoRestore = buildTodoUndo({
    currentMap: toggle.map, undoPlan: toggle.undoPlan, nowMs: 1_800_000_000_303,
  });
  assert.deepEqual(undoRestore.map['2026-12-15'], [{ text: 'Read', done: false, carried: true }]);
  assert.deepEqual(undoRestore.previous, { text: 'Read', done: true, carried: true });
  assert.deepEqual(undoRestore.result.item, { text: 'Read', done: false, carried: true });
});

test('R8b todos: undo refuses stale or malformed undo plans', () => {
  const add = buildTodoWrite({ currentMap: {}, operation: validateTodoOperation(ADD), nowMs: 1 });
  assert.throws(
    () => buildTodoUndo({
      currentMap: { '2026-12-15': [{ text: 'Changed', done: false }] },
      undoPlan: add.undoPlan,
      nowMs: 2,
    }),
    errCode('conflict'),
  );
  const toggle = buildTodoWrite({
    currentMap: { '2026-12-15': [{ text: 'Read', done: false }] },
    operation: validateTodoOperation({
      field: 'todosByDate', key: '2026-12-15', action: 'toggle', index: 0,
    }),
    nowMs: 1,
  });
  assert.throws(
    () => buildTodoUndo({
      currentMap: { '2026-12-15': [{ text: 'Read', done: false }] },
      undoPlan: toggle.undoPlan,
      nowMs: 2,
    }),
    errCode('conflict'),
  );
  for (const bad of [
    null, {}, { ...add.undoPlan, kind: 'write_cycles' }, { ...add.undoPlan, field: 'cycles' },
    { ...add.undoPlan, index: -1 }, { ...add.undoPlan, index: '0' },
    { ...toggle.undoPlan, previous: 'not-object' },
    { ...add.undoPlan, expected: null },
  ]) {
    assert.throws(
      () => buildTodoUndo({ currentMap: {}, undoPlan: bad, nowMs: 2 }),
      errCode('invalid_input'),
      JSON.stringify(bad),
    );
  }
});

test('R8b todos: patch payload uses only the targeted todo field plus updatedAt', () => {
  const map = { '2026-12-15': [{ text: 'Read', done: false }] };
  const daily = buildTodoPatch({
    field: 'todosByDate', map, updatedAt: 1_800_000_000_400,
  });
  assert.deepEqual(daily.updateMask, ['todosByDate', 'updatedAt']);
  assert.deepEqual(Object.keys(daily.fields).sort(), ['todosByDate', 'updatedAt']);
  assert.deepEqual(daily.fields.updatedAt, { integerValue: '1800000000400' });
  assert.deepEqual(JSON.parse(daily.fields.todosByDate.stringValue), map);

  const monthly = buildTodoPatch({
    field: 'todosMonthly', map: { '2026-12': [{ text: 'Plan', done: false }] }, updatedAt: 1,
  });
  assert.deepEqual(monthly.updateMask, ['todosMonthly', 'updatedAt']);
  assert.deepEqual(Object.keys(monthly.fields).sort(), ['todosMonthly', 'updatedAt']);

  for (const field of ['cycles', 'habitsHistory', 'journalHistory', 'pastChallenges', 'updatedAt', 'todos']) {
    assert.throws(
      () => buildTodoPatch({ field, map, updatedAt: 1 }),
      errCode('invalid_input'),
      field,
    );
  }
  for (const updatedAt of [-1, 1.5, NaN, Infinity, '1800000000000']) {
    assert.throws(
      () => buildTodoPatch({ field: 'todosByDate', map, updatedAt }),
      errCode('invalid_input'),
      String(updatedAt),
    );
  }
  assert.throws(
    () => buildTodoPatch({ field: 'todosByDate', map: [], updatedAt: 1 }),
    errCode('invalid_response'),
  );
});
