// R9: text-to-speech service tests (single interface with ElevenLabs primary
// and Groq Orpheus fallback, user-scoped cache, graceful degradation).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  createTtsService,
  getTtsStatus,
  MAX_TTS_TEXT_CHARS,
} from '../../worker/src/voice/tts.js';
import { VoiceError, MAX_CACHED_AUDIO_BYTES } from '../../worker/src/voice/errors.js';

const AUDIO_MP3 = new Uint8Array([0x49, 0x44, 0x33, 1, 2, 3, 4]);
const AUDIO_WAV = new Uint8Array([0x52, 0x49, 0x46, 0x46, 9, 8, 7]);

const ENV_BOTH = {
  ELEVENLABS_API_KEY: 'el-secret-key',
  ELEVENLABS_VOICE_ID: 'voice-1',
  GROQ_API_KEY: 'groq-secret-key',
  GROQ_TTS_VOICE: 'autumn',
};

function memoryRepo() {
  const rows = new Map();
  const calls = { gets: [], puts: [] };
  return {
    rows,
    calls,
    async getCachedAudio(userId, cacheKey) {
      calls.gets.push([userId, cacheKey]);
      return rows.get(`${userId}:${cacheKey}`) ?? null;
    },
    async putCachedAudio(userId, input) {
      calls.puts.push([userId, input]);
      const row = { ...input, byteLength: input.audio.byteLength };
      rows.set(`${userId}:${input.cacheKey}`, row);
      return {
        cacheKey: input.cacheKey,
        provider: input.provider,
        voice: input.voice,
        mimeType: input.mimeType,
        byteLength: input.byteLength,
        createdAt: 't',
        expiresAt: 't2',
      };
    },
  };
}

function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init, calls.length);
  };
  fn.calls = calls;
  return fn;
}

const audioResponse = (bytes, type = 'audio/mpeg', status = 200) => new Response(bytes, {
  status,
  headers: { 'Content-Type': type },
});

const expectVoiceError = async (promise, code, status = null) => {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof VoiceError);
    assert.equal(error.code, code);
    if (status !== null) assert.equal(error.status, status);
    assert.doesNotMatch(error.message, /secret|el-secret|groq-secret/i);
    assert.doesNotMatch(error.message, /sqlite|D1_ERROR|constraint failed/i);
    return true;
  });
};

test('R9 TTS status reports only configured providers and the browser fallback', () => {
  assert.deepEqual(getTtsStatus({}), {
    providers: [],
    primary: null,
    fallback: null,
    browserFallback: true,
    maxTextChars: MAX_TTS_TEXT_CHARS,
  });
  const elevenOnly = getTtsStatus({ ELEVENLABS_API_KEY: 'k' });
  assert.deepEqual(elevenOnly.providers, ['elevenlabs']);
  assert.equal(elevenOnly.primary, 'elevenlabs');
  assert.equal(elevenOnly.fallback, null);
  const groqOnly = getTtsStatus({ GROQ_API_KEY: 'k' });
  assert.deepEqual(groqOnly.providers, ['groq']);
  assert.equal(groqOnly.primary, 'groq');
  const both = getTtsStatus(ENV_BOTH);
  assert.deepEqual(both.providers, ['elevenlabs', 'groq']);
  assert.equal(both.primary, 'elevenlabs');
  assert.equal(both.fallback, 'groq');
  assert.equal(JSON.stringify(both).includes('secret'), false);
});

test('R9 TTS validates text, user and kind before any network call', async () => {
  const fetchImpl = fakeFetch(() => assert.fail('must not fetch'));
  const service = createTtsService(ENV_BOTH, { fetchImpl, repository: memoryRepo() });

  for (const input of [
    { text: '' }, { text: '   ' }, { text: 'x'.repeat(MAX_TTS_TEXT_CHARS + 1) },
    { text: 123 }, { text: 'hello', kind: 'clone' }, { text: 'bad\u0000text' },
  ]) {
    await expectVoiceError(service.synthesize('uid-a', input), 'invalid_input', 400);
  }
  await expectVoiceError(service.synthesize('', { text: 'hello' }), 'invalid_input', 400);
  await expectVoiceError(service.synthesize('x'.repeat(129), { text: 'hello' }), 'invalid_input', 400);
  assert.equal(fetchImpl.calls.length, 0);
});

