// Notification dispatcher (R5). Runs from the Worker scheduled handler every
// 15 minutes. Pure rules decide what is due; this module loads the user's
// planner data, builds short text, encrypts one Web Push message per active
// subscription and records each send in notification_log.
//
// Idempotency: the unique (user_id, dedupe_key) row is claimed before any
// network call, so a retried or concurrent cron run never double-sends.
// No task, event or habit title is ever put into a notification.

import { createNotificationsRepository } from './repository.js';
import { createPlannerRepository } from '../planner/repository.js';
import {
  dueNotifications, isQuietTime, slotInWindow, CRON_WINDOW_MINUTES,
} from './policy.js';
import { buildBriefing } from './briefing.js';
import { fetchWeather } from './weather.js';
import { buildReview } from './reviews.js';
import { buildReminder, buildProposals, windowSlot } from './insights.js';
import { sortInbox } from './inbox.js';
import { encryptPushPayload, createVapidToken } from './webpush.js';
import {
  localDateOf, localTimeOf, localDayRange, expandRecurrence,
} from '../planner/rules.js';

const PUSH_TTL_SECONDS = 24 * 60 * 60;
const MAX_SUBSCRIPTIONS = 20;
const INBOX_SLOT = '21:00';
const LISTEN_KINDS = new Set(['briefing', 'weekly_review', 'monthly_review', 'yearly_review']);

/** Briefing and review notifications open the tap-to-listen prompt; others stay on the app. */
export function pushUrlForKind(kind) {
  return LISTEN_KINDS.has(kind) ? `./#listen=${kind}` : './';
}

function vapidConfig(env) {
  const publicKey = typeof env?.VAPID_PUBLIC_KEY === 'string' ? env.VAPID_PUBLIC_KEY.trim() : '';
  const privateKey = typeof env?.VAPID_PRIVATE_KEY === 'string' ? env.VAPID_PRIVATE_KEY.trim() : '';
  const subject = typeof env?.VAPID_SUBJECT === 'string' ? env.VAPID_SUBJECT.trim() : '';
  if (!publicKey || !privateKey || !subject) return null;
  return { publicKey, privateKey, subject };
}

/** List user ids that have settings or push subscriptions (read-only). */
async function listUserIds(db) {
  const res = await db.prepare(
    `SELECT user_id FROM notification_settings
     UNION
     SELECT DISTINCT user_id FROM push_subscriptions`,
  ).all();
  return (res?.results ?? []).map((row) => row.user_id).filter(Boolean);
}

async function claimSend(repo, userId, { kind, localDate, slot, dedupeKey }) {
  const { created } = await repo.recordNotification(userId, {
    kind, localDate, slot, dedupeKey, status: 'failed', sentAt: null,
  });
  return created;
}

async function finishSend(db, userId, dedupeKey, status, sentAt) {
  await db.prepare(
    'UPDATE notification_log SET status = ?, sent_at = ? WHERE user_id = ? AND dedupe_key = ?',
  ).bind(status, sentAt, userId, dedupeKey).run();
}

async function sendToSubscriptions({
  env, repo, userId, subscriptions, message, now, fetchImpl, vapid, tokenCache,
}) {
  const payload = JSON.stringify({
    title: message.title,
    body: message.body,
    tag: message.dedupeKey,
    data: { kind: message.kind, url: pushUrlForKind(message.kind) },
  });
  const urgency = message.kind === 'reminder' ? 'high' : 'normal';
  let okCount = 0;

  for (const subscription of subscriptions) {
    let ok = false;
    try {
      const target = new URL(subscription.endpoint);
      let token = tokenCache.get(target.origin);
      if (!token) {
        token = (await createVapidToken({
          audience: target.origin,
          subject: vapid.subject,
          publicKey: vapid.publicKey,
          privateKey: vapid.privateKey,
          now: new Date(now),
        })).authorization;
        tokenCache.set(target.origin, token);
      }
      const body = await encryptPushPayload({
        payload,
        p256dh: subscription.p256dh,
        auth: subscription.auth,
      });
      const response = await fetchImpl(subscription.endpoint, {
        method: 'POST',
        headers: {
          Authorization: token,
          'Content-Encoding': 'aes128gcm',
          'Content-Type': 'application/octet-stream',
          TTL: String(PUSH_TTL_SECONDS),
          Urgency: urgency,
        },
        body,
      });
      ok = response.ok;
    } catch (error) {
      ok = false;
    }
    await repo.recordDeliveryResult(userId, subscription.id, { ok });
    if (ok) okCount += 1;
  }

  if (okCount === 0) return 'failed';
  if (okCount < subscriptions.length) return 'partial';
  return 'sent';
}

