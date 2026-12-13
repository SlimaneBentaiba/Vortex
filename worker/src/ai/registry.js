// AI Capability Registry (P1.2).
//
// Centralized, read-only registry describing the verified capabilities and
// configuration of all seven AI model targets implemented in P1.1.
//
// Capability states: supported | unsupported | unknown.
//   - supported: capability has been verified (diagnostic evidence or P1.1 implementation).
//   - unsupported: capability is explicitly not supported (by design or provider limitation).
//   - unknown: no evidence either way; never assumed.
//
// Model IDs, context limits, token limits, and free-tier availability are
// never invented. Missing metadata is null (unknown).
//
// Capabilities are never inferred from provider branding or model family.
// Evidence sources are documented per capability so the Router (P1.3) can
// distinguish verified capability from assumption.

import { MODELS as GEMINI_MODELS } from './providers/gemini.js';
import { MODELS as GROQ_MODELS } from './providers/groq.js';
import { MODELS as NVIDIA_MODELS } from './providers/nvidia.js';
import { MODELS as OPENROUTER_MODELS } from './providers/openrouter.js';

export const CAPABILITY_SUPPORTED = 'supported';
export const CAPABILITY_UNSUPPORTED = 'unsupported';
export const CAPABILITY_UNKNOWN = 'unknown';

export const EVIDENCE_DIAGNOSTIC = 'diagnostic';
export const EVIDENCE_IMPLEMENTATION = 'implementation';
export const EVIDENCE_PROVIDER_CLAIM = 'provider_claim';
export const EVIDENCE_UNSUPPORTED = 'unsupported_by_design';
export const EVIDENCE_UNVERIFIED = 'unverified';

export const CAPABILITY_NAMES = Object.freeze(['text', 'vision', 'streaming', 'reasoning', 'tool_calling']);

const ALL_ADAPTER_MODELS = [
  ...GEMINI_MODELS,
  ...GROQ_MODELS,
  ...NVIDIA_MODELS,
  ...OPENROUTER_MODELS,
];

// Cross-check map: "provider|modelId" -> adapter model config.
// Used to guarantee registry model IDs always match adapter configurations.
const ADAPTER_CONFIG_BY_KEY = new Map();
for (const m of ALL_ADAPTER_MODELS) {
  ADAPTER_CONFIG_BY_KEY.set(`${m.provider}|${m.id}`, m);
}

function cap(state, evidence = EVIDENCE_UNVERIFIED, source = null) {
  return Object.freeze({ state, evidence, source });
}

function unknownCap() {
  return cap(CAPABILITY_UNKNOWN);
}

// Default capability set: everything unknown except text (P1.1 text interface).
function defaultCapabilities() {
  return Object.freeze({
    text: cap(CAPABILITY_SUPPORTED, EVIDENCE_IMPLEMENTATION, 'P1.1 normalized text-request interface implemented'),
    vision: unknownCap(),
    streaming: unknownCap(),
    reasoning: unknownCap(),
    tool_calling: unknownCap(),
  });
}

