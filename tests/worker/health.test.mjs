// Worker tests: call the Worker's fetch() handler directly (no network, no Wrangler).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import worker from '../../worker/src/index.js';

const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
const ENV = { ALLOWED_ORIGINS: 'http://localhost:8788, https://vortex.example.pages.dev' };
const call = (path, init, env = ENV) =>
  worker.fetch(new Request(`http://worker.test${path}`, init), env, {});

test('GET /api/health returns ok JSON', async () => {
  const res = await call('/api/health');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /application\/json/);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const body = await res.json();
  assert.equal(body.status, 'ok');
  assert.equal(body.service, 'vortex-worker');
  assert.equal(body.version, pkg.version, 'WORKER_VERSION must match package.json');
  assert.ok(!Number.isNaN(Date.parse(body.time)));
});

test('health response exposes only the expected fields (no config leakage)', async () => {
  const body = await (await call('/api/health')).json();
  assert.deepEqual(Object.keys(body).sort(), ['service', 'status', 'time', 'version']);
});

test('CORS: allowed origins are echoed back', async () => {
  for (const origin of ['http://localhost:8788', 'https://vortex.example.pages.dev']) {
    const res = await call('/api/health', { headers: { Origin: origin } });
    assert.equal(res.headers.get('access-control-allow-origin'), origin);
    assert.match(res.headers.get('vary'), /Origin/);
  }
});

test('CORS: unknown origins get no CORS headers and there is no wildcard', async () => {
  const res = await call('/api/health', { headers: { Origin: 'https://evil.example' } });
  assert.equal(res.headers.get('access-control-allow-origin'), null);
});

test('CORS: nothing is allowed when ALLOWED_ORIGINS is unset', async () => {
  const res = await call('/api/health', { headers: { Origin: 'http://localhost:8788' } }, {});
  assert.equal(res.headers.get('access-control-allow-origin'), null);
});

test('CORS preflight returns 204 with allow headers for allowed origins', async () => {
  const res = await call('/api/health', {
    method: 'OPTIONS',
    headers: { Origin: 'http://localhost:8788', 'Access-Control-Request-Method': 'GET' },
  });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), 'http://localhost:8788');
  assert.match(res.headers.get('access-control-allow-methods'), /GET/);
});

test('unknown routes return a JSON 404', async () => {
  const res = await call('/api/nope');
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error, 'not_found');
});

test('wrong method returns 405 with an Allow header', async () => {
  const res = await call('/api/health', { method: 'POST' });
  assert.equal(res.status, 405);
  assert.equal(res.headers.get('allow'), 'GET');
});

test('R11 unhandled errors log only sanitized name and code', async () => {
  const marker = 'sk-TEST-ONLY-SECRET marker';
  const originalError = console.error;
  const calls = [];
  console.error = (...args) => calls.push(args);
  try {
    const fakeRequest = {
      url: `http://[invalid ${marker}`,
      method: 'GET',
      headers: new Headers({ Origin: 'https://evil.example' }),
    };
    const res = await worker.fetch(fakeRequest, ENV, {});
    assert.equal(res.status, 500);
    const body = await res.json();
    assert.deepEqual(body, { error: 'internal_error', message: 'Something went wrong.' });
  } finally {
    console.error = originalError;
  }
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'Unhandled Worker error:');
  const meta = calls[0][1];
  assert.equal(meta instanceof Error, false, 'full error object must not be logged');
  assert.deepEqual(Object.keys(meta).sort(), ['code', 'name']);
  assert.equal(JSON.stringify(calls[0]).includes(marker), false);
});
