# Coding Standards (every agent)
- Read CURRENT_STATE and the current roadmap phase first. One task per patch.
- Vanilla JS ES modules; no new runtime dependency without a DECISIONS entry.
- Never edit an applied migration; add a new one.
- userId comes only from the verified token (or the linked Telegram chat).
- No secrets, personal email or message content in code, logs or Git.
- Free only. No paid fallback.
- Validate all model and external output. Bound every loop, retry and query.
- Update sw.js CACHE_VERSION when frontend files change.
- Report what you ran and its output. Never claim DONE without evidence.
