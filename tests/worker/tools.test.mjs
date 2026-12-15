// R6 tools API tests — registry list, automatic execution, gated execution,
// audit log, undo and user isolation.
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../../worker/src/index.js';
import { resetKeyCache } from '../../worker/src/lib/jwt.js';
import { resetRateLimits } from '../../worker/src/lib/rate-limit.js';
import { resetChatRateLimits } from '../../worker/src/lib/chat-rate-limit.js';
import { startLocalD1, d1Available } from '../d1/d1-env.mjs';

const PROJECT = 'test-project';
const OWNER = 'owner@example.com';
const ENV = {
  ALLOWED_ORIGINS: 'https://app.test',
  FIREBASE_PROJECT_ID: PROJECT,
  ALLOWED_EMAILS: 'owner@example.com',
};

const d1Skip = d1Available ? false : 'Wrangler unavailable; real local D1 not verified';
let d1;

const enc = new TextEncoder();
const b64url = (bytes) => Buffer.from(bytes).toString('base64url');
const b64urlJson = (value) => b64url(enc.encode(JSON.stringify(value)));

async function makeKey(kid) {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  return { kid, privateKey: pair.privateKey, jwk: { ...jwk, kid, alg: 'RS256', use: 'sig' } };
}

const KEY_A = await makeKey('kid-a');
const realFetch = globalThis.fetch;

before(async () => { if (d1Available) d1 = await startLocalD1(); });
after(async () => { if (d1) await d1.stop(); });

