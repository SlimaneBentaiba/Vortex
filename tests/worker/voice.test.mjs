// R9 voice API tests: status, TTS with cache/fallback/quota degradation, and
// transcription. Runs against a REAL local D1 with mocked Firebase + provider
// endpoints.
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../../worker/src/index.js';
import { resetKeyCache } from '../../worker/src/lib/jwt.js';
import { resetRateLimits } from '../../worker/src/lib/rate-limit.js';
import { resetChatRateLimits } from '../../worker/src/lib/chat-rate-limit.js';
import { startLocalD1, d1Available } from '../d1/d1-env.mjs';

const PROJECT = 'test-project';
const OWNER = 'owner@example.com';
const ENV = {
  ALLOWED_ORIGINS: 'https://app.test',
  FIREBASE_PROJECT_ID: PROJECT,
  ALLOWED_EMAILS: 'owner@example.com',
  ELEVENLABS_API_KEY: 'el-secret-key',
  ELEVENLABS_VOICE_ID: 'voice-1',
  GROQ_API_KEY: 'groq-secret-key',
  GROQ_TTS_VOICE: 'autumn',
};

const d1Skip = d1Available ? false : 'Wrangler unavailable; real local D1 not verified';
let d1;
let providerCalls;
let ttsResponder;
let sttResponder;

const enc = new TextEncoder();
const b64url = (bytes) => Buffer.from(bytes).toString('base64url');
const b64urlJson = (value) => b64url(enc.encode(JSON.stringify(value)));

const pair = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true,
  ['sign', 'verify'],
);
const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
const KEY = { kid: 'kid-a', privateKey: pair.privateKey, jwk: { ...jwk, kid: 'kid-a', alg: 'RS256', use: 'sig' } };
const realFetch = globalThis.fetch;

before(async () => { if (d1Available) d1 = await startLocalD1(); });
after(async () => { if (d1) await d1.stop(); });

beforeEach(async () => {
  resetKeyCache();
  resetRateLimits();
  resetChatRateLimits();
  providerCalls = [];
  ttsResponder = async (url) => {
    if (String(url).includes('api.elevenlabs.io')) {
      return new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 200, headers: { 'Content-Type': 'audio/mpeg' },
      });
    }
    return new Response(new Uint8Array([9, 8, 7]), {
      status: 200, headers: { 'Content-Type': 'audio/wav' },
    });
  };
  sttResponder = async () => new Response(JSON.stringify({ text: 'Salam' }), {
    status: 200, headers: { 'Content-Type': 'application/json' },
  });
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target.includes('securetoken@system.gserviceaccount.com')) {
      return new Response(JSON.stringify({ keys: [KEY.jwk] }), {
        status: 200, headers: { 'Cache-Control': 'public, max-age=21600' },
      });
    }
    if (target.startsWith('https://api.elevenlabs.io/')) {
      providerCalls.push({ kind: 'tts', provider: 'elevenlabs', url: target, init });
      return ttsResponder(target, init, 'elevenlabs');
    }
    if (target === 'https://api.groq.com/openai/v1/audio/speech') {
      providerCalls.push({ kind: 'tts', provider: 'groq', url: target, init });
      return ttsResponder(target, init, 'groq');
    }
    if (target === 'https://api.groq.com/openai/v1/audio/transcriptions') {
      providerCalls.push({ kind: 'stt', provider: 'groq', url: target, init });
      return sttResponder(target, init);
    }
    assert.fail(`unexpected outbound fetch: ${target}`);
  };
  if (d1) await d1.reset();
});

afterEach(() => { globalThis.fetch = realFetch; });

async function sign(sub) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT', kid: KEY.kid };
  const payload = {
    iss: `https://securetoken.google.com/${PROJECT}`,
    aud: PROJECT,
    sub,
    iat: now - 10,
    auth_time: now - 10,
    exp: now + 3500,
    email: OWNER,
    email_verified: true,
  };
  const input = `${b64urlJson(header)}.${b64urlJson(payload)}`;
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', KEY.privateKey, enc.encode(input));
  return `${input}.${b64url(new Uint8Array(signature))}`;
}

