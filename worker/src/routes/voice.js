// Voice API (R9): status, text-to-speech and speech-to-text.
//
// Every route is authenticated and scoped by the verified user id. TTS audio
// is cached per user in D1 when available. Provider secrets stay in the Worker;
// responses never include keys, raw provider bodies or plaintext transcripts in
// error messages.

import { requireAuth } from '../lib/auth.js';
import { consumeChatRateLimit } from '../lib/chat-rate-limit.js';
import { json, readJsonBody } from '../lib/http.js';
import { VoiceError } from '../voice/errors.js';
import { createVoiceRepository } from '../voice/repository.js';
import { createTtsService, getTtsStatus, MAX_TTS_TEXT_CHARS } from '../voice/tts.js';
import {
  createTranscriptionService,
  getSttStatus,
  MAX_TRANSCRIBE_BYTES,
} from '../voice/transcribe.js';
import { createNotificationsRepository } from '../notifications/repository.js';
import { createPlannerRepository } from '../planner/repository.js';
import { buildBriefing } from '../notifications/briefing.js';
import { buildReview } from '../notifications/reviews.js';
import { fetchWeather } from '../notifications/weather.js';
import { localDateOf, localDayRange, expandRecurrence } from '../planner/rules.js';

const MAX_TTS_BODY_BYTES = 16 * 1024;
const MAX_TRANSCRIBE_REQUEST_BYTES = MAX_TRANSCRIBE_BYTES + 64 * 1024;
const TTS_FIELDS = new Set(['text', 'kind']);
const BRIEFING_KINDS = new Set(['briefing', 'weekly_review', 'monthly_review', 'yearly_review']);

function badRequest(message, status = 400) {
  return json({ error: 'invalid_input', message }, status);
}

function internalError() {
  return json({ error: 'internal_error', message: 'Voice operation failed.' }, 500);
}

function rateLimitResponse(retryAfter) {
  const seconds = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.ceil(retryAfter) : 60;
  return json({
    error: 'rate_limit_exceeded',
    message: 'Too many voice requests. Please slow down and try again later.',
    retryAfter: seconds,
  }, 429, { 'Retry-After': String(seconds) });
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

async function loadHabitsFor(planner, userId, localDate) {
  const habits = await planner.listHabits(userId, { status: 'active', limit: 100 });
  const result = [];
  for (const habit of habits) {
    const entries = await planner.listHabitEntries(userId, habit.id, {
      from: localDate,
      to: localDate,
      limit: 10,
    });
    result.push({ ...habit, targetMet: entries.length >= habit.targetPerPeriod });
  }
  return result;
}

async function handleBriefing(user, request, env) {
  const url = new URL(request.url);
  const rawKind = url.searchParams.get('kind');
  const kind = rawKind === null || rawKind === '' ? 'briefing' : rawKind;
  if (!BRIEFING_KINDS.has(kind)) {
    return badRequest('Unknown briefing kind.');
  }

  const now = new Date().toISOString();
  const notifications = createNotificationsRepository(env.DB);
  const planner = createPlannerRepository(env.DB);

  let title;
  let body;
  if (kind === 'briefing') {
    const settings = await notifications.getSettings(user.uid);
    const localDate = localDateOf(now);
    const range = localDayRange(localDate);
    const [tasks, inbox, rawEvents] = await Promise.all([
      planner.listTasks(user.uid, { limit: 100 }),
      planner.listTasks(user.uid, { inbox: true, limit: 100 }),
      planner.listEvents(user.uid, { from: range.from, to: range.to, limit: 100 }),
    ]);
    const events = rawEvents
      .flatMap((event) => expandRecurrence(event, range))
      .filter((event) => event.occurrenceDate === localDate);
    const habits = await loadHabitsFor(planner, user.uid, localDate);
    let weather = null;
    if (Array.isArray(settings.briefingSections) && settings.briefingSections.includes('weather')
      && Number.isFinite(settings.weatherLat) && Number.isFinite(settings.weatherLon)) {
      weather = await fetchWeather({
        latitude: settings.weatherLat,
        longitude: settings.weatherLon,
        place: settings.weatherPlace,
        fetchImpl: globalThis.fetch,
      });
    }
    const briefing = buildBriefing({
      settings,
      now,
      tasks,
      events,
      habits,
      inboxCount: inbox.length,
      weather,
    });
    title = briefing.title;
    body = briefing.body;
  } else {
    const [tasks, goals] = await Promise.all([
      planner.listTasks(user.uid, { limit: 100 }),
      planner.listGoals(user.uid, { limit: 100 }),
    ]);
    const review = buildReview({ kind, now, tasks, goals });
    title = review.title;
    body = review.body;
  }

  const spoken = `${title}. ${String(body).replace(/\s+/g, ' ').trim()}`.trim();
  return json({
    kind,
    title,
    text: spoken.slice(0, MAX_TTS_TEXT_CHARS),
  });
}

async function handleTts(user, request, env) {
  const limit = consumeChatRateLimit(user.uid);
  if (!limit.allowed) return rateLimitResponse(limit.retryAfter);
  const parsed = await readJsonObject(request);
  if (parsed.error) return parsed.error;

  let repository = null;
  if (env?.DB) {
    try { repository = createVoiceRepository(env.DB); } catch { repository = null; }
  }
  const service = createTtsService(env, { repository });
  const result = await service.synthesize(user.uid, parsed.input);
  if (result?.fallback === 'browser') {
    return json({
      error: typeof result.error === 'string' ? result.error : 'tts_unavailable',
      message: typeof result.message === 'string'
        ? result.message
        : 'Use the browser voice instead.',
      fallback: 'browser',
    }, 422);
  }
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

async function readBoundedBody(request, maxBytes) {
  if (!request.body) return { bytes: new Uint8Array(0) };
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch { /* ignore */ }
        return { tooLarge: true };
      }
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes };
}

async function handleTranscribe(user, request, env) {
  const limit = consumeChatRateLimit(user.uid);
  if (!limit.allowed) return rateLimitResponse(limit.retryAfter);
  const contentTypeHeader = request.headers.get('content-type') || '';
  const contentType = contentTypeHeader.toLowerCase();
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

  const body = await readBoundedBody(request, MAX_TRANSCRIBE_REQUEST_BYTES);
  if (body.tooLarge) return badRequest('Audio recording is too large.', 413);

  let form;
  try {
    form = await new Response(body.bytes, {
      headers: { 'Content-Type': contentTypeHeader },
    }).formData();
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
    path: '/api/voice/briefing',
    methods: {
      GET: (request, env) => withAuth(request, env, handleBriefing, internalError),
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
