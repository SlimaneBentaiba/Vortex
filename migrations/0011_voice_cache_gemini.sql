-- Migration 0011: allow Gemini in the voice audio cache provider allowlist.
-- Additive rebuild required because SQLite cannot alter an existing CHECK in place.
-- Copies all existing rows, replaces the table, and recreates the expiry index.

CREATE TABLE voice_audio_cache_new (
  user_id      TEXT NOT NULL,
  cache_key    TEXT NOT NULL,
  provider     TEXT NOT NULL CHECK (provider IN ('gemini','elevenlabs','groq')),
  voice        TEXT NOT NULL,
  mime_type    TEXT NOT NULL CHECK (mime_type IN ('audio/mpeg','audio/wav','audio/ogg')),
  audio_base64 TEXT NOT NULL,
  byte_length  INTEGER NOT NULL CHECK (byte_length BETWEEN 1 AND 524288),
  created_at   TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  PRIMARY KEY (user_id, cache_key),
  CHECK (length(cache_key) = 64),
  CHECK (length(voice) BETWEEN 1 AND 100),
  CHECK (length(audio_base64) BETWEEN 4 AND 700000),
  CHECK (length(created_at) >= 10 AND length(expires_at) >= 10),
  CHECK (expires_at > created_at)
);

INSERT INTO voice_audio_cache_new
  (user_id, cache_key, provider, voice, mime_type, audio_base64, byte_length, created_at, expires_at)
SELECT
  user_id, cache_key, provider, voice, mime_type, audio_base64, byte_length, created_at, expires_at
FROM voice_audio_cache;

DROP TABLE voice_audio_cache;

ALTER TABLE voice_audio_cache_new RENAME TO voice_audio_cache;

CREATE INDEX idx_voice_audio_cache_expiry
  ON voice_audio_cache (user_id, expires_at);
