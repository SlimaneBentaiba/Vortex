# Roadmap

Order: R0 -> R1 -> R2 (audit) -> R3 -> R4 -> R5 -> R6 -> R7 -> R8 -> R9 -> R10. R11 optional.
"Phase C" had no specification; R1 is the PROPOSED content for it.

## Completed
Worker foundation, auth, Memory Core API, adapters, router, agent core v1, chat route, runtime storage (P1.7.0 A/B + hardening). See CURRENT_STATE for how well each is verified. In progress: nothing known.

---
## R0 Stabilize the live app (essential)
Objective: chat and memory work. Depends: none. Security: do not widen agent access to memory.
Files: routes/chat.js, ai/{agent-core,context-manager,intent,response-synthesizer,task-planner,model-coordinator}.js, public/js/{api/client,main,auth/auth}.js.
Tasks, one patch each, failing test first:
1. B1: actor = `{kind:'agent', agent:'core', userId, requestId}`.
2. B2: remove the `status` filter (service already filters); base defence checks on fields the agent view has (`sensitivity`, `trust`).
3. A context error must not turn a successful answer into `error`/500.
4. B3: stop passing the message as `q`; fetch a bounded set of active memories and rank by word overlap (normalize Arabic).
5. B5: remove the model-based intent call from the request path; fallback never asks for clarification.
6. B6: `reasoning` is a preference, not a hard requirement.
7. B7: return stable codes (no_key, rate_limited, providers_failed, no_capable_model) and show distinct messages; log provider + status, never content.
8. Verify each provider model ID and free eligibility with a real call; remove failing ones.
9. Remove email from auth.js (derive authorization from /api/me). Fix README.
10. Add tests for 0005 guards. Check remote D1: `wrangler d1 migrations list vortex-db --remote`; back up (export) before applying.
Acceptance (on the deployed app): "hello" and «مرحبا» answered; a memory created by API is used in "what do you know about me?"; "plan my week" answered; 20 mixed messages with no 500.
Done when: tests pass, owner confirms the above, docs updated.

