# VORTEX

A standalone personal AI assistant, built as an installable PWA with a Cloudflare Worker backend.

> **Status: Phase 1 (P1.1–P1.5 complete).** Foundation, authentication, Memory Core, AI provider adapters,
> capability registry, smart router, Agent Core v1 orchestrator, and the chat API path are implemented and tested.
> **POST /api/chat** exists and connects the frontend chat to Agent Core v1 via the Smart AI Router. Messages typed
> into the chat are sent only to models with `freeTierEligible === true`; all seven registered models currently have
> that confirmation. When no provider key is configured or no model is available, the API returns a stable error code.

## Ground rules

- VORTEX is independent of Life Tracker (LT). This repo never contains or modifies LT code.
- Target (Life Tracker) is a **separate Firebase project**. VORTEX does not share its Firebase project or collections.
- Any Target/LT integration starts strictly **read-only**.
- Free-first: no paid service without explicit approval. Live provider availability can change; the Smart AI Router
  only selects models marked `freeTierEligible === true` in the registry.
- No secrets in frontend code or Git. See [`.env.example`](.env.example) and [`.gitignore`](.gitignore).
- No production deployment is claimed or should be inferred from this documentation.

## What is implemented

- **Frontend PWA**: `public/` — installable app shell, service worker, CSP, chat UI, composer, sidebar.
- **Firebase Authentication client code**: `public/js/auth/auth.js` — Google Sign-In and Firebase SDK wiring. Authorization is derived from `GET /api/me`; no owner email is hardcoded in the frontend.
- **Worker authentication**: `worker/src/lib/auth.js`, `worker/src/lib/jwt.js`, `worker/src/routes/me.js` — Firebase ID token verification, allowlist enforcement, rate limiting, CORS.
- **Memory Core**: `worker/src/memory/` — repositories, schema, policy (secret detection, sensitivity classification), service layer; `worker/src/routes/memory.js` — full CRUD, versioning, archive/purge, audit, relations, export/import.
- **AI Provider Adapters (P1.1)**: `worker/src/ai/providers/` — Gemini, Groq, NVIDIA, OpenRouter; seven model targets; `worker/src/ai/contract.js` — shared error/usage/finish-reason normalization; `worker/src/ai/transport.js` — fetch helpers.
- **Capability Registry (P1.2)**: `worker/src/ai/registry.js` — seven models, five capabilities (text, vision, streaming, reasoning, tool_calling), evidence-tagged states (supported / unknown).
- **Smart AI Router (P1.3)**: `worker/src/ai/router.js` — `selectModel()` picks the best eligible FREE model for required capabilities; strict `freeTierEligible === true` enforcement; deterministic ranking; no provider requests executed here.
- **Agent Core v1 (P1.4)**: `worker/src/ai/contracts.js`, `intent.js`, `context-manager.js`, `task-planner.js`, `tool-planner.js`, `model-coordinator.js`, `response-synthesizer.js`, `agent-core.js` — orchestrator layer (`runAgent`) tying together intent understanding, Memory Core context, task planning, tool planning (description-only), Router + adapter model coordination, and response synthesis. Strict free-only enforcement; no tool execution; no secrets exposed.
- **Chat API (P1.5)**: `worker/src/routes/chat.js` — `POST /api/chat` (authenticated) backed by `runAgent`; derives identity only from the verified Firebase ID token, never trusts a frontend `userId`; returns stable 503 error codes (`no_key`, `rate_limited`, `providers_failed`, `no_capable_model`) and sanitizes errors (no stack traces, no credentials). Frontend: `public/js/api/client.js` (`sendChat`), `public/js/ui/chat.js` (`addUserMessage`/`addAssistantMessage`/`addError`/`showLoading`/`hideLoading`/`showNotice`/`clear`), `public/js/ui/composer.js` (`setLoading`), `public/js/main.js` — chat wired to the API with loading state, error handling, duplicate prevention.

## What is NOT yet implemented

- Production deployment — none claimed.

## Run it locally

Requirements: **Node.js 20+**. (Python is only needed for the optional icon generator.)

```bash
npm install          # installs Wrangler (needs internet); not needed for the frontend alone
```

Use two terminals:

```bash
npm run dev:worker   # Cloudflare Worker  -> http://localhost:8787  (needs npm install)
npm run dev:web      # Frontend           -> http://localhost:8788
```

Open **http://localhost:8788** (use `localhost`, not `127.0.0.1`; CORS and the CSP allow-list `localhost` only).

- The sidebar shows **Backend online** when the Worker is reachable. If you run only the
  frontend, it shows **Backend unreachable** and everything else still works.
- Check the Worker directly: `curl http://localhost:8787/api/health`
- Auth endpoints are at `GET /api/me` (requires a valid Firebase ID token).
- Memory endpoints are under `/api/memories/*` (require authentication).
- Optional: `cp .dev.vars.example .dev.vars` to override Worker variables locally (git-ignored).
  Set `GEMINI_API_KEY`, `GROQ_API_KEY`, `NVIDIA_API_KEY`, or `OPENROUTER_API_KEY` to enable model calls.
  All seven registered models are marked `freeTierEligible === true`; without a key, `/api/chat`
  returns `no_key` (503). No paid fallback is ever used.

### Checks (no install needed)

```bash
npm run verify       # syntax check + all tests (Node's built-in test runner)
```

## Chat API

**`POST /api/chat`** (authenticated)

Sends a user message to Agent Core v1, which routes it through the Smart AI Router to the best available free model.

**Request**

