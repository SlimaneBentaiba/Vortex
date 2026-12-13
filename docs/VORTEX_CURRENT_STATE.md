# Current State (audit of VORTEX_PHASE_B_HARDENED.zip, 2026-12-13)

Statuses: DONE, IMPLEMENTED, PARTIAL, PLANNED, BLOCKED.

## Evidence
- `npm run verify`: 525 tests, 524 pass, 0 fail, 1 skipped (real D1 memory suite; no Wrangler).
- Local D1 (owner's log): migrations 0001-0005 apply, 8 triggers exist, FK check showed no violations. Trigger/repository behaviour on D1 is NOT verified.
- The owner's "63 pass" matches task repository + contract tests; they do not run on D1.
- App is deployed (owner). Remote D1 migration state: UNKNOWN.

## Status
| Component | Status |
|---|---|
| Router, registry (logic) | DONE (model IDs / free tiers unverified) |
| Provider adapters | IMPLEMENTED (mocked tests) |
| Auth | IMPLEMENTED (sign-in seen working in screenshot) |
| Memory storage + API | IMPLEMENTED (no UI) |
| Memory in chat | PARTIAL, broken |
| Chat | PARTIAL |
| task_runs / steps / approvals / conversations / messages | PARTIAL: not wired into the app |
| Tools, voice, integrations, briefing, calendar | PLANNED |

## Confirmed bugs
- B1 `routes/chat.js` actor has no `agent` field -> `context_failure` -> HTTP 500 and the model answer is discarded. Matches "what do you know about me?" -> "Failed to send" in the live screenshot.
- B2 `context-manager.js` filters on `rec.status`, absent from the agent view -> all memories dropped.
- B3 The whole message is used as a substring query.
- B4 No conversation history sent to the model.
- B5 Keyword intent fallback marks "hello", «مرحبا», «كيف حالك؟» as needing clarification.
- B6 Planning intent requires `reasoning`; only one NVIDIA model has it. Reproduced "plan my week" -> 503 without an NVIDIA key.
- B7 Client shows one message for every 503, hiding the cause. Cause of the screenshot's "No verified free AI model" lines is UNDETERMINED; check `wrangler tail`.

## Other limitations
No automated test for migration 0005. README contradicts the registry. Owner email hardcoded in public `auth.js`. No per-user chat rate limit.

Note: README says Life Tracker shares the Firebase project; owner confirms Target is SEPARATE. Fix README in R0.
