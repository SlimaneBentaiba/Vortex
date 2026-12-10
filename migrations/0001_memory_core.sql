-- Migration 0001: VORTEX Memory Core (initial schema).
--
-- Rules for this folder:
--   * Every schema change is a NEW numbered file (0002_..., 0003_...). Never edit an applied migration.
--   * Migrations must not drop or rewrite user data. Destructive changes need explicit owner approval.
--   * Apply with:  npx wrangler d1 migrations apply <database-name> [--local|--remote]
--
-- Isolation: every table is keyed by (user_id, id) and every query in the repository is
-- scoped by user_id. user_id is the verified Firebase uid, never a client-supplied value.

CREATE TABLE memories (
  user_id          TEXT NOT NULL,
  id               TEXT NOT NULL,
  type             TEXT NOT NULL CHECK (type IN ('personal','goal','episodic','knowledge','behavioral')),
  key              TEXT,
  title            TEXT NOT NULL,
  content          TEXT NOT NULL,
  data             TEXT NOT NULL DEFAULT '{}',
  tags             TEXT NOT NULL DEFAULT '[]',
  status           TEXT NOT NULL CHECK (status IN ('active','pending_confirmation','superseded','archived')),
  verification     TEXT NOT NULL CHECK (verification IN ('unverified','confirmed','disputed')),
  confidence       REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  sensitivity      TEXT NOT NULL CHECK (sensitivity IN ('normal','personal','sensitive','restricted')),
  sensitivity_tags TEXT NOT NULL DEFAULT '[]',
  source           TEXT NOT NULL CHECK (source IN ('user_stated','user_confirmed','ai_inferred','imported','system')),
  created_by       TEXT NOT NULL,
  provenance       TEXT NOT NULL DEFAULT '{}',
  content_hash     TEXT NOT NULL,
  version          INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  supersedes_id    TEXT,
  superseded_by_id TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  observed_at      TEXT NOT NULL,
  expires_at       TEXT,
  archived_at      TEXT,
  confirmed_at     TEXT,
  PRIMARY KEY (user_id, id)
);

CREATE INDEX idx_memories_list        ON memories (user_id, status, type, updated_at DESC, id DESC);
CREATE INDEX idx_memories_hash        ON memories (user_id, content_hash);
CREATE INDEX idx_memories_key         ON memories (user_id, type, key, status);
CREATE INDEX idx_memories_sensitivity ON memories (user_id, sensitivity, status);
CREATE INDEX idx_memories_expiry      ON memories (user_id, expires_at) WHERE expires_at IS NOT NULL;
CREATE INDEX idx_memories_supersedes  ON memories (user_id, supersedes_id);

CREATE TABLE memory_relations (
  user_id    TEXT NOT NULL,
  id         TEXT NOT NULL,
  from_id    TEXT NOT NULL,
  to_id      TEXT NOT NULL,
  relation   TEXT NOT NULL CHECK (relation IN ('supports','contradicts','related_to','part_of','derived_from')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, id),
  UNIQUE (user_id, from_id, to_id, relation)
);

CREATE INDEX idx_relations_to ON memory_relations (user_id, to_id);

-- Append-only audit trail. Rows hold ids, action names and field NAMES only; never memory content.
-- The repository exposes no update or delete operation for this table.
CREATE TABLE memory_audit (
  user_id    TEXT NOT NULL,
  id         TEXT NOT NULL,
  memory_id  TEXT,
  action     TEXT NOT NULL,
  actor      TEXT NOT NULL,
  request_id TEXT,
  at         TEXT NOT NULL,
  details    TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (user_id, id)
);

CREATE INDEX idx_audit_user_at ON memory_audit (user_id, at DESC, id DESC);
CREATE INDEX idx_audit_memory  ON memory_audit (user_id, memory_id, at DESC);
