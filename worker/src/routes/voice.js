// Voice API (R9): status, text-to-speech and speech-to-text.
//
// Every route is authenticated and scoped by the verified user id. TTS audio
// is cached per user in D1 when available. Provider secrets stay in the Worker;
// responses never include keys, raw provider bodies or plaintext transcripts in
// error messages.

import { requireAuth } from '../lib/auth.js';
import { json, readJsonBody } from '../lib/http.js';
import { VoiceError } from '../voice/errors.js';
import { createVoiceRepository } from '../voice/repository.js';
import { createTtsService, getTtsStatus } from '../voice/tts.js';
import {
  createTranscriptionService,
  getSttStatus,
  MAX_TRANSCRIBE_BYTES,
} from '../voice/transcribe.js';

const MAX_TTS_BODY_BYTES = 16 * 1024;
const MAX_TRANSCRIBE_REQUEST_BYTES = MAX_TRANSCRIBE_BYTES + 64 * 1024;
const TTS_FIELDS = new Set(['text', 'kind']);

function badRequest(message, status = 400) {
  return json({ error: 'invalid_input', message }, status);
}

function internalError() {
  return json({ error: 'internal_error', message: 'Voice operation failed.' }, 500);
}

function ttsError(error) {
  if (error instanceof VoiceError) {
    if (error.code === 'invalid_input') return badRequest(error.message);
    if (error.code === 'quota_exhausted') {
      return json({
        error: 'quota_exhausted',
        message: 'Speech quota is exhausted. Use the browser voice instead.',
        fallback: 'browser',
      }, 429);
    }
    return json({
      error: 'tts_unavailable',
      message: 'Speech is not available right now. Use the browser voice instead.',
      fallback: 'browser',
    }, 503);
  }
  return internalError();
}

function sttError(error) {
  if (error instanceof VoiceError) {
    if (error.code === 'invalid_input') return badRequest(error.message);
    if (error.code === 'no_speech') {
      return json({ error: 'no_speech', message: 'No speech was detected. Please try again.' }, 422);
    }
    if (error.code === 'rate_limited' || error.code === 'quota_exhausted') {
      return json({ error: error.code, message: 'Speech transcription is busy. Please try again later.' }, 429);
    }
    if (error.code === 'stt_unavailable') {
      return json({ error: 'stt_unavailable', message: 'Voice transcription is not available right now.' }, 503);
    }
    return json({ error: 'transcription_failed', message: 'Voice transcription failed. Please try again.' }, 503);
  }
  return internalError();
}

async function withAuth(request, env, handler, mapError) {
  const auth = await requireAuth(request, env);
  if (auth.response) return auth.response;
  try {
    return await handler(auth.user, request, env);
  } catch (error) {
    return mapError(error);
  }
}

async function readJsonObject(request) {
  const contentType = request.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) {
    return { error: badRequest('Content-Type must be application/json.') };
  }
  let input;
  try {
    input = await readJsonBody(request, MAX_TTS_BODY_BYTES);
  } catch {
    return { error: badRequest('Invalid or too large JSON body.') };
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { error: badRequest('Request body must be a JSON object.') };
  }
  for (const key of Object.keys(input)) {
    if (!TTS_FIELDS.has(key)) return { error: badRequest('Unsupported field in request.') };
  }
  return { input };
}

async function handleStatus(user, request, env) {
  const tts = getTtsStatus(env);
  return json({
    tts: { ...tts, cacheEnabled: Boolean(env?.DB) },
    stt: getSttStatus(env),
    browserFallback: true,
  });
}

async function handleTts(user, request, env) {
  const parsed = await readJsonObject(request);
  if (parsed.error) return parsed.error;

  let repository = null;
  if (env?.DB) {
    try { repository = createVoiceRepository(env.DB); } catch { repository = null; }
  }
  const service = createTtsService(env, { repository });
  const result = await service.synthesize(user.uid, parsed.input);
  return new Response(result.audio, {
    status: 200,
    headers: {
      'Content-Type': result.mimeType,
      'Content-Length': String(result.audio.byteLength),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Voice-Provider': result.provider,
      'X-Voice-Cached': result.cached ? 'true' : 'false',
    },
  });
}

async function handleTranscribe(user, request, env) {
  const contentType = (request.headers.get('content-type') || '').toLowerCase();
  if (!contentType.startsWith('multipart/form-data')) {
    return badRequest('Content-Type must be multipart/form-data.');
  }
  const declaredLength = request.headers.get('content-length');
  if (declaredLength !== null) {
    const size = Number(declaredLength);
    if (Number.isFinite(size) && size > MAX_TRANSCRIBE_REQUEST_BYTES) {
      return badRequest('Audio recording is too large.', 413);
    }
  }

  let form;
  try {
    form = await request.formData();
  } catch {
    return badRequest('Invalid multipart body.');
  }
  const audio = form.get('audio');
  if (!audio || typeof audio === 'string' || typeof audio.arrayBuffer !== 'function') {
    return badRequest('An audio file is required.');
  }
  if (Number(audio.size) > MAX_TRANSCRIBE_BYTES) {
    return badRequest('Audio recording is too large.', 413);
  }
  const languageRaw = form.get('language');
  if (languageRaw !== null && typeof languageRaw !== 'string') {
    return badRequest('Invalid language.');
  }
  const bytes = new Uint8Array(await audio.arrayBuffer());
  const language = typeof languageRaw === 'string' && languageRaw.trim() ? languageRaw : undefined;

  const service = createTranscriptionService(env);
  const result = await service.transcribe({
    bytes,
    mimeType: audio.type || '',
    language,
  });
  return json({ text: result.text, provider: result.provider });
}

export const voiceRoutes = [
  {
    path: '/api/voice/status',
    methods: {
      GET: (request, env) => withAuth(request, env, handleStatus, internalError),
    },
  },
  {
    path: '/api/voice/tts',
    methods: {
      POST: (request, env) => withAuth(request, env, handleTts, ttsError),
    },
  },
  {
    path: '/api/voice/transcribe',
    methods: {
      POST: (request, env) => withAuth(request, env, handleTranscribe, sttError),
    },
  },
];
