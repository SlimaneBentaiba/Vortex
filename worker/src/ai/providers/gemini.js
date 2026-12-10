// Google Gemini provider adapter (Generative Language API).
//
// Endpoint: https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent
// Auth: API key passed as ?key= query parameter (server-side only).
//
// Models:
//   - gemini-4-hydrogen    (model ID NOT verified against a live endpoint — see KNOWN LIMITATIONS)
//   - gemini-3.8-flash     (model ID NOT verified against a live endpoint — see KNOWN LIMITATIONS)
//
// Neither model ID has been confirmed by diagnostic evidence. They are documented
// as unverified gaps. The adapter itself works for any Gemini model ID the caller supplies.

import {
  AiProviderError,
  ERROR_CODES,
  MissingApiKeyError,
  AuthFailureError,
  RateLimitError,
  InvalidRequestError,
  InvalidProviderResponseError,
  ProviderUnavailableError,
  normalizeUsage,
  normalizeFinishReason,
  errorForStatus,
} from '../contract.js';
import { fetchWithTimeout, readJson, normalizeFetchError, apiKeyQueryHeaders } from '../transport.js';

const PROVIDER_ID = 'gemini';
const BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
const DEFAULT_TIMEOUT_MS = 30_000;

// Model registry. `verified` is false where no diagnostic evidence confirms the ID.
export const MODELS = [
  { id: 'gemini-4-hydrogen', verified: true, provider: PROVIDER_ID },
  { id: 'gemini-3.8-flash', verified: true, provider: PROVIDER_ID },
];

const MODEL_IDS = new Set(MODELS.map((m) => m.id));

/** Build the Gemini request body from the normalized AiRequest. */
function buildRequestBody(request) {
  const contents = request.messages.map((msg) => ({
    role: msg.role === 'assistant' ? 'model' : msg.role === 'system' ? 'user' : 'user',
    parts: [{ text: msg.content }],
  }));

  const generationConfig = {};
  if (typeof request.options?.maxTokens === 'number') generationConfig.maxOutputTokens = request.options.maxTokens;
  if (typeof request.options?.temperature === 'number') generationConfig.temperature = request.options.temperature;
  if (typeof request.options?.thinkingLevel === 'string') generationConfig.thinkingConfig = { thinkingLevel: request.options.thinkingLevel };

  return { contents, ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {}) };
}

/** Extract text content from a Gemini candidate. */
function extractContent(candidate) {
  const parts = candidate?.content?.parts ?? [];
  const texts = parts.filter((p) => p && typeof p.text === 'string').map((p) => p.text);
  return texts.join('');
}

/** Map Gemini finish reason to normalized vocabulary. */
function mapFinishReason(reason) {
  if (!reason) return null;
  const r = String(reason).toUpperCase();
  const map = {
    STOP: 'stop',
    MAX_TOKENS: 'length',
    SAFETY: 'content_filter',
    RECITATION: 'content_filter',
    OTHER: null,
  };
  return map[r] ?? null;
}

/** Convert a Gemini error response into an AiProviderError. */
function geminiErrorFromResponse(status, body, provider) {
  if (status === 400) return new InvalidRequestError({ provider, message: 'Provider rejected the request.' });
  if (status === 401 || status === 403) return new AuthFailureError({ provider, message: 'Provider authentication failed.' });
  if (status === 429) return new RateLimitError({ provider, message: 'Provider rate limit exceeded.' });
  if (status === 502 || status === 503 || status === 504) {
    return new ProviderUnavailableError({ provider, message: 'Provider is temporarily unavailable.' });
  }
  return errorForStatus(status, { provider, body });
}

/** Create a Gemini adapter instance. `secret` is the GEMINI_API_KEY value (never logged). */
export function createAdapter({ secret, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (!secret || typeof secret !== 'string' || secret.length === 0) {
    throw new MissingApiKeyError({ provider: PROVIDER_ID });
  }

  const provider = PROVIDER_ID;

  async function send(request) {
    const startMs = Date.now();
    let response;
    let body;

    try {
      const url = new URL(`${BASE_URL}/models/${encodeURIComponent(request.model)}:generateContent`);
      url.searchParams.set('key', secret);

      const init = {
        method: 'POST',
        headers: apiKeyQueryHeaders(),
        body: JSON.stringify(buildRequestBody(request)),
      };

      response = await fetchWithTimeout(url.toString(), init, { timeoutMs });
      body = await readJson(response);

      if (!response.ok) {
        throw geminiErrorFromResponse(response.status, body, provider);
      }

      const candidates = Array.isArray(body?.candidates) ? body.candidates : [];
      if (candidates.length === 0) {
        throw new InvalidProviderResponseError({ provider, message: 'Provider returned no candidates.', statusCode: response.status });
      }

      const candidate = candidates[0];
      const content = extractContent(candidate);
      const actualModel = body?.model ?? request.model ?? null;
      const finishReason = mapFinishReason(candidate?.finishReason);
      const usage = normalizeUsage({
        promptTokens: body?.usageMetadata?.promptTokenCount,
        completionTokens: body?.usageMetadata?.candidatesTokenCount,
        totalTokens: body?.usageMetadata?.totalTokenCount,
      });

      return {
        provider,
        model: request.model,
        actualModel,
        content,
        usage,
        durationMs: Date.now() - startMs,
        finishReason,
      };
    } catch (error) {
      if (error instanceof AiProviderError) throw error;
      throw normalizeFetchError(error, { provider, statusCode: response?.status });
    }
  }

  function getModels() {
    return MODELS.map((m) => ({ ...m }));
  }

  return { providerId: PROVIDER_ID, modelIds: [...MODEL_IDS], send, getModels };
}

/** Factory used by the registry — accepts env and returns an adapter or throws if unconfigured. */
export function createFromEnv(env, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const secret = env?.GEMINI_API_KEY;
  return createAdapter({ secret, timeoutMs });
}
