// Auth/CSP/config integrity tests. No network, no Wrangler.
// Verifies Firebase project configuration, CSP restrictions, and service worker shell.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');

test('wrangler.toml configures vortex-b335c as the Firebase project ID', () => {
  const toml = read('wrangler.toml');
  assert.match(toml, /FIREBASE_PROJECT_ID\s*=\s*"vortex-b335c"/);
});

test('wrangler.toml does not contain ALLOWED_EMAILS (secret must be set separately)', () => {
  const toml = read('wrangler.toml');
  assert.doesNotMatch(toml, /^\s*ALLOWED_EMAILS\s*=/m, 'ALLOWED_EMAILS must not be in committed config');
});

test('no real email addresses in committed example config files', () => {
  for (const file of ['.env.example', '.dev.vars.example']) {
    const text = read(file);
    assert.doesNotMatch(text, /@gmail\.com|@outlook\.com|@hotmail\.com|@yahoo\./i, `${file} must only hold placeholders`);
  }
});

test('index.html CSP allows Firebase SDK script origin', () => {
  const html = read('public/index.html');
  const csp = html.match(/<meta http-equiv="Content-Security-Policy"[^>]*content="([^"]+)"/);
  assert.ok(csp, 'CSP meta tag must exist');
  const content = csp[1];
  assert.match(content, /script-src[^;]*https:\/\/www\.gstatic\.com/, 'CSP script-src must allow www.gstatic.com for Firebase SDK');
  assert.match(content, /connect-src[^;]*https:\/\/identitytoolkit\.googleapis\.com/, 'CSP connect-src must allow identitytoolkit.googleapis.com');
  assert.match(content, /connect-src[^;]*https:\/\/securetoken\.googleapis\.com/, 'CSP connect-src must allow securetoken.googleapis.com');
  assert.match(content, /connect-src[^;]*https:\/\/vortex-b335c\.firebaseapp\.com/, 'CSP connect-src must allow vortex-b335c.firebaseapp.com');
  assert.doesNotMatch(content, /'unsafe-inline'/, 'CSP must not allow unsafe-inline');
  assert.doesNotMatch(content, /'unsafe-eval'/, 'CSP must not allow unsafe-eval');
  assert.doesNotMatch(content, /script-src[^;]*\*\s/, 'CSP script-src must not use wildcard');
});

test('index.html CSP allows Google Sign-In apis.google.com script origin', () => {
  const html = read('public/index.html');
  const csp = html.match(/<meta http-equiv="Content-Security-Policy"[^>]*content="([^"]+)"/);
  assert.ok(csp, 'CSP meta tag must exist');
  const content = csp[1];
  // Google Sign-In loads https://apis.google.com/js/api.js
  assert.match(content, /script-src[^;]*https:\/\/apis\.google\.com/, 'CSP script-src must allow apis.google.com for Google Sign-In');
  // Existing Firebase SDK origin must remain
  assert.match(content, /script-src[^;]*https:\/\/www\.gstatic\.com/, 'CSP script-src must still allow www.gstatic.com');
  // No wildcard script source
  assert.doesNotMatch(content, /script-src[^;]*\*\s/, 'CSP script-src must not use wildcard');
  // No unsafe-inline or unsafe-eval introduced
  assert.doesNotMatch(content, /'unsafe-inline'/, 'CSP must not allow unsafe-inline');
  assert.doesNotMatch(content, /'unsafe-eval'/, 'CSP must not allow unsafe-eval');
  // Existing security directives remain intact
  assert.match(content, /object-src 'none'/, 'CSP must preserve object-src none');
  assert.match(content, /base-uri 'none'/, 'CSP must preserve base-uri none');
  assert.match(content, /form-action 'none'/, 'CSP must preserve form-action none');
});

test('_headers preserves frame-ancestors restriction', () => {
  const headers = read('public/_headers');
  assert.match(headers, /frame-ancestors 'none'/, '_headers must preserve frame-ancestors none');
});

test('service worker shell includes auth.js and bumped cache version', () => {
  const sw = read('public/sw.js');
  assert.match(sw, /CACHE_VERSION = 'v([3-9]|\d{2,})'/, 'CACHE_VERSION must be v3 or higher');
  assert.match(sw, /'js\/auth\/auth\.js'/, 'Service worker shell must include js/auth/auth.js');
  // The SHELL array must not contain /api/ entries (the fetch handler skips /api/, that's expected).
  const shellMatch = sw.match(/const SHELL = \[([\s\S]*?)\];/);
  assert.ok(shellMatch, 'SHELL array must exist');
  const shellEntries = [...shellMatch[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.ok(!shellEntries.some((e) => e.startsWith('/api/')), 'Service worker SHELL must not precache /api/ routes');
});

test('auth.js module exists and exports expected functions', () => {
  assert.ok(existsSync(join(ROOT, 'public/js/auth/auth.js')), 'public/js/auth/auth.js must exist');
  const auth = read('public/js/auth/auth.js');
  assert.match(auth, /export.*signInWithGoogle/, 'auth.js must export signInWithGoogle');
  assert.match(auth, /export.*signOutUser/, 'auth.js must export signOutUser');
  assert.match(auth, /export.*getCurrentIdToken/, 'auth.js must export getCurrentIdToken');
  assert.match(auth, /export.*subscribeAuthState/, 'auth.js must export subscribeAuthState');
  assert.match(auth, /export.*currentAuthState/, 'auth.js must export currentAuthState');
  assert.match(auth, /vortex-b335c/, 'auth.js must reference vortex-b335c project');
  assert.doesNotMatch(auth, /slimaneprs1@gmail\.com/, 'auth.js must not hardcode an email address');
  assert.doesNotMatch(auth, /AUTHORIZED_EMAIL/, 'auth.js must not hardcode an authorized email');
  assert.match(read('public/js/main.js'), /accessAuthorized/, 'main.js must derive authorization from /api/me');
});

test('README states Target is a separate Firebase project and matches the registry', () => {
  const readme = read('README.md');
  assert.match(readme, /Target[^.\n]*separate Firebase project/i, 'README must state Target is a separate Firebase project');
  assert.doesNotMatch(readme, /Same Firebase project as LT/i, 'README must not claim a shared Firebase project');
  assert.doesNotMatch(readme, /no registered model currently has that confirmed/i, 'README must not claim no free-eligible models');
  assert.doesNotMatch(readme, /No registered model has\s+`freeTierEligible === true`/i, 'README must match the registry free-tier flags');
});

test('api/client.js exports authenticated request helpers', () => {
  const client = read('public/js/api/client.js');
  assert.match(client, /export.*getAuthHeader/, 'client.js must export getAuthHeader');
  assert.match(client, /export.*apiRequest/, 'client.js must export apiRequest');
  assert.match(client, /export.*getMe/, 'client.js must export getMe');
  assert.match(client, /Authorization.*Bearer/, 'client.js must attach Bearer token');
});
