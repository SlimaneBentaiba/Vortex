// Text-to-speech service (R9) behind one interface.
//
// Providers:
//   1. ElevenLabs free tier (ready-made voice, no cloning) when ELEVENLABS_API_KEY is set.
//   2. Groq Orpheus fallback when GROQ_API_KEY is set.
//   3. If all configured providers fail, callers get a VoiceError and the browser
//      UI falls back to speechSynthesis.
//
// Synthesized audio is cached per verified user in D1 when available. Only a
// SHA-256 cache key and audio bytes are stored; plaintext text is never stored
// and provider secrets or response bodies never appear in errors.

import { VoiceError, MAX_CACHED_AUDIO_BYTES } from './errors.js';
import { createVoiceRepository } from './repository.js';

export const MAX_TTS_TEXT_CHARS = 2000;
export const DEFAULT_ELEVENLABS_VOICE = '21m00Tcm4TlvDq8ikWAM';
export const DEFAULT_ELEVENLABS_MODEL = 'eleven_multilingual_v2';
export const DEFAULT_GROQ_TTS_MODEL = 'canopylabs/orpheus-v1-english';
export const DEFAULT_GROQ_TTS_VOICE = 'autumn';

const ELEVEN_BASE = 'https://api.elevenlabs.io/v1/text-to-speech';
const GROQ_TTS_URL = 'https://api.groq.com/openai/v1/audio/speech';
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_USER_ID = 128;
const ALLOWED_KINDS = new Set(['reply', 'briefing']);
const VOICE_RE = /^[A-Za-z0-9_.:-]{1,100}$/;
const MODEL_RE = /^[A-Za-z0-9_./:-]{1,120}$/;
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const MIME_MAP = Object.freeze({
  'audio/mpeg': 'audio/mpeg',
  'audio/mp3': 'audio/mpeg',
  'audio/wav': 'audio/wav',
  'audio/x-wav': 'audio/wav',
  'audio/wave': 'audio/wav',
  'audio/ogg': 'audio/ogg',
});

function trimString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function elevenConfig(env) {
  const apiKey = trimString(env?.ELEVENLABS_API_KEY);
  if (!apiKey) return null;
  const voice = trimString(env?.ELEVENLABS_VOICE_ID) || DEFAULT_ELEVENLABS_VOICE;
  if (!VOICE_RE.test(voice)) return null;
  const rawModel = trimString(env?.ELEVENLABS_MODEL_ID);
  const model = MODEL_RE.test(rawModel) ? rawModel : DEFAULT_ELEVENLABS_MODEL;
  return { apiKey, voice, model };
}

function groqConfig(env) {
  const apiKey = trimString(env?.GROQ_API_KEY);
  if (!apiKey) return null;
  const voice = trimString(env?.GROQ_TTS_VOICE) || DEFAULT_GROQ_TTS_VOICE;
  if (!VOICE_RE.test(voice)) return null;
  const rawModel = trimString(env?.GROQ_TTS_MODEL);
  const model = MODEL_RE.test(rawModel) ? rawModel : DEFAULT_GROQ_TTS_MODEL;
  return { apiKey, voice, model };
}

function configuredProviders(env) {
  const providers = [];
  const eleven = elevenConfig(env);
  if (eleven) providers.push({ id: 'elevenlabs', config: eleven });
  const groq = groqConfig(env);
  if (groq) providers.push({ id: 'groq', config: groq });
  return providers;
}

/** Public status view. Never includes keys, voice config secrets or user data. */
export function getTtsStatus(env) {
  const providers = configuredProviders(env).map((item) => item.id);
  return {
    providers,
    primary: providers[0] ?? null,
    fallback: providers[1] ?? null,
    browserFallback: true,
    maxTextChars: MAX_TTS_TEXT_CHARS,
  };
}

function normalizeAudioMime(value) {
  const base = String(value ?? '').split(';')[0].trim().toLowerCase();
  return MIME_MAP[base] ?? null;
}

function mapHttpError(status, quota) {
  if (quota) return 'quota_exhausted';
  if (status === 429) return 'rate_limited';
  if (status === 401 || status === 403) return 'auth_failed';
  if (status === 400 || status === 404 || status === 413 || status === 422) return 'invalid_request';
  if (status === 408 || status === 504) return 'timeout';
  return 'provider_unavailable';
}

async function responseHasQuota(response) {
  try {
    const text = await response.text();
    if (!text || text.length > 4096) return false;
    const body = JSON.parse(text);
    const candidates = [
      body?.detail?.status,
      body?.detail?.code,
      body?.code,
      body?.error?.code,
      body?.error?.status,
    ];
    return candidates.some((value) => typeof value === 'string' && /quota/i.test(value));
  } catch {
    return false;
  }
}

function validateSynthesizeInput(userId, input) {
  if (typeof userId !== 'string' || userId.trim().length === 0 || userId.length > MAX_USER_ID) {
    throw new VoiceError('invalid_input', 'A valid user id is required.', { status: 400 });
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new VoiceError('invalid_input', 'A request object is required.', { status: 400 });
  }
  const text = typeof input.text === 'string' ? input.text.trim() : '';
  if (!text) throw new VoiceError('invalid_input', 'Text is required.', { status: 400 });
  if (text.length > MAX_TTS_TEXT_CHARS) {
    throw new VoiceError('invalid_input', 'Text is too long for speech.', { status: 400 });
  }
  if (CONTROL_RE.test(text)) {
    throw new VoiceError('invalid_input', 'Text contains unsupported control characters.', { status: 400 });
  }
  const kind = input.kind === undefined ? 'reply' : input.kind;
  if (!ALLOWED_KINDS.has(kind)) {
    throw new VoiceError('invalid_input', 'Unsupported speech kind.', { status: 400 });
  }
  return { text, kind };
}

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Create the voice service for one Worker environment.
 * @param {object} env - Worker bindings/secrets.
 * @param {{fetchImpl?: typeof fetch, repository?: object|null, timeoutMs?: number}} [options]
 */
