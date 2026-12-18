// Google Drive API (R7): connection status, OAuth connect/callback, disconnect,
// and file list/search/read/create/update/rename/trash endpoints. Scope is the
// full Google Drive scope. All write/delete routes require X-Confirm: true, and
// delete means move to Trash (trashed: true), never permanent delete.
//
// The OAuth callback is authenticated by the HMAC-signed state value (it is a
// browser redirect, so no Bearer token is present). Every other route uses
// requireAuth and is scoped by the verified user id. Refresh tokens are stored
// only encrypted and never returned in any response.

import { requireAuth } from '../lib/auth.js';
import { json, readJsonBody, parseAllowedOrigins } from '../lib/http.js';
import {
  DRIVE_SCOPE,
  encryptRefreshToken,
  decryptRefreshToken,
} from '../drive/crypto.js';
import { createDriveRepository, DriveRepositoryError } from '../drive/repository.js';
import {
  DriveOAuthError,
  driveConfig,
  driveRedirectUri,
  createState,
  verifyState,
  buildAuthorizationUrl,
  exchangeCode,
  refreshAccessToken,
  revokeToken,
} from '../drive/oauth.js';
import {
  DriveFilesError,
  createDriveFile,
  findDriveFiles,
  readDriveFile,
  updateDriveFileContent,
  renameDriveFile,
  trashDriveFile,
} from '../drive/files.js';

const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const MAX_QUERY = 200;
const MAX_LIMIT = 50;
const DEFAULT_LIMIT = 20;

class DriveRouteError extends Error {
  constructor(code, message, status) {
    super(message);
    this.name = 'DriveRouteError';
    this.code = code;
    this.status = status;
  }
}

function badRequest(message) {
  return json({ error: 'invalid_input', message }, 400);
}

function confirmationRequired() {
  return json({
    error: 'confirmation_required',
    message: 'Explicit confirmation required (header X-Confirm: true).',
  }, 400);
}

function isConfirmed(request) {
  return request.headers.get('x-confirm') === 'true';
}

function handleError(error) {
  if (error instanceof DriveRouteError) {
    return json({ error: error.code, message: error.message }, error.status);
  }
  if (error instanceof DriveRepositoryError) {
    if (error.code === 'invalid_input') return badRequest(error.message);
    return json({ error: 'internal_error', message: 'Drive operation failed.' }, 500);
  }
  if (error instanceof DriveOAuthError) {
    switch (error.code) {
      case 'not_configured':
        return json({ error: 'drive_not_configured', message: error.message }, 503);
      case 'reconnect_required':
        return json({ error: 'reconnect_required', message: error.message }, 409);
      case 'scope_not_allowed':
      case 'missing_refresh_token':
      case 'invalid_state':
        return json({ error: error.code, message: error.message }, 400);
      default:
        return json({ error: 'drive_unavailable', message: 'Google Drive is unavailable right now.' }, 502);
    }
  }
  if (error instanceof DriveFilesError) {
    switch (error.code) {
      case 'invalid_input':
        return badRequest(error.message);
      case 'not_found':
        return json({ error: 'not_found', message: error.message }, 404);
      case 'drive_auth_failed':
        return json({ error: 'reconnect_required', message: error.message }, 409);
      default:
        return json({ error: 'drive_unavailable', message: 'Google Drive is unavailable right now.' }, 502);
    }
  }
  return json({ error: 'internal_error', message: 'Drive operation failed.' }, 500);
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

async function readObject(request) {
  const contentType = request.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) return { error: badRequest('Content-Type must be application/json.') };
  let input;
  try { input = await readJsonBody(request); } catch { return { error: badRequest('Invalid JSON body.') }; }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { error: badRequest('Request body must be a JSON object.') };
  }
  return { input };
}

