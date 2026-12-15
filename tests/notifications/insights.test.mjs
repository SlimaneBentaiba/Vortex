// R5: reminders, delays, conflicts and missed-task proposals tests.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  windowSlot, nextSaturday, findDelays, findReminders, findConflicts,
  buildProposals, buildReminder,
} from '../../worker/src/notifications/insights.js';
import { localDateTimeToIso } from '../../worker/src/planner/rules.js';

const iso = localDateTimeToIso;

test('R5 insights: helper dates and reminder windows', () => {
  assert.equal(windowSlot('14:00'), '14:00');
  assert.equal(windowSlot('14:07'), '14:00');
  assert.equal(windowSlot('14:14'), '14:00');
  assert.equal(windowSlot('14:15'), '14:15');
  assert.equal(windowSlot('23:59'), '23:45');
  assert.throws(() => windowSlot('9:00'), RangeError);

  assert.equal(nextSaturday('2026-12-14'), '2026-12-19', 'Monday to Saturday');
  assert.equal(nextSaturday('2026-12-19'), '2026-12-26', 'Saturday moves a week ahead');
  assert.equal(nextSaturday('2026-12-13'), '2026-12-19', 'Sunday to Saturday');
  assert.throws(() => nextSaturday('bad'), RangeError);
});

test('R5 insights: reminders find open items starting within the lead time', () => {
  const now = iso('2026-12-14', '14:20');
  const tasks = [
    { id: 't1', title: 'SECRET-CALL', status: 'todo', startAt: iso('2026-12-14', '14:30'), endsAt: iso('2026-12-14', '15:00') },
    { id: 't2', title: 'Done', status: 'done', startAt: iso('2026-12-14', '14:25'), endsAt: iso('2026-12-14', '14:30') },
    { id: 't3', title: 'Later', status: 'todo', startAt: iso('2026-12-14', '15:00'), endsAt: iso('2026-12-14', '15:30') },
    { id: 't4', title: 'Started', status: 'todo', startAt: iso('2026-12-14', '14:00'), endsAt: iso('2026-12-14', '14:30') },
  ];
  const events = [
    { id: 'e1', title: 'SECRET-EVENT', startsAt: iso('2026-12-14', '14:35'), endsAt: iso('2026-12-14', '15:10') },
  ];
  const reminders = findReminders({ now, tasks, events, leadMinutes: 15 });
  assert.deepEqual(reminders.map((r) => `${r.kind}:${r.id}:${r.localTime}`), ['task:t1:14:30', 'event:e1:14:35']);
});

test('R5 insights: delays and conflicts are computed by code', () => {
  const tasks = [
    { id: 't1', title: 'Old', status: 'todo', scheduledDate: '2026-12-12' },
    { id: 't2', title: 'Today', status: 'todo', scheduledDate: '2026-12-14' },
    { id: 't3', title: 'Done old', status: 'done', scheduledDate: '2026-12-10' },
    { id: 't4', title: 'Block', status: 'todo', scheduledDate: '2026-12-14', startAt: iso('2026-12-14', '15:30'), endsAt: iso('2026-12-14', '16:30') },
  ];
  const events = [
    { id: 'e1', title: 'Meeting', startsAt: iso('2026-12-14', '15:00'), endsAt: iso('2026-12-14', '16:00') },
    { id: 'e2', title: 'Later', startsAt: iso('2026-12-14', '16:30'), endsAt: iso('2026-12-14', '17:00') },
  ];
  assert.deepEqual(findDelays(tasks, '2026-12-14').map((t) => t.id), ['t1']);
  const conflicts = findConflicts({ tasks, events });
  assert.equal(conflicts.length, 1);
  assert.deepEqual(conflicts[0].a, { id: 'e1', kind: 'event' });
  assert.deepEqual(conflicts[0].b, { id: 't4', kind: 'task' });
  assert.equal(conflicts[0].start, iso('2026-12-14', '15:30'));
  assert.equal(conflicts[0].end, iso('2026-12-14', '16:00'));
});

test('R5 insights: missed tasks become reschedule proposals for next Saturday', () => {
  const now = iso('2026-12-14', '08:00');
  const tasks = [
    { id: 't1', title: 'SECRET-TRAINING', status: 'todo', scheduledDate: '2026-12-10' },
    { id: 't2', title: 'Old done', status: 'done', scheduledDate: '2026-12-09' },
    { id: 't3', title: 'Today', status: 'todo', scheduledDate: '2026-12-14' },
    { id: 't4', title: 'Older', status: 'todo', scheduledDate: '2026-12-08' },
  ];
  const proposals = buildProposals({ now, tasks });
  assert.deepEqual(proposals.map((p) => p.taskId), ['t4', 't1'], 'oldest first');
  assert.deepEqual(proposals[0], {
    taskId: 't4',
    kind: 'reschedule',
    fromDate: '2026-12-08',
    toDate: '2026-12-19',
    reason: 'Missed on 2026-12-08. Move to 2026-12-19?',
  });
  assert.ok(!proposals.some((p) => p.reason.includes('SECRET')));
  assert.equal(buildProposals({ now, tasks, limit: 1 }).length, 1);
  assert.throws(() => buildProposals({ now: 'bad', tasks }), RangeError);
});

test('R5 insights: a reminder notification shows times and counts only', () => {
  const now = iso('2026-12-14', '14:20');
  const tasks = [
    { id: 't1', title: 'SECRET-CALL', status: 'todo', startAt: iso('2026-12-14', '14:30'), endsAt: iso('2026-12-14', '15:00') },
    { id: 't2', title: 'SECRET-OLD', status: 'todo', scheduledDate: '2026-12-12' },
    { id: 't3', title: 'SECRET-BLOCK', status: 'todo', scheduledDate: '2026-12-14', startAt: iso('2026-12-14', '15:30'), endsAt: iso('2026-12-14', '16:00') },
  ];
  const events = [
    { id: 'e1', title: 'SECRET-MEETING', startsAt: iso('2026-12-14', '15:00'), endsAt: iso('2026-12-14', '16:00') },
  ];
  const notification = buildReminder({ now, tasks, events });
  assert.equal(notification.title, 'Reminder');
  assert.equal(notification.localDate, '2026-12-14');
  assert.equal(notification.slot, '14:15');
  assert.equal(notification.dedupeKey, 'reminder:2026-12-14:14:15');
  assert.equal(notification.body, 'Reminder: 1 item at 14:30.\nOverdue: 1 task.\nSchedule conflicts: 1 pair.');
  for (const secret of ['SECRET-CALL', 'SECRET-OLD', 'SECRET-BLOCK', 'SECRET-MEETING']) {
    assert.ok(!notification.body.includes(secret), `reminder must not include ${secret}`);
  }
  assert.equal(buildReminder({ now, tasks: [], events: [] }), null, 'nothing due means no reminder');
  assert.equal(
    buildReminder({ now, tasks: [{ id: 't1', status: 'done', startAt: iso('2026-12-14', '14:25'), endsAt: iso('2026-12-14', '14:30') }] }),
    null,
  );
});
