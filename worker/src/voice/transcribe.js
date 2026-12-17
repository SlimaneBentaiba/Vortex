// Speech-to-text client for Groq Whisper (R9).
//
// Uploads one short audio recording as multipart/form-data to Groq's
// OpenAI-compatible transcription endpoint and returns plain text. Audio is
// validated before any network call and errors never include secrets or raw
// provider bodies.

import { VoiceError } from './errors.js';

export const MAX_TRANSCRIBE_BYTES = 8 * 1024 * 1024;
export const MAX_TRANSCRIBE_TEXT_CHARS = 5000;
export const DEFAULT_TRANSCRIBE_MODEL = 'whisper-large-v3-turbo';
export const GROQ_TRANSCRIPTIONS_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';

const DEFAULT_TIMEOUT_MS = 60_000;
const MODEL_RE = /^[A-Za-z0-9_./:-]{1,100}$/;
const LANGUAGE_RE = /^[a-z]{2,3}$/;

const MIME_MAP = Object.freeze({
  'audio/webm': { mime: 'audio/webm', ext: 'webm' },
  'audio/ogg': { mime: 'audio/ogg', ext: 'ogg' },
  'audio/mp4': { mime: 'audio/mp4', ext: 'm4a' },
  'audio/x-m4a': { mime: 'audio/mp4', ext: 'm4a' },
  'audio/m4a': { mime: 'audio/mp4', ext: 'm4a' },
  'audio/mpeg': { mime: 'audio/mpeg', ext: 'mp3' },
  'audio/mp3': { mime: 'audio/mpeg', ext: 'mp3' },
  'audio/wav': { mime: 'audio/wav', ext: 'wav' },
  'audio/x-wav': { mime: 'audio/wav', ext: 'wav' },
  'audio/wave': { mime: 'audio/wav', ext: 'wav' },
});

export function normalizeTranscribeMime(value) {
  if (typeof value !== 'string') return null;
  const base = value.split(';')[0].trim().toLowerCase();
  return MIME_MAP[base]?.mime ?? null;
}

function resolveModel(env) {
  const raw = typeof env?.GROQ_TRANSCRIBE_MODEL === 'string'
    ? env.GROQ_TRANSCRIBE_MODEL.trim()
    : '';
  return MODEL_RE.test(raw) ? raw : DEFAULT_TRANSCRIBE_MODEL;
}

function resolveLanguage(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') {
    throw new VoiceError('invalid_input', 'Language must be an ISO code.', { status: 400 });
  }
  const language = value.trim().toLowerCase();
  if (!LANGUAGE_RE.test(language)) {
    throw new VoiceError('invalid_input', 'Language must be an ISO code.', { status: 400 });
  }
  return language;
}

function validateInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new VoiceError('invalid_input', 'Audio is required.', { status: 400 });
  }
  const bytes = input.bytes;
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 1) {
    throw new VoiceError('invalid_input', 'Audio is required.', { status: 400 });
  }
  if (bytes.byteLength > MAX_TRANSCRIBE_BYTES) {
    throw new VoiceError('invalid_input', 'Audio recording is too large.', { status: 400 });
  }
  const mimeType = normalizeTranscribeMime(input.mimeType);
  if (!mimeType) {
    throw new VoiceError('invalid_input', 'Unsupported audio type.', { status: 400 });
  }
  const language = resolveLanguage(input.language);
  const ext = MIME_MAP[mimeType].ext;
  return { bytes, mimeType, language, fileName: `voice.${ext}` };
}

async function responseHasQuota(response) {
  try {
    const text = await response.text();
    if (!text || text.length > 4096) return false;
    const body = JSON.parse(text);
    const candidates = [
      body?.detail?.status,
      body?.detail?.code,
      body?.detail,
      body?.code,
      body?.error?.code,
      body?.error?.status,
      typeof body?.error === 'string' ? body.error : null,
    ];
    return candidates.some((value) => typeof value === 'string' && /quota/i.test(value));
  } catch {
    return false;
  }
}

function failureForStatus(status, quota) {
  if (quota) {
    return new VoiceError('quota_exhausted', 'Speech transcription quota is exhausted. Please try again later.', {
      status: 429,
    });
  }
  if (status === 429) {
    return new VoiceError('rate_limited', 'Speech transcription is rate-limited. Please wait and try again.', {
      status: 429,
    });
  }
  if (status === 401 || status === 403) {
    return new VoiceError('stt_unavailable', 'Voice transcription is not available right now.', { status: 503 });
  }
  if (status === 400 || status === 413 || status === 422) {
    return new VoiceError('invalid_input', 'That audio could not be transcribed.', { status: 400 });
  }
  return new VoiceError('transcription_failed', 'Voice transcription failed. Please try again.', { status: 503 });
}

function normalizeText(value) {
  if (typeof value !== 'string') return '';
  const cleaned = value.replace(/\u0000/g, '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  return cleaned.slice(0, MAX_TRANSCRIBE_TEXT_CHARS);
}

/** Public STT status. Never includes API keys. */
export function getSttStatus(env) {
  const configured = typeof env?.GROQ_API_KEY === 'string' && env.GROQ_API_KEY.trim().length > 0;
  return {
    provider: configured ? 'groq' : null,
    model: configured ? resolveModel(env) : null,
    maxAudioBytes: MAX_TRANSCRIBE_BYTES,
    maxTextChars: MAX_TRANSCRIBE_TEXT_CHARS,
  };
}

/**
 * Create the transcription service for one Worker environment.
 * @param {object} env - Worker bindings/secrets.
 * @param {{fetchImpl?: typeof fetch, timeoutMs?: number}} [options]
 */
export function createTranscriptionService(env, {
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function.');
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError('timeoutMs must be a positive number.');
  }
  const apiKey = typeof env?.GROQ_API_KEY === 'string' ? env.GROQ_API_KEY.trim() : '';
  const model = resolveModel(env);

  async function transcribe(input) {
    const { bytes, mimeType, language, fileName } = validateInput(input);
    if (!apiKey) {
      throw new VoiceError('stt_unavailable', 'Voice transcription is not configured.', { status: 503 });
    }

    const form = new FormData();
    form.append('file', new Blob([bytes], { type: mimeType }), fileName);
    form.append('model', model);
    form.append('response_format', 'json');
    if (language) form.append('language', language);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(GROQ_TRANSCRIPTIONS_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: 'application/json',
        },
        body: form,
        signal: controller.signal,
      });
      if (!response.ok) {
        const quota = await responseHasQuota(response);
        throw failureForStatus(response.status, quota);
      }

      let body;
      try {
        const raw = await response.text();
        body = JSON.parse(raw);
      } catch {
        throw new VoiceError('transcription_failed', 'Voice transcription failed. Please try again.', {
          status: 503,
        });
      }
      const text = normalizeText(body?.text);
      if (!text) {
        throw new VoiceError('no_speech', 'No speech was detected. Please try again.', { status: 422 });
      }
      return { text, provider: 'groq', model };
    } catch (error) {
      if (error instanceof VoiceError) throw error;
      if (error?.name === 'AbortError') {
        throw new VoiceError('transcription_failed', 'Voice transcription timed out. Please try again.', {
          status: 503,
        });
      }
      throw new VoiceError('transcription_failed', 'Voice transcription failed. Please try again.', {
        status: 503,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  return { transcribe, status: () => getSttStatus(env) };
}
