// R9: voice audio cache repository on real SQLite (node:sqlite) with the full
// 0001..0011 migration chain and on REAL local D1 (workerd via Wrangler).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createVoiceRepository } from '../../worker/src/voice/repository.js';
import { VoiceError } from '../../worker/src/voice/errors.js';
import { startLocalD1, d1Available } from '../d1/d1-env.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const MIGRATIONS = [
  '0001_memory_core.sql', '0002_agent_runtime.sql', '0003_agent_runtime_fixes.sql',
  '0004_agent_runtime_limits.sql', '0005_agent_runtime_terminal_guards.sql',
  '0006_planner_schema.sql', '0007_notifications.sql', '0008_tools.sql',
  '0009_google_drive.sql', '0010_voice.sql', '0011_voice_cache_gemini.sql',
];
const KEY = 'a'.repeat(64);
const AUDIO = new TextEncoder().encode('fake-mp3-audio-bytes');
const NOW = '2026-12-15T10:00:00.000Z';

let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {
  DatabaseSync = null;
}
const sqliteSkip = DatabaseSync ? false : 'node:sqlite unavailable (needs Node >= 22.5)';

function sqliteAdapter(raw) {
  return {
    prepare(sql) {
      return {
        bind(...p) {
          return {
            async run() { return { meta: { changes: Number(raw.prepare(sql).run(...p).changes) } }; },
            async first() { return raw.prepare(sql).get(...p) ?? null; },
            async all() { return { results: raw.prepare(sql).all(...p) }; },
          };
        },
      };
    },
  };
}

const expectError = async (promise, code) => {
  await assert.rejects(promise, (err) => {
    assert.ok(err instanceof VoiceError);
    assert.equal(err.code, code);
    assert.doesNotMatch(err.message, /sqlite|D1_ERROR|constraint failed/i);
    return true;
  });
};

const sample = (overrides = {}) => ({
  cacheKey: KEY,
  provider: 'elevenlabs',
  voice: 'voice-1',
  mimeType: 'audio/mpeg',
  audio: AUDIO,
  ...overrides,
});

test('R9 SQLite: migration 0010 applies on top of 0001..0009 and enforces the same constraints', { skip: sqliteSkip }, async () => {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys = ON');
  for (const file of MIGRATIONS) raw.exec(readFileSync(join(ROOT, 'migrations', file), 'utf8'));

  let clock = NOW;
  const repo = createVoiceRepository(sqliteAdapter(raw), { now: () => clock, ttlMs: 60_000 });

  const saved = await repo.putCachedAudio('u1', sample());
  assert.equal(saved.cacheKey, KEY);
  assert.equal(saved.provider, 'elevenlabs');
  assert.equal(saved.byteLength, AUDIO.length);
  assert.equal(saved.createdAt, NOW);
  assert.equal(saved.expiresAt, '2026-12-15T10:01:00.000Z');

  const hit = await repo.getCachedAudio('u1', KEY);
  assert.equal(hit.provider, 'elevenlabs');
  assert.equal(hit.voice, 'voice-1');
  assert.equal(hit.mimeType, 'audio/mpeg');
  assert.ok(hit.audio instanceof Uint8Array);
  assert.deepEqual([...hit.audio], [...AUDIO]);
  assert.equal(hit.byteLength, AUDIO.length);

  // User isolation: the same key belongs to each user separately.
  assert.equal(await repo.getCachedAudio('u2', KEY), null);
  await repo.putCachedAudio('u2', sample({ audio: new Uint8Array([1, 2, 3]), provider: 'groq', voice: 'autumn' }));
  assert.deepEqual([...(await repo.getCachedAudio('u2', KEY)).audio], [1, 2, 3]);
  assert.deepEqual([...(await repo.getCachedAudio('u1', KEY)).audio], [...AUDIO]);

  // Upsert replaces the cached audio for the same user and key.
  await repo.putCachedAudio('u1', sample({ provider: 'groq', voice: 'autumn', mimeType: 'audio/wav', audio: new Uint8Array([9, 8]) }));
  const replaced = await repo.getCachedAudio('u1', KEY);
  assert.equal(replaced.provider, 'groq');
  assert.equal(replaced.mimeType, 'audio/wav');
  assert.deepEqual([...replaced.audio], [9, 8]);

  // Expired rows are treated as a miss and removed.
  clock = '2026-12-15T10:02:00.000Z';
  assert.equal(await repo.getCachedAudio('u2', KEY), null);
  const remaining = raw.prepare("SELECT COUNT(*) AS n FROM voice_audio_cache WHERE user_id = 'u2'").get();
  assert.equal(Number(remaining.n), 0);

  // Raw constraints: provider/mime allowlists, key length, byte bounds, expiry ordering.
  const rawInsert = ({ key = KEY, provider = 'elevenlabs', mime = 'audio/mpeg', bytes = 4, created = NOW, expires = '2027-01-01T00:00:00.000Z' } = {}) => raw.prepare(
    `INSERT INTO voice_audio_cache
       (user_id, cache_key, provider, voice, mime_type, audio_base64, byte_length, created_at, expires_at)
     VALUES ('raw', ?, ?, 'v', ?, 'YWJjZA==', ?, ?, ?)`,
  ).run(key, provider, mime, bytes, created, expires);
  rawInsert({ key: 'g'.repeat(64), provider: 'gemini' });
  assert.throws(() => rawInsert({ provider: 'other' }), /CHECK constraint failed|constraint/i);
  assert.throws(() => rawInsert({ key: 'b'.repeat(64), mime: 'audio/flac' }), /CHECK constraint failed|constraint/i);
  assert.throws(() => rawInsert({ key: 'short' }), /CHECK constraint failed|constraint/i);
  assert.throws(() => rawInsert({ key: 'c'.repeat(64), bytes: 0 }), /CHECK constraint failed|constraint/i);
  assert.throws(() => rawInsert({ key: 'd'.repeat(64), bytes: 524289 }), /CHECK constraint failed|constraint/i);
  assert.throws(() => rawInsert({ key: 'e'.repeat(64), expires: NOW }), /CHECK constraint failed|constraint/i);
  assert.deepEqual(raw.prepare('PRAGMA foreign_key_check').all(), []);
  raw.close();
});

