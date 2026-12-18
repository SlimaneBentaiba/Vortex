// R7 Google Drive API tests: status, connect, callback, encrypted token
// storage, create/find files, disconnect, user isolation and failure paths.
// Runs against a REAL local D1 with mocked Firebase keys and mocked Google.
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../../worker/src/index.js';
import { resetKeyCache } from '../../worker/src/lib/jwt.js';
import { resetRateLimits } from '../../worker/src/lib/rate-limit.js';
import { resetChatRateLimits } from '../../worker/src/lib/chat-rate-limit.js';
import { createDriveRepository } from '../../worker/src/drive/repository.js';
import { encryptRefreshToken } from '../../worker/src/drive/crypto.js';
import { createState } from '../../worker/src/drive/oauth.js';
import { startLocalD1, d1Available } from '../d1/d1-env.mjs';

const PROJECT = 'test-project';
const OWNER = 'owner@example.com';
const SCOPE = 'https://www.googleapis.com/auth/drive';
const confirm = { 'X-Confirm': 'true' };
const SECRET = Buffer.alloc(32, 7).toString('base64url');
const ENV = {
  ALLOWED_ORIGINS: 'https://app.test',
  FIREBASE_PROJECT_ID: PROJECT,
  ALLOWED_EMAILS: 'owner@example.com',
  GOOGLE_CLIENT_ID: 'client-id',
  GOOGLE_CLIENT_SECRET: 'client-secret',
  DRIVE_TOKEN_KEY: SECRET,
};
const NO_DRIVE_ENV = {
  ALLOWED_ORIGINS: 'https://app.test',
  FIREBASE_PROJECT_ID: PROJECT,
  ALLOWED_EMAILS: 'owner@example.com',
};

const d1Skip = d1Available ? false : 'Wrangler unavailable; real local D1 not verified';
let d1;

const enc = new TextEncoder();
const b64url = (bytes) => Buffer.from(bytes).toString('base64url');
const b64urlJson = (value) => b64url(enc.encode(JSON.stringify(value)));

const pair = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true,
  ['sign', 'verify'],
);
const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
const KEY = { kid: 'kid-a', privateKey: pair.privateKey, jwk: { ...jwk, kid: 'kid-a', alg: 'RS256', use: 'sig' } };
const realFetch = globalThis.fetch;

// Mutable fake Google endpoints, reset before every test.
const google = {
  codeResponder: null,
  refreshResponder: null,
  uploadResponder: null,
  listResponder: null,
  revokeResponder: null,
  tokenCalls: [],
  revokeCalls: [],
  uploadCalls: [],
  listCalls: [],
};

before(async () => { if (d1Available) d1 = await startLocalD1(); });
after(async () => { if (d1) await d1.stop(); });

beforeEach(async () => {
  resetKeyCache();
  resetRateLimits();
  resetChatRateLimits();
  google.codeResponder = async () => new Response(JSON.stringify({
    access_token: 'access-1', refresh_token: 'refresh-token-a', scope: SCOPE, expires_in: 3600,
  }), { status: 200 });
  google.refreshResponder = async () => new Response(JSON.stringify({
    access_token: 'access-fresh', expires_in: 3600,
  }), { status: 200 });
  google.uploadResponder = async (url, init) => new Response(JSON.stringify({
    id: 'drive-file-1', name: 'VORTEX note.txt', mimeType: 'text/plain',
    modifiedTime: '2026-12-15T10:00:00.000Z', webViewLink: 'https://drive.google.com/file/d/drive-file-1/view',
  }), { status: 200 });
  google.listResponder = async () => new Response(JSON.stringify({
    files: [{ id: 'drive-file-1', name: 'VORTEX note.txt', mimeType: 'text/plain', modifiedTime: '2026-12-15T10:00:00.000Z' }],
  }), { status: 200 });
  google.revokeResponder = async () => new Response(null, { status: 200 });
  for (const key of ['tokenCalls', 'revokeCalls', 'uploadCalls', 'listCalls']) google[key] = [];

  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target.includes('securetoken@system.gserviceaccount.com')) {
      return new Response(JSON.stringify({ keys: [KEY.jwk] }), {
        status: 200, headers: { 'Cache-Control': 'public, max-age=21600' },
      });
    }
    if (target === 'https://oauth2.googleapis.com/token') {
      const params = new URLSearchParams(init.body);
      google.tokenCalls.push(params);
      if (params.get('grant_type') === 'authorization_code') return google.codeResponder(params);
      if (params.get('grant_type') === 'refresh_token') return google.refreshResponder(params);
      throw new Error(`unexpected grant type: ${params.get('grant_type')}`);
    }
    if (target === 'https://oauth2.googleapis.com/revoke') {
      google.revokeCalls.push(new URLSearchParams(init.body));
      return google.revokeResponder();
    }
    if (target.startsWith('https://www.googleapis.com/upload/drive/v3/files')) {
      google.uploadCalls.push({ url: target, init });
      return google.uploadResponder(target, init);
    }
    if (target.startsWith('https://www.googleapis.com/drive/v3/files')) {
      google.listCalls.push({ url: target, init });
      return google.listResponder(target, init);
    }
    assert.fail(`unexpected outbound fetch: ${target}`);
  };
  if (d1) await d1.reset();
});