async function loadHabits(planner, userId, localDate) {
  const habits = await planner.listHabits(userId, { status: 'active', limit: 100 });
  const result = [];
  for (const habit of habits) {
    const entries = await planner.listHabitEntries(userId, habit.id, { from: localDate, to: localDate, limit: 10 });
    result.push({
      ...habit,
      targetMet: entries.length >= habit.targetPerPeriod,
    });
  }
  return result;
}

async function buildBriefingPayload({ env, repo, planner, userId, settings, now, fetchImpl }) {
  const localDate = localDateOf(now);
  const range = localDayRange(localDate);
  const [tasks, inbox, rawEvents] = await Promise.all([
    planner.listTasks(userId, { limit: 100 }),
    planner.listTasks(userId, { inbox: true, limit: 100 }),
    planner.listEvents(userId, { from: range.from, to: range.to, limit: 100 }),
  ]);
  const events = rawEvents
    .flatMap((event) => expandRecurrence(event, range))
    .filter((event) => event.occurrenceDate === localDate);
  const habits = await loadHabits(planner, userId, localDate);

  let weather = null;
  if (Array.isArray(settings.briefingSections) && settings.briefingSections.includes('weather')
    && Number.isFinite(settings.weatherLat) && Number.isFinite(settings.weatherLon)) {
    weather = await fetchWeather({
      latitude: settings.weatherLat,
      longitude: settings.weatherLon,
      place: settings.weatherPlace,
      fetchImpl,
    });
  }

  const briefing = buildBriefing({
    settings,
    now,
    tasks,
    events,
    habits,
    inboxCount: inbox.length,
    weather,
  });
  return { title: briefing.title, body: briefing.body };
}

async function buildPayloadForKind({ env, repo, planner, userId, settings, kind, item, now, fetchImpl }) {
  if (kind === 'briefing') {
    return buildBriefingPayload({ env, repo, planner, userId, settings, now, fetchImpl });
  }
  const [tasks, goals] = await Promise.all([
    planner.listTasks(userId, { limit: 100 }),
    planner.listGoals(userId, { limit: 100 }),
  ]);
  const review = buildReview({ kind, now, tasks, goals });
  return { title: review.title, body: review.body };
}

/**
 * Run one dispatcher pass for all users. Safe to call repeatedly.
 *
 * @param {object} env - Worker environment (DB, VAPID_*).
 * @param {{now?: string, fetchImpl?: typeof fetch}} [options]
 */