test('R9 TTS uses ElevenLabs first, caches audio without storing text, and reuses the cache', async () => {
  const repo = memoryRepo();
  const fetchImpl = fakeFetch(() => audioResponse(AUDIO_MP3, 'audio/mpeg'));
  const service = createTtsService(ENV_BOTH, { fetchImpl, repository: repo });

  const first = await service.synthesize('uid-a', { text: 'Hello there' });
  assert.equal(first.provider, 'elevenlabs');
  assert.equal(first.voice, 'voice-1');
  assert.equal(first.mimeType, 'audio/mpeg');
  assert.equal(first.cached, false);
  assert.deepEqual([...first.audio], [...AUDIO_MP3]);
  assert.equal(fetchImpl.calls.length, 1);

  const call = fetchImpl.calls[0];
  assert.match(call.url, /^https:\/\/api\.elevenlabs\.io\/v1\/text-to-speech\/voice-1/);
  assert.equal(call.init.method, 'POST');
  assert.equal(call.init.headers['xi-api-key'], 'el-secret-key');
  assert.equal(JSON.parse(call.init.body).text, 'Hello there');
  assert.equal(JSON.parse(call.init.body).model_id, 'eleven_multilingual_v2');
  assert.ok(!call.url.includes('Hello there'), 'text must not be placed in a URL');

  assert.equal(repo.calls.puts.length, 1);
  const [putUser, putInput] = repo.calls.puts[0];
  assert.equal(putUser, 'uid-a');
  assert.match(putInput.cacheKey, /^[a-f0-9]{64}$/);
  assert.equal(putInput.provider, 'elevenlabs');
  assert.equal(putInput.mimeType, 'audio/mpeg');
  assert.equal('text' in putInput, false);
  assert.equal(JSON.stringify(putInput).includes('Hello there'), false);

  const second = await service.synthesize('uid-a', { text: 'Hello there' });
  assert.equal(second.cached, true);
  assert.equal(second.provider, 'elevenlabs');
  assert.deepEqual([...second.audio], [...AUDIO_MP3]);
  assert.equal(fetchImpl.calls.length, 1, 'cache hit must not call the provider');

  // Another user has a separate cache key and must not read the first user's audio.
  const other = await service.synthesize('uid-b', { text: 'Hello there' });
  assert.equal(other.cached, false);
  assert.equal(fetchImpl.calls.length, 2);
  assert.notEqual(repo.calls.puts[0][1].cacheKey, repo.calls.puts[1][1].cacheKey);
  assert.equal(new Set([...repo.rows.keys()].map((key) => key.split(':')[0])).size, 2);

  // A different text gets a different key and a provider call.
  await service.synthesize('uid-a', { text: 'Another sentence' });
  assert.equal(fetchImpl.calls.length, 3);
  assert.notEqual(repo.calls.puts[1][1].cacheKey, repo.calls.puts[2][1].cacheKey);
});

test('R9 TTS falls back to Groq Orpheus when ElevenLabs quota is exhausted', async () => {
  const repo = memoryRepo();
  const fetchImpl = fakeFetch((url) => {
    if (url.includes('api.elevenlabs.io')) {
      return new Response(JSON.stringify({
        detail: { status: 'quota_exceeded', message: 'quota exceeded' },
      }), { status: 401, headers: { 'Content-Type': 'application/json' } });
    }
    return audioResponse(AUDIO_WAV, 'audio/wav');
  });
  const service = createTtsService(ENV_BOTH, { fetchImpl, repository: repo });

  const result = await service.synthesize('uid-a', { text: 'Marhaba', kind: 'reply' });
  assert.equal(result.provider, 'groq');
  assert.equal(result.voice, 'autumn');
  assert.equal(result.mimeType, 'audio/wav');
  assert.equal(result.cached, false);
  assert.deepEqual([...result.audio], [...AUDIO_WAV]);
  assert.equal(fetchImpl.calls.length, 2);

  const groqCall = fetchImpl.calls[1];
  assert.equal(groqCall.url, 'https://api.groq.com/openai/v1/audio/speech');
  assert.equal(groqCall.init.headers.Authorization, 'Bearer groq-secret-key');
  const body = JSON.parse(groqCall.init.body);
  assert.equal(body.model, 'canopylabs/orpheus-v1-english');
  assert.equal(body.input, 'Marhaba');
  assert.equal(body.voice, 'autumn');
  assert.equal(body.response_format, 'wav');

  // The fallback audio is cached under the provider-agnostic key and reused even
  // if the primary provider comes back later.
  const cached = await service.synthesize('uid-a', { text: 'Marhaba' });
  assert.equal(cached.cached, true);
  assert.equal(cached.provider, 'groq');
  assert.equal(fetchImpl.calls.length, 2);
});