afterEach(() => { globalThis.fetch = realFetch; });

async function sign(sub) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT', kid: KEY.kid };
  const payload = {
    iss: `https://securetoken.google.com/${PROJECT}`, aud: PROJECT, sub,
    iat: now - 10, auth_time: now - 10, exp: now + 3500,
    email: OWNER, email_verified: true,
  };
  const input = `${b64urlJson(header)}.${b64urlJson(payload)}`;
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', KEY.privateKey, enc.encode(input));
  return `${input}.${b64url(new Uint8Array(signature))}`;
}

const api = (token, path, { method = 'GET', body, env = ENV, origin = null, headers: extra = {} } = {}) => {
  const headers = { 'CF-Connecting-IP': '203.0.113.1', ...extra };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (origin) headers.Origin = origin;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  return worker.fetch(
    new Request(`http://worker.test${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
      redirect: 'manual',
    }),
    { ...env, DB: d1?.db },
    {},
  );
};

async function seedConnection(userId, refreshToken = 'refresh-token-a') {
  const sealed = await encryptRefreshToken(refreshToken, userId, SECRET);
  return createDriveRepository(d1.db).saveConnection(userId, sealed);
}

async function connectViaCallback(token, origin = 'https://app.test') {
  const started = await api(token, '/api/drive/connect', { origin });
  assert.equal(started.status, 200);
  const { authorizationUrl } = await started.json();
  const state = new URL(authorizationUrl).searchParams.get('state');
  return api(null, `/api/drive/callback?code=code-1&state=${encodeURIComponent(state)}`);
}

test('R7 drive API: user routes require auth; the callback requires a valid signed state', { skip: d1Skip }, async () => {
  for (const [method, path] of [
    ['GET', '/api/drive/status'], ['GET', '/api/drive/connect'], ['POST', '/api/drive/disconnect'],
    ['GET', '/api/drive/files'], ['POST', '/api/drive/files'],
  ]) {
    assert.equal((await api(null, path, { method, body: method === 'POST' ? {} : undefined })).status, 401, path);
  }
  const badState = await api(null, '/api/drive/callback?code=x&state=forged');
  assert.equal(badState.status, 400);
  assert.equal((await badState.json()).error, 'invalid_state');
  const missing = await api(null, '/api/drive/callback?code=x');
  assert.equal(missing.status, 400);
});

test('R7 drive API: status is honest about configuration and connection state', { skip: d1Skip }, async () => {
  const token = await sign('uid-a');
  const unconfigured = await (await api(token, '/api/drive/status', { env: NO_DRIVE_ENV })).json();
  assert.deepEqual(unconfigured, { configured: false, connected: false, scope: SCOPE, storedScope: null, needsReconnect: false, connectedAt: null });

  const initial = await (await api(token, '/api/drive/status')).json();
  assert.equal(initial.configured, true);
  assert.equal(initial.connected, false);

  await seedConnection('uid-a');
  const connected = await (await api(token, '/api/drive/status')).json();
  assert.equal(connected.connected, true);
  assert.equal(connected.scope, SCOPE);
  assert.ok(connected.connectedAt);
  assert.equal(JSON.stringify(connected).includes('refresh'), false);
});

test('R7 drive API: connect requires config and an allow-listed origin, and requests the Drive scope', { skip: d1Skip }, async () => {
  const token = await sign('uid-a');
  assert.equal((await api(token, '/api/drive/connect', { env: NO_DRIVE_ENV, origin: 'https://app.test' })).status, 503);

  const noOrigin = await api(token, '/api/drive/connect');
  assert.equal(noOrigin.status, 400);
  assert.equal((await noOrigin.json()).error, 'invalid_origin');
  const badOrigin = await api(token, '/api/drive/connect', { origin: 'https://evil.test' });
  assert.equal(badOrigin.status, 400);

  const res = await api(token, '/api/drive/connect', { origin: 'https://app.test' });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.scope, SCOPE);
  const url = new URL(body.authorizationUrl);
  assert.equal(url.origin + url.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(url.searchParams.get('scope'), SCOPE);
  assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.equal(url.searchParams.get('prompt'), 'consent');
  assert.equal(url.searchParams.get('redirect_uri'), 'http://worker.test/api/drive/callback');
  assert.equal(url.searchParams.get('client_id'), 'client-id');
  assert.equal(url.searchParams.get('client_secret'), null);
  assert.ok(url.searchParams.get('state'));
});

test('R7 drive API: callback stores the refresh token encrypted and redirects without secrets', { skip: d1Skip }, async () => {
  const token = await sign('uid-a');
  const res = await connectViaCallback(token);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('Location'), 'https://app.test/#drive=connected');
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  const text = await res.text();
  assert.equal(text, '');

  const codeCall = google.tokenCalls.find((p) => p.get('grant_type') === 'authorization_code');
  assert.ok(codeCall);
  assert.equal(codeCall.get('code'), 'code-1');
  assert.equal(codeCall.get('client_id'), 'client-id');
  assert.equal(codeCall.get('client_secret'), 'client-secret');
  assert.equal(codeCall.get('redirect_uri'), 'http://worker.test/api/drive/callback');

  const { results } = await d1.db.prepare('SELECT * FROM google_drive_connections').all();
  assert.equal(results.length, 1);
  const row = results[0];
  assert.equal(row.user_id, 'uid-a');
  assert.equal(row.scope, SCOPE);
  assert.equal(row.revoked_at, null);
  assert.notEqual(row.refresh_token_ciphertext, 'refresh-token-a');
  assert.ok(!row.refresh_token_ciphertext.includes('refresh-token-a'));
  assert.ok(!row.refresh_token_iv.includes('refresh-token-a'));
  assert.ok(!JSON.stringify(row).includes('refresh-token-a'), 'no plaintext token in D1');

  const status = await (await api(token, '/api/drive/status')).json();
  assert.equal(status.connected, true);
});

test('R7 drive API: callback refuses denied access, bad state and broader scopes', { skip: d1Skip }, async () => {
  const token = await sign('uid-a');
  const started = await api(token, '/api/drive/connect', { origin: 'https://app.test' });
  const state = new URL((await started.json()).authorizationUrl).searchParams.get('state');

  const denied = await api(null, `/api/drive/callback?error=access_denied&state=${encodeURIComponent(state)}`);
  assert.equal(denied.status, 302);
  assert.equal(denied.headers.get('Location'), 'https://app.test/#drive=error&reason=access_denied');

  const missingCode = await api(null, `/api/drive/callback?state=${encodeURIComponent(state)}`);
  assert.equal(missingCode.status, 302);
  assert.match(missingCode.headers.get('Location'), /#drive=error&reason=missing_code$/);

  const otherState = await createState({ userId: 'uid-a', origin: 'https://app.test', secret: SECRET });
  const noSecret = await api(null, `/api/drive/callback?code=c&state=${encodeURIComponent(otherState)}`, { env: NO_DRIVE_ENV });
  assert.equal(noSecret.status, 503);

  google.codeResponder = async () => new Response(JSON.stringify({
    refresh_token: 'refresh-token-a', scope: `${SCOPE} https://www.googleapis.com/auth/drive.readonly`,
  }), { status: 200 });
  const broad = await api(null, `/api/drive/callback?code=code-1&state=${encodeURIComponent(state)}`);
  assert.equal(broad.status, 302);
  assert.equal(broad.headers.get('Location'), 'https://app.test/#drive=error&reason=scope_not_allowed');

  google.codeResponder = async () => new Response(JSON.stringify({ access_token: 'a', scope: SCOPE }), { status: 200 });
  const noRefresh = await api(null, `/api/drive/callback?code=code-1&state=${encodeURIComponent(state)}`);
  assert.equal(noRefresh.status, 302);
  assert.equal(noRefresh.headers.get('Location'), 'https://app.test/#drive=error&reason=missing_refresh_token');

  google.codeResponder = async () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
  const failed = await api(null, `/api/drive/callback?code=code-1&state=${encodeURIComponent(state)}`);
  assert.equal(failed.status, 302);
  assert.equal(failed.headers.get('Location'), 'https://app.test/#drive=error&reason=oauth_failed');

  const { results } = await d1.db.prepare('SELECT COUNT(*) AS n FROM google_drive_connections').all();
  assert.equal(Number(results[0].n), 0, 'failed callbacks store nothing');
});

