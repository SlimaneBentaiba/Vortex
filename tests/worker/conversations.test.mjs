// Conversations API route tests — GET/POST /api/conversations and user-scoped chat history.
// Uses a real local D1 database (workerd via Wrangler) with all migrations applied.

import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../../worker/src/index.js';
import { resetKeyCache } from '../../worker/src/lib/jwt.js';
import { resetRateLimits } from '../../worker/src/lib/rate-limit.js';
import { createTaskRepository } from '../../worker/src/ai/task-repository.js';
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

before(async () => {
  if (d1Available) d1 = await startLocalD1();
});

after(async () => {
  if (d1) await d1.stop();
});

beforeEach(async () => {
  resetKeyCache();
  resetRateLimits();
  globalThis.fetch = async (url) => {
    assert.match(String(url), /securetoken@system\.gserviceaccount\.com/, 'unexpected outbound fetch');
    return new Response(JSON.stringify({ keys: [KEY_A.jwk] }), {
      status: 200,
      headers: { 'Cache-Control': 'public, max-age=21600' },
    });
  };
  if (d1) {
    await d1.db.prepare('DELETE FROM messages').run();
    await d1.db.prepare('DELETE FROM conversations').run();
  }
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

async function sign({ key = KEY_A, payload = {} } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const h = { alg: 'RS256', typ: 'JWT', kid: key.kid };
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
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key.privateKey, enc.encode(input));
  return `${input}.${b64url(new Uint8Array(signature))}`;
}

const call = (token, { path = '/api/conversations', method = 'GET', body, headers = {}, ip = '203.0.113.1' } = {}) => {
  const reqHeaders = { 'CF-Connecting-IP': ip, ...headers };
  if (token) reqHeaders.Authorization = `Bearer ${token}`;
  if (body !== undefined && !reqHeaders['Content-Type']) reqHeaders['Content-Type'] = 'application/json';
  return worker.fetch(
    new Request(`http://worker.test${path}`, {
      method,
      headers: reqHeaders,
      body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
    }),
    { ...ENV, DB: d1?.db },
    {},
  );
};

async function assertRejected(res, status, error) {
  assert.equal(res.status, status);
  const body = await res.json();
  assert.equal(body.error, error);
  assert.deepEqual(Object.keys(body).sort(), ['error', 'message']);
}

test('GET /api/conversations without auth -> 401', { skip: d1Skip }, async () => {
  const res = await call(null);
  await assertRejected(res, 401, 'unauthorized');
});

test('POST /api/conversations creates a conversation owned by the verified user', { skip: d1Skip }, async () => {
  const tokenA = await sign({ payload: { sub: 'uid-user-a' } });
  const tokenB = await sign({ payload: { sub: 'uid-user-b' } });

  const created = await call(tokenA, { method: 'POST', body: { title: 'My chat', userId: 'uid-user-b' } });
  assert.equal(created.status, 201);
  const createdBody = await created.json();
  assert.ok(createdBody.conversation.id.startsWith('conv_'));
  assert.equal(createdBody.conversation.title, 'My chat');
  assert.equal(createdBody.conversation.userId, undefined, 'must not expose internal userId');

  const listA = await (await call(tokenA)).json();
  assert.equal(listA.conversations.length, 1);
  assert.equal(listA.conversations[0].id, createdBody.conversation.id);

  const listB = await (await call(tokenB)).json();
  assert.deepEqual(listB.conversations, [], 'other user must not see the conversation');
});

test('conversation, history and deletion are isolated by user_id', { skip: d1Skip }, async () => {
  const tokenA = await sign({ payload: { sub: 'uid-user-a' } });
  const tokenB = await sign({ payload: { sub: 'uid-user-b' } });
  const created = await (await call(tokenA, { method: 'POST', body: { title: 'Private' } })).json();
  const id = created.conversation.id;
  const repo = createTaskRepository(d1.db);
  await repo.appendMessage('uid-user-a', { conversationId: id, role: 'user', content: 'secret note' });

  const getB = await call(tokenB, { path: `/api/conversations/${id}` });
  await assertRejected(getB, 404, 'not_found');

  const messagesB = await call(tokenB, { path: `/api/conversations/${id}/messages` });
  await assertRejected(messagesB, 404, 'not_found');

  const deleteB = await call(tokenB, { path: `/api/conversations/${id}`, method: 'DELETE' });
  await assertRejected(deleteB, 404, 'not_found');

  const getA = await call(tokenA, { path: `/api/conversations/${id}` });
  assert.equal(getA.status, 200);
  assert.equal((await getA.json()).conversation.title, 'Private');
});

test('message history is chronological and honors a bounded limit', { skip: d1Skip }, async () => {
  const tokenA = await sign({ payload: { sub: 'uid-user-a' } });
  const created = await (await call(tokenA, { method: 'POST', body: {} })).json();
  const id = created.conversation.id;
  const repo = createTaskRepository(d1.db);
  for (let i = 0; i < 4; i += 1) {
    await repo.appendMessage('uid-user-a', {
      id: `msg_${i}`,
      conversationId: id,
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `message ${i}`,
      createdAt: `2026-12-14T00:00:0${i}.000Z`,
    });
  }

  const all = await call(tokenA, { path: `/api/conversations/${id}/messages` });
  assert.equal(all.status, 200);
  const allBody = await all.json();
  assert.deepEqual(allBody.messages.map((m) => m.content), ['message 0', 'message 1', 'message 2', 'message 3']);
  assert.equal(allBody.messages[0].userId, undefined, 'must not expose internal userId');

  const limited = await call(tokenA, { path: `/api/conversations/${id}/messages?limit=2` });
  const limitedBody = await limited.json();
  assert.deepEqual(limitedBody.messages.map((m) => m.content), ['message 2', 'message 3']);
});

test('DELETE /api/conversations/:id removes the conversation and its messages', { skip: d1Skip }, async () => {
  const tokenA = await sign({ payload: { sub: 'uid-user-a' } });
  const created = await (await call(tokenA, { method: 'POST', body: { title: 'Temporary' } })).json();
  const id = created.conversation.id;
  const repo = createTaskRepository(d1.db);
  await repo.appendMessage('uid-user-a', { conversationId: id, role: 'user', content: 'delete me' });

  const res = await call(tokenA, { path: `/api/conversations/${id}`, method: 'DELETE' });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { deleted: true });

  const after = await call(tokenA, { path: `/api/conversations/${id}` });
  await assertRejected(after, 404, 'not_found');

  const row = await d1.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE user_id = ? AND conversation_id = ?')
    .bind('uid-user-a', id).first();
  assert.equal(Number(row.n), 0, 'messages must be removed with the conversation');
});

