// Frontend configuration. Everything here is PUBLIC (shipped to every visitor).
// Never put API keys, tokens or passwords in this file.

const isLocal = globalThis.location?.hostname === 'localhost';

export const config = Object.freeze({
  // Base URL of the VORTEX Worker (no trailing slash).
  //  - Local dev: `npm run dev:worker` serves it on port 8787.
  //  - Production: set this to your deployed Worker URL (see docs/DEPLOYMENT.md)
  //    and add the same URL to connect-src in index.html.
  // Empty means "backend not configured yet"; the UI says so honestly.
  apiBaseUrl: isLocal ? 'http://localhost:8787' : 'https://vortex-worker.slimaneprs1.workers.dev',


  // AI inference can take longer than a health probe; keep these timeouts separate.
  healthTimeoutMs: 5000,
  apiTimeoutMs: 60000,
});