const call = (token, {
  path = '/api/voice/status', method = 'GET', body, headers = {}, env = ENV,
} = {}) => {
  const requestHeaders = { 'CF-Connecting-IP': '203.0.113.1', ...headers };
  if (token) requestHeaders.Authorization = `Bearer ${token}`;
  let requestBody;
  if (body instanceof FormData) {
    requestBody = body;
  } else if (body !== undefined) {
    if (!requestHeaders['Content-Type']) requestHeaders['Content-Type'] = 'application/json';
    requestBody = typeof body === 'string' ? body : JSON.stringify(body);
  }
  return worker.fetch(
    new Request(`http://worker.test${path}`, { method, headers: requestHeaders, body: requestBody }),
    { ...env, DB: d1?.db },
    {},
  );
};

const jsonBody = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json' },
});

test('R9 voice routes require authentication', { skip: d1Skip }, async () => {
  for (const [path, method] of [
    ['/api/voice/status', 'GET'],
    ['/api/voice/briefing', 'GET'],
    ['/api/voice/tts', 'POST'],
    ['/api/voice/transcribe', 'POST'],
  ]) {
    const res = await call(null, { path, method });
    assert.equal(res.status, 401, `${method} ${path}`);
  }
  const token = await sign('uid-a');
  const wrongMethod = await call(token, { path: '/api/voice/tts', method: 'GET' });
  assert.equal(wrongMethod.status, 405);
});

test('R9 voice status reports configured providers without secrets', { skip: d1Skip }, async () => {
  const token = await sign('uid-a');
  const res = await call(token);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.tts.providers, ['elevenlabs', 'groq']);
  assert.equal(body.tts.primary, 'elevenlabs');
  assert.equal(body.tts.fallback, 'groq');
  assert.equal(body.tts.browserFallback, true);
  assert.equal(body.tts.cacheEnabled, true);
  assert.equal(body.tts.maxTextChars, 2000);
  assert.equal(body.stt.provider, 'groq');
  assert.equal(body.stt.model, 'whisper-large-v3-turbo');
  assert.equal(body.stt.maxAudioBytes, 8 * 1024 * 1024);
  assert.equal(body.browserFallback, true);
  const text = JSON.stringify(body);
  assert.equal(text.includes('secret'), false);
  assert.equal(text.includes('el-secret'), false);
  assert.equal(text.includes('groq-secret'), false);

  const unconfigured = await call(token, {
    env: { ...ENV, ELEVENLABS_API_KEY: '', GROQ_API_KEY: '' },
  });
  const off = await unconfigured.json();
  assert.deepEqual(off.tts.providers, []);
  assert.equal(off.tts.primary, null);
  assert.equal(off.stt.provider, null);
  assert.equal(off.browserFallback, true);
});

test('R9 briefing voice text is user-scoped and never calls a TTS provider', { skip: d1Skip }, async () => {
  const tokenA = await sign('uid-a');
  const tokenB = await sign('uid-b');

  const plain = await call(tokenA, { path: '/api/voice/briefing' });
  assert.equal(plain.status, 200);
  const brief = await plain.json();
  assert.equal(brief.kind, 'briefing');
  assert.match(brief.title, /^Morning briefing, /);
  assert.match(brief.text, /^Morning briefing, /);
  assert.match(brief.text, /Tasks: none open today\./);
  assert.match(brief.text, /Events: none today\./);
  assert.match(brief.text, /Habits: none yet\./);
  assert.match(brief.text, /Inbox: empty\./);
  assert.ok(brief.text.length <= 2000);
  assert.equal(providerCalls.length, 0);

  // Settings are user scoped: changing A's briefing sections does not leak to B.
  const patched = await call(tokenA, {
    path: '/api/notifications/settings',
    method: 'PATCH',
    body: { briefingSections: ['inbox'] },
  });
  assert.equal(patched.status, 200);
  const onlyInbox = await (await call(tokenA, { path: '/api/voice/briefing' })).json();
  assert.match(onlyInbox.text, /Inbox: empty\./);
  assert.doesNotMatch(onlyInbox.text, /Tasks:/);
  const other = await (await call(tokenB, { path: '/api/voice/briefing' })).json();
  assert.match(other.text, /Tasks: none open today\./);

  for (const [kind, title] of [
    ['weekly_review', 'Weekly review'],
    ['monthly_review', 'Monthly review'],
    ['yearly_review', 'Yearly review'],
  ]) {
    const res = await call(tokenA, { path: `/api/voice/briefing?kind=${kind}` });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.kind, kind);
    assert.equal(body.title, title);
    assert.match(body.text, new RegExp(`^${title}\\. ${title}:`));
    assert.ok(body.text.length <= 2000);
  }

  const bad = await call(tokenA, { path: '/api/voice/briefing?kind=clone' });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error, 'invalid_input');
  assert.equal(providerCalls.length, 0);
});

