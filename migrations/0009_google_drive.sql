-- Migration 0009: R7 Google Drive connections.
-- Additive only. Does not modify migrations 0001..0008 or their tables.
--
-- Stores the OAuth connection for one user. The refresh token is stored ONLY
-- encrypted (AES-256-GCM in Worker code); the database never holds a plaintext
-- token. The granted scope is pinned to drive.file by a CHECK constraint.
--
-- The partial unique index allows one active (non-revoked) connection per user
-- while keeping revoked rows for the audit trail.
-- Isolation: composite primary key (user_id, id) and every query in
-- worker/src/drive/repository.js is scoped by the verified user id.

CREATE TABLE google_drive_connections (
  user_id                  TEXT NOT NULL,
  id                       TEXT NOT NULL,
  refresh_token_ciphertext TEXT NOT NULL,
  refresh_token_iv         TEXT NOT NULL,
  scope                    TEXT NOT NULL CHECK (scope = 'https://www.googleapis.com/auth/drive.file'),
  created_at               TEXT NOT NULL,
  updated_at               TEXT NOT NULL,
  revoked_at               TEXT,
  PRIMARY KEY (user_id, id),
  CHECK (length(id) BETWEEN 1 AND 100),
  CHECK (length(refresh_token_ciphertext) BETWEEN 16 AND 2048),
  CHECK (length(refresh_token_iv) BETWEEN 12 AND 64),
  CHECK (revoked_at IS NULL OR length(revoked_at) >= 10)
);

CREATE UNIQUE INDEX idx_drive_connections_active
  ON google_drive_connections (user_id)
  WHERE revoked_at IS NULL;
