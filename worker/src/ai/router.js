// Smart AI Router (P1.3).
//
// Selects the most appropriate available FREE model based on task requirements
// and verified capabilities from the P1.2 Capability Registry.
// The Capability Registry is the source of truth for model capabilities.
//
// Design principles:
//   - A model can only be selected for a capability marked "supported".
//   - "unknown" is never treated as supported.
//   - Strict FREE-only enforcement: a model is eligible ONLY when
//     freeTierEligible === true. Unknown (null/undefined) and confirmed-paid
//     (false) models are both excluded. Never select a model that could incur
//     an unapproved cost.
//   - Verified models are preferred over unverified models; registry order breaks ties.
//   - Selection is deterministic for identical inputs and registry state.
//   - No provider requests are executed here. No API keys are stored or exposed.
//   - Independent of the frontend and execution engine.

import {
  CAPABILITY_SUPPORTED,
  CAPABILITY_NAMES,
  listModels,
} from './registry.js';

// Maps each provider id to the env var holding its API key (server-side only).
const PROVIDER_SECRET_ENV = Object.freeze({
  gemini: 'GEMINI_API_KEY',
  groq: 'GROQ_API_KEY',
  nvidia: 'NVIDIA_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
});

/** True when the provider has a configured non-whitespace API key in env. Never reveals the key value. */
function providerHasCredentials(providerId, env) {
  const keyName = PROVIDER_SECRET_ENV[providerId];
  if (!keyName) return false;
  const value = env == null ? undefined : env[keyName];
  return typeof value === 'string' && value.trim().length > 0;
}

/** Validate the task requirements (capabilities array). */
function validateCapabilities(capabilities) {
  if (!Array.isArray(capabilities) || capabilities.length === 0) {
    throw new Error('Invalid task requirements: capabilities must be a non-empty array.');
  }
  for (const cap of capabilities) {
    if (typeof cap !== 'string' || !CAPABILITY_NAMES.includes(cap)) {
      throw new Error(`Invalid task requirement: unknown capability "${cap}".`);
    }
  }
}

const TIER_PRIORITY = Object.freeze({
  fast: [
    'groq|qwen/qwen3.8-27b',
    'groq|openai/gpt-oss-120b',
    'openrouter|openrouter/free',
    'gemini|gemini-3.8-flash',
    'gemini|gemini-4-hydrogen',
    'nvidia|nvidia/nemotron-3.5-bolt-e4b',
    'nvidia|mistral-large-4',
  ],
  complex: [
    'gemini|gemini-4-hydrogen',
    'nvidia|nvidia/nemotron-3.5-bolt-e4b',
    'nvidia|mistral-large-4',
    'gemini|gemini-3.8-flash',
    'groq|openai/gpt-oss-120b',
    'groq|qwen/qwen3.8-27b',
    'openrouter|openrouter/free',
  ],
});

/**
 * Select the best eligible free model for the given required capabilities.
 *
 * @param {object} params
 * @param {string[]} params.capabilities - Required capabilities (subset of CAPABILITY_NAMES).
 * @param {object} [params.env] - Worker environment, used only to check for configured provider API keys.
 * @param {string} [params.tier] - Optional task tier ('fast' or 'complex') controlling priority order.
 * @returns {object} Structured selection result (ok: true) or no-eligible-model result (ok: false).
 */