test('R9 TTS synthesizes, caches per user and never stores plaintext text', { skip: d1Skip }, async () => {
  const tokenA = await sign('uid-a');
  const tokenB = await sign('uid-b');

  const first = await call(tokenA, {
    path: '/api/voice/tts', method: 'POST', body: { text: 'Hello there' },
  });
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('Content-Type'), 'audio/mpeg');
  assert.equal(first.headers.get('X-Voice-Provider'), 'elevenlabs');
  assert.equal(first.headers.get('X-Voice-Cached'), 'false');
  assert.equal(first.headers.get('Cache-Control'), 'no-store');
  const firstBytes = new Uint8Array(await first.arrayBuffer());
  assert.deepEqual([...firstBytes], [1, 2, 3, 4]);
  assert.equal(providerCalls.length, 1);
  const firstCall = providerCalls[0];
  assert.equal(firstCall.provider, 'elevenlabs');
  assert.equal(firstCall.init.headers['xi-api-key'], 'el-secret-key');
  assert.equal(firstCall.url.includes('Hello'), false);
  assert.equal(JSON.parse(firstCall.init.body).text, 'Hello there');

  const cached = await call(tokenA, {
    path: '/api/voice/tts', method: 'POST', body: { text: 'Hello there' },
  });
  assert.equal(cached.status, 200);
  assert.equal(cached.headers.get('X-Voice-Cached'), 'true');
  assert.equal(providerCalls.length, 1);

  const other = await call(tokenB, {
    path: '/api/voice/tts', method: 'POST', body: { text: 'Hello there' },
  });
  assert.equal(other.status, 200);
  assert.equal(other.headers.get('X-Voice-Cached'), 'false');
  assert.equal(providerCalls.length, 2);

  const rows = await d1.db.prepare('SELECT * FROM voice_audio_cache').all();
  assert.equal(rows.results.length, 2);
  assert.deepEqual(new Set(rows.results.map((row) => row.user_id)), new Set(['uid-a', 'uid-b']));
  assert.equal(new Set(rows.results.map((row) => row.cache_key)).size, 2);
  for (const row of rows.results) {
    assert.match(row.cache_key, /^[a-f0-9]{64}$/);
    assert.equal(JSON.stringify(row).includes('Hello there'), false);
  }
});

test('R11 TTS refuses sensitive and secret text with browser fallback and no provider call', { skip: d1Skip }, async () => {
  const token = await sign('uid-a');
  const secretText = `My API key is ${'sk-'}${'a'.repeat(26)}`;
  for (const text of [
    'My medical diagnosis and medication.',
    'I feel suicidal and depressed.',
    secretText,
  ]) {
    const res = await call(token, {
      path: '/api/voice/tts', method: 'POST', body: { text },
    });
    assert.equal(res.status, 422);
    const body = await res.json();
    assert.equal(body.error, 'sensitive_text');
    assert.equal(body.fallback, 'browser');
    assert.match(body.message, /browser voice/i);
    assert.equal(JSON.stringify(body).includes(text), false);
    assert.equal(JSON.stringify(body).includes('sk-'), false);
  }
  assert.equal(providerCalls.length, 0);
});