const d1Skip = d1Available ? false : 'Wrangler unavailable; real local D1 not verified';
let d1;
let repo;

before(async () => { if (d1Available) d1 = await startLocalD1(); });
after(async () => { if (d1) await d1.stop(); });
beforeEach(async () => {
  if (!d1) return;
  await d1.reset();
  repo = createVoiceRepository(d1.db, { now: () => NOW, ttlMs: 60_000 });
});

test('R9 repository (D1): caches audio per user and misses when expired', { skip: d1Skip }, async () => {
  let clock = NOW;
  repo = createVoiceRepository(d1.db, { now: () => clock, ttlMs: 60_000 });

  const saved = await repo.putCachedAudio('uid-a', sample());
  assert.equal(saved.byteLength, AUDIO.length);
  const hit = await repo.getCachedAudio('uid-a', KEY);
  assert.equal(hit.provider, 'elevenlabs');
  assert.equal(hit.voice, 'voice-1');
  assert.equal(hit.mimeType, 'audio/mpeg');
  assert.deepEqual([...hit.audio], [...AUDIO]);
  assert.equal(await repo.getCachedAudio('uid-b', KEY), null);

  const geminiKey = 'b'.repeat(64);
  const geminiSaved = await repo.putCachedAudio('uid-gemini', sample({
    cacheKey: geminiKey, provider: 'gemini', voice: 'Erinome',
    mimeType: 'audio/wav', audio: new Uint8Array([4, 5, 6]),
  }));
  assert.equal(geminiSaved.provider, 'gemini');
  const geminiHit = await repo.getCachedAudio('uid-gemini', geminiKey);
  assert.equal(geminiHit.provider, 'gemini');
  assert.equal(geminiHit.voice, 'Erinome');
  assert.equal(geminiHit.mimeType, 'audio/wav');
  assert.deepEqual([...geminiHit.audio], [4, 5, 6]);

  const row = await d1.db.prepare('SELECT * FROM voice_audio_cache WHERE user_id = ?').bind('uid-a').first();
  assert.equal(row.byte_length, AUDIO.length);
  assert.equal(row.audio_base64, Buffer.from(AUDIO).toString('base64'));

  clock = '2026-12-15T10:02:00.000Z';
  assert.equal(await repo.getCachedAudio('uid-a', KEY), null);
  const count = await d1.db.prepare('SELECT COUNT(*) AS n FROM voice_audio_cache WHERE user_id = ?').bind('uid-a').first();
  assert.equal(Number(count.n), 0);
});

test('R9 repository (D1): upserts per user and rejects invalid input safely', { skip: d1Skip }, async () => {
  await repo.putCachedAudio('uid-a', sample());
  await repo.putCachedAudio('uid-a', sample({ provider: 'groq', voice: 'autumn', mimeType: 'audio/ogg', audio: new Uint8Array([7, 7, 7]) }));
  const hit = await repo.getCachedAudio('uid-a', KEY);
  assert.equal(hit.provider, 'groq');
  assert.equal(hit.voice, 'autumn');
  assert.equal(hit.mimeType, 'audio/ogg');
  assert.deepEqual([...hit.audio], [7, 7, 7]);

  await expectError(repo.getCachedAudio('uid-a', 'short'), 'invalid_input');
  await expectError(repo.getCachedAudio('', KEY), 'invalid_input');
  await expectError(repo.putCachedAudio('uid-a', sample({ cacheKey: 'Z'.repeat(64) })), 'invalid_input');
  await expectError(repo.putCachedAudio('uid-a', sample({ provider: 'other' })), 'invalid_input');
  await expectError(repo.putCachedAudio('uid-a', sample({ mimeType: 'audio/flac' })), 'invalid_input');
  await expectError(repo.putCachedAudio('uid-a', sample({ voice: '' })), 'invalid_input');
  await expectError(repo.putCachedAudio('uid-a', sample({ audio: new Uint8Array(0) })), 'invalid_input');
  await expectError(repo.putCachedAudio('uid-a', sample({ audio: new Uint8Array(524289) })), 'invalid_input');
  await expectError(repo.putCachedAudio('uid-a', sample({ audio: 'not-bytes' })), 'invalid_input');
});