export function selectModel({ capabilities, env, tier } = {}) {
  validateCapabilities(capabilities);

  const models = listModels(); // deep copies: safe to read, cannot mutate registry
  const considered = [];

  for (const model of models) {
    const entry = {
      provider: model.provider,
      modelId: model.modelId,
      verified: model.verified,
      freeTierEligible: model.freeTierEligible,
      eligible: false,
      reasons: [],
    };

    // Capability check: every required capability must be "supported".
    for (const cap of capabilities) {
      const capEntry = model.capabilities[cap];
      const state = capEntry == null ? 'missing' : capEntry.state;
      if (state !== CAPABILITY_SUPPORTED) {
        entry.reasons.push(`does not support required capability "${cap}" (state: ${state})`);
      }
    }

    // Credentials check: skip providers without a configured non-whitespace API key.
    if (!providerHasCredentials(model.provider, env)) {
      entry.reasons.push(`provider credentials not configured (${PROVIDER_SECRET_ENV[model.provider]})`);
    }

    // Strict free-only enforcement: only explicitly confirmed free-tier eligible models qualify.
    // freeTierEligible === false (confirmed paid) and null/undefined (unknown) are both excluded.
    if (model.freeTierEligible !== true) {
      entry.reasons.push('free-tier eligibility not confirmed');
    }

    entry.eligible = entry.reasons.length === 0;
    considered.push(entry);
  }

  const eligible = considered.filter((c) => c.eligible);

  // ---- No eligible model ------------------------------------------------
  if (eligible.length === 0) {
    return {
      ok: false,
      error: 'no_eligible_model',
      requiredCapabilities: capabilities,
      message: `No eligible free model supports all required capabilities: ${capabilities.join(', ')}.`,
      considered: considered.map((c) => ({
        provider: c.provider,
        modelId: c.modelId,
        verified: c.verified,
        eligible: c.eligible,
        reasons: c.reasons,
      })),
    };
  }

  // ---- Deterministic ranking --------------------------------------------
  // Verified models first, then registry (insertion) order as a stable tiebreaker.
  // `eligible` is a fresh array from .filter(), so sorting is safe.
  const tierList = typeof tier === 'string' ? TIER_PRIORITY[tier] : null;
  eligible.sort((a, b) => {
    if (a.verified !== b.verified) return a.verified ? -1 : 1;
    if (tierList) {
      const idxA = tierList.indexOf(`${a.provider}|${a.modelId}`);
      const idxB = tierList.indexOf(`${b.provider}|${b.modelId}`);
      const rankA = idxA === -1 ? 999 : idxA;
      const rankB = idxB === -1 ? 999 : idxB;
      if (rankA !== rankB) return rankA - rankB;
    }
    return 0;
  });

  const selected = eligible[0];

  // Alternatives: other eligible models, with why they were not selected.
  const alternatives = eligible
    .filter((c) => !(c.provider === selected.provider && c.modelId === selected.modelId))
    .map((c) => ({
      provider: c.provider,
      modelId: c.modelId,
      verified: c.verified,
      reason: `Eligible (supports all required capabilities), but ranked below ${selected.provider}/${selected.modelId} (verified=${selected.verified} vs ${c.verified}; registry order tiebreaker).`,
    }));

  // Excluded: ineligible models, with reasons.
  const excluded = considered
    .filter((c) => !c.eligible)
    .map((c) => ({
      provider: c.provider,
      modelId: c.modelId,
      verified: c.verified,
      reasons: c.reasons,
    }));

  // Evidence for the required capabilities of the selected model.
  const selectedModel = models.find((m) => m.provider === selected.provider && m.modelId === selected.modelId);
  const capabilityEvidence = {};
  for (const cap of capabilities) {
    const capEntry = selectedModel.capabilities[cap];
    capabilityEvidence[cap] = {
      state: capEntry.state,
      evidence: capEntry.evidence,
      source: capEntry.source,
    };
  }

  return {
    ok: true,
    requiredCapabilities: capabilities,
    selection: {
      provider: selected.provider,
      modelId: selected.modelId,
      verified: selected.verified,
      freeTierEligible: selected.freeTierEligible,
      reason: `Supports all required capabilities (${capabilities.join(', ')}) with state "supported". ${selected.verified ? 'Verified model.' : 'Unverified model.'} Ranked highest among ${eligible.length} eligible candidate(s) (verified first, then registry order).`,
    },
    capabilityEvidence,
    alternatives,
    excluded,
    considered,
  };
}

// Exposed for testing / transparency. Values are env var names only, never secrets.
export { PROVIDER_SECRET_ENV };
