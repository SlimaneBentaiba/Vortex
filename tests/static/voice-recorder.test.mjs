// R9: browser voice recorder tests (MediaRecorder -> Worker transcription).
// Uses injected MediaRecorder/getUserMedia fakes: no real microphone needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createVoiceRecorder } from '../../public/js/voice/recorder.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

function harness(overrides = {}) {
  const instances = [];
  const tracks = [];
  const constraints = [];
  const transcribed = [];
  const transcripts = [];
  const errors = [];
  const states = [];
  const timers = [];
  let timerSeq = 0;

  const getUserMedia = async (opts) => {
    constraints.push(opts);
    const track = {
      stopped: 0,
      stop() { this.stopped += 1; },
    };
    tracks.push(track);
    return { getTracks: () => [track] };
  };

  class FakeMediaRecorder {
    static isTypeSupported(type) {
      return type === 'audio/webm;codecs=opus' || type === 'audio/webm';
    }

    constructor(stream, options = {}) {
      this.stream = stream;
      this.mimeType = options.mimeType || 'audio/webm';
      this.state = 'inactive';
      this.chunks = [];
      this.ondataavailable = null;
      this.onstop = null;
      this.onerror = null;
      this.starts = 0;
      this.stops = 0;
      instances.push(this);
    }

    start() {
      this.state = 'recording';
      this.starts += 1;
    }

    emit(bytes = [1, 2, 3, 4]) {
      this.chunks.push(new Blob([new Uint8Array(bytes)], { type: this.mimeType }));
      this.ondataavailable?.({ data: this.chunks.at(-1) });
    }

    stop() {
      this.state = 'inactive';
      this.stops += 1;
      this.ondataavailable?.({ data: new Blob([new Uint8Array([7, 8])], { type: this.mimeType }) });
      this.onstop?.();
    }
  }

  const transcribe = async (blob, opts) => {
    transcribed.push({ blob, opts });
    return { ok: true, text: ' Salam ', provider: 'groq' };
  };

  const options = {
    getUserMedia,
    MediaRecorder: FakeMediaRecorder,
    transcribe,
    onTranscript: (text) => transcripts.push(text),
    onError: (message, code) => errors.push({ message, code }),
    onStateChange: (state) => states.push(state),
    maxDurationMs: 5000,
    setTimeoutFn: (fn, ms) => {
      timerSeq += 1;
      const handle = { id: timerSeq, fn, ms, cleared: false };
      timers.push(handle);
      return handle;
    },
    clearTimeoutFn: (handle) => {
      if (handle) handle.cleared = true;
    },
    ...overrides,
  };

  const recorder = createVoiceRecorder(options);
  return {
    recorder, instances, tracks, constraints, transcribed, transcripts, errors,
    states, timers, options,
  };
}

test('R9 recorder: reports support and fails safely when MediaRecorder is unavailable', async () => {
  const h = harness({ MediaRecorder: null });
  assert.equal(h.recorder.isSupported(), false);
  assert.equal(h.recorder.getState(), 'idle');
  const result = await h.recorder.start();
  assert.deepEqual(result, { ok: false, error: 'unsupported' });
  assert.equal(h.errors.length, 1);
  assert.equal(h.errors[0].code, 'unsupported');
  assert.match(h.errors[0].message, /not supported/i);
  assert.equal(h.constraints.length, 0);
  assert.equal(h.recorder.isRecording(), false);

  const noMic = harness({ getUserMedia: null });
  assert.equal(noMic.recorder.isSupported(), false);
  assert.equal((await noMic.recorder.start()).error, 'unsupported');
});

test('R9 recorder: records audio, stops tracks and sends the clip for transcription', async () => {
  const h = harness();
  assert.equal(h.recorder.isSupported(), true);
  const started = await h.recorder.start();
  assert.deepEqual(started, { ok: true });
  assert.deepEqual(h.constraints, [{ audio: true }]);
  assert.equal(h.instances.length, 1);
  assert.equal(h.instances[0].starts, 1);
  assert.equal(h.instances[0].mimeType, 'audio/webm;codecs=opus');
  assert.equal(h.recorder.isRecording(), true);
  assert.equal(h.recorder.getState(), 'recording');
  assert.equal(h.timers.length, 1);
  assert.equal(h.timers[0].ms, 5000);

  const again = await h.recorder.start();
  assert.deepEqual(again, { ok: false, error: 'already_recording' });
  assert.equal(h.instances.length, 1);

  const stopped = h.recorder.stop();
  assert.deepEqual(stopped, { ok: true });
  assert.equal(h.tracks[0].stopped, 1);
  assert.equal(h.timers[0].cleared, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.transcribed.length, 1);
  const { blob, opts } = h.transcribed[0];
  assert.equal(blob.type, 'audio/webm;codecs=opus');
  assert.equal(blob.size > 0, true);
  assert.equal(opts, undefined);
  assert.deepEqual(h.transcripts, ['Salam']);
  assert.equal(h.errors.length, 0);
  assert.deepEqual(h.states, ['recording', 'processing', 'idle']);
  assert.equal(h.recorder.getState(), 'idle');
  assert.equal(h.recorder.isRecording(), false);

  const stopIdle = h.recorder.stop();
  assert.deepEqual(stopIdle, { ok: false, error: 'not_recording' });
  // Tracks are never stopped twice.
  assert.equal(h.tracks[0].stopped, 1);
});

test('R9 recorder: forwards an optional language hint to transcription', async () => {
  const h = harness();
  await h.recorder.start({ language: 'ar' });
  h.instances[0].emit();
  h.recorder.stop();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.transcribed[0].opts, { language: 'ar' });
  assert.equal(h.transcribed[0].blob.size, 6);
  assert.deepEqual(h.transcripts, ['Salam']);
});

