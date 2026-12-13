-- Migration 0005: Minimal pre-Phase-C hardening for terminal run guards.
-- Additive only. Does not modify migrations 0001..0004.
--
-- Enforces at the database level (race-safe) that:
--   1. No new task_step can be inserted into a terminal task_run.
--   2. No task_step inside a terminal task_run can transition status (except system cancel).
--   3. When a task_run becomes terminal, any steps still in waiting_approval are cancelled
--      atomically (alongside existing trg_task_runs_cancel_pending_approvals from 0004).

CREATE TRIGGER trg_task_steps_no_insert_on_terminal_run
BEFORE INSERT ON task_steps
WHEN (SELECT status IN ('completed','failed','cancelled') FROM task_runs
       WHERE user_id = NEW.user_id AND id = NEW.run_id) = 1
BEGIN
  SELECT RAISE(ABORT, 'vortex:run_terminal');
END;

CREATE TRIGGER trg_task_steps_no_update_on_terminal_run
BEFORE UPDATE OF status ON task_steps
WHEN NEW.status != 'cancelled'
 AND (SELECT status IN ('completed','failed','cancelled') FROM task_runs
       WHERE user_id = NEW.user_id AND id = NEW.run_id) = 1
BEGIN
  SELECT RAISE(ABORT, 'vortex:run_terminal');
END;

CREATE TRIGGER trg_task_runs_cancel_waiting_steps
AFTER UPDATE OF status ON task_runs
WHEN NEW.status IN ('completed','failed','cancelled')
 AND OLD.status NOT IN ('completed','failed','cancelled')
BEGIN
  UPDATE task_steps
     SET status = 'cancelled', completed_at = NEW.updated_at, updated_at = NEW.updated_at
   WHERE user_id = NEW.user_id AND run_id = NEW.id AND status = 'waiting_approval';
END;
