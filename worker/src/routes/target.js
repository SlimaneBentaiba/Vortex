// Target (Tracker) API (R8a, read-only).
//
// Only two authenticated GET routes exist:
//   GET /api/target/status  - configuration flag; never contacts Target.
//   GET /api/target/profile - reads the single allowlisted Target document.
// There is no write, edit or delete route. The connector is scoped by the
// server-side TARGET_UID and TARGET_PROJECT_ID; the client cannot choose a
// document path. Journal fields are excluded in firestore.js.

import { requireAuth } from '../lib/auth.js';
import { json } from '../lib/http.js';
import { TargetError, targetConfig } from '../target/auth.js';
import { readTargetProfile } from '../target/firestore.js';

function handleError(error) {
  if (error instanceof TargetError) {
    switch (error.code) {
      case 'not_configured':
        return json({ error: 'target_not_configured', message: error.message }, 503);
      case 'auth_failed':
        return json({ error: 'target_auth_failed', message: error.message }, 502);
      case 'not_found':
        return json({ error: 'target_not_found', message: error.message }, 404);
      default:
        return json({ error: 'target_unavailable', message: 'Target is unavailable right now.' }, 502);
    }
  }
  return json({ error: 'internal_error', message: 'Target operation failed.' }, 500);
}

async function withAuth(request, env, handler) {
  const auth = await requireAuth(request, env);
  if (auth.response) return auth.response;
  try {
    return await handler(auth.user, request, env);
  } catch (error) {
    return handleError(error);
  }
}

async function handleStatus(user, request, env) {
  let configured = true;
  try { targetConfig(env); } catch { configured = false; }
  return json({ configured, readOnly: true });
}

async function handleProfile(user, request, env) {
  const profile = await readTargetProfile(env);
  return json({ readOnly: true, profile });
}

export const targetRoutes = [
  {
    path: '/api/target/status',
    methods: {
      GET: (request, env) => withAuth(request, env, handleStatus),
    },
  },
  {
    path: '/api/target/profile',
    methods: {
      GET: (request, env) => withAuth(request, env, handleProfile),
    },
  },
];
