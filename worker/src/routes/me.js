import { json } from '../lib/http.js';
import { requireAuth, __setActorIdentity } from '../lib/auth.js';

/**
 * GET /api/me  (protected)
 * Returns the identity of the verified caller. Used by the frontend to confirm that
 * sign-in, email verification and the allowlist all pass. It reads nothing from the
 * request except the Authorization header, and returns nothing else.
 */
export async function handleMe(request, env) {
  const auth = await requireAuth(request, env);
  if (auth.response) return auth.response;
  __setActorIdentity(request, auth.user);
  return json({ uid: auth.user.uid, email: auth.user.email });
}
