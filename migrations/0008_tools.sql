-- Migration 0008: R6 tools, approvals and undo.
-- Additive only. Does not modify migrations 0001..0007 or their tables.
--
-- tool_actions is the audit and undo log for every tool the agent runs.
-- Automatic tools (task/event create and edit, reschedule apply) write one row
-- with an undo snapshot. Gated tools (delete, publish, share, message) can only
-- run after an approval_requests row is approved; the decision is recorded here.
--
-- The unique (user_id, idempotency_key) key is the replay guard: the same tool
-- call can never be applied twice for one user.
--
-- Isolation: composite primary key (user_id, id) and every query in
-- worker/src/tools/repository.js is scoped by the verified user id.
-- run_id and step_id point at the existing task_runs/task_steps records; they
-- are plain columns (no FK) so the audit log survives a run cleanup.

CREATE TABLE tool_actions (
  user_id         TEXT NOT NULL,
  id              TEXT NOT NULL,
  run_id          TEXT,
  step_id         TEXT,
  tool_type       TEXT NOT NULL,
  risk_level      TEXT NOT NULL CHECK (risk_level IN ('safe_read','internal_write','sensitive_external')),
  status          TEXT NOT NULL CHECK (status IN ('executed','approved','undone','failed')),
  summary         TEXT NOT NULL,
  parameters_json TEXT NOT NULL DEFAULT '{}',
  result_json     TEXT,
  undo_json       TEXT,
  idempotency_key TEXT,
  created_at      TEXT NOT NULL,
  undone_at       TEXT,
  PRIMARY KEY (user_id, id),
  UNIQUE (user_id, idempotency_key),
  CHECK (json_valid(parameters_json)),
  CHECK (result_json IS NULL OR json_valid(result_json)),
  CHECK (undo_json IS NULL OR json_valid(undo_json)),
  CHECK (undone_at IS NULL OR status = 'undone')
);

CREATE INDEX idx_tool_actions_user
  ON tool_actions (user_id, created_at DESC, id DESC);

CREATE INDEX idx_tool_actions_run
  ON tool_actions (user_id, run_id);
