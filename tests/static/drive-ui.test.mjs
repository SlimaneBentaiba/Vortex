// R7: static checks for the Google Drive client and UI contract.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const client = readFileSync(join(ROOT, 'public/js/api/client.js'), 'utf8');
const ui = readFileSync(join(ROOT, 'public/js/ui/drive.js'), 'utf8');
const sw = readFileSync(join(ROOT, 'public/sw.js'), 'utf8');
const chat = readFileSync(join(ROOT, 'public/js/ui/chat.js'), 'utf8');

const CLIENT_FUNCTIONS = [
  'getDriveStatus', 'getDriveConnectUrl', 'disconnectDrive', 'createDriveFile', 'findDriveFiles',
  'readDriveFileContent', 'updateDriveFileContent', 'renameDriveFile', 'trashDriveFile',
];

test('R7 client: the Drive API functions are exported with the right paths', () => {
  for (const fn of CLIENT_FUNCTIONS) {
    assert.ok(client.includes(`export async function ${fn}`), `client must export ${fn}`);
  }
  for (const path of [
    '/api/drive/status', '/api/drive/connect', '/api/drive/disconnect', '/api/drive/files',
  ]) {
    assert.ok(client.includes(path), `client must call ${path}`);
  }
  assert.match(client, /'X-Confirm': 'true'/);
  assert.doesNotMatch(client, /refresh_token|refreshToken|client_secret|DRIVE_TOKEN_KEY/,
    'the client never handles Drive secrets or tokens');
});

test('R7 UI: the Drive modal is compact, CSP-safe and uses the shared API', () => {
  assert.match(ui, /export function createDriveUI/);
  for (const fn of ['getDriveStatus', 'getDriveConnectUrl', 'disconnectDrive', 'findDriveFiles']) {
    assert.ok(ui.includes(fn), `drive UI must call ${fn}`);
  }
  assert.match(ui, /Connect Google Drive/);
  assert.match(ui, /Reconnect Google Drive/);
  assert.match(ui, /Reconnect Drive to grant updated access/);
  assert.match(ui, /Disconnect Google Drive/);
  assert.match(ui, /Quick summary/);
  assert.match(ui, /https:\/\/accounts\.google\.com\//, 'only the Google consent origin may be opened');
  assert.doesNotMatch(ui, /innerHTML\s*=/, 'use textContent/DOM building, not innerHTML');
  assert.doesNotMatch(ui, /\son[a-z]+=/, 'no inline event handlers');
  assert.doesNotMatch(ui, /eval\s*\(/, 'no eval');
  assert.doesNotMatch(ui, /client_secret|(?<!missing_)refresh_token|DRIVE_TOKEN_KEY/, 'the UI never handles Drive secrets or tokens');
  assert.doesNotMatch(ui, /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/, 'no hard-coded email');
});

test('R7 UI: chat render confirms Drive writes and cancels safely', () => {
  assert.match(chat, /addDriveProposal/);
  assert.match(chat, /Move this Drive file to Trash\?/);
  assert.match(chat, /Confirm/);
  assert.match(chat, /Cancel/);
  assert.doesNotMatch(chat, /innerHTML\s*=/, 'use textContent/DOM building, not innerHTML');
});

test('R7 UI: the service worker precaches the Drive module and bumped the cache version', () => {
  const shell = [...sw.match(/const SHELL = \[([\s\S]*?)\];/)[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.ok(shell.includes('js/ui/drive.js'));
  assert.match(sw, /const CACHE_VERSION = 'v18'/);
});

test('R7 UI: main.js wires the Drive UI and the Drive API client', () => {
  const main = readFileSync(join(ROOT, 'public/js/main.js'), 'utf8');
  assert.match(main, /import[^;]*createDriveUI[^;]*from '\.\/ui\/drive\.js'/s);
  assert.match(main, /createDriveUI\(/);
  assert.match(main, /driveUI/);
  for (const fn of ['getDriveStatus', 'getDriveConnectUrl', 'disconnectDrive', 'findDriveFiles']) {
    assert.ok(main.includes(fn), `main must wire ${fn}`);
    assert.ok(client.includes(`export async function ${fn}`), `client must export ${fn}`);
    assert.match(main, new RegExp(`${fn}\\s*,`), `${fn} must be passed to the Drive UI`);
  }
  for (const fn of ['createDriveFile', 'updateDriveFileContent', 'renameDriveFile', 'trashDriveFile']) {
    assert.ok(client.includes(`export async function ${fn}`), `client must export ${fn}`);
    assert.match(main, new RegExp(`${fn}\\(`), `main must wire chat Drive action ${fn}`);
  }
  assert.match(main, /addDriveProposal/);
  assert.ok(main.includes('onStatus'));
});
