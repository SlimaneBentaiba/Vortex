// R5: static checks for the notifications settings UI contract.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const ui = readFileSync(join(ROOT, 'public/js/ui/notifications.js'), 'utf8');
const sw = readFileSync(join(ROOT, 'public/sw.js'), 'utf8');

test('R5 UI: the notifications module is CSP-safe and uses the shared API', () => {
  assert.match(ui, /export function createNotificationsUI/);
  for (const fn of [
    'getNotificationSettings', 'updateNotificationSettings', 'getVapidKey',
    'listPushSubscriptions', 'subscribePush', 'deletePushSubscription',
    'listNotificationLog', 'listNotificationProposals',
  ]) {
    assert.ok(ui.includes(fn), `notifications UI must call ${fn}`);
  }
  assert.match(ui, /Notification\.requestPermission/);
  assert.match(ui, /pushManager\.subscribe/);
  assert.match(ui, /userVisibleOnly:\s*true/);
  assert.match(ui, /applicationServerKey/);
  assert.doesNotMatch(ui, /innerHTML\s*=/, 'use textContent/DOM building, not innerHTML');
  assert.doesNotMatch(ui, /\son[a-z]+=/, 'no inline event handlers');
  assert.doesNotMatch(ui, /eval\s*\(/, 'no eval');
});

test('R5 UI: the notifications module has settings fields and no stored secrets', () => {
  for (const name of [
    'briefingEnabled', 'weeklyReviewEnabled', 'monthlyReviewEnabled',
    'yearlyReviewEnabled', 'dailyCap', 'quietStart', 'quietEnd',
  ]) {
    assert.ok(ui.includes(name), `missing setting ${name}`);
  }
  assert.doesNotMatch(ui, /VAPID_PRIVATE_KEY|privateKey/, 'the client never sees the VAPID private key');
});

test('R5 UI: the service worker precaches the notifications module', () => {
  const shell = [...sw.match(/const SHELL = \[([\s\S]*?)\];/)[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.ok(shell.includes('js/ui/notifications.js'));
});

test('R5 UI: main.js and the API client wire the notifications UI', () => {
  const main = readFileSync(join(ROOT, 'public/js/main.js'), 'utf8');
  const client = readFileSync(join(ROOT, 'public/js/api/client.js'), 'utf8');
  assert.match(main, /import[^;]*createNotificationsUI[^;]*from '\.\/ui\/notifications\.js'/s);
  assert.match(main, /createNotificationsUI\(/);
  assert.match(main, /notificationsUI/);
  for (const fn of [
    'getNotificationSettings', 'updateNotificationSettings', 'getVapidKey',
    'listPushSubscriptions', 'subscribePush', 'deletePushSubscription',
    'listNotificationLog', 'listNotificationProposals',
  ]) {
    assert.ok(main.includes(fn), `main must wire ${fn}`);
    assert.ok(client.includes(`export async function ${fn}`), `client must export ${fn}`);
  }
  assert.ok(client.includes('/api/notifications/settings'));
  assert.ok(client.includes('/api/notifications/subscriptions'));
  assert.ok(client.includes('/api/notifications/vapid-key'));
  assert.ok(client.includes('/api/notifications/log'));
  assert.ok(client.includes('/api/notifications/proposals'));
});
