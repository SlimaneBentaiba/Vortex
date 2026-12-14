-- Migration 0007: R5 notifications schema (settings, Web Push, send log, proposals).
-- Additive only. Does not modify migrations 0001..0006 or their tables.
--
-- One dispatcher cron reads notification_settings, decides from code (quiet
-- hours, daily cap, weekday times) and records each send in notification_log.
-- The unique (user_id, dedupe_key) key is the idempotency guard: a retried or
-- concurrent cron run can never send the same briefing or review twice.
--
-- Push subscriptions belong to the verified user. A browser endpoint is unique
-- per user, and failed deliveries are counted so an expired endpoint can be
-- disabled instead of retried forever.
--
-- notification_proposals stores a reschedule proposal only. Applying it is R6:
-- the database never moves a task here.
--
-- No notification text is stored: notification_log keeps kind, slot and status.

CREATE TABLE notification_settings (
  user_id                  TEXT NOT NULL PRIMARY KEY,
  timezone                 TEXT NOT NULL DEFAULT 'Africa/Algiers',
  briefing_enabled         INTEGER NOT NULL DEFAULT 1 CHECK (briefing_enabled IN (0,1)),
  -- Local weekday -> HH:MM. Keys are 0 (Sunday) .. 6 (Saturday), as in JS.
  briefing_weekday_times    TEXT NOT NULL DEFAULT '{"0":"06:00","1":"06:00","2":"06:00","3":"06:00","4":"06:00","5":"06:00","6":"06:00"}',
  -- Chosen sections, in display order.
  briefing_sections        TEXT NOT NULL DEFAULT '["priorities","events","habits","weather","inbox"]',
  weekly_review_enabled    INTEGER NOT NULL DEFAULT 1 CHECK (weekly_review_enabled IN (0,1)),
  weekly_review_time       TEXT NOT NULL DEFAULT '18:00',
  monthly_review_enabled   INTEGER NOT NULL DEFAULT 1 CHECK (monthly_review_enabled IN (0,1)),
  yearly_review_enabled    INTEGER NOT NULL DEFAULT 1 CHECK (yearly_review_enabled IN (0,1)),
  review_time              TEXT NOT NULL DEFAULT '18:00',
  daily_cap                INTEGER NOT NULL DEFAULT 4 CHECK (daily_cap BETWEEN 1 AND 20),
  quiet_start              TEXT NOT NULL DEFAULT '22:00',
  quiet_end                TEXT NOT NULL DEFAULT '06:00',
  weather_place            TEXT,
  weather_lat              REAL,
  weather_lon              REAL,
  created_at               TEXT NOT NULL,
  updated_at               TEXT NOT NULL,
  CHECK (json_valid(briefing_weekday_times)),
  CHECK (json_valid(briefing_sections))
);

CREATE TABLE push_subscriptions (
  user_id        TEXT NOT NULL,
  id             TEXT NOT NULL,
  endpoint       TEXT NOT NULL,
  p256dh         TEXT NOT NULL,
  auth           TEXT NOT NULL,
  user_agent     TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  last_success_at TEXT,
  failure_count  INTEGER NOT NULL DEFAULT 0 CHECK (failure_count >= 0),
  disabled_at    TEXT,
  PRIMARY KEY (user_id, id),
  UNIQUE (user_id, endpoint)
);

CREATE INDEX idx_push_subscriptions_user
  ON push_subscriptions (user_id, disabled_at);

CREATE TABLE notification_log (
  user_id    TEXT NOT NULL,
  id         TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN (
               'briefing','weekly_review','monthly_review','yearly_review',
               'reminder','proposal','inbox')),
  local_date TEXT NOT NULL,
  slot       TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  status     TEXT NOT NULL CHECK (status IN ('sent','partial','failed','skipped')),
  sent_at    TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, id),
  UNIQUE (user_id, dedupe_key)
);

CREATE INDEX idx_notification_log_user_date
  ON notification_log (user_id, local_date, kind);

CREATE TABLE notification_proposals (
  user_id    TEXT NOT NULL,
  id         TEXT NOT NULL,
  task_id    TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('reschedule')),
  from_date  TEXT NOT NULL,
  to_date    TEXT NOT NULL,
  reason     TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','accepted','dismissed')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, id),
  CHECK (to_date <> from_date),
  FOREIGN KEY (user_id, task_id)
    REFERENCES tasks (user_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_notification_proposals_user
  ON notification_proposals (user_id, status, created_at);
