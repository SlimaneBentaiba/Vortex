-- Migration 0012: allow the full Google Drive OAuth scope on stored connections.
-- Rebuilds google_drive_connections so the CHECK accepts both the new full
-- Drive scope and the legacy drive.file scope (old tokens stay readable so the
-- UI can ask the user to reconnect). Existing rows are copied unchanged.

CREATE TABLE google_drive_connections_new (
  user_id                  TEXT NOT NULL,
  id                       TEXT NOT NULL,
  refresh_token_ciphertext TEXT NOT NULL,
  refresh_token_iv         TEXT NOT NULL,
  scope                    TEXT NOT NULL CHECK (scope IN (
    'https://www.googleapis.com/auth/drive',
    'https://www.googleapis.com/auth/drive.file'
  )),
  created_at               TEXT NOT NULL,
  updated_at               TEXT NOT NULL,
  revoked_at               TEXT,
  PRIMARY KEY (user_id, id),
  CHECK (length(id) BETWEEN 1 AND 100),
  CHECK (length(refresh_token_ciphertext) BETWEEN 16 AND 2048),
  CHECK (length(refresh_token_iv) BETWEEN 12 AND 64),
  CHECK (revoked_at IS NULL OR length(revoked_at) >= 10)
);

INSERT INTO google_drive_connections_new
  (user_id, id, refresh_token_ciphertext, refresh_token_iv, scope, created_at, updated_at, revoked_at)
SELECT user_id, id, refresh_token_ciphertext, refresh_token_iv, scope, created_at, updated_at, revoked_at
FROM google_drive_connections;

DROP TABLE google_drive_connections;

ALTER TABLE google_drive_connections_new RENAME TO google_drive_connections;

CREATE UNIQUE INDEX idx_drive_connections_active
  ON google_drive_connections (user_id)
  WHERE revoked_at IS NULL;
