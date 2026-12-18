// Drive chat integration: read/search/list run automatically, create/edit/
// rename/delete return a confirmation proposal and never write. User scoped.
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../../worker/src/index.js';
import { resetKeyCache } from '../../worker/src/lib/jwt.js';
import { resetRateLimits } from '../../worker/src/lib/rate-limit.js';
import { resetChatRateLimits } from '../../worker/src/lib/chat-rate-limit.js';
import { createDriveRepository } from '../../worker/src/drive/repository.js';
import { encryptRefreshToken, DRIVE_SCOPE } from '../../worker/src/drive/crypto.js';
import {
  isDriveListRequest,
  parseDriveCreate,
  parseDriveRead,
  parseDriveRename,
  parseDriveSearch,
  parseDriveTrash,
  parseDriveUpdate,
} from '../../worker/src/drive/chat.js';
import { startLocalD1, d1Available } from '../d1/d1-env.mjs';

const PROJECT = 'test-project';
const OWNER = 'owner@example.com';
const LEGACY_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const SECRET = Buffer.alloc(32, 13).toString('base64url');
const ENV = {
  ALLOWED_ORIGINS: 'https://app.test',
  FIREBASE_PROJECT_ID: PROJECT,
  ALLOWED_EMAILS: OWNER,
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

const drive = { files: [], calls: [], writes: [] };

before(async () => { if (d1Available) d1 = await startLocalD1(); });
after(async () => { if (d1) await d1.stop(); });

beforeEach(async () => {
  resetKeyCache();
  resetRateLimits();
  resetChatRateLimits();
  drive.files = [
    { id: 'file-1', name: 'Exam plan.txt', mimeType: 'text/plain', content: 'Chapter 1 and Chapter 2', modifiedTime: '2026-12-15T10:00:00.000Z' },
    { id: 'file-2', name: 'Shopping list.txt', mimeType: 'text/plain', content: 'Milk', modifiedTime: '2026-12-14T10:00:00.000Z' },
    { id: 'folder-1', name: 'Projects', mimeType: 'application/vnd.google-apps.folder', modifiedTime: '2026-12-13T10:00:00.000Z' },
  ];
  drive.calls = [];
  drive.writes = [];
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target.includes('securetoken@system.gserviceaccount.com')) {
      return new Response(JSON.stringify({ keys: [KEY.jwk] }), {
        status: 200, headers: { 'Cache-Control': 'public, max-age=21600' },
      });
    }
    if (target === 'https://oauth2.googleapis.com/token') {
      return new Response(JSON.stringify({ access_token: 'drive-access-1', expires_in: 3600 }), { status: 200 });
    }
    drive.calls.push({ url: target, method: init.method ?? 'GET' });
    if (init.method && init.method !== 'GET') drive.writes.push({ url: target, method: init.method });
    if (target.startsWith('https://www.googleapis.com/upload/drive/v3/files')) {
      const parsed = new URL(target);
      const idMatch = /\/files\/([^/?]+)/.exec(parsed.pathname);
      if (idMatch) {
        const file = drive.files.find((f) => f.id === decodeURIComponent(idMatch[1]));
        if (!file) return new Response('missing', { status: 404 });
        file.content = init.body;
        return new Response(JSON.stringify({
          id: file.id, name: file.name, mimeType: file.mimeType, modifiedTime: file.modifiedTime,
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        id: 'file-new', name: 'New note.txt', mimeType: 'text/plain',
        modifiedTime: '2026-12-18T10:00:00.000Z',
      }), { status: 200 });
    }
    if (target.startsWith('https://www.googleapis.com/drive/v3/files')) {
      const parsed = new URL(target);
      const q = parsed.searchParams.get('q') ?? '';
      const match = /name contains '((?:[^'\\]|\\.)*)'/.exec(q);
      const needle = match ? match[1] : null;
      const pathMatch = /\/drive\/v3\/files\/([^/?]+)/.exec(parsed.pathname);
      if (pathMatch) {
        const id = decodeURIComponent(pathMatch[1]);
        const file = drive.files.find((f) => f.id === id);
        if (!file) return new Response('missing', { status: 404 });
        if (parsed.searchParams.get('alt') === 'media') return new Response(file.content, { status: 200 });
        if (parsed.pathname.endsWith('/export')) return new Response(file.content, { status: 200 });
        if (init.method === 'PATCH') {
          const body = JSON.parse(init.body);
          if (body.name) file.name = body.name;
          if (body.trashed) file.trashed = true;
          return new Response(JSON.stringify({ id: file.id, name: file.name, mimeType: file.mimeType, trashed: Boolean(file.trashed) }), { status: 200 });
        }
        return new Response(JSON.stringify({ id: file.id, name: file.name, mimeType: file.mimeType, modifiedTime: file.modifiedTime }), { status: 200 });
      }
      const files = drive.files
        .filter((f) => needle === null || f.name.includes(needle))
        .map(({ content, ...view }) => view);
      return new Response(JSON.stringify({ files }), { status: 200 });
    }
    assert.fail(`unexpected outbound fetch: ${target}`);
  };
  if (d1) await d1.reset();
});

