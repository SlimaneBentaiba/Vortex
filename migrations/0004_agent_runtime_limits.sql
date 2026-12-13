-- Migration 0004: P1.7.0 Phase B (S4 approval lifecycle, S5 request fingerprints, S6 execution limits).
-- Additive: two nullable columns, four triggers, one data backfill. No table rebuild, no data loss.
--
-- S5: request_fingerprint stores a SHA-256 of the canonical idempotent request so that the same
--     idempotency key with a DIFFERENT request is detected. NULL on legacy rows (the repository then
--     derives the fingerprint from the stored row).
-- S6: step_count / max_steps are enforced by the database in the same statement as the step INSERT,
--     so step insertion and the counter update are atomic without relying on batch semantics.
-- S4: when a run reaches a terminal state, its still-pending approvals are cancelled in the same
--     statement as the status change.

ALTER TABLE task_runs  ADD COLUMN request_fingerprint TEXT;
ALTER TABLE task_steps ADD COLUMN request_fingerprint TEXT;

-- S6: refuse a step once the run has used its budget.
CREATE TRIGGER trg_task_steps_limit
BEFORE INSERT ON task_steps
WHEN (SELECT step_count >= max_steps FROM task_runs
       WHERE user_id = NEW.user_id AND id = NEW.run_id) = 1
BEGIN
  SELECT RAISE(ABORT, 'vortex:max_steps_exceeded');
END;

-- S6: the counter is owned by the database and moves with the INSERT (same statement, same atomicity).
CREATE TRIGGER trg_task_steps_count
AFTER INSERT ON task_steps
BEGIN
  UPDATE task_runs
     SET step_count = step_count + 1, updated_at = NEW.created_at
   WHERE user_id = NEW.user_id AND id = NEW.run_id;
END;

-- S6: step_count can never be pushed past max_steps, even by raw SQL.
CREATE TRIGGER trg_task_runs_step_count_cap
BEFORE UPDATE OF step_count ON task_runs
WHEN NEW.step_count > NEW.max_steps
BEGIN
  SELECT RAISE(ABORT, 'vortex:max_steps_exceeded');
END;

-- S4: terminal run => pending approvals are cancelled (system action, decided_by stays NULL).
CREATE TRIGGER trg_task_runs_cancel_pending_approvals
AFTER UPDATE OF status ON task_runs
WHEN NEW.status IN ('completed','failed','cancelled')
 AND OLD.status NOT IN ('completed','failed','cancelled')
BEGIN
  UPDATE approval_requests
     SET status = 'cancelled', decided_at = NEW.updated_at
   WHERE user_id = NEW.user_id AND run_id = NEW.id AND status = 'pending';
END;

-- S4 backfill: pending approvals that already belong to a terminal run can no longer be decided.
UPDATE approval_requests
   SET status = 'cancelled',
       decided_at = (SELECT r.updated_at FROM task_runs r
                      WHERE r.user_id = approval_requests.user_id AND r.id = approval_requests.run_id)
 WHERE status = 'pending'
   AND EXISTS (SELECT 1 FROM task_runs r
                WHERE r.user_id = approval_requests.user_id AND r.id = approval_requests.run_id
                  AND r.status IN ('completed','failed','cancelled'));
