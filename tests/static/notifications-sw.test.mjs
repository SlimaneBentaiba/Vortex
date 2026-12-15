// R5: static check for the service worker push handlers and click routing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const sw = readFileSync(join(ROOT, 'public/sw.js'), 'utf8');

test('R5 service worker: a push event shows a notification safely', () => {
  assert.match(sw, /addEventListener\('push'/);
  assert.match(sw, /event\.data/);
  assert.match(sw, /showNotification\s*\(/);
  assert.match(sw, /waitUntil\s*\(/);
  assert.match(sw, /try\s*\{/, 'malformed push data must not crash the worker');
  assert.doesNotMatch(sw, /eval\s*\(/, 'no eval in the service worker');
});

test('R5 service worker: a notification click focuses the app or opens it', () => {
  assert.match(sw, /addEventListener\('notificationclick'/);
  assert.match(sw, /notification\.close\s*\(\s*\)/);
  assert.match(sw, /clients\.matchAll/);
  assert.match(sw, /openWindow/);
  assert.doesNotMatch(sw, /https?:\/\/(?!\S*origin)/, 'no hard-coded notification target origin');
});
