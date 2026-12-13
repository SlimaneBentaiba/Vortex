// OpenRouter provider adapter (OpenAI-compatible chat completions API).
//
// Endpoint: https://openrouter.ai/api/v1/chat/completions
// Auth: Authorization: Bearer {OPENROUTER_API_KEY} (server-side only).
//
// Models:
//   - openrouter/free         (route verified from prior diagnostic evidence)
//     The previously observed actual model was recursive/flint-v1.1:free, but that
//     is NOT guaranteed to remain the same. The actualModel field is populated from
//     the provider's response and never hardcoded.
//
// OpenRouter recommends sending HTTP-Referer and X-Title headers; both are public
// non-secret identifiers.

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
import { fetchWithTimeout, readJson, normalizeFetchError, bearerHeaders } from '../transport.js';

const PROVIDER_ID = 'openrouter';
const BASE_URL = 'https://openrouter.ai/api/v1';
const DEFAULT_TIMEOUT_MS = 30_000;

export const MODELS = [
  { id: 'openrouter/free', verified: true, provider: PROVIDER_ID },
];

const MODEL_IDS = new Set(MODELS.map((m) => m.id));

function buildRequestBody(request) {
  const body = {
    model: request.model,
    messages: request.messages.map((msg) => ({ role: msg.role, content: msg.content })),
    stream: false,
  };
  if (typeof request.options?.maxTokens === 'number') body.max_tokens = request.options.maxTokens;
  if (typeof request.options?.temperature === 'number') body.temperature = request.options.temperature;
  return body;
}

function mapFinishReason(reason) {
  if (!reason) return null;
  return normalizeFinishReason(reason);
}

function openrouterErrorFromResponse(status, body, provider) {
  if (status === 400) return new InvalidRequestError({ provider, message: 'Provider rejected the request.' });
  if (status === 401 || status === 403) return new AuthFailureError({ provider, message: 'Provider authentication failed.' });
  if (status === 429) return new RateLimitError({ provider, message: 'Provider rate limit exceeded.' });
  if (status === 502 || status === 503 || status === 504) {
    return new ProviderUnavailableError({ provider, message: 'Provider is temporarily unavailable.' });
  }
  return errorForStatus(status, { provider, body });
}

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
      const url = new URL(`${BASE_URL}/chat/completions`);

      const init = {
        method: 'POST',
        headers: bearerHeaders(secret, {
          extra: {
            'HTTP-Referer': 'https://vortex.local',
            'X-Title': 'VORTEX',
          },
        }),
        body: JSON.stringify(buildRequestBody(request)),
      };

      response = await fetchWithTimeout(url.toString(), init, { timeoutMs });
      body = await readJson(response);

      if (!response.ok) {
        throw openrouterErrorFromResponse(response.status, body, provider);
      }

      const choices = Array.isArray(body?.choices) ? body.choices : [];
      if (choices.length === 0) {
        throw new InvalidProviderResponseError({ provider, message: 'Provider returned no choices.', statusCode: response.status });
      }

      const choice = choices[0];
      const content = typeof choice?.message?.content === 'string' ? choice.message.content : '';
      const actualModel = typeof body?.model === 'string' ? body.model : null;
      const finishReason = mapFinishReason(choice?.finish_reason);
      const usage = normalizeUsage({
        promptTokens: body?.usage?.prompt_tokens,
        completionTokens: body?.usage?.completion_tokens,
        totalTokens: body?.usage?.total_tokens,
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

export function createFromEnv(env, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const secret = env?.OPENROUTER_API_KEY;
  return createAdapter({ secret, timeoutMs });
}
