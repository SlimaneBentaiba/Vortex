# Architecture

## Shape

```
Browser (PWA, vanilla JS)  --HTTPS/JSON-->  Cloudflare Worker  --(later)-->  AI providers
        |                                          |
        +--(later) Firebase Auth / Firestore-------+--(later) verifies Firebase ID tokens
```

Frontend and Worker are separate deployables: static files on Cloudflare Pages,
API on a Worker. Locally they run on ports 8788 and 8787, mirroring that split
(so CORS is exercised from day one).

## Decisions

| Decision | Reason |
| --- | --- |
| Vanilla JS with native ES modules, no bundler | Matches the brief; zero build step; easy to read. |
| System fonts only | Free, fast, offline-friendly, no third-party requests. |
| Strict CSP (no inline script/style) | Limits damage from any future XSS. Enforced by a test. |
| CORS allow-list, no wildcard | Authorization headers arrive later; open CORS is hard to retrofit. |
| Network-first service worker, `/api/` never cached | Fresh code while online, offline shell otherwise; no stale API data. |
| Worker has no dependencies | Smaller attack surface; testable with plain Node. |
| Planned features are labelled "Planned" and are not clickable | The UI must not imply things work that do not. |

## Boundaries and security principles

- **Secrets** live only in Worker secrets (`wrangler secret put`) or git-ignored `.dev.vars`. `public/` is world-readable.
- **AI provider keys** are Worker-side only. The browser will call the Worker, never a provider.
- **Life Tracker:** never modified. Future access is read-only, through VORTEX's own backend, and the LT data
  structures will be taken from documentation you provide, not guessed.
- **Firestore:** VORTEX gets its own collections. Names and rules are decided in the Firebase milestone
  and need your approval. No existing rules are assumed or changed.
- **Auth:** the Worker will verify Firebase ID tokens before serving user data (Firebase milestone).

## Extension points

- New API route: add a handler in `worker/src/routes/` and register it in `worker/src/index.js`.
- AI providers: `worker/src/ai/` (one adapter per provider behind a shared interface).
- New frontend module: add under `public/js/`, import from `main.js`, and add it to the `SHELL` list in `public/sw.js`
  (a test fails if you forget).

## Known limitations (milestone 1)

- Messages are in memory only; reloading clears them.
- The Worker was tested by calling its handler directly and through a small Node HTTP wrapper, not through
  `wrangler dev` (see the milestone report).