## R1 Conversations, memory and settings (proposed Phase C)
Objective: it remembers. Depends: R0. Security: ownership checks by user_id; no secrets stored.
Files: new routes/conversations.js, existing task-repository conversation/message methods, chat.js, public/js/ui/*, sw.js.
Tasks: persist messages; send bounded history; saved chats UI; memory screen (list/add/edit/delete); explicit "remember that..." saves after confirmation; settings; per-user rate limit.
Tests: two-user isolation, history truncation, reload keeps chat.
Acceptance: follow-up question understood; chat survives reload; memory editable on phone.

## R2 P1.7.0 final audit
Depends: R1. Tasks: run repository and triggers against real local D1 (extend tests/d1); concurrency and idempotency; confirm remote schema; security review of routes. Acceptance: zero skipped tests on the owner's machine; findings fixed or recorded.

## R3 P1.7.1 Personality and interaction
Depends: R1. Tasks: VORTEX system prompt (name, strict accountable style, language mirroring, current date in Africa/Algiers, never claims actions it did not do); RTL layout; states for loading/errors. Files: agent-core.js, public/css, ui. Tests: prompt unit tests, 15 fixed Arabic/English manual prompts. Security: memory text is data, not instructions. Acceptance: owner approves the 15 replies.

## R4 Tasks, events and calendar (essential)
Depends: R1. New migration: tasks, events, habits, goals (separate from task_runs, which tracks agent execution). `goals`: id, user_id, parent_id, level (year|month|week|day), title, period start/end, status; tasks get `goal_id`. CRUD API; "My Day" dashboard with equal weight to chat; today/week/month views; natural-language add returns a structured proposal the user confirms; "plan my day".
Goals and focus (added v0.5): goals CRUD and tree view; progress per goal computed by code; "My Day" shows at most 3 priorities (rest hidden until done or requested); quick-capture inbox (one line, unsorted); overload check (planned time vs available hours, proposes what to move); time blocks between events; habit streaks linked to goals. The model breaks a big goal into smaller ones only as a proposal the user edits and approves.
Priority slice: goals + top 3 + (R5) weekly review give most of the value; build them first inside R4.
Tests: date/timezone parsing, recurrence, invalid model JSON, goal tree integrity (no cycles, user isolation), progress calculation, overload and streak rules. Security: strict schema validation.
Acceptance: "exam on 20 January" shows in the month view; a day plan can be edited and approved; a yearly goal shows monthly/weekly children and its progress; "My Day" never shows more than 3 priorities.

## R5 Morning briefing, reminders, proactivity (essential)
Depends: R4. Delivery: the PWA with Web Push on Android AND desktop (Windows). A closed tab still receives push; a fully closed desktop browser may delay it. A powered-off phone receives nothing until switched on. New: weekday briefing schedule and chosen sections in settings; one dispatcher cron (every 15 min; store local time, convert from Africa/Algiers); Web Push to Android and desktop (service worker, VAPID, no paid service; in Brave the push setting may need enabling); weather from Open-Meteo (check terms); template first, model only for wording; delay and conflict detection by rules.
Added v0.5: weekly review every Sunday (planned vs done, progress per goal, what slipped; numbers by code, one model call for the strict wording); short monthly and yearly reviews on the same dispatcher; notification budget (daily cap, quiet hours, batching into fixed times, configurable in settings); nightly batch that sorts the quick-capture inbox in ONE model call; missed-task detection that creates a reschedule proposal (applying it is R6).
Security: push subscriptions per user; no sensitive text in notifications.
Tests: fake clock, per-weekday times, no double send, expired subscription, review numbers match data, cap and quiet hours respected, inbox batch runs once.
Acceptance: 7 mornings delivered once at the configured time; changing a time takes effect next day; a Sunday review arrives once; notifications never exceed the daily cap. Check Workers 10 ms CPU with push encryption.

## R6 Tools, approvals, undo and search (essential)
Depends: R2, R4. Typed tool registry with risk levels wired to task_runs/steps/approvals. Creating and editing tasks/events runs automatically, is logged and undoable; delete, publish, share and message need approval. Web search tool using a free quota (provider to be chosen and verified).
Added v0.5: applying a reschedule proposal ("You missed training twice. Move it to Saturday 10:00?") is automatic with undo; a goal breakdown from the model is saved only after the user approves.
Security: model output is validated; web and file content is data and cannot trigger tools by itself.
Tests: injection, undo, expired approval, replay. Acceptance: no gated action bypasses approval.

## R7 Google Drive (essential)
Depends: R6. OAuth in the Worker, narrow scope (drive.file plus file picker), refresh token encrypted, disconnect button. Publish the OAuth app "In production" (in "Testing" refresh tokens expire after 7 days).
Acceptance: create and find a file.

## R8 Target (Life Tracker) integration (essential)
Target is a SEPARATE Firebase project. BLOCKED until its Firestore data structure is provided.
R8a read-only: service account with `roles/datastore.viewer`, key as a Worker secret, allowlisted collections and fields.
R8b write (owner request, only after R8a is verified and a copy of the data is taken): VORTEX adds and edits tasks and similar items. This needs a write role (`roles/datastore.user`), which can change or delete ANY document and bypasses rules, so code enforces: allowlisted collections and fields, schema identical to Target's, no delete without approval, log with previous value for undo, idempotent writes.
Money and sensitive data stay out of prompts. No Target code changes.
Acceptance: a task added by VORTEX appears correctly in Target and can be undone; other paths are refused.

## R9 Voice in the PWA (essential, after R5)
Ready-made voices (ElevenLabs style), no cloning. In-app playback; record a voice reply -> transcribe (Groq Whisper free tier; test Darija) -> same turn handler -> text plus audio. Audio cannot auto-play from a notification: tap to listen.
TTS behind one interface: ElevenLabs free (about 10,000 credits/month, roughly 10 minutes, non-commercial; verify API access to the chosen voice), then fallback to Groq Orpheus or browser voice when quota ends. Cache audio; speak only briefings and on request.
Acceptance: voice in, voice out on phone and desktop; quota exhaustion degrades gracefully.

## R10 Content assistant and publishing
Depends: R6. First drafts and a content calendar; then one platform at a time, always with approval.
- YouTube: needs OAuth; third-party reports say the private-only lock on unverified projects ended 2 Nov 2026. Confirm in Google's revision history.
- Instagram: requires a Business or Creator account.
- Facebook: target a Page, not a personal profile.
Verify current rules before starting.

## R11 Optional
Telegram bot (optional), deeper training and habit insights, richer yearly/long-range planning (yearly review basics ship with R5). The basic weekly review ships with R5.