test('R7 drive API: create and find a file require a connection and validate input', { skip: d1Skip }, async () => {
  const token = await sign('uid-a');
  const notConnected = await api(token, '/api/drive/files', { method: 'POST', headers: confirm, body: { name: 'a.txt', content: 'hi' } });
  assert.equal(notConnected.status, 409);
  assert.equal((await notConnected.json()).error, 'not_connected');
  const listNone = await api(token, '/api/drive/files');
  assert.equal(listNone.status, 409);

  await seedConnection('uid-a');
  const badJson = await api(token, '/api/drive/files', { method: 'POST', headers: confirm, body: '{bad' });
  assert.equal(badJson.status, 400);
  const arrayBody = await api(token, '/api/drive/files', { method: 'POST', headers: confirm, body: '[]' });
  assert.equal(arrayBody.status, 400);
  for (const body of [
    { name: '', content: 'x' }, { name: 'ok.txt', content: 5 },
    { name: 'bad\u0000.txt', content: 'x' }, { name: 'ok.txt', content: 'x', extra: true },
  ]) {
    const bad = await api(token, '/api/drive/files', { method: 'POST', headers: confirm, body });
    assert.equal(bad.status, 400, JSON.stringify(body));
  }
  const badLimit = await api(token, '/api/drive/files?limit=0');
  assert.equal(badLimit.status, 400);
  const badQuery = await api(token, '/api/drive/files?q=bad%00name');
  assert.equal(badQuery.status, 400);
  assert.equal(google.uploadCalls.length, 0);
  assert.equal(google.listCalls.length, 0);
});

