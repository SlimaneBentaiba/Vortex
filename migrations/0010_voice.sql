-- Migration 0010: R9 voice audio cache.
-- Additive only. Does not modify migrations 0001..0009 or their tables.
--
-- Synthesized speech is cached per user so repeated playback does not spend
-- free-tier TTS quota. The cache key is a SHA-256 hex digest of the verified
-- user id, voice configuration and text; the plaintext text is never stored.
-- Audio is bounded so one row stays small (max 512 KiB of audio).
--
-- Isolation: composite primary key (user_id, cache_key) and every query in
-- worker/src/voice/repository.js is scoped by the verified user id.

CREATE TABLE voice_audio_cache (
  user_id      TEXT NOT NULL,
  cache_key    TEXT NOT NULL,
  provider     TEXT NOT NULL CHECK (provider IN ('elevenlabs','groq')),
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

CREATE INDEX idx_voice_audio_cache_expiry
  ON voice_audio_cache (user_id, expires_at);
