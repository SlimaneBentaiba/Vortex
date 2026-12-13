# AI Layer (P1.1–P1.3)

The AI layer is implemented but **not yet connected to a chat endpoint**.
No `POST /api/chat` route exists, the frontend chat is not wired to AI, and the
Smart AI Router is not invoked by any Worker endpoint. Provider adapters,
contract, transport, registry, and router are all present and tested.

## Files

### `contract.js` — Shared provider contract

Defines the `AiProviderError` hierarchy (8 error classes/codes: missing API key,
auth failure, rate limit, provider unavailable, timeout, invalid request,
invalid provider response), plus `normalizeUsage`, `normalizeFinishReason`,
`errorForStatus`, and `sanitizeErrorForLog`. All adapters use these so errors
and usage metadata are normalized consistently across providers.

### `transport.js` — Transport helpers

Low-level HTTP helpers used by adapters: `fetchWithTimeout`, `readJson`,
`normalizeFetchError`, `bearerHeaders`, `apiKeyQueryHeaders`. Handles timeouts
via AbortSignal, parses JSON bodies, wraps network errors into `AiProviderError`
subclasses, and builds authorization/header maps. API keys are never logged or
returned in error messages.

### `index.js` — Provider factory barrel

Exports:
- `PROVIDER_IDS` — the four provider IDs (`gemini`, `groq`, `nvidia`, `openrouter`).
- `createAdapter(providerId, env)` — builds an adapter from env; throws
  `MissingApiKeyError` for unknown or unconfigured providers.
- `configuredProviders(env)` — returns provider IDs whose secret env var is a
  non-whitespace string. Empty/missing/whitespace-only secrets count as
  unconfigured.
- `allModels(env)` — aggregates model configs from configured providers only.

Secret env var names: `GEMINI_API_KEY`, `GROQ_API_KEY`, `NVIDIA_API_KEY`,
`OPENROUTER_API_KEY`. Secret values are never returned or logged.

### `registry.js` — P1.2 Capability Registry

Read-only registry of all seven model targets across four providers. Each model
tracks five capabilities: `text`, `vision`, `streaming`, `reasoning`,
`tool_calling`, each in state `supported`, `unsupported`, or `unknown`. States
are evidence-tagged (`diagnostic`, `implementation`, `provider_claim`,
`unverified`, `unsupported_by_design`). Metadata (`contextWindow`,
`maxOutputTokens`, `freeTierEligible`) is `null` when unknown — never invented.

Exports: `listModels`, `getModel`, `getModelIdsByProvider`, `findModelsByCapability`,
`getCapability`, `modelIdMatchesAdapter`, `getCapabilityNames`, plus capability
state and evidence constants.

### `router.js` — P1.3 Smart AI Router

Exports `selectModel({ capabilities, env })`. Selects the best eligible FREE
model for required capabilities:

1. Every requested capability must be explicitly `supported` — `unknown` never
   counts as supported.
2. Provider must have a configured non-whitespace API key in env.
3. `freeTierEligible === true` is required — `null`/`undefined` (unknown) and
   `false` (confirmed paid) are both excluded. Unknown eligibility is never
   treated as free.
4. Verified models rank first; registry order breaks ties. Selection is
   deterministic for identical inputs.

Returns `{ ok: true, selection, capabilityEvidence, alternatives, excluded, considered }`
or `{ ok: false, error: 'no_eligible_model', message, requiredCapabilities, considered }`.

**Boundary: the Router only selects a model. It does not execute provider
requests, does not stream, and does not generate content.**

### `providers/gemini.js` — Gemini adapter

Generative Language API (`generateContent`). API key passed as `?key=` query
parameter. Models: `gemini-4-hydrogen`, `gemini-3.8-flash` (both `verified:
false`).

### `providers/groq.js` — Groq adapter

Chat Completions API. Bearer authorization header. Models: `openai/gpt-oss-120b`,
`qwen/qwen3.8-27b` (`verified: true` for qwen).

### `providers/nvidia.js` — NVIDIA adapter

NVIDIA NIM Chat Completions API. Bearer authorization header. Models:
`mistral-large-4`, `nvidia/nemotron-3.5-bolt-e4b` (`verified: true` for nemotron).

### `providers/openrouter.js` — OpenRouter adapter

OpenRouter Chat Completions API. Bearer authorization header plus recommended
headers. Model: `openrouter/free` (`verified: true`).

## Boundaries and constraints

- **Router selects, does not execute.** `selectModel()` returns a model choice;
  it makes no provider requests, performs no streaming, and generates no
  content. Historical diagnostic evidence of streaming or vision support does
  not mean streaming or vision execution is implemented in this layer.
- **API keys are Worker-side secrets only.** Env var names are documented; key
  values are never stored, logged, returned, or sent to the frontend.
- **Unknown is not supported.** Capabilities in state `unknown` (or missing)
  are never treated as `supported` by the Router.
- **Free-tier must be explicitly confirmed.** Only `freeTierEligible === true`
  models qualify. All seven registered models currently have `freeTierEligible:
  null`, so every `selectModel()` call returns `no_eligible_model` until
  free-tier eligibility is verified for at least one model.
- **No paid fallback.** The Router never selects a `freeTierEligible === false`
  model and never infers free-tier eligibility from provider names or model
  families.
- **No Chat API yet.** No `POST /api/chat` route exists, the frontend chat is
  not wired to AI, and no provider is called by any Worker endpoint.

## Provider adapters

Each adapter exposes a uniform interface: `providerId`, `getModels()`, and
`send(request)`. Adapters normalize provider-specific request/response shapes
into the shared contract, map HTTP statuses to `AiProviderError` subclasses,
and redact API keys from all error output. Adapters are created via
`createAdapter(providerId, env)` from `index.js`.

