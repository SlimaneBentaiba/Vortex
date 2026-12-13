-- Migration 0003: P1.7.0 Phase A remediation of 0002_agent_runtime.sql.
--
-- Why a new file instead of editing 0002: it cannot be proven that 0002 was never applied to any
-- database, and an applied migration must never be edited. This file is safe in BOTH cases
-- (0002 applied with or without rows, or applied fresh right before this one).
--
-- Fixes:
--   D1: task_runs had FOREIGN KEY (user_id, conversation_id) ... ON DELETE SET NULL. SQLite nulls
--       EVERY child column of a composite FK, including user_id (NOT NULL, part of the PK), so deleting
--       any conversation that had a task run failed with "NOT NULL constraint failed: task_runs.user_id".
--       New design: the FK stays (default NO ACTION, so cross-user and dangling references are still
--       rejected by the database) and a BEFORE DELETE trigger on conversations detaches only
--       conversation_id (user_id is never touched) before the FK check runs. Runs are never deleted.
--   D2: approval_requests could reference a step belonging to a different run. task_steps now has
--       UNIQUE (user_id, run_id, id) and approval_requests has a composite FK
--       (user_id, run_id, step_id) -> task_steps (user_id, run_id, id).
--
-- SQLite cannot alter an existing FK, so task_runs, task_steps and approval_requests are rebuilt.
-- Existing rows are preserved: they are copied to plain backup tables first, the three tables are
-- dropped CHILD-FIRST (so no ON DELETE CASCADE can ever remove a row that is not already backed up),
-- recreated, and refilled PARENT-FIRST. conversations and messages are not touched.

CREATE TABLE _bak_task_runs AS SELECT * FROM task_runs;
CREATE TABLE _bak_task_steps AS SELECT * FROM task_steps;
CREATE TABLE _bak_approval_requests AS SELECT * FROM approval_requests;

DROP TABLE approval_requests;
DROP TABLE task_steps;
DROP TABLE task_runs;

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
    REFERENCES conversations (user_id, id)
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
  UNIQUE (user_id, run_id, id),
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
  FOREIGN KEY (user_id, run_id, step_id)
    REFERENCES task_steps (user_id, run_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_approvals_pending
  ON approval_requests (user_id, status, requested_at DESC, id DESC);

CREATE INDEX idx_approvals_run
  ON approval_requests (user_id, run_id, requested_at ASC);

-- Refill parent-first. Explicit column lists so column order never matters.
INSERT INTO task_runs (
  user_id, id, conversation_id, request_id, objective, status, idempotency_key, max_steps,
  step_count, deadline_ms, error_json, created_at, updated_at, started_at, completed_at
)
SELECT
  user_id, id, conversation_id, request_id, objective, status, idempotency_key, max_steps,
  step_count, deadline_ms, error_json, created_at, updated_at, started_at, completed_at
FROM _bak_task_runs;

INSERT INTO task_steps (
  user_id, id, run_id, step_order, description, type, status, risk_level, tool_type,
  parameters_json, result_json, error_json, depends_on_json, attempt_count, max_attempts,
  idempotency_key, created_at, updated_at, started_at, completed_at
)
SELECT
  user_id, id, run_id, step_order, description, type, status, risk_level, tool_type,
  parameters_json, result_json, error_json, depends_on_json, attempt_count, max_attempts,
  idempotency_key, created_at, updated_at, started_at, completed_at
FROM _bak_task_steps;

INSERT INTO approval_requests (
  user_id, id, run_id, step_id, action_type, risk_level, summary, parameters_json, status,
  requested_at, expires_at, decided_at, decided_by
)
SELECT
  user_id, id, run_id, step_id, action_type, risk_level, summary, parameters_json, status,
  requested_at, expires_at, decided_at, decided_by
FROM _bak_approval_requests;

DROP TABLE _bak_approval_requests;
DROP TABLE _bak_task_steps;
DROP TABLE _bak_task_runs;

-- D1 fix: detach (never delete) runs from a conversation that is being deleted. Only conversation_id
-- is set to NULL; user_id is untouched. Fires before the FK check, so the delete then succeeds.
CREATE TRIGGER trg_conversations_detach_task_runs
BEFORE DELETE ON conversations
BEGIN
  UPDATE task_runs
     SET conversation_id = NULL
   WHERE user_id = OLD.user_id AND conversation_id = OLD.id;
END;