export function createTtsService(env, {
  fetchImpl = globalThis.fetch,
  repository,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function.');
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError('timeoutMs must be a positive number.');
  }

  let repo = repository;
  if (repo === undefined) {
    if (env?.DB) {
      try { repo = createVoiceRepository(env.DB); } catch { repo = null; }
    } else {
      repo = null;
    }
  }

  const providers = configuredProviders(env);
  const eleven = elevenConfig(env);
  const groq = groqConfig(env);
  const configTag = `${eleven?.voice ?? '-'}|${groq?.voice ?? '-'}`;

  async function postForAudio(url, init) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(url, { ...init, signal: controller.signal });
      if (!response.ok) {
        const quota = await responseHasQuota(response);
        throw new VoiceError(
          mapHttpError(response.status, quota),
          'Speech provider request failed.',
          { status: response.status },
        );
      }
      let audio;
      try {
        audio = new Uint8Array(await response.arrayBuffer());
      } catch {
        throw new VoiceError('invalid_response', 'Speech provider returned unreadable audio.');
      }
      if (audio.byteLength < 1 || audio.byteLength > MAX_CACHED_AUDIO_BYTES) {
        throw new VoiceError('invalid_response', 'Speech provider returned no usable audio.');
      }
      const mimeType = normalizeAudioMime(response.headers?.get?.('content-type'));
      if (!mimeType) {
        throw new VoiceError('invalid_response', 'Speech provider returned an unsupported audio type.');
      }
      return { audio, mimeType };
    } catch (error) {
      if (error instanceof VoiceError) throw error;
      if (error?.name === 'AbortError') {
        throw new VoiceError('timeout', 'Speech provider timed out.');
      }
      throw new VoiceError('provider_unavailable', 'Speech provider is unavailable.');
    } finally {
      clearTimeout(timer);
    }
  }

  async function generateElevenLabs(config, text) {
    const url = `${ELEVEN_BASE}/${encodeURIComponent(config.voice)}?output_format=mp3_44100_128`;
    const audio = await postForAudio(url, {
      method: 'POST',
      headers: {
        'xi-api-key': config.apiKey,
        'Content-Type': 'application/json',
        Accept: 'audio/mpeg',
      },
      body: JSON.stringify({ text, model_id: config.model }),
    });
    return { ...audio, provider: 'elevenlabs', voice: config.voice };
  }

  async function generateGroq(config, text) {
    const audio = await postForAudio(GROQ_TTS_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'audio/wav',
      },
      body: JSON.stringify({
        model: config.model,
        input: text,
        voice: config.voice,
        response_format: 'wav',
      }),
    });
    return { ...audio, provider: 'groq', voice: config.voice };
  }

  async function synthesize(userId, input) {
    const { text } = validateSynthesizeInput(userId, input);
    if (providers.length === 0) {
      throw new VoiceError('tts_unavailable', 'Speech is not configured. Use the browser voice instead.', {
        status: 503,
      });
    }

    const cacheKey = await sha256Hex(`${userId}\n${configTag}\n${text}`);
    if (repo) {
      try {
        const cached = await repo.getCachedAudio(userId, cacheKey);
        if (cached && cached.audio instanceof Uint8Array && cached.byteLength === cached.audio.byteLength) {
          return {
            audio: cached.audio,
            mimeType: cached.mimeType,
            provider: cached.provider,
            voice: cached.voice,
            cached: true,
          };
        }
      } catch {
        // Cache read failures must never block playback.
      }
    }

    const attempts = [];
    let result = null;
    for (const provider of providers) {
      try {
        const generated = provider.id === 'elevenlabs'
          ? await generateElevenLabs(provider.config, text)
          : await generateGroq(provider.config, text);
        result = {
          audio: generated.audio,
          mimeType: generated.mimeType,
          provider: generated.provider,
          voice: generated.voice,
          cached: false,
        };
        break;
      } catch (error) {
        const code = error instanceof VoiceError ? error.code : 'provider_unavailable';
        attempts.push({ provider: provider.id, code });
      }
    }

    if (!result) {
      const allQuota = attempts.length > 0
        && attempts.every((item) => item.code === 'quota_exhausted' || item.code === 'rate_limited');
      if (allQuota) {
        throw new VoiceError('quota_exhausted', 'Speech quota is exhausted. Use the browser voice instead.', {
          status: 429,
          attempts,
        });
      }
      throw new VoiceError('tts_unavailable', 'Speech is not available right now. Use the browser voice instead.', {
        status: 503,
        attempts,
      });
    }

    if (repo) {
      try {
        await repo.putCachedAudio(userId, {
          cacheKey,
          provider: result.provider,
          voice: result.voice,
          mimeType: result.mimeType,
          audio: result.audio,
        });
      } catch {
        // Cache write failures must never block playback.
      }
    }
    return result;
  }

  return { synthesize, status: () => getTtsStatus(env) };
}
