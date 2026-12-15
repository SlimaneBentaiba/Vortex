// R7: Drive file helpers unit tests (create and find). Only fetch is mocked.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DriveFilesError,
  createDriveFile,
  findDriveFiles,
  DRIVE_API,
} from '../../worker/src/drive/files.js';

const TOKEN = 'access-token-secret-value';

const expectCode = async (promise, code, pattern = /./) => {
  await assert.rejects(promise, (err) => {
    assert.ok(err instanceof DriveFilesError, `expected DriveFilesError, got ${err}`);
    assert.equal(err.code, code);
    assert.match(err.message, pattern);
    assert.ok(!err.message.includes(TOKEN), 'error must not leak the access token');
    return true;
  });
};

test('R7 files: create sends a multipart upload and returns the created file', async () => {
  let captured;
  const fetchImpl = async (url, init) => {
    captured = { url, init };
    return new Response(JSON.stringify({
      id: 'file-1', name: 'VORTEX note.txt', mimeType: 'text/plain',
      modifiedTime: '2026-12-15T10:00:00.000Z', webViewLink: 'https://drive.google.com/file/d/file-1/view',
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const created = await createDriveFile({
    accessToken: TOKEN, name: 'VORTEX note.txt', content: 'Hello \u0645\u0631\u062d\u0628\u0627', fetchImpl,
  });
  assert.equal(created.file.id, 'file-1');
  assert.equal(created.file.name, 'VORTEX note.txt');
  assert.equal(created.file.mimeType, 'text/plain');
  assert.equal(created.file.modifiedTime, '2026-12-15T10:00:00.000Z');
  assert.equal(created.file.webViewLink, 'https://drive.google.com/file/d/file-1/view');

  assert.ok(captured.url.startsWith(`${DRIVE_API.uploadBase}/files?`));
  const url = new URL(captured.url);
  assert.equal(url.searchParams.get('uploadType'), 'multipart');
  assert.equal(captured.init.method, 'POST');
  assert.equal(captured.init.headers.Authorization, `Bearer ${TOKEN}`);
  const contentType = captured.init.headers['Content-Type'];
  assert.match(contentType, /^multipart\/related; boundary=/);
  const boundary = contentType.split('boundary=')[1];
  const body = captured.init.body;
  assert.ok(body.includes(`--${boundary}`));
  assert.ok(body.includes('"name":"VORTEX note.txt"'));
  assert.ok(body.includes('"mimeType":"text/plain"'));
  assert.ok(body.includes('Hello \u0645\u0631\u062d\u0628\u0627'));
  assert.ok(body.endsWith(`--${boundary}--`));
});

test('R7 files: create validates input before any network call', async () => {
  let called = false;
  const fetchImpl = async () => { called = true; return new Response('{}', { status: 200 }); };
  for (const input of [
    { name: '', content: 'x' },
    { name: '   ', content: 'x' },
    { name: 'bad\u0000name', content: 'x' },
    { name: 'x'.repeat(201), content: 'x' },
    { name: 'ok', content: 42 },
    { name: 'ok', content: 'x'.repeat(102401) },
    { name: 'ok', content: 'x', mimeType: 'not a mime' },
    { name: 'ok', content: 'x', accessToken: '' },
  ]) {
    await expectCode(createDriveFile({ accessToken: TOKEN, ...input, fetchImpl }), 'invalid_input');
  }
  assert.equal(called, false);
});

test('R7 files: create maps auth and provider failures safely', async () => {
  const base = { accessToken: TOKEN, name: 'a.txt', content: 'x' };
  await expectCode(createDriveFile({ ...base, fetchImpl: async () => new Response('upstream', { status: 401 }) }), 'drive_auth_failed');
  await expectCode(createDriveFile({ ...base, fetchImpl: async () => new Response('upstream', { status: 403 }) }), 'drive_auth_failed');
  await expectCode(createDriveFile({ ...base, fetchImpl: async () => new Response('upstream', { status: 500 }) }), 'drive_unavailable');
  await expectCode(createDriveFile({ ...base, fetchImpl: async () => { throw new Error('offline'); } }), 'drive_unavailable');
  await expectCode(createDriveFile({ ...base, fetchImpl: async () => new Response('no json', { status: 200 }) }), 'drive_unavailable');
  await expectCode(createDriveFile({ ...base, fetchImpl: async () => new Response('{}', { status: 200 }) }), 'drive_unavailable');
});

test('R7 files: find builds a bounded drive.file query with an escaped name', async () => {
  let captured;
  const fetchImpl = async (url, init) => {
    captured = { url, init };
    return new Response(JSON.stringify({
      files: [
        { id: 'f1', name: 'O\'Brien plan.txt', mimeType: 'text/plain', modifiedTime: '2026-12-15T10:00:00.000Z' },
        { id: '', name: 'broken' },
        { id: 'f2', name: 'Other', mimeType: 'text/plain', modifiedTime: '2026-12-14T10:00:00.000Z', webViewLink: 'javascript:alert(1)' },
        { id: 'f3', name: 'Third' },
      ],
    }), { status: 200 });
  };
  const result = await findDriveFiles({ accessToken: TOKEN, query: "O'Brien", limit: 2, fetchImpl });
  assert.equal(result.files.length, 2, 'limit is enforced');
  assert.equal(result.files[0].id, 'f1');
  assert.equal(result.files[0].name, 'O\'Brien plan.txt');
  assert.equal(result.files[1].webViewLink, null, 'unsafe links are dropped');

  const url = new URL(captured.url);
  assert.equal(url.origin + url.pathname, `${DRIVE_API.base}/files`);
  assert.equal(url.searchParams.get('q'), "trashed = false and name contains 'O\\'Brien'");
  assert.equal(url.searchParams.get('pageSize'), '2');
  assert.equal(url.searchParams.get('spaces'), 'drive');
  assert.match(url.searchParams.get('fields'), /files\(id,name,mimeType,modifiedTime/);
  assert.equal(captured.init.headers.Authorization, `Bearer ${TOKEN}`);
});

test('R7 files: find without a query lists the app-visible files only', async () => {
  let captured;
  const result = await findDriveFiles({
    accessToken: TOKEN,
    fetchImpl: async (url) => {
      captured = url;
      return new Response(JSON.stringify({ files: [] }), { status: 200 });
    },
  });
  assert.deepEqual(result.files, []);
  const url = new URL(captured);
  assert.equal(url.searchParams.get('q'), 'trashed = false');
  assert.equal(url.searchParams.get('pageSize'), '20');
});

test('R7 files: find validates input and maps failures safely', async () => {
  let called = false;
  const ok = async () => { called = true; return new Response('{"files":[]}', { status: 200 }); };
  await expectCode(findDriveFiles({ accessToken: TOKEN, query: 'x'.repeat(201), fetchImpl: ok }), 'invalid_input');
  await expectCode(findDriveFiles({ accessToken: TOKEN, query: 'bad\nquery', fetchImpl: ok }), 'invalid_input');
  await expectCode(findDriveFiles({ accessToken: TOKEN, limit: 0, fetchImpl: ok }), 'invalid_input');
  await expectCode(findDriveFiles({ accessToken: TOKEN, limit: 51, fetchImpl: ok }), 'invalid_input');
  await expectCode(findDriveFiles({ accessToken: '', fetchImpl: ok }), 'invalid_input');
  assert.equal(called, false);

  const base = { accessToken: TOKEN };
  await expectCode(findDriveFiles({ ...base, fetchImpl: async () => new Response('{}', { status: 401 }) }), 'drive_auth_failed');
  await expectCode(findDriveFiles({ ...base, fetchImpl: async () => new Response('{}', { status: 503 }) }), 'drive_unavailable');
  await expectCode(findDriveFiles({ ...base, fetchImpl: async () => { throw new Error('offline'); } }), 'drive_unavailable');
  await expectCode(findDriveFiles({ ...base, fetchImpl: async () => new Response('bad', { status: 200 }) }), 'drive_unavailable');
  const malformed = await findDriveFiles({
    ...base, fetchImpl: async () => new Response(JSON.stringify({ files: 'nope' }), { status: 200 }),
  });
  assert.deepEqual(malformed.files, []);
});