```http
POST /api/chat
Content-Type: application/json
Authorization: Bearer <Firebase ID token>

{
  "message": "Hello, how are you?",
  "conversationId": "optional-conversation-id"
}
```

**Body fields**

- `message` (required, string, 1–4000 chars) — the user message.
- `conversationId` (optional, string) — accepted and echoed; no conversation persistence yet.

**Response (200)** — model returned a result:

```json
{
  "ok": true,
  "requestId": "<uuid>",
  "status": "completed",
  "response": "<model text>",
  "errors": []
}
```

**Response (503)** — no model available (safe fallback; never a paid fallback). The `error`
field is a stable code: `no_key`, `rate_limited`, `providers_failed`, or `no_capable_model`.

```json
{
  "ok": false,
  "requestId": "<uuid>",
  "status": "unavailable",
  "response": "<safe fallback message>",
  "error": "no_key",
  "errors": [
    { "code": "no_eligible_model", "message": "No eligible free model supports the requested capabilities." }
  ]
}
```

**Error responses**

- `401` — missing or invalid Authorization token.
- `400` — missing/invalid `Content-Type`, invalid JSON, missing/empty/oversized `message`.
- `503` — no provider key, provider rate limit, provider failure, or no capable model; see `error`.
- `500` — chat processing failed (safe generic message; no internals exposed).

**Security notes**

- Identity comes only from the verified Firebase ID token. A `userId` supplied in the body is ignored.
- Errors never expose stack traces, provider internals, or API keys.
- Strict free-only enforcement: `freeTierEligible === true` is required; no paid provider is ever used.


```
public/                  Frontend (what Cloudflare Pages serves)
  index.html             App shell, CSP, markup
  manifest.webmanifest   PWA manifest
  sw.js                  Service worker (offline app shell)
  _headers               Cloudflare Pages response headers
  css/                   base (tokens), layout, components
  js/
    main.js              Entry point, wires modules together
    config.js            Public config (API base URL)
    ui/                  chat, composer, sidebar
    api/                 Worker API client
    voice/               Mic placeholder (speech APIs come later)
    auth/auth.js         Firebase Authentication client code (Google Sign-In)
    firebase/README.md   Firebase integration notes (no committed config)
    icons/               App icons
worker/src/              Cloudflare Worker
  index.js               Entry + route table
  lib/
    auth.js              Firebase ID token verification, allowlist, rate limiting
    http.js              JSON + CORS helpers
    jwt.js               JWT verification utilities
    rate-limit.js        Per-IP request rate limiting
    router.js            Internal route dispatch
  routes/
    health.js            GET /api/health
    me.js                GET /api/me (authenticated user info)
    memory.js            GET/POST/PATCH/DELETE /api/memories/* (authenticated)
    chat.js              POST /api/chat (authenticated, Agent Core v1)
  ai/
    index.js             Provider factory barrel: createAdapter, configuredProviders, allModels
    contract.js          AiProviderError hierarchy, usage/finish-reason normalization
    transport.js         Fetch helpers, timeout, header builders
    registry.js          P1.2 Capability Registry: 7 models, 5 capabilities, evidence-tagged
    router.js            P1.3 Smart AI Router: selectModel(), strict free-only enforcement
    contracts.js         P1.4 Agent Core contracts and validation
    intent.js            P1.4 Intent understanding
    context-manager.js   P1.4 Context management (Memory Core retrieval)
    task-planner.js      P1.4 Task planning
    tool-planner.js      P1.4 Tool planning (description-only)
    model-coordinator.js P1.4 Router + model integration
    response-synthesizer.js P1.4 Response synthesis
    agent-core.js        P1.4 Main orchestrator (runAgent)
    providers/           P1.1 AI provider adapters
      gemini.js          Gemini Generative Language API adapter
      groq.js            Groq Chat Completions adapter
      nvidia.js          NVIDIA NIM Chat Completions adapter
      openrouter.js      OpenRouter Chat Completions adapter
scripts/                 dev-server.mjs, check-syntax.mjs, generate-icons.py
tests/                   Worker and static tests (Node's built-in test runner)
docs/                    ARCHITECTURE.md, DEPLOYMENT.md
wrangler.toml            Worker config (Firebase project ID only; no secrets)
```

## Documentation

- [Architecture and decisions](docs/ARCHITECTURE.md)
- [Deployment (for later; nothing is deployed)](docs/DEPLOYMENT.md)

## Milestones

- **P0 Foundation** — complete: Worker skeleton, health endpoint, CORS, CSP, local D1 tests, syntax check.
- **P1.1 AI Provider Adapters** — complete: Gemini, Groq, NVIDIA, OpenRouter adapters with shared contract and transport.
- **P1.2 Capability Registry** — complete: 7 models × 5 capabilities, evidence-tagged states, adapter cross-check.
- **P1.3 Smart AI Router** — complete: `selectModel()` with strict `freeTierEligible === true` enforcement, deterministic ranking, no provider requests.
- **P1.4 Agent Core v1** — complete: orchestrator (`runAgent`) with intent, context, task planning, tool planning, model coordination, response synthesis; strict free-only; no tool execution; no secrets exposed.
- **P1.5 Chat API** — complete: `POST /api/chat` route, Agent Core v1 integration, Smart AI Router invocation, frontend chat wiring (`sendChat`, chat UI composer loading state); strict free-only, no paid fallback; all tests pass, 0 failures (1 real-D1 integration test skipped because Wrangler is unavailable in the audit environment).
- **P2+** — not started: voice, Target (separate Firebase project) integration, production deployment.

No LT integration is part of the current implementation.
