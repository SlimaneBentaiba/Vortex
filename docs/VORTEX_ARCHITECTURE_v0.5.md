# Architecture

Current: PWA (vanilla JS) -> Cloudflare Worker (auth, chat, memory API) -> D1; Worker -> Gemini/Groq/NVIDIA/OpenRouter.

Target: PWA (+ Web Push) + Cron (Telegram optional) -> one shared `handleTurn()` -> context (history, memory, tasks, events) -> router -> model -> tool registry -> approval gate -> D1.

| Component | Responsibility / depends on | Status | To build | Test |
|---|---|---|---|---|
| UI (PWA) | chat, memory, tasks, calendar, settings; API | partial | screens | DOM + manual phone check |
| Agent core / orchestration | one turn; router, context | partial | simplify, history, shared by channels | integration |
| Model router | pick free model, fallback | done (logic) | soft preferences, clear errors | unit |
| Memory & context | facts about user; D1 | broken in chat | R0 fixes, ranking | real service, no mocks |
| Conversations | history; D1 | tables only | wire | integration |
| Planner (tasks, events) | daily life data; D1 | planned | new tables, API | unit + D1 |
| Tool registry/execution | typed tools with risk level | planned | registry, executor | unit + abuse cases |
| Permissions/approvals | gate writes; task repository | storage only | wire, approve UI | D1 |
| Retry/deadline | time budget per turn | partial | one total deadline | fake clock |
| Goals & reviews | goal tree, progress, weekly/monthly/yearly review; D1, planner | planned | goals table, rules for progress, review templates | unit + D1 |
| Notification policy | daily budget, quiet hours, batching; scheduler, channels | planned | settings, counter per day | fake clock |
| Scheduler | briefing, reminders; Cron | planned | one dispatcher cron | idempotency |
| Channels | Web Push, optional Telegram | planned | subscriptions | delivery, expiry |
| Integrations | Google, publishing | planned | OAuth, encrypted tokens | mocks + manual |
| Observability | logs without content | minimal | request id, error codes | log review |
| Voice | optional | placeholder | later | manual |

Not needed: browser control, computer control, vector database (at personal scale), multi-agent framework.

## Free-tier constraints (re-check before each phase)
- Workers Free: about 10 ms CPU per invocation, 50 subrequests, 5 cron triggers, 100k requests/day. Network waiting is not CPU. Watch for Error 1102.
- Groq free (third-party reports citing its docs, Dec 2026): 30 req/min, 1,000/day, 8K tokens/min, 200K/day on main models. One blog claims a cut to 100/day on 14 Dec 2026 (unconfirmed). Check console.groq.com/settings/limits.
- Rules first: progress, conflicts, overload, streaks and review numbers are computed by code; the model only words them or proposes a goal breakdown. Batch low-value work (inbox sorting) into one nightly call.
- So: one model call per turn where possible; bounded context (about 3K tokens of history+memory).
