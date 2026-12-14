-- Migration 0006: R4 planner schema (goals, tasks, events, habits).
-- Additive only. Does not modify migrations 0001..0005 or their tables.
--
-- `task_runs` records agent execution and is intentionally NOT reused here:
-- `tasks` stores the user's own to-dos and plans.
--
-- Isolation: every table uses the composite primary key (user_id, id) and every
-- query in worker/src/planner/repository.js is scoped by the verified user id.
-- Dates that the user thinks in are local dates (Africa/Algiers, YYYY-MM-DD).
-- Timestamps are ISO-8601 UTC strings.
--
-- Deleting a goal that still has children, tasks, events or habits is refused
-- (RESTRICT) so a delete can never silently orphan or cascade user plans.

CREATE TABLE goals (
  user_id      TEXT NOT NULL,
  id           TEXT NOT NULL,
  parent_id    TEXT,
  level        TEXT NOT NULL CHECK (level IN ('year','month','week','day')),
  title        TEXT NOT NULL,
  period_start TEXT NOT NULL,
  period_end   TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','completed','archived')),
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  PRIMARY KEY (user_id, id),
  CHECK (period_end >= period_start),
  CHECK (parent_id IS NULL OR parent_id <> id),
  FOREIGN KEY (user_id, parent_id)
    REFERENCES goals (user_id, id) ON DELETE RESTRICT
);

CREATE INDEX idx_goals_user
  ON goals (user_id, status, level, period_start);

CREATE INDEX idx_goals_parent
  ON goals (user_id, parent_id);

CREATE TABLE tasks (
  user_id          TEXT NOT NULL,
  id               TEXT NOT NULL,
  title            TEXT NOT NULL,
  notes            TEXT,
  status           TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo','doing','done','cancelled')),
  priority         INTEGER CHECK (priority IS NULL OR (priority BETWEEN 1 AND 3)),
  goal_id          TEXT,
  -- Quick capture: an unsorted line waits in the inbox until it is planned.
  is_inbox         INTEGER NOT NULL DEFAULT 0 CHECK (is_inbox IN (0,1)),
  -- Local planning date (YYYY-MM-DD). Time blocks use start_at/ends_at.
  scheduled_date   TEXT,
  start_at         TEXT,
  ends_at          TEXT,
  estimate_minutes INTEGER CHECK (estimate_minutes IS NULL OR (estimate_minutes BETWEEN 1 AND 1440)),
  due_at           TEXT,
  completed_at     TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  PRIMARY KEY (user_id, id),
  CHECK (ends_at IS NULL OR start_at IS NULL OR ends_at > start_at),
  FOREIGN KEY (user_id, goal_id)
    REFERENCES goals (user_id, id) ON DELETE RESTRICT
);

CREATE INDEX idx_tasks_user_date
  ON tasks (user_id, is_inbox, scheduled_date, status, priority);

CREATE INDEX idx_tasks_goal
  ON tasks (user_id, goal_id);

CREATE TABLE events (
  user_id    TEXT NOT NULL,
  id         TEXT NOT NULL,
  title      TEXT NOT NULL,
  starts_at  TEXT NOT NULL,
  ends_at    TEXT NOT NULL,
  all_day    INTEGER NOT NULL DEFAULT 0 CHECK (all_day IN (0,1)),
  location   TEXT,
  goal_id    TEXT,
  -- 'none' or a simple local recurrence. Expanded reads are computed by code.
  recurrence TEXT NOT NULL DEFAULT 'none' CHECK (recurrence IN ('none','daily','weekly','monthly')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, id),
  CHECK (ends_at >= starts_at),
  FOREIGN KEY (user_id, goal_id)
    REFERENCES goals (user_id, id) ON DELETE RESTRICT
);

CREATE INDEX idx_events_user_range
  ON events (user_id, starts_at, ends_at);

CREATE TABLE habits (
  user_id            TEXT NOT NULL,
  id                 TEXT NOT NULL,
  goal_id            TEXT,
  title              TEXT NOT NULL,
  cadence            TEXT NOT NULL CHECK (cadence IN ('daily','weekly')),
  target_per_period  INTEGER NOT NULL DEFAULT 1 CHECK (target_per_period BETWEEN 1 AND 7),
  status             TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused')),
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL,
  PRIMARY KEY (user_id, id),
  FOREIGN KEY (user_id, goal_id)
    REFERENCES goals (user_id, id) ON DELETE RESTRICT
);

CREATE INDEX idx_habits_user
  ON habits (user_id, status, goal_id);

CREATE TABLE habit_entries (
  user_id    TEXT NOT NULL,
  habit_id   TEXT NOT NULL,
  entry_date TEXT NOT NULL,
  done_at    TEXT NOT NULL,
  PRIMARY KEY (user_id, habit_id, entry_date),
  FOREIGN KEY (user_id, habit_id)
    REFERENCES habits (user_id, id) ON DELETE CASCADE
);
