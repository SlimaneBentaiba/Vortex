-- Migration 0002: VORTEX Agent Runtime Infrastructure (P1.7.0).
--
-- Additive migration. Never modifies 0001_memory_core.sql or existing tables.
-- Rules for this folder:
--   * Every schema change is a NEW numbered file (0003_..., 0004_...).
--   * Migrations must not drop or rewrite user data.
--   * Apply with:  npx wrangler d1 migrations apply <database-name> [--local|--remote]
--
-- Isolation: every table uses composite primary key (user_id, id) and every query
-- in task-repository.js is strictly scoped by user_id (verified Firebase uid).

CREATE TABLE conversations (
  user_id     TEXT NOT NULL,
  id          TEXT NOT NULL,
  title       TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  archived_at TEXT,
  PRIMARY KEY (user_id, id)
);

CREATE INDEX idx_conversations_list
  ON conversations (user_id, archived_at, updated_at DESC, id DESC);

CREATE TABLE messages (
  user_id         TEXT NOT NULL,
  id              TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  role            TEXT NOT NULL CHECK (role IN ('user','assistant','system')),
  content         TEXT NOT NULL,
  provider        TEXT,
  model           TEXT,
  request_id      TEXT,
  created_at      TEXT NOT NULL,
  PRIMARY KEY (user_id, id),
  FOREIGN KEY (user_id, conversation_id)
    REFERENCES conversations (user_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_messages_conversation
  ON messages (user_id, conversation_id, created_at ASC, id ASC);

CREATE TABLE task_runs (
  user_id         TEXT NOT NULL,
  id              TEXT NOT NULL,
  conversation_id TEXT,
  request_id      TEXT,
  objective       TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('pending','running','waiting_approval','completed','failed','cancelled')),
  idempotency_key TEXT,
  max_steps       INTEGER NOT NULL DEFAULT 20 CHECK (max_steps >= 1 AND max_steps <= 20),
  step_count      INTEGER NOT NULL DEFAULT 0 CHECK (step_count >= 0),
  deadline_ms     INTEGER CHECK (deadline_ms IS NULL OR (deadline_ms >= 1000 AND deadline_ms <= 60000)),
  error_json      TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  started_at      TEXT,
  completed_at    TEXT,
  PRIMARY KEY (user_id, id),
  FOREIGN KEY (user_id, conversation_id)
    REFERENCES conversations (user_id, id) ON DELETE SET NULL
);

CREATE INDEX idx_task_runs_list
  ON task_runs (user_id, status, updated_at DESC, id DESC);

CREATE INDEX idx_task_runs_conversation
  ON task_runs (user_id, conversation_id, created_at DESC)
  WHERE conversation_id IS NOT NULL;

CREATE UNIQUE INDEX idx_task_runs_idempotency
  ON task_runs (user_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE TABLE task_steps (
  user_id         TEXT NOT NULL,
  id              TEXT NOT NULL,
  run_id          TEXT NOT NULL,
  step_order      INTEGER NOT NULL CHECK (step_order >= 0),
  description     TEXT NOT NULL,
  type            TEXT NOT NULL CHECK (type IN ('reasoning','information_retrieval','memory_retrieval','tool_request','clarification','response_generation')),
  status          TEXT NOT NULL CHECK (status IN ('pending','running','waiting_approval','completed','failed','cancelled')),
  risk_level      TEXT NOT NULL DEFAULT 'safe_read' CHECK (risk_level IN ('safe_read','internal_write','sensitive_external')),
  tool_type       TEXT,
  parameters_json TEXT NOT NULL DEFAULT '{}',
  result_json     TEXT,
  error_json      TEXT,
  depends_on_json TEXT NOT NULL DEFAULT '[]',
  attempt_count   INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts    INTEGER NOT NULL DEFAULT 3 CHECK (max_attempts >= 1 AND max_attempts <= 3),
  idempotency_key TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  started_at      TEXT,
  completed_at    TEXT,
  PRIMARY KEY (user_id, id),
  FOREIGN KEY (user_id, run_id)
    REFERENCES task_runs (user_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_task_steps_run
  ON task_steps (user_id, run_id, step_order ASC, id ASC);

CREATE UNIQUE INDEX idx_task_steps_idempotency
  ON task_steps (user_id, run_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE TABLE approval_requests (
  user_id         TEXT NOT NULL,
  id              TEXT NOT NULL,
  run_id          TEXT NOT NULL,
  step_id         TEXT NOT NULL,
  action_type     TEXT NOT NULL,
  risk_level      TEXT NOT NULL CHECK (risk_level IN ('safe_read','internal_write','sensitive_external')),
  summary         TEXT NOT NULL,
  parameters_json TEXT NOT NULL DEFAULT '{}',
  status          TEXT NOT NULL CHECK (status IN ('pending','approved','denied','expired','cancelled')),
  requested_at    TEXT NOT NULL,
  expires_at      TEXT,
  decided_at      TEXT,
  decided_by      TEXT,
  PRIMARY KEY (user_id, id),
  FOREIGN KEY (user_id, run_id)
    REFERENCES task_runs (user_id, id) ON DELETE CASCADE,
  FOREIGN KEY (user_id, step_id)
    REFERENCES task_steps (user_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_approvals_pending
  ON approval_requests (user_id, status, requested_at DESC, id DESC);

CREATE INDEX idx_approvals_run
  ON approval_requests (user_id, run_id, requested_at ASC);
