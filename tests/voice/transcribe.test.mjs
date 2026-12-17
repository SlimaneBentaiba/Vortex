// R9: Groq Whisper transcription client tests (validation, multipart upload,
// response parsing and graceful failure mapping).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  createTranscriptionService,
  getSttStatus,
  normalizeTranscribeMime,
  MAX_TRANSCRIBE_BYTES,
  MAX_TRANSCRIBE_TEXT_CHARS,
  DEFAULT_TRANSCRIBE_MODEL,
} from '../../worker/src/voice/transcribe.js';
import { VoiceError } from '../../worker/src/voice/errors.js';

const ENV = { GROQ_API_KEY: 'groq-secret-key' };
const BYTES = new Uint8Array([1, 2, 3, 4, 5]);

function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init, calls.length);
  };
  fn.calls = calls;
  return fn;
}

const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json' },
});

const expectVoiceError = async (promise, code, status = null) => {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof VoiceError);
    assert.equal(error.code, code);
    if (status !== null) assert.equal(error.status, status);
    assert.doesNotMatch(error.message, /groq-secret|secret|sqlite|D1_ERROR/i);
    return true;
  });
};

test('R9 STT status reports Groq availability without secrets', () => {
  assert.deepEqual(getSttStatus({}), {
    provider: null,
    model: null,
    maxAudioBytes: MAX_TRANSCRIBE_BYTES,
    maxTextChars: MAX_TRANSCRIBE_TEXT_CHARS,
  });
  const configured = getSttStatus(ENV);
  assert.equal(configured.provider, 'groq');
  assert.equal(configured.model, DEFAULT_TRANSCRIBE_MODEL);
  assert.equal(configured.maxAudioBytes, MAX_TRANSCRIBE_BYTES);
  assert.equal(JSON.stringify(configured).includes('secret'), false);
  assert.equal(getSttStatus({ GROQ_API_KEY: 'k', GROQ_TRANSCRIBE_MODEL: 'whisper-large-v3' }).model, 'whisper-large-v3');
  assert.equal(getSttStatus({ GROQ_API_KEY: 'k', GROQ_TRANSCRIBE_MODEL: 'bad model!' }).model, DEFAULT_TRANSCRIBE_MODEL);
});

test('R9 STT MIME normalization accepts recorder formats and rejects others', () => {
  assert.equal(normalizeTranscribeMime('audio/webm;codecs=opus'), 'audio/webm');
  assert.equal(normalizeTranscribeMime('audio/ogg; codecs=opus'), 'audio/ogg');
  assert.equal(normalizeTranscribeMime('audio/mp4'), 'audio/mp4');
  assert.equal(normalizeTranscribeMime('audio/x-m4a'), 'audio/mp4');
  assert.equal(normalizeTranscribeMime('audio/mpeg'), 'audio/mpeg');
  assert.equal(normalizeTranscribeMime('audio/mp3'), 'audio/mpeg');
  assert.equal(normalizeTranscribeMime('audio/wav'), 'audio/wav');
  assert.equal(normalizeTranscribeMime('audio/x-wav'), 'audio/wav');
  for (const bad of ['', 'audio/flac', 'video/webm', 'application/json', null]) {
    assert.equal(normalizeTranscribeMime(bad), null, String(bad));
  }
});

test('R9 STT validates audio, language and configuration before fetching', async () => {
  const fetchImpl = fakeFetch(() => assert.fail('must not fetch'));
  const service = createTranscriptionService(ENV, { fetchImpl });

  for (const input of [
    null,
    {},
    { bytes: new Uint8Array(0), mimeType: 'audio/webm' },
    { bytes: 'nope', mimeType: 'audio/webm' },
    { bytes: BYTES, mimeType: 'video/webm' },
    { bytes: BYTES, mimeType: 'audio/webm', language: 'arabic' },
    { bytes: new Uint8Array(MAX_TRANSCRIBE_BYTES + 1), mimeType: 'audio/webm' },
  ]) {
    await expectVoiceError(service.transcribe(input), 'invalid_input', 400);
  }
  assert.equal(fetchImpl.calls.length, 0);

  const unconfigured = createTranscriptionService({}, { fetchImpl });
  await expectVoiceError(
    unconfigured.transcribe({ bytes: BYTES, mimeType: 'audio/webm' }),
    'stt_unavailable',
    503,
  );
  assert.equal(fetchImpl.calls.length, 0);
});

test('R9 STT uploads multipart audio to Groq Whisper and returns trimmed text', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse({ text: '  Salam,   kifash nqdar n3awnek?  ' }));
  const service = createTranscriptionService(ENV, { fetchImpl });

  const result = await service.transcribe({ bytes: BYTES, mimeType: 'audio/webm;codecs=opus' });
  assert.equal(result.provider, 'groq');
  assert.equal(result.model, DEFAULT_TRANSCRIBE_MODEL);
  assert.equal(result.text, 'Salam, kifash nqdar n3awnek?');
  assert.equal(fetchImpl.calls.length, 1);

  const call = fetchImpl.calls[0];
  assert.equal(call.url, 'https://api.groq.com/openai/v1/audio/transcriptions');
  assert.equal(call.init.method, 'POST');
  assert.equal(call.init.headers.Authorization, 'Bearer groq-secret-key');
  assert.equal(call.init.headers['Content-Type'], undefined, 'fetch must set the multipart boundary');
  assert.ok(call.init.body instanceof FormData);
  assert.equal(call.init.body.get('model'), DEFAULT_TRANSCRIBE_MODEL);
  assert.equal(call.init.body.get('response_format'), 'json');
  assert.equal(call.init.body.get('language'), null);
  const file = call.init.body.get('file');
  assert.equal(file.name, 'voice.webm');
  assert.equal(file.type, 'audio/webm');
  assert.deepEqual([...new Uint8Array(await file.arrayBuffer())], [...BYTES]);
  // The API key and raw audio are never put in the URL.
  assert.equal(call.url.includes('groq-secret'), false);
  assert.equal(call.url.includes('audio/webm'), false);
});

