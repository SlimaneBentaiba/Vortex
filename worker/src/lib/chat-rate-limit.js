// Per-user chat rate limit: 20 messages/minute and 300 messages/day.
//
// State lives in memory of one Worker isolate (fixed windows keyed by the
// verified Firebase uid). It is a best-effort abuse guard, not a global quota:
// isolates and restarts keep independent counters. No migration needed.

export const CHAT_RATE_LIMITS = Object.freeze({ minute: 20, day: 300 });

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 10_000;

const buckets = new Map(); // uid -> { minuteStart, minuteCount, dayStart, dayCount }

function prune(now) {
  for (const [key, bucket] of buckets) {
    if (now - bucket.dayStart >= DAY_MS) buckets.delete(key);
  }
  while (buckets.size > MAX_ENTRIES) {
    buckets.delete(buckets.keys().next().value);
  }
}

/**
 * Consume one chat request for a verified user.
 *
 * @param {string} userId - Verified Firebase uid.
 * @param {number} [now] - Current time in ms (injectable for tests).
 * @returns {{ allowed: boolean, retryAfter: number }} retryAfter is in seconds.
 */
export function consumeChatRateLimit(userId, now = Date.now()) {
  if (typeof userId !== 'string' || userId.length === 0) {
    return { allowed: false, retryAfter: 60 };
  }

  let bucket = buckets.get(userId);
  if (!bucket) {
    bucket = { minuteStart: now, minuteCount: 0, dayStart: now, dayCount: 0 };
    buckets.set(userId, bucket);
  }

  if (now - bucket.minuteStart >= MINUTE_MS) {
    bucket.minuteStart = now;
    bucket.minuteCount = 0;
  }
  if (now - bucket.dayStart >= DAY_MS) {
    bucket.dayStart = now;
    bucket.dayCount = 0;
  }

  const minuteRemaining = bucket.minuteCount >= CHAT_RATE_LIMITS.minute
    ? bucket.minuteStart + MINUTE_MS - now
    : 0;
  const dayRemaining = bucket.dayCount >= CHAT_RATE_LIMITS.day
    ? bucket.dayStart + DAY_MS - now
    : 0;
  const waitMs = Math.max(minuteRemaining, dayRemaining);
  if (waitMs > 0) {
    return { allowed: false, retryAfter: Math.max(1, Math.ceil(waitMs / 1000)) };
  }

  bucket.minuteCount += 1;
  bucket.dayCount += 1;
  prune(now);
  return { allowed: true, retryAfter: 0 };
}

/** Test hook. */
export function resetChatRateLimits() {
  buckets.clear();
}