function redirect(location) {
  return new Response(null, {
    status: 302,
    headers: {
      Location: location,
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

function appResult(origin, result, reason = null) {
  const base = origin.endsWith('.github.io') ? `${origin}/Vortex` : origin;
  return redirect(`${base}/#drive=${result}${reason ? `&reason=${encodeURIComponent(reason)}` : ''}`);
}

/** Get a fresh access token for the user's active connection, or fail cleanly. */
async function withAccessToken(env, userId, repo, action) {
  const cfg = driveConfig(env);
  const connection = await repo.getActiveConnection(userId);
  if (!connection) {
    throw new DriveRouteError('not_connected', 'Connect Google Drive first.', 409);
  }

  let refreshToken;
  try {
    refreshToken = await decryptRefreshToken(
      { ciphertext: connection.ciphertext, iv: connection.iv }, userId, cfg.secret,
    );
  } catch {
    await repo.markRevoked(userId);
    throw new DriveRouteError('reconnect_required', 'Google Drive access has expired. Please reconnect Google Drive.', 409);
  }

  let accessToken;
  try {
    ({ accessToken } = await refreshAccessToken({
      refreshToken, clientId: cfg.clientId, clientSecret: cfg.clientSecret,
    }));
  } catch (error) {
    if (error instanceof DriveOAuthError && error.code === 'reconnect_required') {
      await repo.markRevoked(userId);
    }
    throw error;
  }

  try {
    return await action(accessToken);
  } catch (error) {
    if (error instanceof DriveFilesError && error.code === 'drive_auth_failed') {
      await repo.markRevoked(userId);
      throw new DriveRouteError('reconnect_required', error.message, 409);
    }
    throw error;
  }
}

async function handleStatus(user, request, env) {
  let configured = true;
  try { driveConfig(env); } catch { configured = false; }
  const repo = createDriveRepository(env.DB);
  const connection = await repo.getActiveConnection(user.uid);
  return json({
    configured,
    connected: Boolean(connection),
    scope: DRIVE_SCOPE,
    storedScope: connection ? connection.scope : null,
    needsReconnect: Boolean(connection) && connection.scope !== DRIVE_SCOPE,
    connectedAt: connection ? connection.createdAt : null,
  });
}

async function handleConnect(user, request, env) {
  const cfg = driveConfig(env);
  const origin = request.headers.get('Origin');
  if (!origin || !parseAllowedOrigins(env).includes(origin)) {
    return json({ error: 'invalid_origin', message: 'Origin is not on the allow-list.' }, 400);
  }
  const state = await createState({ userId: user.uid, origin, secret: cfg.secret });
  const authorizationUrl = buildAuthorizationUrl({
    clientId: cfg.clientId,
    redirectUri: driveRedirectUri(request.url),
    state,
  });
  return json({ authorizationUrl, scope: DRIVE_SCOPE });
}

async function handleCallback(request, env) {
  const url = new URL(request.url);
  const cfg = driveConfig(env);
  const stateRaw = url.searchParams.get('state');

  let state;
  try {
    state = await verifyState(stateRaw, { secret: cfg.secret });
  } catch {
    return json({ error: 'invalid_state', message: 'The sign-in link is invalid or has expired.' }, 400);
  }

  const denied = url.searchParams.get('error');
  if (denied) {
    return appResult(state.origin, 'error', denied === 'access_denied' ? 'access_denied' : 'oauth_error');
  }
  const code = url.searchParams.get('code');
  if (!code) return appResult(state.origin, 'error', 'missing_code');

  let exchanged;
  try {
    exchanged = await exchangeCode({
      code,
      clientId: cfg.clientId,
      clientSecret: cfg.clientSecret,
      redirectUri: driveRedirectUri(request.url),
    });
  } catch (error) {
    const reason = error instanceof DriveOAuthError ? error.code : 'oauth_failed';
    const allowed = new Set(['oauth_failed', 'scope_not_allowed', 'missing_refresh_token']);
    return appResult(state.origin, 'error', allowed.has(reason) ? reason : 'oauth_failed');
  }

  try {
    const sealed = await encryptRefreshToken(exchanged.refreshToken, state.userId, cfg.secret);
    const repo = createDriveRepository(env.DB);
    await repo.saveConnection(state.userId, { ...sealed, scope: exchanged.scope });
  } catch {
    return appResult(state.origin, 'error', 'storage_error');
  }
  return appResult(state.origin, 'connected');
}

async function handleDisconnect(user, request, env) {
  const repo = createDriveRepository(env.DB);
  const connection = await repo.getActiveConnection(user.uid);
  let revoked = false;
  if (connection) {
    try {
      const cfg = driveConfig(env);
      const token = await decryptRefreshToken(
        { ciphertext: connection.ciphertext, iv: connection.iv }, user.uid, cfg.secret,
      );
      revoked = await revokeToken({ token });
    } catch {
      revoked = false;
    }
  }
  await repo.deleteConnections(user.uid);
  return json({ connected: false, revoked });
}

async function handleCreateFile(user, request, env) {
  if (!isConfirmed(request)) return confirmationRequired();
  const parsed = await readObject(request);
  if (parsed.error) return parsed.error;
  const { name, content, mimeType } = parsed.input;
  for (const key of Object.keys(parsed.input)) {
    if (!['name', 'content', 'mimeType'].includes(key)) {
      return badRequest(`${key} is not supported.`);
    }
  }
  const repo = createDriveRepository(env.DB);
  const result = await withAccessToken(env, user.uid, repo, (accessToken) => createDriveFile({
    accessToken,
    name,
    content,
    mimeType,
  }));
  return json({ file: result.file }, 201);
}

async function handleFindFiles(user, request, env) {
  const url = new URL(request.url);
  const query = url.searchParams.get('q') ?? '';
  if (query.length > MAX_QUERY) return badRequest('q is too long.');
  if (CONTROL_RE.test(query)) return badRequest('q has invalid characters.');

  let limit = DEFAULT_LIMIT;
  if (url.searchParams.has('limit')) {
    const raw = url.searchParams.get('limit');
    if (!/^\d+$/.test(raw)) return badRequest('limit must be an integer.');
    limit = Number(raw);
    if (limit < 1 || limit > MAX_LIMIT) return badRequest(`limit must be between 1 and ${MAX_LIMIT}.`);
  }

  const repo = createDriveRepository(env.DB);
  const result = await withAccessToken(env, user.uid, repo, (accessToken) => findDriveFiles({
    accessToken,
    query,
    limit,
  }));
  return json({ files: result.files });
}

async function handleReadFile(user, request, env, params) {
  const repo = createDriveRepository(env.DB);
  const result = await withAccessToken(env, user.uid, repo, (accessToken) => readDriveFile({
    accessToken,
    fileId: params.id,
  }));
  return json({ file: result.file });
}

async function handleRenameFile(user, request, env, params) {
  if (!isConfirmed(request)) return confirmationRequired();
  const parsed = await readObject(request);
  if (parsed.error) return parsed.error;
  for (const key of Object.keys(parsed.input)) {
    if (key !== 'name') return badRequest(`${key} is not supported.`);
  }
  const repo = createDriveRepository(env.DB);
  const result = await withAccessToken(env, user.uid, repo, (accessToken) => renameDriveFile({
    accessToken,
    fileId: params.id,
    name: parsed.input.name,
  }));
  return json({ file: result.file });
}

async function handleUpdateFileContent(user, request, env, params) {
  if (!isConfirmed(request)) return confirmationRequired();
  const parsed = await readObject(request);
  if (parsed.error) return parsed.error;
  for (const key of Object.keys(parsed.input)) {
    if (key !== 'content') return badRequest(`${key} is not supported.`);
  }
  const repo = createDriveRepository(env.DB);
  const result = await withAccessToken(env, user.uid, repo, (accessToken) => updateDriveFileContent({
    accessToken,
    fileId: params.id,
    content: parsed.input.content,
  }));
  return json({ file: result.file });
}

async function handleTrashFile(user, request, env, params) {
  if (!isConfirmed(request)) return confirmationRequired();
  const repo = createDriveRepository(env.DB);
  const result = await withAccessToken(env, user.uid, repo, (accessToken) => trashDriveFile({
    accessToken,
    fileId: params.id,
  }));
  return json({ file: result.file });
}

export const driveRoutes = [
  {
    path: '/api/drive/status',
    methods: {
      GET: (request, env) => withAuth(request, env, handleStatus),
    },
  },
  {
    path: '/api/drive/connect',
    methods: {
      GET: (request, env) => withAuth(request, env, handleConnect),
    },
  },
  {
    path: '/api/drive/callback',
    methods: {
      GET: (request, env) => handleCallback(request, env).catch((error) => handleError(error)),
    },
  },
  {
    path: '/api/drive/disconnect',
    methods: {
      POST: (request, env) => withAuth(request, env, handleDisconnect),
    },
  },
  {
    path: '/api/drive/files',
    methods: {
      GET: (request, env) => withAuth(request, env, handleFindFiles),
      POST: (request, env) => withAuth(request, env, handleCreateFile),
    },
  },
  {
    path: '/api/drive/files/:id/content',
    methods: {
      GET: (request, env, ctx, params) => withAuth(request, env, (user) => handleReadFile(user, request, env, params)),
      PUT: (request, env, ctx, params) => withAuth(request, env, (user) => handleUpdateFileContent(user, request, env, params)),
    },
  },
  {
    path: '/api/drive/files/:id',
    methods: {
      PATCH: (request, env, ctx, params) => withAuth(request, env, (user) => handleRenameFile(user, request, env, params)),
      DELETE: (request, env, ctx, params) => withAuth(request, env, (user) => handleTrashFile(user, request, env, params)),
    },
  },
];