test('R7 drive API: create and find use a refreshed token and stay user scoped', { skip: d1Skip }, async () => {
  const tokenA = await sign('uid-a');
  const tokenB = await sign('uid-b');
  await seedConnection('uid-a', 'refresh-token-a');

  const created = await api(tokenA, '/api/drive/files', {
    method: 'POST', headers: confirm, body: { name: 'VORTEX note.txt', content: 'Hello world' },
  });
  assert.equal(created.status, 201);
  const createdBody = await created.json();
  assert.equal(createdBody.file.id, 'drive-file-1');
  assert.equal(createdBody.file.name, 'VORTEX note.txt');
  assert.equal(createdBody.file.webViewLink, 'https://drive.google.com/file/d/drive-file-1/view');

  const refreshCall = google.tokenCalls.find((p) => p.get('grant_type') === 'refresh_token');
  assert.ok(refreshCall);
  assert.equal(refreshCall.get('refresh_token'), 'refresh-token-a');
  assert.equal(refreshCall.get('client_id'), 'client-id');
  assert.equal(refreshCall.get('client_secret'), 'client-secret');
  assert.equal(google.uploadCalls.length, 1);
  assert.equal(google.uploadCalls[0].init.headers.Authorization, 'Bearer access-fresh');
  assert.ok(google.uploadCalls[0].init.body.includes('Hello world'));

  const found = await api(tokenA, '/api/drive/files?q=VORTEX&limit=5');
  assert.equal(found.status, 200);
  const foundBody = await found.json();
  assert.equal(foundBody.files.length, 1);
  assert.equal(foundBody.files[0].id, 'drive-file-1');
  assert.equal(google.listCalls.length, 1);
  assert.equal(google.listCalls[0].init.headers.Authorization, 'Bearer access-fresh');
  const listUrl = new URL(google.listCalls[0].url);
  assert.equal(listUrl.searchParams.get('q'), "trashed = false and name contains 'VORTEX'");
  assert.equal(listUrl.searchParams.get('pageSize'), '5');

  // User B has no connection and cannot use user A's.
  const bCreate = await api(tokenB, '/api/drive/files', { method: 'POST', headers: confirm, body: { name: 'b.txt', content: 'x' } });
  assert.equal(bCreate.status, 409);
  assert.equal((await api(tokenB, '/api/drive/files')).status, 409);
  const bDisconnect = await api(tokenB, '/api/drive/disconnect', { method: 'POST' });
  assert.equal(bDisconnect.status, 200);
  assert.equal((await bDisconnect.json()).connected, false);
  assert.equal((await (await api(tokenA, '/api/drive/status')).json()).connected, true);
});

