// Voice audio cache repository (R9).
//
// Stores synthesized speech per user so repeated playback does not spend
// free-tier TTS quota. Only a SHA-256 cache key and audio bytes are stored;
// the plaintext text is never persisted. Every statement is scoped by the
// verified user id and raw database errors are never exposed.

import {
  VoiceError,
  VOICE_PROVIDERS,
  VOICE_MIME_TYPES,
  MAX_CACHED_AUDIO_BYTES,
} from './errors.js';

const CACHE_KEY_RE = /^[a-f0-9]{64}$/;
const VOICE_RE = /^[A-Za-z0-9_.:-]{1,100}$/;
const MAX_USER_ID = 128;
const MAX_BASE64_LENGTH = 700000;
const DEFAULT_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const invalid = (message) => new VoiceError('invalid_input', message);

function requireUserId(userId) {
  if (typeof userId !== 'string' || userId.trim().length === 0 || userId.length > MAX_USER_ID) {
    throw invalid('A valid user id is required.');
  }
  return userId;
}

function requireCacheKey(value) {
  if (typeof value !== 'string' || !CACHE_KEY_RE.test(value)) {
    throw invalid('cacheKey must be a SHA-256 hex digest.');
  }
  return value;
}

function requireProvider(value) {
  if (!VOICE_PROVIDERS.includes(value)) throw invalid('Unsupported voice provider.');
  return value;
}

function requireVoice(value) {
  if (typeof value !== 'string' || !VOICE_RE.test(value)) throw invalid('A valid voice is required.');
  return value;
}

function requireMimeType(value) {
  if (!VOICE_MIME_TYPES.includes(value)) throw invalid('Unsupported audio type.');
  return value;
}

function requireAudio(value) {
  if (!(value instanceof Uint8Array)) throw invalid('Audio bytes are required.');
  if (value.byteLength < 1 || value.byteLength > MAX_CACHED_AUDIO_BYTES) {
    throw invalid('Audio size is out of range.');
  }
  return value;
}

function bytesToBase64(bytes) {
  const chunk = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_BASE64_LENGTH) {
    throw new VoiceError('storage_error', 'Voice cache operation failed.');
  }
  try {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    throw new VoiceError('storage_error', 'Voice cache operation failed.');
  }
}

function normalizeDbError(err) {
  if (err instanceof VoiceError) return err;
  return new VoiceError('storage_error', 'Voice cache operation failed.');
}

function rowView(row) {
  if (!row) return null;
  return {
    cacheKey: row.cache_key,
    provider: row.provider,
    voice: row.voice,
    mimeType: row.mime_type,
    byteLength: Number(row.byte_length),
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

/**
 * Create a user-scoped voice audio cache repository.
 * @param {object} db - D1 database binding.
 * @param {{now?: () => string, ttlMs?: number}} [options]
 */
export function createVoiceRepository(db, { now, ttlMs = DEFAULT_TTL_MS } = {}) {
  if (!db || typeof db.prepare !== 'function') {
    throw new Error('Voice repository requires a valid D1 database binding.');
  }
  if (!Number.isInteger(ttlMs) || ttlMs < 1 || ttlMs > 365 * 24 * 60 * 60 * 1000) {
    throw new RangeError('ttlMs must be a positive bounded integer.');
  }

  const nowIso = () => {
    const value = typeof now === 'function' ? now() : new Date().toISOString();
    if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
      throw new RangeError('A valid clock value is required.');
    }
    return value;
  };

  const stmt = (sql, ...params) => {
    const bound = db.prepare(sql).bind(...params);
    return {
      async run() {
        try { return await bound.run(); } catch (err) { throw normalizeDbError(err); }
      },
      async first() {
        try { return await bound.first(); } catch (err) { throw normalizeDbError(err); }
      },
    };
  };

  async function getCachedAudio(userId, cacheKey) {
    const uid = requireUserId(userId);
    const key = requireCacheKey(cacheKey);
    const ts = nowIso();
    const row = await stmt(
      'SELECT * FROM voice_audio_cache WHERE user_id = ? AND cache_key = ?',
      uid, key,
    ).first();
    if (!row) return null;
    if (row.expires_at <= ts) {
      await stmt('DELETE FROM voice_audio_cache WHERE user_id = ? AND cache_key = ?', uid, key).run();
      return null;
    }
    const audio = base64ToBytes(row.audio_base64);
    if (audio.byteLength !== Number(row.byte_length)) {
      throw new VoiceError('storage_error', 'Voice cache operation failed.');
    }
    return {
      ...rowView(row),
      audio,
    };
  }

  async function putCachedAudio(userId, input = {}) {
    const uid = requireUserId(userId);
    const cacheKey = requireCacheKey(input.cacheKey);
    const provider = requireProvider(input.provider);
    const voice = requireVoice(input.voice);
    const mimeType = requireMimeType(input.mimeType);
    const audio = requireAudio(input.audio);
    const createdAt = nowIso();
    const expiresAt = new Date(Date.parse(createdAt) + ttlMs).toISOString();
    const audioBase64 = bytesToBase64(audio);
    if (audioBase64.length > MAX_BASE64_LENGTH) {
      throw invalid('Audio is too large to cache.');
    }

    // Opportunistic cleanup of this user's expired rows; never touches others.
    await stmt(
      'DELETE FROM voice_audio_cache WHERE user_id = ? AND expires_at <= ?',
      uid, createdAt,
    ).run();
    await stmt(
      `INSERT INTO voice_audio_cache
         (user_id, cache_key, provider, voice, mime_type, audio_base64, byte_length, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, cache_key) DO UPDATE SET
         provider = excluded.provider,
         voice = excluded.voice,
         mime_type = excluded.mime_type,
         audio_base64 = excluded.audio_base64,
         byte_length = excluded.byte_length,
         created_at = excluded.created_at,
         expires_at = excluded.expires_at`,
      uid, cacheKey, provider, voice, mimeType, audioBase64, audio.byteLength, createdAt, expiresAt,
    ).run();

    return {
      cacheKey,
      provider,
      voice,
      mimeType,
      byteLength: audio.byteLength,
      createdAt,
      expiresAt,
    };
  }

  return { getCachedAudio, putCachedAudio };
}
