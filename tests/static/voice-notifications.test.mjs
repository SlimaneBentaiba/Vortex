// R9: tap-to-listen notification routing.
// Briefing and review pushes point at the in-app listen affordance; reminders,
// proposals and inbox stay on the normal app entry. Nothing auto-plays.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { pushUrlForKind } from '../../worker/src/notifications/dispatcher.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const dispatcher = readFileSync(join(ROOT, 'worker/src/notifications/dispatcher.js'), 'utf8');
const sw = readFileSync(join(ROOT, 'public/sw.js'), 'utf8');

test('R9 notifications: briefing and review pushes open the listen prompt', () => {
  assert.equal(pushUrlForKind('briefing'), './#listen=briefing');
  assert.equal(pushUrlForKind('weekly_review'), './#listen=weekly_review');
  assert.equal(pushUrlForKind('monthly_review'), './#listen=monthly_review');
  assert.equal(pushUrlForKind('yearly_review'), './#listen=yearly_review');
  for (const kind of ['reminder', 'proposal', 'inbox', '', null, undefined, 'briefing?x=1']) {
    assert.equal(pushUrlForKind(kind), './', String(kind));
  }
  assert.match(dispatcher, /url:\s*pushUrlForKind\(message\.kind\)/);
});

test('R9 service worker: clicking a voice-capable notification asks the app to show listen', () => {
  assert.match(sw, /const LISTEN_KINDS = new Set\(\[[^\]]*'briefing'[^\]]*'weekly_review'[^\]]*'monthly_review'[^\]]*'yearly_review'[^\]]*\]\)/s);
  assert.match(sw, /\.postMessage\(\s*\{[^}]*type:\s*'voice-briefing'[^}]*kind/s);
  assert.match(sw, /event\.notification\.data/);
  assert.match(sw, /openWindow\s*\(\s*target\s*\)/);
  assert.match(sw, /url:\s*data\.data && typeof data\.data\.url === 'string' \? data\.data\.url : '\.\/'/);
});

test('R9 service worker: notifications never play audio automatically', () => {
  assert.doesNotMatch(sw, /speechSynthesis|new Audio\s*\(|\.play\s*\(|autoplay/i);
  assert.match(sw, /type:\s*'voice-briefing'/);
});
