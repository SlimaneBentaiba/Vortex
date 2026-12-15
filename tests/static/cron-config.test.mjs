// R5: static check that the 15-minute notification cron is configured.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const wrangler = readFileSync(join(ROOT, 'wrangler.toml'), 'utf8');
const index = readFileSync(join(ROOT, 'worker/src/index.js'), 'utf8');

test('R5 cron: wrangler.toml runs the dispatcher every 15 minutes', () => {
  assert.match(wrangler, /\[triggers\]/);
  assert.match(wrangler, /crons\s*=\s*\[\s*"\*\/15 \* \* \* \*"\s*\]/);
  assert.doesNotMatch(wrangler, /^\s*\[triggers\][\s\S]*?crons\s*=\s*\[[^\]]*][\s\S]*?\[triggers\]/m);
});

test('R5 cron: the Worker exports a scheduled handler that calls the dispatcher', () => {
  assert.match(index, /import\s*\{[^}]*dispatchNotifications[^}]*\}\s*from\s*'\.\/notifications\/dispatcher\.js'/s);
  assert.match(index, /async scheduled\s*\(\s*event\s*,\s*env\s*,\s*ctx\s*\)/);
  assert.match(index, /dispatchNotifications\s*\(\s*env/);
});