afterEach(() => { globalThis.fetch = realFetch; });

async function sign(sub = 'uid-owner') {
  const now = Math.floor(Date.now() / 1000);
  const input = `${b64urlJson({ alg: 'RS256', typ: 'JWT', kid: KEY.kid })}.${b64urlJson({
    iss: `https://securetoken.google.com/${PROJECT}`, aud: PROJECT, sub,
    iat: now - 10, auth_time: now - 10, exp: now + 3500,
    email: OWNER, email_verified: true,
  })}`;
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', KEY.privateKey, enc.encode(input));
  return `${input}.${b64url(new Uint8Array(signature))}`;
}

async function seedConnection(userId, scope = DRIVE_SCOPE) {
  const sealed = await encryptRefreshToken('refresh-token-a', userId, SECRET);
  await createDriveRepository(d1.db).saveConnection(userId, { ...sealed, scope });
}

const chatCall = (token, message) => worker.fetch(
  new Request('http://worker.test/api/chat', {
    method: 'POST',
    headers: {
      'CF-Connecting-IP': '203.0.113.1',
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ message }),
  }),
  { ...ENV, DB: d1.db },
  {},
);

const api = (token, path, { method = 'GET', body, headers = {} } = {}) => worker.fetch(
  new Request(`http://worker.test${path}`, {
    method,
    headers: {
      'CF-Connecting-IP': '203.0.113.1',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  }),
  { ...ENV, DB: d1.db },
  {},
);

test('drive chat: list and search run automatically and return real files', { skip: d1Skip }, async () => {
  const token = await sign();
  await seedConnection('uid-owner');

  const listed = await (await chatCall(token, 'List my Drive files')).json();
  assert.equal(listed.status, 'completed');
  assert.match(listed.response, /Exam plan\.txt/);
  assert.match(listed.response, /Shopping list\.txt/);
  assert.equal(listed.driveProposal, undefined);

  const searched = await (await chatCall(token, 'Search Drive for Exam')).json();
  assert.match(searched.response, /Exam plan\.txt/);
  assert.doesNotMatch(searched.response, /Shopping list\.txt/);
  assert.equal(drive.writes.length, 0, 'read/search never writes');
});

test('drive chat: natural English and Arabic/Darja list requests run automatically without proposals', { skip: d1Skip }, async () => {
  const token = await sign();
  await seedConnection('uid-owner');

  for (const message of [
    "what's on my google drive?",
    'List all files and folders',
    'اعطيني قائمة بكل الملفات',
    'وش عندي في درايف',
    'وريني ملفات درايف',
  ]) {
    const res = await (await chatCall(token, message)).json();
    assert.equal(res.status, 'completed', message);
    assert.match(res.response, /Exam plan\.txt/, message);
    assert.match(res.response, /Shopping list\.txt/, message);
    assert.match(res.response, /Projects/, `${message} includes folders`);
    assert.equal(res.driveProposal, undefined, `${message} returns no proposal`);
  }
  assert.equal(drive.writes.length, 0, 'list never writes');
});

