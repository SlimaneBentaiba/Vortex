// R5: notification policy unit tests (no database, no network).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  weekdayOf, isLastDayOfMonth, minutesOf, isQuietTime, slotInWindow,
  dedupeKeyFor, dueNotifications, CRON_WINDOW_MINUTES,
} from '../../worker/src/notifications/policy.js';
import { defaultSettings } from '../../worker/src/notifications/repository.js';
import { localDateTimeToIso } from '../../worker/src/planner/rules.js';

const at = (date, time) => localDateTimeToIso(date, time);

test('R5 policy: local weekdays, month ends and minute parsing', () => {
  assert.equal(weekdayOf('2026-12-13'), 0, 'Sunday');
  assert.equal(weekdayOf('2026-12-14'), 1, 'Monday');
  assert.equal(weekdayOf('2026-12-19'), 6, 'Saturday');
  assert.equal(isLastDayOfMonth('2026-12-31'), true);
  assert.equal(isLastDayOfMonth('2026-12-30'), false);
  assert.equal(isLastDayOfMonth('2028-02-29'), true);
  assert.equal(minutesOf('06:00'), 360);
  assert.equal(minutesOf('23:59'), 1439);
  assert.throws(() => minutesOf('6:00'), RangeError);
  assert.throws(() => weekdayOf('2026-02-30'), RangeError);
});

test('R5 policy: quiet hours work inside a day and across midnight', () => {
  assert.equal(isQuietTime('22:00', '22:00', '06:00'), true);
  assert.equal(isQuietTime('23:30', '22:00', '06:00'), true);
  assert.equal(isQuietTime('00:00', '22:00', '06:00'), true);
  assert.equal(isQuietTime('05:59', '22:00', '06:00'), true);
  assert.equal(isQuietTime('06:00', '22:00', '06:00'), false);
  assert.equal(isQuietTime('12:00', '22:00', '06:00'), false);
  assert.equal(isQuietTime('13:30', '13:00', '14:00'), true);
  assert.equal(isQuietTime('14:00', '13:00', '14:00'), false);
  assert.equal(isQuietTime('12:00', '13:00', '13:00'), false, 'equal ends mean no quiet hours');
});

test('R5 policy: a slot fires only inside its 15-minute cron window', () => {
  assert.equal(slotInWindow('06:00', '06:00'), true);
  assert.equal(slotInWindow('06:14', '06:00'), true);
  assert.equal(slotInWindow('06:15', '06:00'), false);
  assert.equal(slotInWindow('05:59', '06:00'), false);
  assert.equal(slotInWindow('23:59', '00:00'), false);
  assert.equal(slotInWindow('00:05', '23:55'), true, 'window can cross midnight');
  assert.equal(CRON_WINDOW_MINUTES, 15);
});

test('R5 policy: dedupe keys are stable per day, week, month and year', () => {
  assert.equal(dedupeKeyFor('briefing', '2026-12-14'), 'briefing:2026-12-14');
  assert.equal(dedupeKeyFor('weekly_review', '2026-12-13'), 'weekly_review:2026-12-13');
  assert.equal(dedupeKeyFor('monthly_review', '2026-12-31'), 'monthly_review:2026-12');
  assert.equal(dedupeKeyFor('yearly_review', '2026-12-31'), 'yearly_review:2026');
  assert.throws(() => dedupeKeyFor('spam', '2026-12-14'), RangeError);
});

test('R5 policy: the default Monday 06:00 briefing is due once', () => {
  const settings = defaultSettings();
  const due = dueNotifications(settings, { now: at('2026-12-14', '06:07') });
  assert.deepEqual(due, [{
    kind: 'briefing', localDate: '2026-12-14', slot: '06:00', dedupeKey: 'briefing:2026-12-14',
  }]);
  assert.deepEqual(dueNotifications(settings, { now: at('2026-12-14', '06:15') }), [], 'missed window');
  assert.deepEqual(
    dueNotifications(settings, { now: at('2026-12-14', '06:00'), alreadySent: ['briefing:2026-12-14'] }),
    [],
    'already sent today',
  );
});

