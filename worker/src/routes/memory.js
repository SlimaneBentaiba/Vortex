// Memory API routes — authenticated endpoints for Memory Core Phase B.
// All handlers derive identity from verified Firebase ID token (via env.getActor()).
// No business logic here — delegates to MemoryService.

import { createMemoryService } from '../memory/service.js';
import { createD1Repository } from '../memory/repositories/d1.js';
import { json, withCors, readJsonBody } from '../lib/http.js';
import { MemoryError } from '../memory/errors.js';
import { requireAuth, getActor, __setActorIdentity } from '../lib/auth.js';

function getService(env) {
  return createMemoryService({ repo: createD1Repository(env.DB) });
}

function badRequest(message, details) {
  return json({ error: 'invalid_input', message, details }, 400);
}

function notFound() {
  return json({ error: 'not_found', message: 'Memory not found.' }, 404);
}

function conflict(message) {
  return json({ error: 'conflict', message }, 409);
}

function forbidden() {
  return json({ error: 'forbidden', message: 'Not allowed.' }, 403);
}

function quotaExceeded() {
  return json({ error: 'quota_exceeded', message: 'Memory quota exceeded.' }, 403);
}

function handleError(e) {
  if (e instanceof MemoryError) {
    switch (e.code) {
      case 'not_found': return notFound();
      case 'invalid_input': return badRequest(e.message, e.details);
      case 'conflict': return conflict(e.message);
      case 'forbidden': return forbidden();
      case 'quota_exceeded': return quotaExceeded();
      case 'secret_detected': return badRequest('Secret detected in input.', { category: e.details?.category });
      case 'confirmation_required': return badRequest('Explicit confirmation required.', { reason: e.code });
      case 'reauth_required': return json({ error: 'reauth_required', message: 'Recent authentication required.' }, 401);
      case 'not_current': return conflict('Memory has been modified; please reload.');
      default: return json({ error: 'internal_error', message: 'Operation failed.' }, 500);
    }
  }
  return json({ error: 'internal_error', message: 'Something went wrong.' }, 500);
}

// Wrapper that does auth, sets actor identity, then calls handler
async function withAuth(request, env, handler) {
  const auth = await requireAuth(request, env);
  if (auth.response) return auth.response;
  __setActorIdentity(request, auth.user);
  const actor = getActor(request, env);
  return handler(actor, request, env);
}

async function handleList(actor, request, env) {
  const url = new URL(request.url);
  const filter = {};
  if (url.searchParams.has('status')) filter.status = url.searchParams.get('status');
  if (url.searchParams.has('type')) filter.type = url.searchParams.get('type');
  if (url.searchParams.has('tag')) filter.tag = url.searchParams.get('tag');
  if (url.searchParams.has('key')) filter.key = url.searchParams.get('key');
  if (url.searchParams.has('q')) filter.q = url.searchParams.get('q');
  if (url.searchParams.has('limit')) filter.limit = Math.min(parseInt(url.searchParams.get('limit'), 10), 100);
  if (url.searchParams.has('cursor')) {
    filter.cursor = url.searchParams.get('cursor');
  }
  if (url.searchParams.has('includeExpired')) filter.includeExpired = url.searchParams.get('includeExpired') === 'true';
  const service = getService(env);
  try {
    const result = await service.list(actor, filter);
    return json(result);
  } catch (e) { return handleError(e); }
}

async function handleCreate(actor, request, env) {
  let input;
  try { input = await readJsonBody(request); } catch { return badRequest('Invalid JSON body.'); }
  const confirmed = request.headers.get('x-confirm') === 'true';
  const service = getService(env);
  try {
    const result = await service.create(actor, input, { confirmed });
    return json(result, result.duplicate || result.accepted ? 200 : 201);
  } catch (e) { return handleError(e); }
}

async function handleGet(actor, request, env, params) {
  const service = getService(env);
  try {
    const result = await service.get(actor, params.id);
    return json(result);
  } catch (e) { return handleError(e); }
}

async function handleUpdate(actor, request, env, params) {
  let input;
  try { input = await readJsonBody(request); } catch { return badRequest('Invalid JSON body.'); }
  const confirmed = request.headers.get('x-confirm') === 'true';
  const expectUpdatedAt = request.headers.get('if-match') || undefined;
  const service = getService(env);
  try {
    const result = await service.update(actor, params.id, input, { confirmed, expectUpdatedAt });
    return json(result);
  } catch (e) { return handleError(e); }
}

async function handleConfirm(actor, request, env, params) {
  const service = getService(env);
  try {
    const result = await service.confirm(actor, params.id);
    return json(result);
  } catch (e) { return handleError(e); }
}