test('drive chat intents: natural English and Arabic/Darja parsing', () => {
  assert.equal(isDriveListRequest("what's on my google drive?"), true);
  assert.equal(isDriveListRequest('list all files and folders'), true);
  assert.equal(isDriveListRequest('show my drive'), true);
  assert.equal(isDriveListRequest('check my drive'), true);
  assert.equal(isDriveListRequest('اعطيني قائمة بكل الملفات'), true);
  assert.equal(isDriveListRequest('وش عندي في درايف'), true);
  assert.equal(isDriveListRequest('وريني ملفات درايف'), true);
  assert.equal(isDriveListRequest('open Exam plan.txt from Drive'), false);
  assert.equal(isDriveListRequest('اقرا ملف Exam plan.txt في درايف'), false);

  assert.deepEqual(parseDriveRead('open Exam plan.txt'), { name: 'Exam plan.txt' });
  assert.deepEqual(parseDriveRead('اقرا ملف Exam plan.txt'), { name: 'Exam plan.txt' });
  assert.equal(parseDriveRead('open my drive'), null);
  assert.deepEqual(parseDriveSearch('find Exam'), { query: 'Exam' });
  assert.deepEqual(parseDriveSearch('Search Drive for Exam'), { query: 'Exam' });
  assert.deepEqual(parseDriveCreate('دير ملف جديد note.txt: hello'), { name: 'note.txt', content: 'hello' });
  assert.deepEqual(parseDriveUpdate('عدل ملف Exam plan.txt: New body'), { name: 'Exam plan.txt', content: 'New body' });
  assert.deepEqual(parseDriveRename('بدل اسم Exam plan.txt إلى Final plan.txt'), {
    name: 'Exam plan.txt', newName: 'Final plan.txt',
  });
  assert.deepEqual(parseDriveTrash('احذف ملف Shopping list.txt'), { name: 'Shopping list.txt' });
  assert.equal(parseDriveTrash('احذف'), null);
});

test('drive chat: read returns file content and never writes', { skip: d1Skip }, async () => {
  const token = await sign();
  await seedConnection('uid-owner');
  const res = await (await chatCall(token, 'Read Exam plan.txt from Drive')).json();
  assert.equal(res.status, 'completed');
  assert.match(res.response, /Chapter 1 and Chapter 2/);
  assert.equal(drive.writes.length, 0);
  assert.equal(JSON.stringify(res).includes('drive-access-1'), false, 'tokens never leak');
});

test('drive chat: create, edit, rename and delete return confirmation proposals without writing', { skip: d1Skip }, async () => {
  const token = await sign();
  await seedConnection('uid-owner');

  const create = await (await chatCall(token, 'Create Drive file New note.txt: Hello there')).json();
  assert.equal(create.status, 'completed');
  assert.equal(create.driveProposal.kind, 'drive_action');
  assert.equal(create.driveProposal.requiresConfirmation, true);
  assert.equal(create.driveProposal.action, 'create');
  assert.equal(create.driveProposal.name, 'New note.txt');
  assert.equal(create.driveProposal.content, 'Hello there');

  const edit = await (await chatCall(token, 'Edit Drive file Exam plan.txt: Updated content')).json();
  assert.equal(edit.driveProposal.action, 'update');
  assert.equal(edit.driveProposal.fileId, 'file-1');
  assert.equal(edit.driveProposal.content, 'Updated content');

  const rename = await (await chatCall(token, 'Rename Drive file Exam plan.txt to Final plan.txt')).json();
  assert.equal(rename.driveProposal.action, 'rename');
  assert.equal(rename.driveProposal.fileId, 'file-1');
  assert.equal(rename.driveProposal.newName, 'Final plan.txt');

  const del = await (await chatCall(token, 'Delete Drive file Shopping list.txt')).json();
  assert.equal(del.driveProposal.action, 'trash');
  assert.equal(del.driveProposal.fileId, 'file-2');
  assert.match(del.response, /Trash/i);

  assert.equal(drive.writes.length, 0, 'proposals never mutate Drive');
  assert.doesNotMatch(JSON.stringify([create, edit, rename, del]), /drive-access-1|refresh-token-a/);
});

test('drive chat: old-scope connection asks to reconnect before any call', { skip: d1Skip }, async () => {
  const token = await sign();
  await seedConnection('uid-owner', LEGACY_SCOPE);
  const res = await (await chatCall(token, 'List my Drive files')).json();
  assert.equal(res.status, 'completed');
  assert.match(res.response, /Reconnect Drive to grant updated access/i);
  assert.equal(drive.calls.length, 0);

  const status = await (await api(token, '/api/drive/status')).json();
  assert.equal(status.needsReconnect, true);
  assert.equal(status.scope, DRIVE_SCOPE);
});