test('R9 TTS falls back to Groq and degrades gracefully on quota exhaustion', { skip: d1Skip }, async () => {
  const token = await sign('uid-a');
  ttsResponder = async (url) => {
    if (String(url).includes('api.elevenlabs.io')) {
      return jsonBody({ detail: { status: 'quota_exceeded', message: 'quota' } }, 401);
    }
    return new Response(new Uint8Array([5, 6, 7]), {
      status: 200, headers: { 'Content-Type': 'audio/wav' },
    });
  };
  const res = await call(token, {
    path: '/api/voice/tts', method: 'POST', body: { text: 'Marhaba', kind: 'reply' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Content-Type'), 'audio/wav');
  assert.equal(res.headers.get('X-Voice-Provider'), 'groq');
  assert.equal(res.headers.get('X-Voice-Cached'), 'false');
  assert.deepEqual([...new Uint8Array(await res.arrayBuffer())], [5, 6, 7]);
  assert.equal(providerCalls.length, 2);
  assert.equal(providerCalls[1].provider, 'groq');

  const cached = await call(token, {
    path: '/api/voice/tts', method: 'POST', body: { text: 'Marhaba' },
  });
  assert.equal(cached.status, 200);
  assert.equal(cached.headers.get('X-Voice-Cached'), 'true');
  assert.equal(cached.headers.get('X-Voice-Provider'), 'groq');
  assert.equal(providerCalls.length, 2);

  // Every provider out of quota -> 429 with browser fallback hint.
  ttsResponder = async () => jsonBody({ error: 'rate_limit_exceeded' }, 429);
  const before = providerCalls.length;
  const out = await call(token, {
    path: '/api/voice/tts', method: 'POST', body: { text: 'Another sentence' },
  });
  assert.equal(out.status, 429);
  const outBody = await out.json();
  assert.equal(outBody.error, 'quota_exhausted');
  assert.equal(outBody.fallback, 'browser');
  assert.match(outBody.message, /browser voice/i);
  assert.equal(JSON.stringify(outBody).includes('secret'), false);
  assert.equal(providerCalls.length - before, 2);

  // No provider configured -> 503 with browser fallback hint, no fetch.
  const beforeUnconfigured = providerCalls.length;
  const unavailable = await call(token, {
    path: '/api/voice/tts', method: 'POST', body: { text: 'Hi' },
    env: { ...ENV, ELEVENLABS_API_KEY: '', GROQ_API_KEY: '' },
  });
  assert.equal(unavailable.status, 503);
  const unavailableBody = await unavailable.json();
  assert.equal(unavailableBody.error, 'tts_unavailable');
  assert.equal(unavailableBody.fallback, 'browser');
  assert.equal(providerCalls.length, beforeUnconfigured);
});

test('R9 TTS validates request shape and works without a D1 cache binding', { skip: d1Skip }, async () => {
  const token = await sign('uid-a');
  const badBodies = [
    '{', '[]', 'null', {}, { text: '' }, { text: '   ' }, { text: 'x'.repeat(2001) },
    { text: 'hello', kind: 'clone' }, { text: 'hello', userId: 'uid-b' },
    { text: 123 }, { text: 'bad\u0000text' },
  ];
  for (const body of badBodies) {
    const res = await call(token, { path: '/api/voice/tts', method: 'POST', body });
    assert.equal(res.status, 400, JSON.stringify(body));
    const parsed = await res.json();
    assert.equal(parsed.error, 'invalid_input');
    assert.doesNotMatch(parsed.message, /sqlite|D1_ERROR|constraint failed/i);
  }
  const wrongType = await call(token, {
    path: '/api/voice/tts', method: 'POST', body: 'hello',
    headers: { 'Content-Type': 'text/plain' },
  });
  assert.equal(wrongType.status, 400);
  assert.equal(providerCalls.length, 0);

  // Without env.DB, synthesis still works and reports cacheEnabled=false.
  const rawWorker = await worker.fetch(new Request('http://worker.test/api/voice/tts', {
    method: 'POST',
    headers: {
      'CF-Connecting-IP': '203.0.113.1',
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ text: 'No cache here' }),
  }), { ...ENV }, {});
  assert.equal(rawWorker.status, 200);
  assert.equal(rawWorker.headers.get('X-Voice-Cached'), 'false');
  assert.equal(providerCalls.length, 1);
});

test('R9 transcription uploads audio, returns text and enforces input rules', { skip: d1Skip }, async () => {
  const token = await sign('uid-a');
  const bytes = new Uint8Array([10, 20, 30, 40]);

  const makeForm = ({ blob = new Blob([bytes], { type: 'audio/webm' }), name = 'reply.webm', language = 'ar' } = {}) => {
    const form = new FormData();
    if (blob !== null) form.append('audio', blob, name);
    if (language !== null) form.append('language', language);
    return form;
  };

  const ok = await call(token, {
    path: '/api/voice/transcribe', method: 'POST', body: makeForm(),
  });
  assert.equal(ok.status, 200);
  const okBody = await ok.json();
  assert.equal(okBody.text, 'Salam');
  assert.equal(okBody.provider, 'groq');
  assert.equal(providerCalls.length, 1);
  const sttCall = providerCalls[0];
  assert.equal(sttCall.kind, 'stt');
  assert.equal(sttCall.init.method, 'POST');
  assert.equal(sttCall.init.headers.Authorization, 'Bearer groq-secret-key');
  const uploaded = sttCall.init.body;
  assert.ok(uploaded instanceof FormData);
  assert.equal(uploaded.get('model'), 'whisper-large-v3-turbo');
  assert.equal(uploaded.get('language'), 'ar');
  assert.equal(uploaded.get('file').name, 'voice.webm');
  assert.deepEqual([...new Uint8Array(await uploaded.get('file').arrayBuffer())], [...bytes]);

  // Validation failures never call the provider.
  const before = providerCalls.length;
  const jsonType = await call(token, {
    path: '/api/voice/transcribe', method: 'POST', body: { text: 'hi' },
  });
  assert.equal(jsonType.status, 400);
  const missingAudio = await call(token, {
    path: '/api/voice/transcribe', method: 'POST', body: makeForm({ blob: null }),
  });
  assert.equal(missingAudio.status, 400);
  const badMimeForm = new FormData();
  badMimeForm.append('audio', new Blob([bytes], { type: 'video/webm' }), 'x.webm');
  const badMime = await call(token, {
    path: '/api/voice/transcribe', method: 'POST', body: badMimeForm,
  });
  assert.equal(badMime.status, 400);
  const emptyForm = new FormData();
  emptyForm.append('audio', new Blob([], { type: 'audio/webm' }), 'empty.webm');
  const empty = await call(token, {
    path: '/api/voice/transcribe', method: 'POST', body: emptyForm,
  });
  assert.equal(empty.status, 400);
  const badLanguage = await call(token, {
    path: '/api/voice/transcribe', method: 'POST', body: makeForm({ language: 'arabic' }),
  });
  assert.equal(badLanguage.status, 400);
  for (const res of [jsonType, missingAudio, badMime, empty, badLanguage]) {
    const parsed = await res.json();
    assert.equal(parsed.error, 'invalid_input');
    assert.doesNotMatch(parsed.message, /sqlite|D1_ERROR|constraint failed/i);
  }
  assert.equal(providerCalls.length, before);
});

test('R9 transcription maps provider failures and missing configuration safely', { skip: d1Skip }, async () => {
  const token = await sign('uid-a');
  const form = () => {
    const f = new FormData();
    f.append('audio', new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/webm' }), 'a.webm');
    return f;
  };

  const cases = [
    [async () => jsonBody({ error: 'rate_limit' }, 429), 429, 'rate_limited'],
    [async () => jsonBody({ error: 'quota_exceeded' }, 429), 429, 'quota_exhausted'],
    [async () => jsonBody({ error: 'bad key' }, 401), 503, 'stt_unavailable'],
    [async () => jsonBody({ error: 'bad audio' }, 400), 400, 'invalid_input'],
    [async () => jsonBody({ error: 'down' }, 500), 503, 'transcription_failed'],
    [async () => new Response('not json', { status: 200 }), 503, 'transcription_failed'],
    [async () => jsonBody({ text: '   ' }), 422, 'no_speech'],
  ];
  for (const [responder, expectedStatus, expectedError] of cases) {
    sttResponder = responder;
    const res = await call(token, {
      path: '/api/voice/transcribe', method: 'POST', body: form(),
    });
    assert.equal(res.status, expectedStatus, expectedError);
    const parsed = await res.json();
    assert.equal(parsed.error, expectedError);
    assert.doesNotMatch(JSON.stringify(parsed), /groq-secret|secret|bad audio|oops/i);
    assert.doesNotMatch(parsed.message, /sqlite|D1_ERROR|constraint failed/i);
  }

  const before = providerCalls.length;
  const unconfigured = await call(token, {
    path: '/api/voice/transcribe', method: 'POST', body: form(),
    env: { ...ENV, GROQ_API_KEY: '' },
  });
  assert.equal(unconfigured.status, 503);
  assert.equal((await unconfigured.json()).error, 'stt_unavailable');
  assert.equal(providerCalls.length, before);
});

test('R11 voice TTS is rate limited per verified user with Retry-After', { skip: d1Skip }, async () => {
  const tokenA = await sign('uid-a');
  const tokenB = await sign('uid-b');
  for (let i = 0; i < 20; i += 1) {
    const res = await call(tokenA, {
      path: '/api/voice/tts', method: 'POST', body: { text: 'Rate limit sentence' },
    });
    assert.equal(res.status, 200, `request ${i + 1}`);
  }
  const limited = await call(tokenA, {
    path: '/api/voice/tts', method: 'POST', body: { text: 'One too many' },
  });
  assert.equal(limited.status, 429);
  assert.match(limited.headers.get('Retry-After'), /^\d+$/);
  const body = await limited.json();
  assert.equal(body.error, 'rate_limit_exceeded');
  assert.ok(body.retryAfter >= 1);

  const otherUser = await call(tokenB, {
    path: '/api/voice/tts', method: 'POST', body: { text: 'Other user sentence' },
  });
  assert.equal(otherUser.status, 200, 'another verified user has a separate bucket');
});

test('R11 voice transcription is rate limited per verified user with Retry-After', { skip: d1Skip }, async () => {
  const tokenA = await sign('uid-a');
  const tokenB = await sign('uid-b');
  const form = () => {
    const f = new FormData();
    f.append('audio', new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/webm' }), 'a.webm');
    return f;
  };
  for (let i = 0; i < 20; i += 1) {
    const res = await call(tokenA, {
      path: '/api/voice/transcribe', method: 'POST', body: form(),
    });
    assert.equal(res.status, 200, `request ${i + 1}`);
  }
  const limited = await call(tokenA, {
    path: '/api/voice/transcribe', method: 'POST', body: form(),
  });
  assert.equal(limited.status, 429);
  assert.match(limited.headers.get('Retry-After'), /^\d+$/);
  const body = await limited.json();
  assert.equal(body.error, 'rate_limit_exceeded');
  assert.ok(body.retryAfter >= 1);

  const otherUser = await call(tokenB, {
    path: '/api/voice/transcribe', method: 'POST', body: form(),
  });
  assert.equal(otherUser.status, 200, 'another verified user has a separate bucket');
});

test('R11 transcription rejects an oversized chunked body without Content-Length before parsing', { skip: d1Skip }, async () => {
  const token = await sign('uid-a');
  const boundary = '----vortex-audit-boundary';
  const encoder = new TextEncoder();
  const head = encoder.encode(
    `--${boundary}\r\nContent-Disposition: form-data; name="audio"; filename="max.webm"\r\n`
    + 'Content-Type: audio/webm\r\n\r\n',
  );
  const between = encoder.encode(
    `\r\n--${boundary}\r\nContent-Disposition: form-data; name="padding"\r\n\r\n`,
  );
  const suffix = encoder.encode(`\r\n--${boundary}--\r\n`);
  const audioBytes = 8 * 1024 * 1024;
  const paddingBytes = 100_000;
  let stage = 0;
  let sentAudio = 0;
  let sentPadding = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (stage === 0) { controller.enqueue(head); stage = 1; return; }
      if (sentAudio < audioBytes) {
        const size = Math.min(64 * 1024, audioBytes - sentAudio);
        controller.enqueue(new Uint8Array(size));
        sentAudio += size;
        return;
      }
      if (stage === 1) { controller.enqueue(between); stage = 2; return; }
      if (sentPadding < paddingBytes) {
        const size = Math.min(64 * 1024, paddingBytes - sentPadding);
        controller.enqueue(new Uint8Array(size).fill(0x61));
        sentPadding += size;
        return;
      }
      if (stage === 2) { controller.enqueue(suffix); stage = 3; return; }
      controller.close();
    },
  });
  const request = new Request('http://worker.test/api/voice/transcribe', {
    method: 'POST',
    headers: {
      'CF-Connecting-IP': '203.0.113.1',
      Authorization: `Bearer ${token}`,
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
    },
    body: stream,
    duplex: 'half',
  });
  assert.equal(request.headers.get('content-length'), null);
  const before = providerCalls.length;
  const res = await worker.fetch(request, { ...ENV, DB: d1?.db }, {});
  assert.equal(res.status, 413);
  assert.equal((await res.json()).error, 'invalid_input');
  assert.equal(providerCalls.length, before);
});
