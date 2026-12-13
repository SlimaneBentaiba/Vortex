// AI Provider Adapter registry — barrel export and factory.
//
// Exports every provider adapter's `createFromEnv(env)` factory, plus a
// registry that resolves an adapter by provider id. The Router (P1.3) will
// depend on this registry, never on individual provider modules directly.
//
// No API keys are stored here. Secrets are read from env at creation time.

import { createFromEnv as createGemini } from './providers/gemini.js';
import { createFromEnv as createGroq } from './providers/groq.js';
import { createFromEnv as createNvidia } from './providers/nvidia.js';
import { createFromEnv as createOpenRouter } from './providers/openrouter.js';
import { ERROR_CODES, MissingApiKeyError } from './contract.js';

const FACTORIES = {
  gemini: createGemini,
  groq: createGroq,
  nvidia: createNvidia,
  openrouter: createOpenRouter,
};

export const PROVIDER_IDS = Object.keys(FACTORIES);

/** Create an adapter for a provider from env. Throws MissingApiKeyError if unconfigured. */
export function createAdapter(providerId, env) {
  const factory = FACTORIES[providerId];
  if (!factory) {
    throw new MissingApiKeyError({ provider: providerId, message: `Unknown provider: ${providerId}` });
  }
  return factory(env);
}

/** Return every provider id that has a configured secret in env. */
export function configuredProviders(env) {
  return PROVIDER_IDS.filter((pid) => {
    const secret = secretFor(pid, env);
    return typeof secret === 'string' && secret.trim().length > 0;
  });
}

function secretFor(providerId, env) {
  switch (providerId) {
    case 'gemini': return env?.GEMINI_API_KEY;
    case 'groq': return env?.GROQ_API_KEY;
    case 'nvidia': return env?.NVIDIA_API_KEY;
    case 'openrouter': return env?.OPENROUTER_API_KEY;
    default: return undefined;
  }
}

/** All model configs across all providers (for the Capability Registry in P1.2). */
export function allModels(env) {
  const out = [];
  for (const pid of PROVIDER_IDS) {
    try {
      const adapter = createAdapter(pid, env);
      for (const m of adapter.getModels()) out.push(m);
    } catch {
      // Provider not configured: skip its models.
    }
  }
  return out;
}

// Re-export error classes and codes for consumers.
export { ERROR_CODES, MissingApiKeyError } from './contract.js';
