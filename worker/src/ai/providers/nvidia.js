// NVIDIA NIM provider adapter (OpenAI-compatible chat completions API).
//
// Endpoint: https://integrate.api.nvidia.com/v1/chat/completions
// Auth: Authorization: Bearer {NVIDIA_API_KEY} (server-side only).
//
// Models:
//   - mistral-large-4              (unverified: diagnostic ID mismatch with mistralai/mistral-large-4-1-t52a)
//   - nvidia/nemotron-3.5-bolt-e4b (verified from prior diagnostic evidence)
//
// Nemotron previously demonstrated streaming support and exposed reasoning_content;
// P1.1 does not implement streaming or reasoning — those belong to P1.2.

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

const PROVIDER_ID = 'nvidia';
const BASE_URL = 'https://integrate.api.nvidia.com/v1';
const DEFAULT_TIMEOUT_MS = 30_000;

export const MODELS = [
  { id: 'mistral-large-4', verified: false, provider: PROVIDER_ID },
  { id: 'nvidia/nemotron-3.5-bolt-e4b', verified: true, provider: PROVIDER_ID },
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

function nvidiaErrorFromResponse(status, body, provider) {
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
        headers: bearerHeaders(secret),
        body: JSON.stringify(buildRequestBody(request)),
      };

      response = await fetchWithTimeout(url.toString(), init, { timeoutMs });
      body = await readJson(response);

      if (!response.ok) {
        throw nvidiaErrorFromResponse(response.status, body, provider);
      }

      const choices = Array.isArray(body?.choices) ? body.choices : [];
      if (choices.length === 0) {
        throw new InvalidProviderResponseError({ provider, message: 'Provider returned no choices.', statusCode: response.status });
      }

      const choice = choices[0];
      const content = typeof choice?.message?.content === 'string' ? choice.message.content : '';
      const actualModel = typeof body?.model === 'string' ? body.model : request.model ?? null;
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
  const secret = env?.NVIDIA_API_KEY;
  return createAdapter({ secret, timeoutMs });
}