test('R5 policy: quiet hours, the daily cap and disabled briefings block sends', () => {
  const settings = defaultSettings();
  assert.deepEqual(dueNotifications(settings, { now: at('2026-12-14', '23:00') }), []);
  assert.equal(dueNotifications(settings, { now: at('2026-12-14', '06:00'), sentCount: 3 }).length, 1);
  assert.deepEqual(dueNotifications(settings, { now: at('2026-12-14', '06:00'), sentCount: 4 }), []);
  assert.deepEqual(
    dueNotifications({ ...settings, briefingEnabled: false }, { now: at('2026-12-14', '06:00') }),
    [],
  );
});

test('R5 policy: weekday times are configurable and a passed time is not caught up', () => {
  const settings = {
    ...defaultSettings(),
    briefingWeekdayTimes: { 0: '09:00', 1: '07:00', 2: '06:00', 3: '06:00', 4: '06:00', 5: '06:00', 6: '06:00' },
  };
  const sunday = dueNotifications(settings, { now: at('2026-12-13', '09:00') });
  assert.deepEqual(sunday.map((n) => n.kind), ['briefing']);
  assert.equal(sunday[0].slot, '09:00');
  assert.deepEqual(dueNotifications(settings, { now: at('2026-12-13', '09:05'), alreadySent: ['briefing:2026-12-13'] }), []);
  assert.deepEqual(dueNotifications(settings, { now: at('2026-12-14', '06:00') }), [], 'Monday moved to 07:00');
  assert.equal(dueNotifications(settings, { now: at('2026-12-14', '07:00') })[0].kind, 'briefing');
  assert.deepEqual(dueNotifications(settings, { now: at('2026-12-14', '08:00') }), [], 'no retroactive send');
});

test('R5 policy: the Sunday review arrives once per week at 18:00', () => {
  const settings = defaultSettings();
  const due = dueNotifications(settings, { now: at('2026-12-13', '18:00') });
  assert.deepEqual(due.map((n) => n.kind), ['weekly_review']);
  assert.equal(due[0].dedupeKey, 'weekly_review:2026-12-13');
  assert.deepEqual(
    dueNotifications(settings, { now: at('2026-12-13', '18:10'), alreadySent: ['weekly_review:2026-12-13'] }),
    [],
  );
  assert.deepEqual(dueNotifications(settings, { now: at('2026-12-14', '18:00') }), [], 'not on Monday');
  assert.deepEqual(
    dueNotifications({ ...settings, weeklyReviewEnabled: false }, { now: at('2026-12-13', '18:00') }),
    [],
  );
});

test('R5 policy: month end and year end reviews share the cap with the rest', () => {
  const settings = defaultSettings();
  const endOfYear = dueNotifications(settings, { now: at('2026-12-31', '18:00') });
  assert.deepEqual(endOfYear.map((n) => n.kind), ['monthly_review', 'yearly_review']);
  assert.deepEqual(endOfYear.map((n) => n.dedupeKey), ['monthly_review:2026-12', 'yearly_review:2026']);
  assert.deepEqual(dueNotifications(settings, { now: at('2026-12-30', '18:00') }), []);
  assert.deepEqual(dueNotifications(settings, { now: at('2026-01-31', '18:00') }).map((n) => n.kind), ['monthly_review']);

  const capped = dueNotifications(settings, { now: at('2026-12-31', '18:00'), sentCount: 3 });
  assert.deepEqual(capped.map((n) => n.kind), ['monthly_review'], 'only one slot left under the cap');
  assert.deepEqual(
    dueNotifications({ ...settings, monthlyReviewEnabled: false, yearlyReviewEnabled: false },
      { now: at('2026-12-31', '18:00') }),
    [],
  );
});

test('R5 policy: Sunday briefing and review both fire when configured at different times', () => {
  const settings = defaultSettings();
  assert.equal(dueNotifications(settings, { now: at('2026-12-13', '06:00') })[0].kind, 'briefing');
  assert.equal(dueNotifications(settings, { now: at('2026-12-13', '18:00') })[0].kind, 'weekly_review');
  const both = dueNotifications({ ...settings, weeklyReviewTime: '06:00' }, { now: at('2026-12-13', '06:00') });
  assert.deepEqual(both.map((n) => n.kind), ['briefing', 'weekly_review']);
  const oneLeft = dueNotifications({ ...settings, weeklyReviewTime: '06:00' },
    { now: at('2026-12-13', '06:00'), sentCount: 3 });
  assert.deepEqual(oneLeft.map((n) => n.kind), ['briefing'], 'briefing goes before the review');
});
