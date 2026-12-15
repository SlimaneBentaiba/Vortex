// Static checks on the frontend files and repo hygiene. No browser needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname, resolve, extname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PUBLIC = join(ROOT, 'public');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    if (['node_modules', '.git', '.wrangler'].includes(name)) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* walk(path);
    else yield path;
  }
}

/** Tracked files only: ignored local secret files (.dev.vars, .env, ...) are never read. */
function trackedFiles() {
  const out = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' });
  return out.split('\0').filter(Boolean).map((file) => join(ROOT, file));
}

/** Width/height from a PNG's IHDR header. */
function pngSize(path) {
  const b = readFileSync(path);
  assert.equal(b.toString('ascii', 1, 4), 'PNG', `${path} is not a PNG`);
  return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
}

test('manifest is valid and its icons exist with the declared sizes', () => {
  const m = JSON.parse(read('public/manifest.webmanifest'));
  for (const key of ['name', 'short_name', 'start_url', 'display', 'icons']) assert.ok(m[key], key);
  assert.equal(m.display, 'standalone');
  for (const icon of m.icons) {
    const file = join(PUBLIC, icon.src);
    assert.ok(existsSync(file), `missing icon ${icon.src}`);
    if (icon.type === 'image/png') {
      const [w, h] = icon.sizes.split('x').map(Number);
      assert.deepEqual(pngSize(file), { w, h }, `${icon.src} size mismatch`);
    }
  }
  assert.ok(m.icons.some((i) => i.sizes === '192x192'));
  assert.ok(m.icons.some((i) => i.sizes === '512x512'));
});

