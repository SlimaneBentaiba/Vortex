// Text-to-speech service (R9) behind one interface.
//
// Providers:
//   1. Gemini 3.8 TTS (default) when GEMINI_API_KEY is set: flash-lite primary,
//      flash fallback model, prebuilt voice Erinome by default.
//   2. ElevenLabs free tier (ready-made voice, no cloning) when ELEVENLABS_API_KEY is set.
//   3. Groq Orpheus fallback when GROQ_API_KEY is set.
//   4. If all configured providers fail, callers get a VoiceError and the browser
//      UI falls back to speechSynthesis.
//
// Synthesized audio is cached per verified user in D1 when available. Only a
// SHA-256 cache key and audio bytes are stored; plaintext text is never stored
// and provider secrets or response bodies never appear in errors.

import { VoiceError, MAX_CACHED_AUDIO_BYTES } from './errors.js';
import { createVoiceRepository } from './repository.js';
import { classifySensitivity, detectSecret } from '../memory/policy.js';

export const MAX_TTS_TEXT_CHARS = 2000;
export const GEMINI_TTS_MODELS = Object.freeze([
  'gemini-3.8-flash-lite-tts',
  'gemini-3.8-flash-tts',
]);
export const DEFAULT_GEMINI_TTS_VOICE = 'Erinome';
export const DEFAULT_GEMINI_TTS_STYLE = 'Calm, poised, confident, measured pace, understated precision.';
export const DEFAULT_ELEVENLABS_VOICE = '21m00Tcm4TlvDq8ikWAM';
export const DEFAULT_ELEVENLABS_MODEL = 'eleven_multilingual_v2';
export const DEFAULT_GROQ_TTS_MODEL = 'canopylabs/orpheus-v1-english';
export const DEFAULT_GROQ_TTS_VOICE = 'autumn';

const GEMINI_TTS_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const ELEVEN_BASE = 'https://api.elevenlabs.io/v1/text-to-speech';
const GEMINI_VOICES = new Set([
  'Zephyr', 'Puck', 'Charon', 'Kore', 'Fenrir', 'Leda', 'Orus', 'Aoede',
  'Callirrhoe', 'Autonoe', 'Enceladus', 'Iapetus', 'Umbriel', 'Algieba',
  'Despina', 'Erinome', 'Algenib', 'Rasalgethi', 'Achernar', 'Alnilam',
  'Schedar', 'Gacrux', 'Pulcherrima', 'Achird', 'Zubenelgenubi',
  'Vindemiatrix', 'Sadachbia', 'Sadaltager', 'Sulafat',
]);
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