// Internal registry entries. Frozen after construction.
// Evidence is drawn from prior P1.1 diagnostics; nothing is inferred.
const ENTRIES = Object.freeze([
  // --- Google Gemini ---
  {
    provider: 'gemini',
    modelId: 'gemini-4-hydrogen',
    verified: true,
    contextWindow: null,
    maxOutputTokens: null,
    freeTierEligible: true,
    capabilities: defaultCapabilities(),
  },
  {
    provider: 'gemini',
    modelId: 'gemini-3.8-flash',
    verified: true,
    contextWindow: null,
    maxOutputTokens: null,
    freeTierEligible: true,
    capabilities: defaultCapabilities(),
  },
  // --- Groq ---
  {
    provider: 'groq',
    modelId: 'openai/gpt-oss-120b',
    verified: true,
    contextWindow: null,
    maxOutputTokens: null,
    freeTierEligible: true,
    capabilities: defaultCapabilities(),
  },
  {
    provider: 'groq',
    modelId: 'qwen/qwen3.8-27b',
    verified: true,
    contextWindow: null,
    maxOutputTokens: null,
    freeTierEligible: true,
    capabilities: defaultCapabilities(),
  },
  // --- NVIDIA ---
  // NVIDIA mistral-large-4: vision capability is unknown.
  // The historical diagnostic used model ID "mistralai/mistral-large-4-1-t52a",
  // but the adapter uses "mistral-large-4". These IDs do not match and no
  // equivalence is assumed. Vision remains unknown until diagnostic evidence
  // matches the exact adapter model ID.
  {
    provider: 'nvidia',
    modelId: 'mistral-large-4',
    verified: false,
    contextWindow: null,
    maxOutputTokens: null,
    freeTierEligible: true,
    capabilities: defaultCapabilities(),
  },
  {
    provider: 'nvidia',
    modelId: 'nvidia/nemotron-3.5-bolt-e4b',
    verified: true,
    contextWindow: null,
    maxOutputTokens: null,
    freeTierEligible: true,
    capabilities: Object.freeze({
      ...defaultCapabilities(),
      streaming: cap(CAPABILITY_SUPPORTED, EVIDENCE_DIAGNOSTIC, 'Prior diagnostic: successfully supported streaming; exposed reasoning_content.'),
      reasoning: cap(CAPABILITY_SUPPORTED, EVIDENCE_DIAGNOSTIC, 'Prior diagnostic: exposed reasoning_content in streaming response.'),
    }),
  },
  // --- OpenRouter ---
  // openrouter/free is a dynamic routing endpoint. A prior diagnostic observed
  // reasoning information from one actual model selected through this route,
  // but that does not guarantee every future model routed through openrouter/free
  // will support reasoning. Reasoning capability is therefore unknown unless the
  // route itself guarantees it.
  {
    provider: 'openrouter',
    modelId: 'openrouter/free',
    verified: true,
    contextWindow: null,
    maxOutputTokens: null,
    freeTierEligible: true,
    capabilities: defaultCapabilities(),
  },
]);

// Sanity-check: every registry model ID must match an adapter configuration.
for (const entry of ENTRIES) {
  const key = `${entry.provider}|${entry.modelId}`;
  if (!ADAPTER_CONFIG_BY_KEY.has(key)) {
    throw new Error(`Registry model ${key} does not match any P1.1 adapter configuration.`);
  }
}

/** Deep-copy a value so callers cannot mutate internal registry state. */
function deepCopy(value) {
  return JSON.parse(JSON.stringify(value));
}

/** Return a deep copy of every registered model entry. */
export function listModels() {
  return ENTRIES.map((entry) => deepCopy(entry));
}

/** Look up a model by provider and model ID. Returns a deep copy, or undefined if not found. */
export function getModel(providerId, modelId) {
  const entry = ENTRIES.find((e) => e.provider === providerId && e.modelId === modelId);
  return entry ? deepCopy(entry) : undefined;
}

/** Return all model IDs registered for a provider. Empty array if provider unknown. */
export function getModelIdsByProvider(providerId) {
  return ENTRIES.filter((e) => e.provider === providerId).map((e) => e.modelId);
}

/** Return all models whose named capability is in the given state. */
export function findModelsByCapability(capabilityName, state) {
  if (!CAPABILITY_NAMES.includes(capabilityName)) return [];
  return ENTRIES.filter((e) => e.capabilities[capabilityName]?.state === state).map((e) => ({
    provider: e.provider,
    modelId: e.modelId,
  }));
}

/** Return the capability entry for a model, or undefined if model/capability not found. */
export function getCapability(providerId, modelId, capabilityName) {
  const entry = ENTRIES.find((e) => e.provider === providerId && e.modelId === modelId);
  if (!entry) return undefined;
  const capEntry = entry.capabilities[capabilityName];
  return capEntry ? deepCopy(capEntry) : undefined;
}

/** Return true if the given provider/model ID matches a P1.1 adapter configuration. */
export function modelIdMatchesAdapter(providerId, modelId) {
  return ADAPTER_CONFIG_BY_KEY.has(`${providerId}|${modelId}`);
}

/** Return the list of tracked capability names. */
export function getCapabilityNames() {
  return [...CAPABILITY_NAMES];
}

// All constants above are already exported inline.