test('R9 recorder: maps microphone permission and device errors to safe messages', async () => {
  const cases = [
    ['NotAllowedError', 'permission_denied', /permission/i],
    ['SecurityError', 'permission_denied', /permission/i],
    ['NotFoundError', 'no_microphone', /no microphone/i],
    ['DevicesNotFoundError', 'no_microphone', /no microphone/i],
    ['NotReadableError', 'microphone_busy', /busy|unavailable/i],
    ['TypeError', 'recorder_unavailable', /microphone/i],
  ];
  for (const [name, code, pattern] of cases) {
    const h = harness({
      getUserMedia: async () => {
        throw Object.assign(new Error(`raw ${name} internal detail`), { name });
      },
    });
    const result = await h.recorder.start();
    assert.deepEqual(result, { ok: false, error: code }, name);
    assert.equal(h.errors.length, 1, name);
    assert.equal(h.errors[0].code, code, name);
    assert.match(h.errors[0].message, pattern, name);
    assert.doesNotMatch(h.errors[0].message, /raw |internal detail/, name);
    assert.equal(h.instances.length, 0, name);
    assert.equal(h.recorder.getState(), 'idle', name);
    assert.equal(h.tracks.length, 0, name);
  }
});

test('R9 recorder: stops automatically at the maximum duration', async () => {
  const h = harness({ maxDurationMs: 8000 });
  await h.recorder.start();
  assert.equal(h.timers.length, 1);
  assert.equal(h.timers[0].ms, 8000);
  h.instances[0].emit([1, 2]);
  h.timers[0].fn();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.instances[0].stops, 1);
  assert.equal(h.tracks[0].stopped, 1);
  assert.equal(h.transcribed.length, 1);
  assert.deepEqual(h.transcripts, ['Salam']);
  assert.equal(h.recorder.getState(), 'idle');
});

test('R9 recorder: maps transcription failures without losing the recording state', async () => {
  const cases = [
    [{ ok: false, error: 'no_speech' }, 'no_speech', /no speech/i],
    [{ ok: false, error: 'rate_limited' }, 'rate_limited', /busy/i],
    [{ ok: false, error: 'quota_exhausted' }, 'quota_exhausted', /busy/i],
    [{ ok: false, error: 'unconfigured' }, 'unconfigured', /not available/i],
    [{ ok: false, error: 'network' }, 'network', /not available/i],
  ];
  for (const [response, code, pattern] of cases) {
    const h = harness({ transcribe: async () => response });
    await h.recorder.start();
    h.instances[0].emit();
    h.recorder.stop();
    // The promise resolves on a microtask; let it flush.
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(h.transcripts.length, 0, code);
    assert.equal(h.errors.length, 1, code);
    assert.equal(h.errors[0].code, code);
    assert.match(h.errors[0].message, pattern, code);
    assert.equal(h.recorder.getState(), 'idle', code);

    const throwing = harness({ transcribe: async () => { throw new Error('raw failure'); } });
    await throwing.recorder.start();
    throwing.instances[0].emit();
    throwing.recorder.stop();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(throwing.errors.length, 1);
    assert.equal(throwing.errors[0].code, 'transcription_failed');
    assert.doesNotMatch(throwing.errors[0].message, /raw failure/);
    assert.equal(throwing.recorder.getState(), 'idle');
  }

  const empty = harness({ transcribe: async () => ({ ok: true, text: '   ' }) });
  await empty.recorder.start();
  empty.instances[0].stop = function stop() { this.onstop?.(); };
  empty.recorder.stop();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(empty.errors[0].code, 'no_speech');
  assert.equal(empty.recorder.getState(), 'idle');
});

test('R9 recorder: cancel discards the clip and stops tracks', async () => {
  const h = harness();
  await h.recorder.start();
  assert.deepEqual(h.recorder.cancel(), { ok: true });
  assert.equal(h.tracks[0].stopped, 1);
  assert.equal(h.timers[0].cleared, true);
  assert.equal(h.recorder.getState(), 'idle');
  assert.equal(h.recorder.isRecording(), false);
  assert.equal(h.transcribed.length, 0);
  assert.equal(h.errors.length, 0);
  assert.deepEqual(h.states, ['recording', 'idle']);
  assert.deepEqual(h.recorder.cancel(), { ok: false, error: 'not_recording' });
});

test('R9 recorder: handles a MediaRecorder error event safely', async () => {
  const h = harness();
  await h.recorder.start();
  h.instances[0].onerror?.(new Error('raw internal'));
  assert.equal(h.errors.length, 1);
  assert.equal(h.errors[0].code, 'recording_failed');
  assert.doesNotMatch(h.errors[0].message, /raw internal/);
  assert.equal(h.tracks[0].stopped, 1);
  assert.equal(h.recorder.getState(), 'idle');
  assert.equal(h.transcribed.length, 0);
});

test('R9 recorder: source stays browser-native and never contacts providers directly', () => {
  const source = readFileSync(join(ROOT, 'public/js/voice/recorder.js'), 'utf8');
  assert.match(source, /export function createVoiceRecorder/);
  assert.match(source, /MediaRecorder/);
  assert.match(source, /getUserMedia/);
  assert.match(source, /stopTracks|\.stop\(\)/);
  assert.doesNotMatch(source, /api\.elevenlabs|api\.groq|ELEVENLABS|GROQ_API_KEY|xi-api-key/i);
  assert.doesNotMatch(source, /fetch\s*\(/, 'transcription goes through the injected API client');
  assert.doesNotMatch(source, /eval\s*\(|innerHTML\s*=/);
});
