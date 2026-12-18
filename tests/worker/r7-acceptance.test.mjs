// R7 acceptance test on a REAL local D1 database.
// Proves the full Drive flow with mocked Google: connect with the full Drive scope,
// the refresh token is stored encrypted, create a file, find that file, and
// disconnect removes the local token and revokes it at Google.
// Real Google OAuth and Drive are NOT contacted here (owner verifies those).
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../../worker/src/index.js';
import { resetKeyCache } from '../../worker/src/lib/jwt.js';
import { resetRateLimits } from '../../worker/src/lib/rate-limit.js';
import { resetChatRateLimits } from '../../worker/src/lib/chat-rate-limit.js';
import { startLocalD1, d1Available } from '../d1/d1-env.mjs';

const PROJECT = 'test-project';
const OWNER = 'owner@example.com';
const SCOPE = 'https://www.googleapis.com/auth/drive';
const SECRET = Buffer.alloc(32, 11).toString('base64url');
const ENV = {
  ALLOWED_ORIGINS: 'https://app.test',
  FIREBASE_PROJECT_ID: PROJECT,
  ALLOWED_EMAILS: 'owner@example.com',
  GOOGLE_CLIENT_ID: 'client-id',
  GOOGLE_CLIENT_SECRET: 'client-secret',
  DRIVE_TOKEN_KEY: SECRET,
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

const drive = { files: new Map(), nextId: 1, revoked: [], scopesSeen: [] };

before(async () => { if (d1Available) d1 = await startLocalD1(); });
after(async () => { if (d1) await d1.stop(); });

beforeEach(async () => {
  resetKeyCache();
  resetRateLimits();
  resetChatRateLimits();
  drive.files = new Map();
  drive.nextId = 1;
  drive.revoked = [];
  drive.scopesSeen = [];

  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target.includes('securetoken@system.gserviceaccount.com')) {
      return new Response(JSON.stringify({ keys: [KEY.jwk] }), {
        status: 200, headers: { 'Cache-Control': 'public, max-age=21600' },
      });
    }
    if (target === 'https://oauth2.googleapis.com/token') {
      const params = new URLSearchParams(init.body);
      if (params.get('grant_type') === 'authorization_code') {
        return new Response(JSON.stringify({
          access_token: 'access-1', refresh_token: 'acceptance-refresh-token', scope: SCOPE, expires_in: 3600,
        }), { status: 200 });
      }
      if (params.get('grant_type') === 'refresh_token') {
        assert.equal(params.get('refresh_token'), 'acceptance-refresh-token');
        return new Response(JSON.stringify({ access_token: 'access-fresh', expires_in: 3600 }), { status: 200 });
      }
      assert.fail('unexpected token grant');
    }
    if (target === 'https://oauth2.googleapis.com/revoke') {
      drive.revoked.push(new URLSearchParams(init.body).get('token'));
      return new Response(null, { status: 200 });
    }
    if (target.startsWith('https://www.googleapis.com/upload/drive/v3/files')) {
      assert.equal(init.headers.Authorization, 'Bearer access-fresh');
      const boundary = init.headers['Content-Type'].split('boundary=')[1];
      const parts = init.body.split(`--${boundary}`);
      const metaPart = parts[1];
      const metaJson = metaPart.slice(metaPart.indexOf('\r\n\r\n') + 4).trim();
      const meta = JSON.parse(metaJson);
      const contentPart = parts[2];
      const content = contentPart.slice(contentPart.indexOf('\r\n\r\n') + 4).replace(/\r\n$/, '');
      const id = `acceptance-file-${drive.nextId++}`;
      const file = {
        id, name: meta.name, mimeType: meta.mimeType, content,
        modifiedTime: '2026-12-15T10:00:00.000Z',
        webViewLink: `https://drive.google.com/file/d/${id}/view`,
      };
      drive.files.set(id, file);
      return new Response(JSON.stringify(file), { status: 200 });
    }
    if (target.startsWith('https://www.googleapis.com/drive/v3/files')) {
      assert.equal(init.headers.Authorization, 'Bearer access-fresh');
      const urlObj = new URL(target);
      const q = urlObj.searchParams.get('q') ?? '';
      assert.match(q, /^trashed = false/);
      const match = /name contains '((?:[^'\\]|\\.)*)'/.exec(q);
      const needle = match ? match[1].replace(/\\'/g, "'").replace(/\\\\/g, '\\') : null;
      const limit = Number(urlObj.searchParams.get('pageSize'));
      const files = [...drive.files.values()]
        .filter((file) => needle === null || file.name.includes(needle))
        .slice(0, limit)
        .map(({ content, ...view }) => view);
      return new Response(JSON.stringify({ files }), { status: 200 });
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

const api = (token, path, { method = 'GET', body, origin = null, headers: extra = {} } = {}) => {
  const headers = { 'CF-Connecting-IP': '203.0.113.1', ...extra };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (origin) headers.Origin = origin;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  return worker.fetch(
    new Request(`http://worker.test${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual',
    }),
    { ...ENV, DB: d1.db },
    {},
  );
};

test('R7 acceptance: connect with drive.file, create a file, find it, then disconnect', { skip: d1Skip }, async () => {
  const token = await sign('uid-acceptance');

  // 1. Not connected yet.
  const before = await (await api(token, '/api/drive/status')).json();
  assert.equal(before.configured, true);
  assert.equal(before.connected, false);

  // 2. Connect: consent URL uses the full Drive scope.
  const started = await api(token, '/api/drive/connect', { origin: 'https://app.test' });
  assert.equal(started.status, 200);
  const { authorizationUrl } = await started.json();
  const authUrl = new URL(authorizationUrl);
  const scopes = authUrl.searchParams.get('scope').split(' ');
  assert.deepEqual(scopes, [SCOPE], 'the OAuth request asks for the full Drive scope');
  drive.scopesSeen.push(scopes);
  assert.equal(authUrl.searchParams.get('access_type'), 'offline');

  // 3. Google redirects back to the Worker callback with a signed state.
  const state = authUrl.searchParams.get('state');
  const callback = await api(null, `/api/drive/callback?code=acceptance-code&state=${encodeURIComponent(state)}`);
  assert.equal(callback.status, 302);
  assert.equal(callback.headers.get('Location'), 'https://app.test/#drive=connected');

  const row = await d1.db.prepare(
    "SELECT * FROM google_drive_connections WHERE user_id = 'uid-acceptance' AND revoked_at IS NULL",
  ).first();
  assert.ok(row, 'connection row saved');
  assert.equal(row.scope, SCOPE);
  assert.ok(!JSON.stringify(row).includes('acceptance-refresh-token'), 'refresh token stored encrypted');
  assert.equal((await (await api(token, '/api/drive/status')).json()).connected, true);

  // 4. Create a file.
  const confirm = { 'X-Confirm': 'true' };
  const created = await api(token, '/api/drive/files', {
    method: 'POST',
    headers: confirm,
    body: { name: 'Exam plan.txt', content: 'Chapter 1 and Chapter 2' },
  });
  assert.equal(created.status, 201);
  const { file } = await created.json();
  assert.equal(file.name, 'Exam plan.txt');
  assert.equal(drive.files.size, 1);
  assert.equal(drive.files.get(file.id).content, 'Chapter 1 and Chapter 2');

  // A second file must not show up in the search below.
  const other = await api(token, '/api/drive/files', { method: 'POST', headers: confirm, body: { name: 'Shopping list.txt', content: 'Milk' } });
  assert.equal(other.status, 201);
  assert.equal(drive.files.size, 2);

  // 5. Find the file by name.
  const found = await api(token, '/api/drive/files?q=Exam&limit=10');
  assert.equal(found.status, 200);
  const foundBody = await found.json();
  assert.equal(foundBody.files.length, 1);
  assert.equal(foundBody.files[0].id, file.id);
  assert.equal(foundBody.files[0].name, 'Exam plan.txt');

  const all = await (await api(token, '/api/drive/files')).json();
  assert.equal(all.files.length, 2);

  // 6. Disconnect revokes the refresh token and deletes the local row.
  const disconnected = await api(token, '/api/drive/disconnect', { method: 'POST' });
  assert.equal(disconnected.status, 200);
  assert.deepEqual(await disconnected.json(), { connected: false, revoked: true });
  assert.deepEqual(drive.revoked, ['acceptance-refresh-token']);
  const remaining = await d1.db.prepare(
    "SELECT COUNT(*) AS n FROM google_drive_connections WHERE user_id = 'uid-acceptance'",
  ).first();
  assert.equal(Number(remaining.n), 0);
  assert.equal((await (await api(token, '/api/drive/status')).json()).connected, false);
  const afterDisconnect = await api(token, '/api/drive/files');
  assert.equal(afterDisconnect.status, 409);
  assert.equal((await afterDisconnect.json()).error, 'not_connected');

  // Every scope that left the Worker was the full Drive scope.
  assert.ok(drive.scopesSeen.every((list) => list.length === 1 && list[0] === SCOPE));
});