test('R9 TTS reports quota exhaustion only when every configured provider is out of quota', async () => {
  const fetchImpl = fakeFetch(() => new Response(JSON.stringify({ error: 'rate' }), {
    status: 429,
    headers: { 'Content-Type': 'application/json' },
  }));
  const service = createTtsService(ENV_BOTH, { fetchImpl, repository: memoryRepo() });

  await assert.rejects(service.synthesize('uid-a', { text: 'Hello' }), (error) => {
    assert.ok(error instanceof VoiceError);
    assert.equal(error.code, 'quota_exhausted');
    assert.equal(error.status, 429);
    assert.deepEqual(error.attempts, [
      { provider: 'elevenlabs', code: 'rate_limited' },
      { provider: 'groq', code: 'rate_limited' },
    ]);
    assert.doesNotMatch(error.message, /secret|Hello/i);
    return true;
  });

  const elevenQuota = fakeFetch(() => new Response(JSON.stringify({ detail: { status: 'quota_exceeded' } }), {
    status: 401,
    headers: { 'Content-Type': 'application/json' },
  }));
  const single = createTtsService({ ELEVENLABS_API_KEY: 'k' }, {
    fetchImpl: elevenQuota, repository: memoryRepo(),
  });
  await expectVoiceError(single.synthesize('uid-a', { text: 'Hello' }), 'quota_exhausted', 429);
});

test('R9 TTS degrades to tts_unavailable when unconfigured or all providers fail', async () => {
  const noKeys = fakeFetch(() => assert.fail('must not fetch'));
  await expectVoiceError(
    createTtsService({}, { fetchImpl: noKeys }).synthesize('uid-a', { text: 'Hello' }),
    'tts_unavailable',
    503,
  );

  const network = fakeFetch(() => { throw new TypeError('network down'); });
  await expectVoiceError(
    createTtsService({ GROQ_API_KEY: 'k' }, { fetchImpl: network }).synthesize('uid-a', { text: 'Hello' }),
    'tts_unavailable',
    503,
  );

  const empty = fakeFetch(() => audioResponse(new Uint8Array(0), 'audio/mpeg'));
  await expectVoiceError(
    createTtsService({ GROQ_API_KEY: 'k' }, { fetchImpl: empty }).synthesize('uid-a', { text: 'Hello' }),
    'tts_unavailable',
    503,
  );

  const wrongType = fakeFetch(() => audioResponse(new TextEncoder().encode('{"x":1}'), 'application/json'));
  await expectVoiceError(
    createTtsService({ GROQ_API_KEY: 'k' }, { fetchImpl: wrongType }).synthesize('uid-a', { text: 'Hello' }),
    'tts_unavailable',
    503,
  );

  const tooLarge = fakeFetch(() => audioResponse(new Uint8Array(MAX_CACHED_AUDIO_BYTES + 1), 'audio/mpeg'));
  await expectVoiceError(
    createTtsService({ GROQ_API_KEY: 'k' }, { fetchImpl: tooLarge }).synthesize('uid-a', { text: 'Hello' }),
    'tts_unavailable',
    503,
  );

  const authFail = fakeFetch(() => audioResponse(new Uint8Array([65]), 'application/json', 401));
  await expectVoiceError(
    createTtsService({ GROQ_API_KEY: 'k' }, { fetchImpl: authFail }).synthesize('uid-a', { text: 'Hello' }),
    'tts_unavailable',
    503,
  );
});

