// VORTEX Worker entry point.
// Routes: GET /api/health (public), GET /api/me (authenticated), and Memory Core API (authenticated).

import { handleHealth } from './routes/health.js';
import { handleMe } from './routes/me.js';
import { handleChat } from './routes/chat.js';
import { memoryRoutes } from './routes/memory.js';
import { conversationRoutes } from './routes/conversations.js';
import { goalRoutes } from './routes/goals.js';
import { taskRoutes } from './routes/tasks.js';
import { plannerRoutes } from './routes/planner.js';
import { proposeRoutes } from './routes/propose.js';
import { notificationRoutes } from './routes/notifications.js';
import { toolRoutes } from './routes/tools.js';
import { approvalRoutes } from './routes/approvals.js';
import { driveRoutes } from './routes/drive.js';
import { targetRoutes } from './routes/target.js';
import { voiceRoutes } from './routes/voice.js';
import { dispatchNotifications } from './notifications/dispatcher.js';
import { json, withCors } from './lib/http.js';
import { createRouter } from './lib/router.js';

/** Static route table for simple routes. */
const staticRoutes = {
  '/api/health': { GET: handleHealth },
  '/api/me': { GET: handleMe },
  '/api/chat': { POST: handleChat },
};

/** Parameterized router for memory and conversation routes. */
const paramRouter = createRouter([
  ...memoryRoutes, ...conversationRoutes, ...goalRoutes, ...taskRoutes, ...plannerRoutes,
  ...proposeRoutes, ...notificationRoutes, ...toolRoutes, ...approvalRoutes,
  ...driveRoutes,
  ...targetRoutes,
  ...voiceRoutes,
]);

async function route(request, env, ctx) {
  const { pathname } = new URL(request.url);

  // Check static routes first
  const staticMethods = staticRoutes[pathname];
  if (staticMethods) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204 });
    const handler = staticMethods[request.method];
    if (!handler) {
      return json(
        { error: 'method_not_allowed', message: `Use ${Object.keys(staticMethods).join(', ')}.` },
        405,
        { Allow: Object.keys(staticMethods).join(', ') },
      );
    }
    return handler(request, env, ctx);
  }

  // Check parameterized routes
  const paramMatch = paramRouter.match(pathname);
  if (paramMatch) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204 });
    const handler = paramMatch.methods[request.method];
    if (!handler) {
      return json(
        { error: 'method_not_allowed', message: `Use ${Object.keys(paramMatch.methods).join(', ')}.` },
        405,
        { Allow: Object.keys(paramMatch.methods).join(', ') },
      );
    }
    return handler(request, env, ctx, paramMatch.params);
  }

  return json({ error: 'not_found', message: 'No such route.' }, 404);
}

export default {
  async fetch(request, env, ctx) {
    let response;
    try {
      response = await route(request, env, ctx);
    } catch (error) {
      const name = typeof error?.name === 'string' && error.name ? error.name.slice(0, 64) : 'Error';
      const code = (typeof error?.code === 'string' || typeof error?.code === 'number')
        ? String(error.code).slice(0, 64)
        : 'unknown';
      console.error('Unhandled Worker error:', { name, code });
      response = json({ error: 'internal_error', message: 'Something went wrong.' }, 500);
    }
    return withCors(request, env, response);
  },

  // Cron every 15 minutes (see wrangler.toml [triggers]).
  async scheduled(event, env, ctx) {
    const work = dispatchNotifications(env, { now: new Date().toISOString() })
      .catch((error) => { console.error('Notification dispatch failed:', error?.message ?? error); });
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(work);
    else await work;
  },
};
