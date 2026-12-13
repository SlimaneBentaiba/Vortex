import { json } from '../lib/http.js';

// Keep in sync with package.json "version" (a test enforces this).
export const WORKER_VERSION = '0.1.0';

/**
 * GET /api/health
 * Liveness check for the frontend and uptime monitors.
 * Intentionally exposes nothing about configuration, bindings or secrets.
 */
export function handleHealth() {
  return json({
    status: 'ok',
    service: 'vortex-worker',
    version: WORKER_VERSION,
    time: new Date().toISOString(),
  });
}
