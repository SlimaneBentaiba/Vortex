// R9: static checks for the voice API client contract.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const client = readFileSync(join(ROOT, 'public/js/api/client.js'), 'utf8');

test('R9 client: voice API functions are exported with the expected paths', () => {
  for (const fn of ['getVoiceStatus', 'getVoiceBriefing', 'synthesizeSpeech', 'transcribeAudio']) {
    assert.ok(client.includes(`export async function ${fn}`), `client must export ${fn}`);
  }
  for (const path of [
    '/api/voice/status', '/api/voice/briefing', '/api/voice/tts', '/api/voice/transcribe',
  ]) {
    assert.ok(client.includes(path), `client must call ${path}`);
  }
});

test('R9 client: TTS returns audio metadata and falls back to browser voice safely', () => {
  const tts = client.slice(client.indexOf('export async function synthesizeSpeech'));
  const fn = tts.slice(0, tts.indexOf('export async function transcribeAudio'));
  assert.match(fn, /method: 'POST'/);
  assert.match(fn, /response\.blob\(\)/);
  assert.match(fn, /X-Voice-Provider/);
  assert.match(fn, /X-Voice-Cached/);
  assert.match(fn, /fallback: 'browser'/);
  assert.match(fn, /Content-Type': 'application\/json'/);
  assert.doesNotMatch(fn, /xi-api-key|api\.elevenlabs|api\.groq/i, 'providers are contacted only by the Worker');
});

test('R9 client: transcription uploads multipart FormData and never handles provider keys', () => {
  const stt = client.slice(client.indexOf('export async function transcribeAudio'));
  assert.match(stt, /new FormData\(\)/);
  assert.match(stt, /form\.append\('audio'/);
  assert.match(stt, /form\.append\('language'/);
  assert.doesNotMatch(stt, /multipart\/form-data/i, 'the browser must set the multipart boundary');
  assert.doesNotMatch(stt, /Authorization'\s*:/i, 'apiRequest adds authentication');
  assert.doesNotMatch(client, /ELEVENLABS_API_KEY|GROQ_API_KEY|xi-api-key|api\.elevenlabs\.io|api\.groq\.com/i);
  assert.doesNotMatch(client, /eval\s*\(|innerHTML\s*=/);
});