# Agent Core v1 (P1.4)

Agent Core v1 is the orchestrator layer that sits on top of the P1.1–P1.3 AI
layer (providers, registry, router). It ties together intent understanding,
context retrieval, task planning, tool planning, model coordination, and
response synthesis into a single `runAgent(request, dependencies)` entry point.

## Files

### `contracts.js` — Agent Core contracts and validation

Defines the request/result contracts and validation functions:

- `AGENT_ERROR_CODES` — error codes (`invalid_request`, `intent_failure`,
  `context_failure`, `planning_failure`, `no_eligible_model`,
  `provider_timeout`, `provider_unavailable`, `invalid_provider_response`,
  `invalid_model_output`, `tool_planning_failure`, `internal_error`).
- `AGENT_STATUS` — `completed`, `clarification_needed`, `unavailable`, `error`.
- `INTENT_CATEGORIES` — `general`, `question`, `research`, `planning`,
  `personal_memory`, `task_management`, `goal_management`, `habit_management`,
  `scheduling`, `digital_actions`, `other`.
- `PLAN_STEP_TYPES` — `reasoning`, `information_retrieval`, `memory_retrieval`,
  `tool_request`, `clarification`, `response_generation`.
- `REQUEST_LIMITS` — max message length, context memories, plan steps, tool
  requests, capabilities.
- `validateAgentRequest`, `validateIntentResult`, `validateContextResult`,
  `validateTaskPlan`, `validatePlanStep`, `validateToolRequest`,
  `validateModelResult`, `validateAgentError`, `validateAgentResult`.
- `createAgentError({ code, message, source, retryable })` — creates a safe
  error object that never leaks secrets or internal details.

### `intent.js` — Intent understanding

`understandIntent({ message, modelCoordinator })` classifies user intent. It
prefers model-based analysis when a model coordinator is available, otherwise
falls back to a safe keyword-based classification with low confidence and
explicit uncertainty. Never fabricates entities.

`capabilitiesFromIntent(intent)` derives required capabilities from an intent.

### `context-manager.js` — Context management

`retrieveContext({ memoryService, actor, query, nowIso })` retrieves relevant
personal memories from the Memory Core, respecting actor-based authorization,
visibility policies, and sensitivity restrictions. Restricted memories are
never exposed to agents. Returns a validated `ContextResult`.

`emptyContext()` returns an empty validated context.

`isMemoryVisibleInContext(memory, actorKind, allowSensitive)` checks whether a
memory view should be included in model context.

### `task-planner.js` — Task planning

`buildTaskPlan({ intent, context, toolRequests })` transforms an intent into an
ordered, structured `TaskPlan` with typed steps (`reasoning`,
`memory_retrieval`, `tool_request`, `clarification`). Planning and execution
remain separate — this module never executes actions.

`validatePlanDependencies(plan)` checks step dependencies are acyclic and
referenced. `capabilitiesFromPlan(plan)` derives required capabilities.

### `tool-planner.js` — Tool planning abstraction

`planTools({ intent, message, requestId })` produces validated `ToolRequest[]`
describing what should be done. Tool planning is description-only: no external
action is taken, no APIs are called, no credentials are exposed.

`buildToolRequest({ type, description, authorizationRequired, parameters })`
builds a tool request shape. `anyToolRequiresAuthorization(toolRequests)` checks
if any request needs user authorization.

### `model-coordinator.js` — Router + model integration

`coordinateModel({ capabilities, env, messages, options, requestId })` integrates
with the P1.3 Smart Router (`selectModel`) and P1.1 provider adapters
(`createAdapter`). Never implements another Router; never calls provider APIs
directly. Strict free-only enforcement is inherited from the Router — no eligible
model means `no_eligible_model`, never a paid fallback.

`analyzeIntent({ message, env, requestId })` performs model-based intent
analysis. `selectModel` is re-exported for eligibility checks.

### `response-synthesizer.js` — Response synthesis

`synthesizeResponse({ requestId, intent, context, plan, modelResult,
toolRequests, errors })` produces the final validated `AgentResult` with a
user-facing `response` string. Falls back to safe messages when no eligible
model is available. Never fabricates capabilities; never reveals internal
details.

`buildMemoryContextSummary(context)` builds a memory summary string excluding
restricted memories. `shouldCallModel(intent, errors)` decides whether a model
call should be attempted.

### `agent-core.js` — Main orchestrator

`runAgent(request, dependencies)` runs a single Agent Core v1 request end-to-end:

1. Validate the `AgentRequest`.
2. Understand intent (keyword fallback when no model).
3. Retrieve context from Memory Core.
4. Plan tools (description-only).
5. Build the task plan.
6. Coordinate a model call via the Router + adapter (skipped when no eligible
   model).
7. Synthesize the final `AgentResult`.

Dependencies: `memoryService`, `actor`, `env`, optional `modelCoordinator` and
`nowIso`.

## Boundaries and constraints

- **Zero-cost, free-only.** Agent Core inherits strict free-only enforcement
  from the Router. All seven models currently have `freeTierEligible: null`,
  so model calls return `no_eligible_model` and the agent responds with a safe
  unavailability message.
- **No tool execution.** Tool planning produces descriptions only. No external
  action is taken by any Agent Core module.
- **No provider execution.** Agent Core never calls provider APIs directly;
  all model calls route through `createAdapter` → `adapter.send()`.
- **No secrets exposed.** API keys are never logged, returned, or included in
  error messages. Error objects are safe plain values.
- **Model output is untrusted.** Every model-generated value is validated
  through contracts before use.