function geminiConfig(env) {
  const apiKey = trimString(env?.GEMINI_API_KEY);
  if (!apiKey) return null;
  const rawVoice = trimString(env?.GEMINI_TTS_VOICE);
  const voice = GEMINI_VOICES.has(rawVoice) ? rawVoice : DEFAULT_GEMINI_TTS_VOICE;
  return { apiKey, voice, style: DEFAULT_GEMINI_TTS_STYLE };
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
  const gemini = geminiConfig(env);
  if (gemini) providers.push({ id: 'gemini', config: gemini });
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
  const gemini = geminiConfig(env);
  const eleven = elevenConfig(env);
  const groq = groqConfig(env);
  const configTag = `${gemini?.voice ?? '-'}|${eleven?.voice ?? '-'}|${groq?.voice ?? '-'}`;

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

  function base64ToBytes(value) {
    if (typeof value !== 'string' || value.length === 0 || value.length > 900000) {
      throw new VoiceError('invalid_response', 'Speech provider returned no usable audio.');
    }
    try {
      const binary = atob(value);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      return bytes;
    } catch {
      throw new VoiceError('invalid_response', 'Speech provider returned unreadable audio.');
    }
  }

  function wrapPcmAsWav(bytes, sampleRate = 24000) {
    const header = new Uint8Array(44);
    const view = new DataView(header.buffer);
    const writeStr = (offset, value) => {
      for (let i = 0; i < value.length; i += 1) header[offset + i] = value.charCodeAt(i);
    };
    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + bytes.length, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, 'data');
    view.setUint32(40, bytes.length, true);
    const out = new Uint8Array(44 + bytes.length);
    out.set(header, 0);
    out.set(bytes, 44);
    return out;
  }

  function normalizeGeminiAudio(bytes, rawMime) {
    const mime = String(rawMime ?? '').split(';')[0].trim().toLowerCase();
    if (mime === 'audio/l16' || mime === 'audio/pcm') {
      const match = /rate=(\d+)/i.exec(String(rawMime ?? ''));
      const rate = match ? Number(match[1]) : 24000;
      const wrapped = wrapPcmAsWav(bytes, Number.isFinite(rate) && rate > 0 ? rate : 24000);
      if (wrapped.byteLength > MAX_CACHED_AUDIO_BYTES) {
        throw new VoiceError('invalid_response', 'Speech provider returned no usable audio.');
      }
      return { audio: wrapped, mimeType: 'audio/wav' };
    }
    const mimeType = normalizeAudioMime(rawMime);
    if (!mimeType) {
      throw new VoiceError('invalid_response', 'Speech provider returned an unsupported audio type.');
    }
    if (bytes.byteLength < 1 || bytes.byteLength > MAX_CACHED_AUDIO_BYTES) {
      throw new VoiceError('invalid_response', 'Speech provider returned no usable audio.');
    }
    return { audio: bytes, mimeType };
  }

  async function generateGeminiModel(config, model, text) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const url = `${GEMINI_TTS_BASE}/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(config.apiKey)}`;
    try {
      let response;
      try {
        response = await fetchImpl(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            contents: [{
              parts: [{
                text,
                speechMetadata: { style: config.style },
              }],
            }],
            generationConfig: {
              responseModalities: ['AUDIO'],
              speechConfig: {
                voiceConfig: { voice: config.voice },
              },
            },
          }),
          signal: controller.signal,
        });
      } catch (error) {
        if (error?.name === 'AbortError') {
          throw new VoiceError('timeout', 'Speech provider timed out.');
        }
        throw new VoiceError('provider_unavailable', 'Speech provider is unavailable.');
      }
      if (!response.ok) {
        const quota = await responseHasQuota(response);
        throw new VoiceError(
          mapHttpError(response.status, quota),
          'Speech provider request failed.',
          { status: response.status },
        );
      }
      let body;
      try {
        const raw = await response.text();
        if (!raw || raw.length > 2_000_000) throw new Error('too large');
        body = JSON.parse(raw);
      } catch {
        throw new VoiceError('invalid_response', 'Speech provider returned an unreadable response.');
      }
      const parts = body?.candidates?.[0]?.content?.parts;
      const inline = Array.isArray(parts)
        ? parts.map((part) => part?.inlineData ?? part?.inline_data).find((item) => item && typeof item === 'object')
        : null;
      if (!inline || typeof inline.data !== 'string') {
        throw new VoiceError('invalid_response', 'Speech provider returned no usable audio.');
      }
      const rawMime = inline.mimeType ?? inline.mime_type;
      const bytes = base64ToBytes(inline.data);
      const audio = normalizeGeminiAudio(bytes, rawMime ?? 'audio/wav');
      return { ...audio, provider: 'gemini', voice: config.voice };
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

  async function generateGemini(config, text) {
    let lastError = null;
    for (const model of GEMINI_TTS_MODELS) {
      try {
        return await generateGeminiModel(config, model, text);
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError ?? new VoiceError('provider_unavailable', 'Speech provider is unavailable.');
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
    const classification = classifySensitivity([text]);
    const sensitive = Boolean(detectSecret([text]))
      || classification.level === 'sensitive'
      || classification.level === 'restricted';
    if (sensitive) {
      return {
        ok: false,
        error: 'sensitive_text',
        message: 'Speech is disabled for sensitive content. Use the browser voice instead.',
        fallback: 'browser',
      };
    }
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
        const generated = provider.id === 'gemini'
          ? await generateGemini(provider.config, text)
          : provider.id === 'elevenlabs'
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
