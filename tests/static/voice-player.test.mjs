// R9: browser voice player tests (server TTS first, browser speech fallback,
// in-memory audio cache, explicit tap-to-play only, no autoplay).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createVoicePlayer } from '../../public/js/voice/player.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

function harness(overrides = {}) {
  const events = [];
  const synthesized = [];
  const urlCalls = [];
  const audios = [];
  const spoken = [];
  const statuses = [];
  const speech = {
    cancelCalls: 0,
    speak(utterance) { spoken.push(utterance); },
    cancel() { this.cancelCalls += 1; },
  };
  function SpeechSynthesisUtteranceFake(text) {
    this.text = text;
  }
  const synthesize = async (text, opts) => {
    synthesized.push({ text, opts });
    return {
      ok: true,
      audio: new Blob(['audio-bytes'], { type: 'audio/mpeg' }),
      mimeType: 'audio/mpeg',
      provider: 'elevenlabs',
      cached: false,
    };
  };
  let urlSeq = 0;
  const options = {
    synthesize,
    speechSynthesis: speech,
    SpeechSynthesisUtterance: SpeechSynthesisUtteranceFake,
    createObjectURL: () => {
      urlSeq += 1;
      const url = `blob:test-${urlSeq}`;
      urlCalls.push(['create', url]);
      return url;
    },
    revokeObjectURL: (url) => { urlCalls.push(['revoke', url]); },
    createAudio: (src) => {
      const audio = {
        src,
        played: 0,
        paused: 0,
        listeners: {},
        play() {
          this.played += 1;
          events.push(['play', src]);
          return Promise.resolve();
        },
        pause() {
          this.paused += 1;
          events.push(['pause']);
        },
        addEventListener(type, fn) { this.listeners[type] = fn; },
      };
      audios.push(audio);
      return audio;
    },
    onStatus: (message) => statuses.push(message),
    ...overrides,
  };
  const player = createVoicePlayer(options);
  return { player, events, synthesized, urlCalls, audios, spoken, statuses, speech, options };
}

test('R9 player: speaks server audio, caches it in memory and stops cleanly', async () => {
  const h = harness();
  assert.equal(h.player.isSpeaking(), false);

  const first = await h.player.speak('Hello there', { kind: 'reply' });
  assert.deepEqual(first, {
    ok: true, source: 'server', provider: 'elevenlabs', cached: false,
  });
  assert.equal(h.synthesized.length, 1);
  assert.deepEqual(h.synthesized[0], { text: 'Hello there', opts: { kind: 'reply' } });
  assert.equal(h.audios.length, 1);
  assert.equal(h.audios[0].src, 'blob:test-1');
  assert.equal(h.audios[0].played, 1);
  assert.equal(h.spoken.length, 0, 'server audio must not trigger browser speech');
  assert.equal(h.player.isSpeaking(), true);

  // Same text uses the in-memory cache and does not call TTS again.
  const second = await h.player.speak('Hello there');
  assert.equal(h.synthesized.length, 1);
  assert.equal(second.ok, true);
  assert.equal(second.cached, true);
  assert.equal(h.audios.length, 2);
  assert.equal(h.audios[0].paused, 1, 'starting a new utterance stops the previous audio');
  assert.ok(h.urlCalls.some(([type, url]) => type === 'revoke' && url === 'blob:test-1'));

  // A different text calls TTS again.
  await h.player.speak('Another reply');
  assert.equal(h.synthesized.length, 2);
  assert.equal(h.audios.length, 3);

  h.player.stop();
  assert.equal(h.audios[2].paused, 1);
  assert.equal(h.player.isSpeaking(), false);
  assert.ok(h.urlCalls.some(([type, url]) => type === 'revoke' && url === 'blob:test-3'));
});