export async function dispatchNotifications(env, { now, fetchImpl = fetch } = {}) {
  const nowIso = now ?? new Date().toISOString();
  if (typeof nowIso !== 'string' || !Number.isFinite(Date.parse(nowIso))) {
    throw new RangeError('A valid ISO date-time is required.');
  }
  const stats = { users: 0, sent: 0, failed: 0, skipped: 0 };
  if (!env?.DB) return stats;

  const vapid = vapidConfig(env);
  const repo = createNotificationsRepository(env.DB);
  const planner = createPlannerRepository(env.DB);
  const userIds = await listUserIds(env.DB);
  const localDate = localDateOf(nowIso);
  const localTime = localTimeOf(nowIso);
  const tokenCache = new Map();

  for (const userId of userIds) {
    stats.users += 1;
    const settings = await repo.getSettings(userId);
    const quiet = isQuietTime(localTime, settings.quietStart, settings.quietEnd);
    let used = await repo.countNotifications(userId, localDate);

    const subscriptions = vapid
      ? await repo.listSubscriptions(userId, { activeOnly: true, limit: MAX_SUBSCRIPTIONS })
      : [];

    const sendMessage = async ({ kind, slot, dedupeKey, title, body }) => {
      if (!vapid || subscriptions.length === 0) {
        stats.skipped += 1;
        return false;
      }
      if (used >= settings.dailyCap) {
        stats.skipped += 1;
        return false;
      }
      const claimed = await claimSend(repo, userId, { kind, localDate, slot, dedupeKey });
      if (!claimed) return false;
      used += 1;
      const status = await sendToSubscriptions({
        env, repo, userId, subscriptions,
        message: { kind, title, body, dedupeKey },
        now: nowIso, fetchImpl, vapid, tokenCache,
      });
      await finishSend(env.DB, userId, dedupeKey, status, status === 'failed' ? null : nowIso);
      if (status === 'failed') stats.failed += 1;
      else stats.sent += 1;
      return true;
    };

    if (!quiet) {
      // 1. Scheduled briefing and reviews.
      const alreadySent = (await repo.listNotifications(userId, { localDate, limit: 100 }))
        .map((entry) => entry.dedupeKey);
      const due = dueNotifications(settings, { now: nowIso, sentCount: used, alreadySent });
      for (const item of due) {
        const message = await buildPayloadForKind({
          env, repo, planner, userId, settings, kind: item.kind, item, now: nowIso, fetchImpl,
        });
        await sendMessage({
          kind: item.kind, slot: item.slot, dedupeKey: item.dedupeKey,
          title: message.title, body: message.body,
        });
      }

      // 2. Reminders for items that start soon (includes delay and conflict counts).
      const [allTasks, soonEvents] = await Promise.all([
        planner.listTasks(userId, { limit: 100 }),
        planner.listEvents(userId, {
          from: new Date(Date.parse(nowIso) - 60_000).toISOString(),
          to: new Date(Date.parse(nowIso) + 30 * 60_000).toISOString(),
          limit: 100,
        }),
      ]);
      const reminder = buildReminder({ now: nowIso, tasks: allTasks, events: soonEvents });
      if (reminder) {
        await sendMessage({
          kind: 'reminder', slot: reminder.slot, dedupeKey: reminder.dedupeKey,
          title: reminder.title, body: reminder.body,
        });
      }

      // 3. Missed tasks -> reschedule proposals (applying is R6).
      if (used < settings.dailyCap) {
        const existing = await repo.listProposals(userId, { status: 'proposed', limit: 100 });
        const proposals = buildProposals({ now: nowIso, tasks: allTasks });
        const fresh = [];
        for (const proposal of proposals) {
          const duplicate = existing.some((row) => row.taskId === proposal.taskId
            && row.fromDate === proposal.fromDate && row.toDate === proposal.toDate);
          if (duplicate) continue;
          try {
            await repo.createProposal(userId, proposal);
            fresh.push(proposal);
          } catch {
            // A task deleted between read and write, or a storage conflict: skip it.
          }
        }
        if (fresh.length > 0) {
          const toDate = fresh[0].toDate;
          const count = fresh.length;
          await sendMessage({
            kind: 'proposal',
            slot: windowSlot(localTime),
            dedupeKey: `proposal:${localDate}:${toDate}`,
            title: 'Missed tasks',
            body: `${count} missed task${count === 1 ? '' : 's'}. Move to ${toDate}?`,
          });
        }
      }

      // 4. Nightly inbox batch at 21:00 (rules only).
      if (slotInWindow(localTime, INBOX_SLOT, CRON_WINDOW_MINUTES)) {
        const inboxTasks = await planner.listTasks(userId, { inbox: true, limit: 100 });
        const sorted = sortInbox({ now: nowIso, tasks: inboxTasks });
        if (sorted.notification) {
          await sendMessage({
            kind: 'inbox',
            slot: INBOX_SLOT,
            dedupeKey: sorted.notification.dedupeKey,
            title: sorted.notification.title,
            body: sorted.notification.body,
          });
        }
      }
    }
  }

  return stats;
}