test('R7 drive API: expired access marks the connection revoked and asks to reconnect', { skip: d1Skip }, async () => {
  const token = await sign('uid-a');
  await seedConnection('uid-a', 'refresh-token-a');
  google.refreshResponder = async () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });

  const res = await api(token, '/api/drive/files');
  assert.equal(res.status, 409);
  assert.equal((await res.json()).error, 'reconnect_required');

  const row = await d1.db.prepare(
    "SELECT revoked_at FROM google_drive_connections WHERE user_id = 'uid-a'",
  ).first();
  assert.ok(row.revoked_at);
  assert.equal((await (await api(token, '/api/drive/status')).json()).connected, false);
});

test('R7 drive API: a Drive auth failure revokes; a temporary Drive failure does not', { skip: d1Skip }, async () => {
  const token = await sign('uid-a');
  await seedConnection('uid-a', 'refresh-token-a');
  google.listResponder = async () => new Response('unauthorized', { status: 401 });
  const authFailed = await api(token, '/api/drive/files');
  assert.equal(authFailed.status, 409);
  assert.equal((await authFailed.json()).error, 'reconnect_required');
  assert.equal((await (await api(token, '/api/drive/status')).json()).connected, false);

  await d1.reset();
  await seedConnection('uid-a', 'refresh-token-a');
  google.listResponder = async () => new Response('down', { status: 503 });
  const down = await api(token, '/api/drive/files');
  assert.equal(down.status, 502);
  assert.equal((await down.json()).error, 'drive_unavailable');
  assert.equal((await (await api(token, '/api/drive/status')).json()).connected, true);
});

test('R7 drive API: disconnect revokes at Google and always deletes the local token', { skip: d1Skip }, async () => {
  const token = await sign('uid-a');
  await seedConnection('uid-a', 'refresh-token-a');

  const res = await api(token, '/api/drive/disconnect', { method: 'POST' });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { connected: false, revoked: true });
  assert.equal(google.revokeCalls.length, 1);
  assert.equal(google.revokeCalls[0].get('token'), 'refresh-token-a');
  const count = await d1.db.prepare(
    "SELECT COUNT(*) AS n FROM google_drive_connections WHERE user_id = 'uid-a'",
  ).first();
  assert.equal(Number(count.n), 0);

  // Disconnect is idempotent when nothing is connected.
  const again = await api(token, '/api/drive/disconnect', { method: 'POST' });
  assert.deepEqual(await again.json(), { connected: false, revoked: false });

  // A failed revoke still clears local access.
  await seedConnection('uid-a', 'refresh-token-a');
  google.revokeResponder = async () => new Response('down', { status: 503 });
  const failedRevoke = await api(token, '/api/drive/disconnect', { method: 'POST' });
  assert.equal(failedRevoke.status, 200);
  assert.deepEqual(await failedRevoke.json(), { connected: false, revoked: false });
  assert.equal((await (await api(token, '/api/drive/status')).json()).connected, false);

  // Even without Drive config, the local row can still be removed.
  await seedConnection('uid-a', 'refresh-token-a');
  const noConfig = await api(token, '/api/drive/disconnect', { method: 'POST', env: NO_DRIVE_ENV });
  assert.equal(noConfig.status, 200);
  assert.deepEqual(await noConfig.json(), { connected: false, revoked: false });
  assert.equal((await (await api(token, '/api/drive/status')).json()).connected, false);
});
