// Drive file operation unit tests: read text/Docs, update content, rename and
// move to Trash. Only fetch is mocked.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DriveFilesError,
  readDriveFile,
  updateDriveFileContent,
  renameDriveFile,
  trashDriveFile,
  DRIVE_API,
} from '../../worker/src/drive/files.js';

const TOKEN = 'access-token-secret-value';
const jsonResponse = (value) => new Response(JSON.stringify(value), { status: 200 });

const expectCode = async (promise, code, pattern = /./) => {
  await assert.rejects(promise, (err) => {
    assert.ok(err instanceof DriveFilesError, `expected DriveFilesError, got ${err}`);
    assert.equal(err.code, code);
    assert.match(err.message, pattern);
    assert.ok(!err.message.includes(TOKEN), 'error must not leak the access token');
    return true;
  });
};

test('drive ops: read returns text file content', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).includes('alt=media')) return new Response('Hello world', { status: 200 });
    return jsonResponse({
      id: 'file-1', name: 'note.txt', mimeType: 'text/plain',
      modifiedTime: '2026-12-15T10:00:00.000Z', webViewLink: 'https://drive.google.com/file/d/file-1/view',
    });
  };
  const result = await readDriveFile({ accessToken: TOKEN, fileId: 'file-1', fetchImpl });
  assert.equal(result.file.id, 'file-1');
  assert.equal(result.file.name, 'note.txt');
  assert.equal(result.file.content, 'Hello world');
  assert.equal(calls.length, 2);
  assert.ok(calls[0].url.startsWith(`${DRIVE_API.base}/files/file-1?`));
  assert.ok(calls[1].url.includes('alt=media'));
  assert.equal(calls[1].init.headers.Authorization, `Bearer ${TOKEN}`);
});

test('drive ops: read exports a Google Doc as plain text', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    if (String(url).includes('/export')) return new Response('Doc body', { status: 200 });
    return jsonResponse({
      id: 'doc-1', name: 'Plan', mimeType: 'application/vnd.google-apps.document',
    });
  };
  const result = await readDriveFile({ accessToken: TOKEN, fileId: 'doc-1', fetchImpl });
  assert.equal(result.file.content, 'Doc body');
  assert.ok(calls[1].includes(`${DRIVE_API.base}/files/doc-1/export?`));
  assert.equal(new URL(calls[1]).searchParams.get('mimeType'), 'text/plain');
});

test('drive ops: read validates input and maps failures safely', async () => {
  let called = false;
  const ok = async () => { called = true; return jsonResponse({}); };
  await expectCode(readDriveFile({ accessToken: TOKEN, fileId: '', fetchImpl: ok }), 'invalid_input');
  await expectCode(readDriveFile({ accessToken: TOKEN, fileId: '../x', fetchImpl: ok }), 'invalid_input');
  await expectCode(readDriveFile({ accessToken: '', fileId: 'f1', fetchImpl: ok }), 'invalid_input');
  assert.equal(called, false);
  await expectCode(readDriveFile({
    accessToken: TOKEN, fileId: 'missing',
    fetchImpl: async () => new Response('missing', { status: 404 }),
  }), 'not_found');
  await expectCode(readDriveFile({
    accessToken: TOKEN, fileId: 'f1',
    fetchImpl: async () => new Response('nope', { status: 401 }),
  }), 'drive_auth_failed');
});

test('drive ops: update content sends a media upload PATCH', async () => {
  let captured;
  const fetchImpl = async (url, init) => {
    captured = { url: String(url), init };
    return jsonResponse({ id: 'file-1', name: 'note.txt', mimeType: 'text/plain' });
  };
  const result = await updateDriveFileContent({
    accessToken: TOKEN, fileId: 'file-1', content: 'New text', fetchImpl,
  });
  assert.equal(result.file.id, 'file-1');
  assert.equal(captured.init.method, 'PATCH');
  assert.ok(captured.url.startsWith(`${DRIVE_API.uploadBase}/files/file-1?`));
  assert.equal(new URL(captured.url).searchParams.get('uploadType'), 'media');
  assert.equal(captured.init.body, 'New text');
  assert.equal(captured.init.headers.Authorization, `Bearer ${TOKEN}`);
});

test('drive ops: rename and trash PATCH metadata only, never hard delete', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    const body = JSON.parse(init.body);
    return jsonResponse({ id: 'file-1', name: body.name || 'note.txt', trashed: body.trashed === true });
  };
  const renamed = await renameDriveFile({ accessToken: TOKEN, fileId: 'file-1', name: 'renamed.txt', fetchImpl });
  assert.equal(renamed.file.name, 'renamed.txt');
  const trashed = await trashDriveFile({ accessToken: TOKEN, fileId: 'file-1', fetchImpl });
  assert.equal(trashed.file.trashed, true);
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.init.method, 'PATCH');
    assert.ok(call.url.startsWith(`${DRIVE_API.base}/files/file-1?`));
  }
  assert.deepEqual(JSON.parse(calls[0].init.body), { name: 'renamed.txt' });
  assert.deepEqual(JSON.parse(calls[1].init.body), { trashed: true });
});

test('drive ops: update, rename and trash validate input before any network call', async () => {
  let called = false;
  const ok = async () => { called = true; return jsonResponse({ id: 'x', name: 'x' }); };
  await expectCode(renameDriveFile({ accessToken: TOKEN, fileId: 'f1', name: '', fetchImpl: ok }), 'invalid_input');
  await expectCode(renameDriveFile({ accessToken: TOKEN, fileId: 'f1', name: 'a\u0000b', fetchImpl: ok }), 'invalid_input');
  await expectCode(trashDriveFile({ accessToken: TOKEN, fileId: 'bad id', fetchImpl: ok }), 'invalid_input');
  await expectCode(updateDriveFileContent({ accessToken: TOKEN, fileId: 'f1', content: 5, fetchImpl: ok }), 'invalid_input');
  assert.equal(called, false);
});