test('R9 STT supports language hint, m4a file naming and model override', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse({ text: 'Merhba' }));
  const service = createTranscriptionService(
    { GROQ_API_KEY: 'k', GROQ_TRANSCRIBE_MODEL: 'whisper-large-v3' },
    { fetchImpl },
  );
  const result = await service.transcribe({
    bytes: BYTES, mimeType: 'audio/x-m4a', language: 'AR',
  });
  assert.equal(result.text, 'Merhba');
  assert.equal(result.model, 'whisper-large-v3');
  const form = fetchImpl.calls[0].init.body;
  assert.equal(form.get('model'), 'whisper-large-v3');
  assert.equal(form.get('language'), 'ar');
  assert.equal(form.get('file').name, 'voice.m4a');
  assert.equal(form.get('file').type, 'audio/mp4');

  for (const [mime, name] of [
    ['audio/ogg', 'voice.ogg'], ['audio/mp4', 'voice.m4a'],
    ['audio/mpeg', 'voice.mp3'], ['audio/wav', 'voice.wav'],
  ]) {
    const f = fakeFetch(() => jsonResponse({ text: 'ok' }));
    const s = createTranscriptionService(ENV, { fetchImpl: f });
    await s.transcribe({ bytes: BYTES, mimeType: mime });
    assert.equal(f.calls[0].init.body.get('file').name, name, mime);
  }
});

test('R9 STT rejects empty transcripts and malformed responses safely', async () => {
  const empty = fakeFetch(() => jsonResponse({ text: '   ' }));
  await expectVoiceError(
    createTranscriptionService(ENV, { fetchImpl: empty }).transcribe({ bytes: BYTES, mimeType: 'audio/webm' }),
    'no_speech',
    422,
  );

  const missing = fakeFetch(() => jsonResponse({ nope: true }));
  await expectVoiceError(
    createTranscriptionService(ENV, { fetchImpl: missing }).transcribe({ bytes: BYTES, mimeType: 'audio/webm' }),
    'no_speech',
    422,
  );

  const badJson = fakeFetch(() => new Response('not json', { status: 200 }));
  await expectVoiceError(
    createTranscriptionService(ENV, { fetchImpl: badJson }).transcribe({ bytes: BYTES, mimeType: 'audio/webm' }),
    'transcription_failed',
    503,
  );

  const longText = fakeFetch(() => jsonResponse({ text: 'a'.repeat(MAX_TRANSCRIBE_TEXT_CHARS + 50) }));
  const longResult = await createTranscriptionService(ENV, { fetchImpl: longText })
    .transcribe({ bytes: BYTES, mimeType: 'audio/webm' });
  assert.equal(longResult.text.length, MAX_TRANSCRIBE_TEXT_CHARS);
});

test('R9 STT maps provider failures without leaking secrets or bodies', async () => {
  const cases = [
    [401, { error: 'bad key' }, 'stt_unavailable', 503],
    [403, { error: 'forbidden' }, 'stt_unavailable', 503],
    [429, { error: 'rate' }, 'rate_limited', 429],
    [429, { error: 'quota_exceeded' }, 'quota_exhausted', 429],
    [401, { detail: { status: 'quota_exceeded' } }, 'quota_exhausted', 429],
    [400, { error: 'bad format' }, 'invalid_input', 400],
    [413, { error: 'too big' }, 'invalid_input', 400],
    [500, { error: 'oops' }, 'transcription_failed', 503],
    [503, { error: 'down' }, 'transcription_failed', 503],
  ];
  for (const [status, body, code, expectedStatus] of cases) {
    const fetchImpl = fakeFetch(() => jsonResponse(body, status));
    const service = createTranscriptionService(ENV, { fetchImpl });
    await assert.rejects(
      service.transcribe({ bytes: BYTES, mimeType: 'audio/webm' }),
      (error) => {
        assert.ok(error instanceof VoiceError);
        assert.equal(error.code, code, `HTTP ${status} ${JSON.stringify(body)}`);
        assert.equal(error.status, expectedStatus);
        assert.doesNotMatch(error.message, /groq-secret|secret|bad format|oops|down/i);
        return true;
      },
    );
  }

  const network = fakeFetch(() => { throw new TypeError('network down'); });
  await expectVoiceError(
    createTranscriptionService(ENV, { fetchImpl: network }).transcribe({ bytes: BYTES, mimeType: 'audio/webm' }),
    'transcription_failed',
    503,
  );

  const hanging = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
  });
  await expectVoiceError(
    createTranscriptionService(ENV, { fetchImpl: hanging, timeoutMs: 10 })
      .transcribe({ bytes: BYTES, mimeType: 'audio/webm' }),
    'transcription_failed',
    503,
  );
});