beforeEach(async () => {
  resetKeyCache();
  resetRateLimits();
  resetChatRateLimits();
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.includes('api.duckduckgo.com')) {
      return new Response(JSON.stringify({
        Heading: 'Voltaire',
        AbstractText: 'Voltaire was a French writer.',
        AbstractURL: 'https://example.test/voltaire',
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    assert.match(target, /securetoken@system\.gserviceaccount\.com/, 'unexpected outbound fetch');
    return new Response(JSON.stringify({ keys: [KEY_A.jwk] }), {
      status: 200,
      headers: { 'Cache-Control': 'public, max-age=21600' },
    });
  };
  if (d1) await d1.reset();
});

afterEach(() => { globalThis.fetch = realFetch; });

async function sign({ payload = {} } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const h = { alg: 'RS256', typ: 'JWT', kid: KEY_A.kid };
  const p = {
    iss: `https://securetoken.google.com/${PROJECT}`,
    aud: PROJECT,
    sub: 'uid-owner',
    iat: now - 10,
    auth_time: now - 10,
    exp: now + 3500,
    email: OWNER,
    email_verified: true,
    ...payload,
  };
  const input = `${b64urlJson(h)}.${b64urlJson(p)}`;
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', KEY_A.privateKey, enc.encode(input));
  return `${input}.${b64url(new Uint8Array(signature))}`;
}

const call = (token, { path = '/api/tools', method = 'GET', body } = {}) => {
  const headers = { 'CF-Connecting-IP': '203.0.113.1' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  return worker.fetch(
    new Request(`http://worker.test${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
    }),
    { ...ENV, DB: d1?.db },
    {},
  );
};

test('R6 tools API: requires auth', { skip: d1Skip }, async () => {
  assert.equal((await call(null)).status, 401);
  assert.equal((await call(null, { path: '/api/tools/execute', method: 'POST', body: {} })).status, 401);
});

test('R6 tools API: lists every typed tool with its risk level', { skip: d1Skip }, async () => {
  const token = await sign({ payload: { sub: 'uid-user-a' } });
  const res = await call(token);
  assert.equal(res.status, 200);
  const body = await res.json();
  const byName = Object.fromEntries(body.tools.map((tool) => [tool.name, tool]));
  assert.equal(byName.task_create.riskLevel, 'internal_write');
  assert.equal(byName.task_delete.approvalRequired, true);
  assert.equal(byName.web_search.riskLevel, 'safe_read');
  assert.ok(byName.publish.approvalRequired);
  assert.ok(byName.share.approvalRequired);
  assert.ok(byName.message.approvalRequired);
});

test('R6 tools API: automatic create, update undo and web search', { skip: d1Skip }, async () => {
  const token = await sign({ payload: { sub: 'uid-user-a' } });

  const created = await call(token, {
    path: '/api/tools/execute',
    method: 'POST',
    body: { tool: 'task_create', parameters: { title: 'Revise chapter 1', scheduledDate: '2026-12-14' } },
  });
  assert.equal(created.status, 200);
  const createdBody = await created.json();
  assert.equal(createdBody.status, 'executed');
  assert.equal(createdBody.action.toolType, 'task_create');
  assert.equal(createdBody.action.undoable, true);
  assert.equal(createdBody.result.task.title, 'Revise chapter 1');

  const actions = await (await call(token, { path: '/api/tools/actions' })).json();
  assert.equal(actions.actions.length, 1);

  const undone = await call(token, {
    path: `/api/tools/actions/${createdBody.action.id}/undo`,
    method: 'POST',
  });
  assert.equal(undone.status, 200);
  assert.equal((await undone.json()).action.status, 'undone');
  const tasks = await (await call(token, { path: '/api/tasks?date=2026-12-14' })).json();
  assert.deepEqual(tasks.tasks, []);

  const search = await call(token, {
    path: '/api/tools/execute',
    method: 'POST',
    body: { tool: 'web_search', parameters: { query: 'voltaire' } },
  });
  assert.equal(search.status, 200);
  const searchBody = await search.json();
  assert.equal(searchBody.result.untrusted, true);
  assert.equal(searchBody.result.results[0].url, 'https://example.test/voltaire');
});

test('R6 tools API: delete returns 202 approval_required and never deletes', { skip: d1Skip }, async () => {
  const token = await sign({ payload: { sub: 'uid-user-a' } });
  const created = await (await call(token, {
    path: '/api/tools/execute',
    method: 'POST',
    body: { tool: 'task_create', parameters: { title: 'Keep me' } },
  })).json();

  const gated = await call(token, {
    path: '/api/tools/execute',
    method: 'POST',
    body: { tool: 'task_delete', parameters: { id: created.result.task.id }, source: 'model' },
  });
  assert.equal(gated.status, 202);
  const gatedBody = await gated.json();
  assert.equal(gatedBody.status, 'approval_required');
  assert.equal(gatedBody.approval.status, 'pending');

  const tasks = await (await call(token, { path: '/api/tasks' })).json();
  assert.equal(tasks.tasks.length, 1, 'gated delete did not run');
});

test('R6 tools API: untrusted sources, bad input and bad JSON are refused', { skip: d1Skip }, async () => {
  const token = await sign({ payload: { sub: 'uid-user-a' } });
  const web = await call(token, {
    path: '/api/tools/execute',
    method: 'POST',
    body: { tool: 'task_create', parameters: { title: 'Injected' }, source: 'web' },
  });
  assert.equal(web.status, 403);
  assert.equal((await web.json()).error, 'untrusted_source');

  for (const body of [
    { tool: 'nope', parameters: {} },
    { tool: 'task_create', parameters: {} },
    { tool: 'task_create', parameters: { title: 'x', extra: true } },
    { tool: 'web_search', parameters: { query: '' } },
  ]) {
    const res = await call(token, { path: '/api/tools/execute', method: 'POST', body });
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal((await res.json()).error, 'invalid_input');
  }

  const badJson = await call(token, { path: '/api/tools/execute', method: 'POST', body: '{bad' });
  assert.equal(badJson.status, 400);
  const noContentType = await worker.fetch(
    new Request('http://worker.test/api/tools/execute', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'CF-Connecting-IP': '203.0.113.1' },
      body: '{}',
    }),
    { ...ENV, DB: d1?.db },
    {},
  );
  assert.equal(noContentType.status, 400);

  const badStatus = await call(token, { path: '/api/tools/actions?status=pending' });
  assert.equal(badStatus.status, 400);
});

test('R6 tools API: idempotency replay and user isolation', { skip: d1Skip }, async () => {
  const tokenA = await sign({ payload: { sub: 'uid-user-a' } });
  const tokenB = await sign({ payload: { sub: 'uid-user-b' } });
  const body = {
    tool: 'task_create',
    parameters: { title: 'Once' },
    idempotencyKey: 'route-key-1',
  };
  const first = await (await call(tokenA, { path: '/api/tools/execute', method: 'POST', body })).json();
  const second = await (await call(tokenA, { path: '/api/tools/execute', method: 'POST', body })).json();
  assert.equal(first.status, 'executed');
  assert.equal(second.status, 'replayed');
  assert.equal(second.action.id, first.action.id);

  const listB = await (await call(tokenB, { path: '/api/tools/actions' })).json();
  assert.deepEqual(listB.actions, []);
  const undoB = await call(tokenB, {
    path: `/api/tools/actions/${first.action.id}/undo`, method: 'POST',
  });
  assert.equal(undoB.status, 404);
});
