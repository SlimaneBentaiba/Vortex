// Best-effort limiter for FAILED authentication attempts, keyed by client IP.
//
// Honest limits: state lives in memory of one Worker isolate, so it is not shared across
// Cloudflare locations or restarts. It slows down casual guessing and token-spraying;
// it is not a hard guarantee. Cloudflare's own rate-limiting rules can be added later.

const WINDOW_MS = 60_000;
const MAX_FAILURES = 10;
const MAX_ENTRIES = 5_000;

const failures = new Map(); // key -> { count, windowStart }

function prune(now) {
  for (const [key, entry] of failures) {
    if (now - entry.windowStart >= WINDOW_MS) failures.delete(key);
  }
  while (failures.size > MAX_ENTRIES) {
    failures.delete(failures.keys().next().value); // drop the oldest entries
  }
}

/** Seconds until the key may try again, or 0 if it is not blocked. */
export function retryAfterSeconds(key, now = Date.now()) {
  const entry = failures.get(key);
  if (!entry) return 0;
  if (now - entry.windowStart >= WINDOW_MS) {
    failures.delete(key);
    return 0;
  }
  return entry.count >= MAX_FAILURES ? Math.ceil((entry.windowStart + WINDOW_MS - now) / 1000) : 0;
}

export function recordFailure(key, now = Date.now()) {
  const entry = failures.get(key);
  if (!entry || now - entry.windowStart >= WINDOW_MS) {
    failures.set(key, { count: 1, windowStart: now });
  } else {
    entry.count += 1;
  }
  if (failures.size > MAX_ENTRIES) prune(now);
}

/** Test hook. */
export function resetRateLimits() {
  failures.clear();
}
