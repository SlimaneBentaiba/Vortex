// R5: nightly inbox batch tests (rules and templates only, no model call).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { sortInbox, classifyInboxTask } from '../../worker/src/notifications/inbox.js';
import { localDateTimeToIso } from '../../worker/src/planner/rules.js';

const NOW = localDateTimeToIso('2026-12-14', '21:00');

test('R5 inbox: rules classify tasks into today, this week and someday', () => {
  assert.deepEqual(classifyInboxTask({ title: 'Call the bank today' }, '2026-12-14'),
    { bucket: 'today', suggestedDate: '2026-12-14' });
  assert.deepEqual(classifyInboxTask({ title: 'Anything', priority: 1 }, '2026-12-14'),
    { bucket: 'today', suggestedDate: '2026-12-14' });
  assert.deepEqual(classifyInboxTask({ title: 'Buy milk soon' }, '2026-12-14'),
    { bucket: 'this_week', suggestedDate: '2026-12-15' });
  assert.deepEqual(classifyInboxTask({ title: 'Later', dueAt: localDateTimeToIso('2026-12-20', '10:00') }, '2026-12-14'),
    { bucket: 'this_week', suggestedDate: '2026-12-20' });
  assert.deepEqual(classifyInboxTask({ title: 'Learn a language' }, '2026-12-14'),
    { bucket: 'someday', suggestedDate: null });
});

test('R5 inbox: the batch orders the inbox and counts each bucket', () => {
  const tasks = [
    { id: 't1', title: 'SECRET-A', isInbox: true, status: 'todo' },
    { id: 't2', title: 'SECRET-B', isInbox: true, status: 'todo', priority: 1 },
    { id: 't3', title: 'SECRET-C', isInbox: true, status: 'todo', title2: 'x', priority: null },
    { id: 't4', title: 'Call SECRET-D', isInbox: true, status: 'todo' },
    { id: 't5', title: 'Planned', isInbox: false, status: 'todo' },
    { id: 't6', title: 'Cancelled', isInbox: true, status: 'cancelled' },
    { id: 't7', title: 'Done', isInbox: true, status: 'done' },
  ];
  // Give t3 a title that does not match any keyword.
  tasks[2].title = 'Learn a language';
  const result = sortInbox({ now: NOW, tasks });
  assert.equal(result.localDate, '2026-12-14');
  assert.deepEqual(result.items.map((item) => item.id), ['t2', 't4', 't1', 't3']);
  assert.deepEqual(result.buckets, { today: 1, this_week: 1, someday: 2 });
  assert.equal(result.notification.dedupeKey, 'inbox:2026-12-14');
  assert.equal(result.notification.slot, '21:00');
  assert.equal(result.notification.title, 'Inbox sorted');
  assert.equal(
    result.notification.body,
    'Inbox sorted: 1 today, 1 this week, 2 someday. 4 items waiting.',
  );
  for (const secret of ['SECRET-A', 'SECRET-B', 'SECRET-D']) {
    assert.ok(!result.notification.body.includes(secret));
  }
});

test('R5 inbox: an empty inbox sends nothing and bad input is rejected', () => {
  const result = sortInbox({ now: NOW, tasks: [] });
  assert.deepEqual(result.items, []);
  assert.deepEqual(result.buckets, { today: 0, this_week: 0, someday: 0 });
  assert.equal(result.notification, null);
  assert.equal(sortInbox({ now: NOW, tasks: [{ id: 't1', title: 'Today', isInbox: true, status: 'todo' }] }).notification.body,
    'Inbox sorted: 1 today, 0 this week, 0 someday. 1 item waiting.');
  assert.throws(() => sortInbox({ now: 'nope', tasks: [] }), RangeError);
  assert.equal(sortInbox({ now: NOW, tasks: [
    { id: 'a', title: 'Today', isInbox: true, status: 'todo' },
    { id: 'b', title: 'Today', isInbox: true, status: 'todo' },
  ], max: 1 }).items.length, 1, 'max caps the batch');
});