test('R9 TTS times out safely and survives cache failures', async () => {
  const hanging = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
  });
  const timeoutService = createTtsService({ GROQ_API_KEY: 'k' }, {
    fetchImpl: hanging, timeoutMs: 10, repository: memoryRepo(),
  });
  await expectVoiceError(timeoutService.synthesize('uid-a', { text: 'Hello' }), 'tts_unavailable', 503);

  const brokenRepo = {
    async getCachedAudio() { throw new VoiceError('storage_error', 'Voice cache operation failed.'); },
    async putCachedAudio() { throw new VoiceError('storage_error', 'Voice cache operation failed.'); },
  };
  const okFetch = fakeFetch(() => audioResponse(AUDIO_MP3, 'audio/mpeg'));
  const service = createTtsService(ENV_BOTH, { fetchImpl: okFetch, repository: brokenRepo });
  const result = await service.synthesize('uid-a', { text: 'Hello' });
  assert.equal(result.provider, 'elevenlabs');
  assert.equal(result.cached, false);
  assert.deepEqual([...result.audio], [...AUDIO_MP3]);
});

test('R9 TTS normalizes audio MIME types and rejects unsupported ones', async () => {
  for (const [header, expected] of [
    ['audio/mpeg; charset=binary', 'audio/mpeg'],
    ['audio/mp3', 'audio/mpeg'],
    ['audio/wav', 'audio/wav'],
    ['audio/x-wav', 'audio/wav'],
    ['audio/ogg', 'audio/ogg'],
  ]) {
    const fetchImpl = fakeFetch(() => audioResponse(AUDIO_MP3, header));
    const service = createTtsService({ ELEVENLABS_API_KEY: 'k' }, {
      fetchImpl, repository: memoryRepo(),
    });
    const result = await service.synthesize('uid-a', { text: `hello ${header}` });
    assert.equal(result.mimeType, expected, header);
  }
});

const GEMINI_AUDIO_JSON = (bytes = AUDIO_WAV, mimeType = 'audio/wav') => JSON.stringify({
  candidates: [{
    content: {
      parts: [{ inlineData: { mimeType, data: Buffer.from(bytes).toString('base64') } }],
    },
  }],
});

const geminiAudioResponse = (bytes = AUDIO_WAV, mimeType = 'audio/wav') => new Response(
  GEMINI_AUDIO_JSON(bytes, mimeType),
  { status: 200, headers: { 'Content-Type': 'application/json' } },
);

test('R10 Gemini TTS status is the default provider when GEMINI_API_KEY is set', () => {
  const status = getTtsStatus({ GEMINI_API_KEY: 'gemini-secret-key' });
  assert.deepEqual(status.providers, ['gemini']);
  assert.equal(status.primary, 'gemini');
  assert.equal(status.fallback, null);
  assert.deepEqual(getTtsStatus({ ...ENV_BOTH, GEMINI_API_KEY: 'gemini-secret-key' }).providers,
    ['gemini', 'elevenlabs', 'groq']);
  assert.equal(JSON.stringify(status).includes('secret'), false);
});

test('R10 Gemini TTS sends verbatim text, style in speechMetadata, default voice Erinome, and caches', async () => {
  const repo = memoryRepo();
  const fetchImpl = fakeFetch(() => geminiAudioResponse());
  const service = createTtsService({ GEMINI_API_KEY: 'gemini-secret-key' }, {
    fetchImpl, repository: repo,
  });

  const first = await service.synthesize('uid-a', { text: 'Hello there' });
  assert.equal(first.provider, 'gemini');
  assert.equal(first.voice, 'Erinome');
  assert.equal(first.mimeType, 'audio/wav');
  assert.equal(first.cached, false);
  assert.deepEqual([...first.audio], [...AUDIO_WAV]);
  assert.equal(fetchImpl.calls.length, 1);

  const call = fetchImpl.calls[0];
  assert.equal(
    call.url,
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash-lite-tts:generateContent?key=gemini-secret-key',
  );
  assert.equal(call.init.method, 'POST');
  const body = JSON.parse(call.init.body);
  const part = body.contents[0].parts[0];
  assert.equal(part.text, 'Hello there');
  assert.doesNotMatch(part.text, /calm|poised|style|pace/i);
  assert.equal(part.speechMetadata.style,
    'Calm, poised, confident, measured pace, understated precision.');
  assert.deepEqual(body.generationConfig.responseModalities, ['AUDIO']);
  assert.equal(body.generationConfig.speechConfig.voiceConfig.voice, 'Erinome');

  const second = await service.synthesize('uid-a', { text: 'Hello there' });
  assert.equal(second.cached, true);
  assert.equal(second.provider, 'gemini');
  assert.equal(fetchImpl.calls.length, 1);

  // Voice allowlist override and safe fallback for an invalid voice.
  const overrideFetch = fakeFetch(() => geminiAudioResponse());
  const override = createTtsService({
    GEMINI_API_KEY: 'gemini-secret-key', GEMINI_TTS_VOICE: 'Puck',
  }, { fetchImpl: overrideFetch, repository: memoryRepo() });
  await override.synthesize('uid-a', { text: 'Hi' });
  assert.equal(
    JSON.parse(overrideFetch.calls[0].init.body).generationConfig.speechConfig.voiceConfig.voice,
    'Puck',
  );
  const invalidFetch = fakeFetch(() => geminiAudioResponse());
  const invalid = createTtsService({
    GEMINI_API_KEY: 'gemini-secret-key', GEMINI_TTS_VOICE: 'Bad Voice!',
  }, { fetchImpl: invalidFetch, repository: memoryRepo() });
  await invalid.synthesize('uid-a', { text: 'Hi' });
  assert.equal(
    JSON.parse(invalidFetch.calls[0].init.body).generationConfig.speechConfig.voiceConfig.voice,
    'Erinome',
  );
});