test('validation errors return 400 without leaking internals', { skip: d1Skip }, async () => {
  const tokenA = await sign({ payload: { sub: 'uid-user-a' } });

  const nullBody = await call(tokenA, { method: 'POST', body: 'null' });
  await assertRejected(nullBody, 400, 'invalid_input');

  const arrayBody = await call(tokenA, { method: 'POST', body: '[]' });
  await assertRejected(arrayBody, 400, 'invalid_input');

  const badTitleType = await call(tokenA, { method: 'POST', body: { title: 42 } });
  await assertRejected(badTitleType, 400, 'invalid_input');

  const longTitle = await call(tokenA, { method: 'POST', body: { title: 'x'.repeat(201) } });
  await assertRejected(longTitle, 400, 'invalid_input');

  const malformed = await call(tokenA, { method: 'POST', body: '{not json' });
  await assertRejected(malformed, 400, 'invalid_input');

  const badId = await call(tokenA, { path: '/api/conversations/bad%20id' });
  await assertRejected(badId, 400, 'invalid_input');

  const created = await (await call(tokenA, { method: 'POST', body: {} })).json();
  const id = created.conversation.id;
  for (const badLimit of ['abc', '0', '101', '-1']) {
    const res = await call(tokenA, { path: `/api/conversations/${id}/messages?limit=${badLimit}` });
    await assertRejected(res, 400, 'invalid_input');
  }
});

test('PATCH /api/conversations/:id renames a user-owned chat with validation', { skip: d1Skip }, async () => {
  const tokenA = await sign({ payload: { sub: 'uid-user-a' } });
  const tokenB = await sign({ payload: { sub: 'uid-user-b' } });
  const created = await (await call(tokenA, { method: 'POST', body: { title: 'Old title' } })).json();
  const id = created.conversation.id;

  const renamed = await call(tokenA, {
    path: `/api/conversations/${id}`,
    method: 'PATCH',
    body: { title: '  New title  ' },
  });
  assert.equal(renamed.status, 200);
  const body = await renamed.json();
  assert.equal(body.conversation.title, 'New title');
  assert.equal(body.conversation.id, id);
  assert.equal(body.conversation.userId, undefined, 'must not expose internal userId');

  const stored = await call(tokenA, { path: `/api/conversations/${id}` });
  assert.equal((await stored.json()).conversation.title, 'New title');

  const foreign = await call(tokenB, {
    path: `/api/conversations/${id}`,
    method: 'PATCH',
    body: { title: 'Hijacked' },
  });
  await assertRejected(foreign, 404, 'not_found');

  const still = await call(tokenA, { path: `/api/conversations/${id}` });
  assert.equal((await still.json()).conversation.title, 'New title');

  for (const title of ['', '   ', 'x'.repeat(201), 42, null]) {
    const bad = await call(tokenA, {
      path: `/api/conversations/${id}`,
      method: 'PATCH',
      body: { title },
    });
    await assertRejected(bad, 400, 'invalid_input');
  }
});

test('wrong method returns 405 with Allow header', { skip: d1Skip }, async () => {
  const tokenA = await sign({ payload: { sub: 'uid-user-a' } });
  const res = await call(tokenA, { path: '/api/conversations', method: 'PUT', body: {} });
  assert.equal(res.status, 405);
  assert.equal(res.headers.get('allow'), 'GET, POST');
});