async function handleArchive(actor, request, env, params) {
  const service = getService(env);
  try {
    const result = await service.archive(actor, params.id);
    return json(result);
  } catch (e) { return handleError(e); }
}

async function handleRestore(actor, request, env, params) {
  const service = getService(env);
  try {
    const result = await service.restore(actor, params.id);
    return json(result);
  } catch (e) { return handleError(e); }
}

async function handlePurge(actor, request, env, params) {
  const confirm = request.headers.get('x-confirm') === 'true';
  if (!confirm) return badRequest('Explicit confirmation required (header x-confirm: true).', { reason: 'confirmation_required' });
  const service = getService(env);
  try {
    const result = await service.purge(actor, params.id, { confirm: true });
    return json(result);
  } catch (e) { return handleError(e); }
}

async function handleHistory(actor, request, env, params) {
  const service = getService(env);
  try {
    const result = await service.history(actor, params.id);
    return json(result);
  } catch (e) { return handleError(e); }
}

async function handleLink(actor, request, env) {
  let input;
  try { input = await readJsonBody(request); } catch { return badRequest('Invalid JSON body.'); }
  const service = getService(env);
  try {
    const result = await service.link(actor, input);
    return json(result, result.created ? 201 : 200);
  } catch (e) { return handleError(e); }
}

async function handleUnlink(actor, request, env) {
  let input;
  try { input = await readJsonBody(request); } catch { return badRequest('Invalid JSON body.'); }
  const service = getService(env);
  try {
    const result = await service.unlink(actor, input);
    return json(result);
  } catch (e) { return handleError(e); }
}

async function handleAudit(actor, request, env) {
  const url = new URL(request.url);
  const filter = {};
  if (url.searchParams.has('memoryId')) filter.memoryId = url.searchParams.get('memoryId');
  if (url.searchParams.has('action')) filter.action = url.searchParams.get('action');
  if (url.searchParams.has('limit')) filter.limit = Math.min(parseInt(url.searchParams.get('limit'), 10), 100);
  if (url.searchParams.has('cursor')) {
    // The cursor is opaque (base64url). Pass the raw string; the service validates and decodes it.
    filter.cursor = url.searchParams.get('cursor');
  }
  const service = getService(env);
  try {
    const result = await service.listAudit(actor, filter);
    return json(result);
  } catch (e) { return handleError(e); }
}

async function handleExport(actor, request, env) {
  const service = getService(env);
  try {
    const result = await service.exportAll(actor);
    return json(result);
  } catch (e) { return handleError(e); }
}

async function handleImport(actor, request, env) {
  let input;
  try { input = await readJsonBody(request); } catch { return badRequest('Invalid JSON body.'); }
  const dryRun = request.headers.get('x-dry-run') === 'true';
  const service = getService(env);
  try {
    const result = await service.importAll(actor, input, { dryRun });
    return json(result);
  } catch (e) { return handleError(e); }
}

export const memoryRoutes = [
  { path: '/api/memories', methods: { GET: (r, e) => withAuth(r, e, handleList), POST: (r, e) => withAuth(r, e, handleCreate) } },
  { path: '/api/memories/relations', methods: { POST: (r, e) => withAuth(r, e, handleLink), DELETE: (r, e) => withAuth(r, e, handleUnlink) } },
  { path: '/api/memories/audit', methods: { GET: (r, e) => withAuth(r, e, handleAudit) } },
  { path: '/api/memories/export', methods: { GET: (r, e) => withAuth(r, e, handleExport) } },
  { path: '/api/memories/import', methods: { POST: (r, e) => withAuth(r, e, handleImport) } },
  { path: '/api/memories/:id', methods: { GET: (r, e, ctx, p) => withAuth(r, e, (a) => handleGet(a, r, e, p)), PATCH: (r, e, ctx, p) => withAuth(r, e, (a) => handleUpdate(a, r, e, p)) } },
  { path: '/api/memories/:id/confirm', methods: { POST: (r, e, ctx, p) => withAuth(r, e, (a) => handleConfirm(a, r, e, p)) } },
  { path: '/api/memories/:id/archive', methods: { POST: (r, e, ctx, p) => withAuth(r, e, (a) => handleArchive(a, r, e, p)) } },
  { path: '/api/memories/:id/restore', methods: { POST: (r, e, ctx, p) => withAuth(r, e, (a) => handleRestore(a, r, e, p)) } },
  { path: '/api/memories/:id/purge', methods: { DELETE: (r, e, ctx, p) => withAuth(r, e, (a) => handlePurge(a, r, e, p)) } },
  { path: '/api/memories/:id/history', methods: { GET: (r, e, ctx, p) => withAuth(r, e, (a) => handleHistory(a, r, e, p)) } },
];