test('R11 Decision 10: sensitive, restricted and secret text uses browser fallback without external fetch', async () => {
  const fetchImpl = fakeFetch(() => assert.fail('must not fetch for sensitive text'));
  const repo = memoryRepo();
  const service = createTtsService({ ...ENV_BOTH, GEMINI_API_KEY: 'gemini-secret-key' }, {
    fetchImpl, repository: repo,
  });
  const secretText = `My API key is ${'sk-'}${'a'.repeat(26)}`;
  for (const text of [
    'My medical diagnosis and medication.',
    'I feel suicidal and depressed.',
    secretText,
  ]) {
    const result = await service.synthesize('uid-a', { text });
    assert.equal(result.ok, false);
    assert.equal(result.error, 'sensitive_text');
    assert.equal(result.fallback, 'browser');
    assert.equal('audio' in result, false);
    assert.equal(JSON.stringify(result).includes(text), false);
    assert.equal(JSON.stringify(result).includes('sk-'), false);
  }
  assert.equal(fetchImpl.calls.length, 0, 'no external provider may be called');
  assert.equal(repo.calls.gets.length, 0, 'sensitive text must not read the cache');
  assert.equal(repo.calls.puts.length, 0, 'sensitive text must not write the cache');
});

test('R10 Gemini TTS falls back from flash-lite to flash model and hides the API key', async () => {
  const fetchImpl = fakeFetch((url) => {
    if (String(url).includes('gemini-3.8-flash-lite-tts')) {
      return new Response(JSON.stringify({ error: { status: 'RESOURCE_EXHAUSTED' } }), {
        status: 429, headers: { 'Content-Type': 'application/json' },
      });
    }
    return geminiAudioResponse();
  });
  const service = createTtsService({ GEMINI_API_KEY: 'gemini-secret-key' }, {
    fetchImpl, repository: memoryRepo(),
  });

  const result = await service.synthesize('uid-a', { text: 'Fallback please' });
  assert.equal(result.provider, 'gemini');
  assert.deepEqual([...result.audio], [...AUDIO_WAV]);
  assert.equal(fetchImpl.calls.length, 2);
  assert.match(fetchImpl.calls[1].url, /models\/gemini-3\.8-flash-tts:generateContent\?key=/);

  const failing = fakeFetch(() => new Response(JSON.stringify({ error: { message: 'bad' } }), {
    status: 401, headers: { 'Content-Type': 'application/json' },
  }));
  const dead = createTtsService({ GEMINI_API_KEY: 'gemini-secret-key' }, {
    fetchImpl: failing, repository: memoryRepo(),
  });
  await assert.rejects(dead.synthesize('uid-a', { text: 'Hello' }), (error) => {
    assert.ok(error instanceof VoiceError);
    assert.doesNotMatch(error.message, /gemini-secret-key|secret/i);
    assert.doesNotMatch(JSON.stringify(error.attempts), /gemini-secret-key|secret/i);
    assert.deepEqual(error.attempts, [{ provider: 'gemini', code: 'auth_failed' }]);
    return true;
  });
});