test('R9 player: ignores empty text and never calls a provider directly', async () => {
  const h = harness();
  for (const text of ['', '   ', null, undefined, 123]) {
    const result = await h.player.speak(text);
    assert.equal(result.ok, false);
    assert.equal(result.error, 'invalid_input');
  }
  assert.equal(h.synthesized.length, 0);
  assert.equal(h.audios.length, 0);
  assert.equal(h.spoken.length, 0);

  const source = readFileSync(join(ROOT, 'public/js/voice/player.js'), 'utf8');
  assert.match(source, /export function createVoicePlayer/);
  assert.doesNotMatch(source, /autoplay/i, 'audio must never autoplay');
  assert.doesNotMatch(source, /api\.elevenlabs|api\.groq|ELEVENLABS|GROQ_API_KEY|xi-api-key/i);
  assert.doesNotMatch(source, /fetch\s*\(/, 'the player uses the injected API client');
  assert.doesNotMatch(source, /eval\s*\(|innerHTML\s*=/);
});

test('R9 player: falls back to browser speech when quota is exhausted or TTS fails', async () => {
  const h = harness({
    synthesize: async () => ({ ok: false, error: 'quota_exhausted', fallback: 'browser' }),
  });
  const result = await h.player.speak('Briefing text', { kind: 'briefing' });
  assert.deepEqual(result, { ok: true, source: 'browser', fallback: true });
  assert.equal(h.spoken.length, 1);
  assert.equal(h.spoken[0].text, 'Briefing text');
  assert.equal(h.audios.length, 0);
  assert.match(h.statuses.at(-1), /browser voice/i);

  // Server unreachable / throwing also degrades gracefully.
  const throwing = harness({ synthesize: async () => { throw new Error('network'); } });
  const result2 = await throwing.player.speak('Second try');
  assert.equal(result2.ok, true);
  assert.equal(result2.source, 'browser');
  assert.equal(throwing.spoken[0].text, 'Second try');

  // Unconfigured TTS without a synthesize function also uses browser speech.
  const noClient = harness({ synthesize: undefined });
  const result3 = await noClient.player.speak('No server');
  assert.equal(result3.ok, true);
  assert.equal(result3.source, 'browser');
  assert.equal(noClient.spoken[0].text, 'No server');
});

test('R9 player: reports a safe failure when neither server audio nor browser speech is available', async () => {
  const h = harness({
    synthesize: async () => ({ ok: false, error: 'tts_unavailable', fallback: 'browser' }),
    speechSynthesis: null,
    SpeechSynthesisUtterance: null,
  });
  const result = await h.player.speak('Hello');
  assert.equal(result.ok, false);
  assert.equal(result.error, 'tts_unavailable');
  assert.match(h.statuses.at(-1), /not available/i);

  const noUtterance = harness({
    SpeechSynthesisUtterance: null,
    synthesize: async () => ({ ok: false, error: 'tts_unavailable' }),
  });
  const result2 = await noUtterance.player.speak('Hello');
  assert.equal(result2.ok, false);
  assert.equal(result2.error, 'tts_unavailable');
});

test('R9 player: cache is bounded and evicts the oldest audio', async () => {
  const h = harness({ maxCacheEntries: 2 });
  await h.player.speak('one');
  await h.player.speak('two');
  await h.player.speak('three');
  assert.equal(h.synthesized.length, 3);
  await h.player.speak('two');
  assert.equal(h.synthesized.length, 3, 'recent entry is still cached');
  await h.player.speak('one');
  assert.equal(h.synthesized.length, 4, 'oldest entry was evicted');
});

test('R9 player: stop cancels stale async speech and browser speech', async () => {
  let resolveSpeech;
  const h = harness({
    synthesize: () => new Promise((resolve) => { resolveSpeech = resolve; }),
  });
  const pending = h.player.speak('Slow reply');
  h.player.stop();
  resolveSpeech({
    ok: true,
    audio: new Blob(['x'], { type: 'audio/mpeg' }),
    mimeType: 'audio/mpeg',
    provider: 'elevenlabs',
  });
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.error, 'cancelled');
  assert.equal(h.audios.length, 0, 'stale audio must not play after stop');

  const browser = harness({ synthesize: async () => ({ ok: false, error: 'tts_unavailable' }) });
  await browser.player.speak('Read this');
  assert.equal(browser.spoken.length, 1);
  browser.player.stop();
  assert.equal(browser.speech.cancelCalls >= 1, true);
});

test('R9 player: playback errors fall back to browser voice unless blocked by autoplay policy', async () => {
  const failedAudio = harness({
    createAudio: () => ({
      src: '',
      play: () => Promise.reject(new Error('decode failed')),
      pause: () => {},
      addEventListener: () => {},
    }),
  });
  const result = await failedAudio.player.speak('Hello');
  assert.equal(result.ok, true);
  assert.equal(result.source, 'browser');
  assert.equal(failedAudio.spoken[0].text, 'Hello');

  const blocked = harness({
    createAudio: () => ({
      src: '',
      play: () => Promise.reject(Object.assign(new Error('blocked'), { name: 'NotAllowedError' })),
      pause: () => {},
      addEventListener: () => {},
    }),
  });
  const blockedResult = await blocked.player.speak('Hello');
  assert.equal(blockedResult.ok, false);
  assert.equal(blockedResult.error, 'playback_blocked');
  assert.equal(blocked.spoken.length, 0, 'must not retry speech without a user gesture');
  assert.match(blocked.statuses.at(-1), /tap the speaker/i);
});
