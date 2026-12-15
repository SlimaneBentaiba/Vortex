// Nightly inbox batch (R5). Pure code only.
//
// The owner decision for R5: inbox sorting uses rules and fixed templates.
// Task text is never sent to a model provider. The sort is a plan only; it
// does not move or change any task. Applying ideas is for a later phase.

import { localDateOf, addLocalDays } from '../planner/rules.js';

const BUCKET_ORDER = { today: 0, this_week: 1, someday: 2 };
const TODAY_RE = /\b(today|now|urgent|asap|immediately)\b/i;
const WEEK_RE = /\b(tomorrow|week|soon|call|email|pay|buy|send|book|submit|review)\b/i;

function priorityRank(task) {
  return Number.isInteger(task?.priority) && task.priority >= 1 && task.priority <= 3 ? task.priority : 4;
}

/** Decide a bucket and suggested date for one inbox task with local rules. */
export function classifyInboxTask(task, localDate) {
  const title = typeof task?.title === 'string' ? task.title : '';
  if (task?.priority === 1 || TODAY_RE.test(title)) {
    return { bucket: 'today', suggestedDate: localDate };
  }
  if (WEEK_RE.test(title) || task?.priority === 2 || task?.priority === 3) {
    return { bucket: 'this_week', suggestedDate: addLocalDays(localDate, 1) };
  }
  const due = Date.parse(task?.dueAt ?? '');
  if (Number.isFinite(due)) {
    const dueDate = localDateOf(task.dueAt);
    if (dueDate >= localDate) return { bucket: 'this_week', suggestedDate: dueDate };
  }
  return { bucket: 'someday', suggestedDate: null };
}

/**
 * Sort the inbox into buckets. Returns the order and counts; nothing is saved.
 *
 * @param {object} params
 * @param {string} params.now - ISO timestamp of the batch.
 * @param {object[]} [params.tasks] - Inbox tasks (isInbox true).
 * @param {number} [params.max] - Safety cap on the number of items.
 * @returns {{localDate: string, items: object[], buckets: object, notification: object|null}}
 */
export function sortInbox({ now, tasks = [], max = 100 } = {}) {
  if (typeof now !== 'string' || !Number.isFinite(Date.parse(now))) {
    throw new RangeError('A valid ISO date-time is required.');
  }
  const localDate = localDateOf(now);
  const limit = Number.isInteger(max) && max > 0 ? Math.min(max, 200) : 100;
  const inbox = (Array.isArray(tasks) ? tasks : [])
    .filter((task) => task && task.isInbox === true && task.status !== 'cancelled' && task.status !== 'done')
    .slice(0, limit)
    .map((task) => {
      const { bucket, suggestedDate } = classifyInboxTask(task, localDate);
      return { id: task.id, bucket, suggestedDate };
    })
    .sort((a, b) => (BUCKET_ORDER[a.bucket] - BUCKET_ORDER[b.bucket]) || String(a.id).localeCompare(String(b.id)));

  const buckets = { today: 0, this_week: 0, someday: 0 };
  for (const item of inbox) buckets[item.bucket] += 1;

  let notification = null;
  if (inbox.length > 0) {
    notification = {
      title: 'Inbox sorted',
      body: `Inbox sorted: ${buckets.today} today, ${buckets.this_week} this week, ${buckets.someday} someday. `
        + `${inbox.length} item${inbox.length === 1 ? '' : 's'} waiting.`,
      localDate,
      slot: '21:00',
      dedupeKey: `inbox:${localDate}`,
      count: inbox.length,
    };
  }
  return { localDate, items: inbox, buckets, notification };
}