test('index.html: basics, local references exist, CSP-safe (no inline code)', () => {
  const html = read('public/index.html');
  assert.match(html, /<html lang="en">/);
  assert.match(html, /name="viewport"/);
  assert.match(html, /rel="manifest"/);
  assert.match(html, /Content-Security-Policy/);
  // GitHub Pages serves project sites under /<repo>/, so local refs must be relative (no leading "/").
  assert.doesNotMatch(html, /(?:href|src)="\/(?!\/)/, 'root-absolute path breaks under a sub-path deployment');
  for (const [, ref] of html.matchAll(/(?:href|src)="((?![a-z]+:|#|\/\/)[^"#]+)"/g)) {
    assert.ok(existsSync(join(PUBLIC, ref)), `index.html references missing file ${ref}`);
  }
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, 'inline <script> would be blocked by CSP');
  assert.doesNotMatch(html, /\sstyle="/i, 'inline style attribute would be blocked by CSP');
  assert.doesNotMatch(html, /\son[a-z]+="/i, 'inline event handler would be blocked by CSP');
  assert.doesNotMatch(html, /<style[\s>]/i, 'inline <style> would be blocked by CSP');
});

test('all relative JS imports resolve to real files', () => {
  for (const file of walk(PUBLIC)) {
    if (extname(file) !== '.js') continue;
    for (const [, spec] of readFileSync(file, 'utf8').matchAll(/from\s+['"](\.{1,2}\/[^'"]+)['"]/g)) {
      assert.ok(existsSync(resolve(dirname(file), spec)), `${file} imports missing ${spec}`);
    }
  }
});

test('service worker precache list is complete and has no dead entries', () => {
  const sw = read('public/sw.js');
  const shell = [...sw.match(/const SHELL = \[([\s\S]*?)\];/)[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  for (const entry of shell) {
    const file = entry === './' ? 'index.html' : entry;
    assert.ok(existsSync(join(PUBLIC, file)), `sw.js lists missing file ${entry}`);
  }
  // Every shipped asset must be precached (or offline use would break).
  const expected = [...walk(PUBLIC)]
    .map((f) => f.slice(PUBLIC.length + 1).replace(/\\/g, '/'))
    .filter((f) => /\.(css|js|png|svg|webmanifest|html)$/.test(f) && f !== 'sw.js');
  for (const f of expected) assert.ok(shell.includes(f), `${f} is not in the sw.js SHELL list`);
});

test('milestone 1 scope: no Firebase, AI provider or LT code is wired in', () => {
  const aiProviderPatterns = [/generativelanguage\.googleapis/i, /api\.groq\.com/i,
    /integrate\.api\.nvidia\.com/i, /openrouter\.ai\/api/i];
  const firebasePatterns = [/firebasejs/i, /firebaseapp\.com/i, /firestore\.googleapis/i];
  const ltPattern = /life[-_ ]?tracker/i;
  for (const dir of ['public', 'worker']) {
    for (const file of walk(join(ROOT, dir))) {
      if (!/\.(js|html|css|webmanifest)$/.test(file)) continue;
      const text = readFileSync(file, 'utf8');
      // AI provider adapters live in worker/src/ai/ (P1.1). R9 voice provider
      // adapters live in worker/src/voice/. They must never appear in public/.
      const normalizedFile = file.replace(/\\/g, '/');
      const aiAllowed = file.includes('src/ai') || file.includes('src\\ai')
        || normalizedFile.includes('/worker/src/voice/');
      for (const re of aiProviderPatterns) {
        if (aiAllowed) continue;
        assert.doesNotMatch(text, re, `${file} matches ${re}`);
      }
      for (const re of firebasePatterns) {
        // Firebase milestone: vortex-b335c.firebaseapp.com is the configured auth domain.
        if (re.source.startsWith('firebaseapp') && text.includes('vortex-b335c.firebaseapp.com')) continue;
        // Firebase milestone: firebasejs SDK imports are expected in public/js/auth/auth.js.
        if (re.source.startsWith('firebasejs') && file.includes('auth.js')) continue;
        // R8a milestone: the read-only Target connector calls the Firestore REST API.
        if (re.source.startsWith('firestore') && file.replace(/\\/g, '/').endsWith('worker/src/target/firestore.js')) continue;
        // R8b milestone: the confirmation-gated Target todo writer calls the Firestore REST API.
        if (re.source.startsWith('firestore') && file.replace(/\\/g, '/').endsWith('worker/src/target/writes.js')) continue;
        assert.doesNotMatch(text, re, `${file} matches ${re}`);
      }
      // The "Life Tracker (read-only)" sidebar label is a text-only placeholder.
      if (ltPattern.source.startsWith('life') && file.endsWith('index.html')) continue;
      assert.doesNotMatch(text, ltPattern, `${file} matches ${ltPattern}`);
    }
  }
});

test('no secrets are present in tracked files and git ignores local secret files', () => {
  const patterns = [/AIza[0-9A-Za-z_-]{35}/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
    /gsk_[A-Za-z0-9]{20,}/, /\bsk-[A-Za-z0-9]{20,}/, /ya29\.[0-9A-Za-z_-]{20,}/];
  for (const file of trackedFiles()) {
    if (/\.(png|ico)$/.test(file)) continue;
    const text = readFileSync(file, 'utf8');
    for (const re of patterns) {
      // Firebase API key is public client configuration, not a secret.
      if (re.source.startsWith('AIza') && file.includes('auth.js')) continue;
      // Report only the path: assertion output must never echo file contents.
      assert.ok(!re.test(text), `possible secret pattern in ${relative(ROOT, file)}`);
    }
  }
  const ignore = read('.gitignore');
  for (const entry of ['.env', '.dev.vars', 'node_modules/', '.wrangler/']) {
    assert.ok(ignore.split('\n').includes(entry), `.gitignore must contain ${entry}`);
  }
  assert.ok(!existsSync(join(ROOT, '.env')));
});

test('manifest and service worker use sub-path-safe (relative) URLs', () => {
  const m = JSON.parse(read('public/manifest.webmanifest'));
  for (const v of [m.id, m.start_url, m.scope, ...m.icons.map((i) => i.src)]) {
    assert.ok(!v.startsWith('/'), `manifest value ${v} is root-absolute`);
  }
  assert.match(read('public/js/main.js'), /register\('\.\/sw\.js'\)/);
});
