# Deployment (for later)

**Nothing has been deployed.** This is the intended path, to be followed only after approval.
Cloudflare's free plans are sufficient for this milestone. Verify current limits in the dashboard.

## 1. Worker (backend)

```bash
npx wrangler login
npx wrangler deploy        # deploys worker/src/index.js as "vortex-worker"
```

Then set `ALLOWED_ORIGINS` to your Pages origin (Dashboard -> Worker -> Settings -> Variables, or `[vars]`
in `wrangler.toml`), e.g. `https://vortex.pages.dev`. It must match the browser's origin exactly. Secrets
(later milestones) go through `npx wrangler secret put NAME`, never `wrangler.toml`.

Verify: `curl https://<your-worker>.workers.dev/api/health`

## 2. Frontend (Cloudflare Pages)

Create a Pages project from the Git repo with:

- Framework preset: **None**
- Build command: *(empty)*
- Build output directory: **`public`**

## 3. Connect them (two small edits, then redeploy the frontend)

1. `public/js/config.js`: set the production `apiBaseUrl` to the Worker URL (public, not secret).
2. `public/index.html`: add the same URL to `connect-src` in the CSP meta tag.
3. Bump `CACHE_VERSION` in `public/sw.js` so installed clients refresh.

## Notes

- Install prompts and the service worker need HTTPS; Pages provides it.
- The Firebase milestone will need more `connect-src` hosts and Firebase Auth authorized domains.
  Do not pre-add them.
- A same-origin setup (routing `/api/*` to the Worker on the Pages domain) would remove CORS and simplify
  the CSP. It is an option to evaluate later, not a decision.