test('drive chat: missing connection returns an honest message', { skip: d1Skip }, async () => {
  const token = await sign();
  const res = await (await chatCall(token, 'List my Drive files')).json();
  assert.equal(res.status, 'completed');
  assert.match(res.response, /not connected/i);
});

test('drive routes: write endpoints require X-Confirm and are user scoped', { skip: d1Skip }, async () => {
  const token = await sign();
  await seedConnection('uid-owner');
  const confirm = { 'X-Confirm': 'true' };

  for (const [method, path, body] of [
    ['PATCH', '/api/drive/files/file-1', { name: 'x.txt' }],
    ['PUT', '/api/drive/files/file-1/content', { content: 'x' }],
    ['DELETE', '/api/drive/files/file-1'],
    ['POST', '/api/drive/files', { name: 'x.txt', content: 'x' }],
  ]) {
    const res = await api(token, path, { method, body });
    assert.equal(res.status, 400, `${method} ${path}`);
    assert.equal((await res.json()).error, 'confirmation_required');
  }
  assert.equal(drive.writes.length, 0);

  const renamed = await api(token, '/api/drive/files/file-1', {
    method: 'PATCH', body: { name: 'Renamed.txt' }, headers: confirm,
  });
  assert.equal(renamed.status, 200);
  assert.equal((await renamed.json()).file.name, 'Renamed.txt');

  const updated = await api(token, '/api/drive/files/file-1/content', {
    method: 'PUT', body: { content: 'New body' }, headers: confirm,
  });
  assert.equal(updated.status, 200);

  const read = await api(token, '/api/drive/files/file-1/content');
  assert.equal(read.status, 200);
  assert.equal((await read.json()).file.content, 'New body');

  const trashed = await api(token, '/api/drive/files/file-2', { method: 'DELETE', headers: confirm });
  assert.equal(trashed.status, 200);
  assert.equal((await trashed.json()).file.trashed, true);

  const created = await api(token, '/api/drive/files', {
    method: 'POST', body: { name: 'New note.txt', content: 'hi' }, headers: confirm,
  });
  assert.equal(created.status, 201);

  const other = await sign('uid-other');
  const denied = await api(other, '/api/drive/files/file-1', {
    method: 'PATCH', body: { name: 'Hijack.txt' }, headers: confirm,
  });
  assert.equal(denied.status, 409);
  assert.equal((await denied.json()).error, 'not_connected');
});

test('drive routes: callback redirect keeps the GitHub Pages /Vortex base path', { skip: d1Skip }, async () => {
  const token = await sign();
  const started = await worker.fetch(
    new Request('http://worker.test/api/drive/connect', {
      method: 'GET',
      headers: {
        'CF-Connecting-IP': '203.0.113.1',
        Authorization: `Bearer ${token}`,
        Origin: 'https://owner.github.io',
      },
    }),
    { ...ENV, ALLOWED_ORIGINS: 'https://owner.github.io', DB: d1.db },
    {},
  );
  assert.equal(started.status, 200);
  const state = new URL((await started.json()).authorizationUrl).searchParams.get('state');
  globalThis.fetch = (() => {
    const previous = globalThis.fetch;
    return async (url, init = {}) => {
      if (String(url) === 'https://oauth2.googleapis.com/token') {
        return new Response(JSON.stringify({
          access_token: 'a', refresh_token: 'r', scope: DRIVE_SCOPE, expires_in: 3600,
        }), { status: 200 });
      }
      return previous(url, init);
    };
  })();
  const callback = await worker.fetch(
    new Request(`http://worker.test/api/drive/callback?code=c&state=${encodeURIComponent(state)}`, { redirect: 'manual' }),
    { ...ENV, ALLOWED_ORIGINS: 'https://owner.github.io', DB: d1.db },
    {},
  );
  assert.equal(callback.status, 302);
  assert.equal(callback.headers.get('Location'), 'https://owner.github.io/Vortex/#drive=connected');
});
