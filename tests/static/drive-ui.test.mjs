// R7: static checks for the Google Drive client and UI contract.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const client = readFileSync(join(ROOT, 'public/js/api/client.js'), 'utf8');

test('R7 client: the Drive API functions are exported with the right paths', () => {
  for (const fn of ['getDriveStatus', 'getDriveConnectUrl', 'disconnectDrive', 'createDriveFile', 'findDriveFiles']) {
    assert.ok(client.includes(`export async function ${fn}`), `client must export ${fn}`);
  }
  for (const path of [
    '/api/drive/status', '/api/drive/connect', '/api/drive/disconnect', '/api/drive/files',
  ]) {
    assert.ok(client.includes(path), `client must call ${path}`);
  }
  assert.doesNotMatch(client, /refresh_token|refreshToken|client_secret|DRIVE_TOKEN_KEY/,
    'the client never handles Drive secrets or tokens');
});
