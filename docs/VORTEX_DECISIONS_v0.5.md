# Decisions
| # | Decision | Reason | State |
|---|---|---|---|
| 1 | Strictly free | owner | accepted |
| 2 | PWA first, plus Telegram, no PC control | owner | accepted |
| 3 | Daily-life assistant first | owner | accepted |
| 4 | Fix before features | live app fails | proposed |
| 5 | One model call per turn | free limits | proposed |
| 6 | Approval only for delete, publish, message/share; other actions logged and undoable | owner | accepted |
| 7 | Keep existing Worker, Memory Core, router, repository | sound base | proposed |
| 8 | PWA + Web Push is the main channel; Telegram optional | owner | accepted |
| 9 | Memory: propose then approve | owner | accepted |
| 10 | Sensitive data never sent to providers | owner | accepted |
| 11 | Target is a separate Firebase project; read first, write later with code allowlist | owner | proposed |
| 12 | Goal tree yearly > monthly > weekly > daily; tasks link to a goal (R4) | productivity, focus | proposed |
| 13 | Rules compute, model only words or decomposes; reviews, overload, conflicts, streaks are code | free-model quota | proposed |
| 14 | "My Day" shows at most 3 priorities | less distraction | proposed |
| 15 | Notification budget: daily cap, quiet hours, batching (R5) | less distraction | proposed |
| 16 | Quick capture sorted in one nightly model call | free-model quota | proposed |
| 17 | Goals and focus features start only after R0 is DONE | decision 4 | proposed |

## Open questions
1. Which publishing platform first? 2. Target data structure? 3. Which categories count as sensitive (health, money, family...)? Treat all of these as sensitive until answered. 4. Which ready-made voice? 5. Daily cap on notifications and quiet hours (suggest 4 per day, 22:00-06:00)? 6. Is "3 priorities" the right number?
