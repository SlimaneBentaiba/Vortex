// R1 acceptance tests — end-to-end flows through the Worker with real local D1
// and a mocked Gemini provider.
//
// Covers the roadmap R1 tests: two-user isolation, follow-up history, chat
// reload (conversation + messages endpoints), and the "remember that..."
// proposal -> confirmation -> editable memory flow.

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
  ALLOWED_EMAILS: OWNER,
};

const d1Skip = d1Available ? false : 'Wrangler unavailable; real local D1 not verified';
let d1;
let geminiRequests = [];
let geminiAnswer = 'Acknowledged.';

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
let jwksKeys;

function installMockFetch() {
  globalThis.fetch = async (url, init) => {
    const href = String(url);
    if (href.includes('securetoken@system.gserviceaccount.com')) {
      return new Response(JSON.stringify({ keys: jwksKeys }), {
        status: 200,
        headers: { 'Cache-Control': 'public, max-age=21600' },
      });
    }
    if (href.includes('generativelanguage.googleapis.com')) {
      let payload = null;
      try { payload = init?.body ? JSON.parse(String(init.body)) : null; } catch { payload = null; }
      geminiRequests.push(payload);
      return new Response(JSON.stringify({
        candidates: [{
          content: { parts: [{ text: geminiAnswer }] },
          finishReason: 'STOP',
        }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 8, totalTokenCount: 18 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    throw new Error(`unexpected outbound fetch: ${href}`);
  };
}

before(async () => {
  if (d1Available) d1 = await startLocalD1();
});

after(async () => {
  if (d1) await d1.stop();
});

beforeEach(async () => {
  resetKeyCache();
  resetRateLimits();
  resetChatRateLimits();
  jwksKeys = [KEY_A.jwk];
  geminiRequests = [];
  geminiAnswer = 'Acknowledged.';
  installMockFetch();
  if (d1) {
    await d1.db.prepare('DELETE FROM messages').run();
    await d1.db.prepare('DELETE FROM conversations').run();
    await d1.db.prepare('DELETE FROM memory_relations').run();
    await d1.db.prepare('DELETE FROM memory_audit').run();
    await d1.db.prepare('DELETE FROM memories').run();
  }
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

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

const call = (token, { path = '/api/chat', method = 'POST', body, headers = {} } = {}) => {
  const reqHeaders = { 'CF-Connecting-IP': '203.0.113.1', ...headers };
  if (token) reqHeaders.Authorization = `Bearer ${token}`;
  if (body !== undefined && !reqHeaders['Content-Type']) reqHeaders['Content-Type'] = 'application/json';
  return worker.fetch(
    new Request(`http://worker.test${path}`, {
      method,
      headers: reqHeaders,
      body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
    }),
    { ...ENV, DB: d1?.db, GEMINI_API_KEY: 'test-gemini-key' },
    {},
  );
};

test('R1 acceptance: follow-up uses stored history, reload restores the chat, and users stay isolated', { skip: d1Skip }, async () => {
  const tokenA = await sign({ payload: { sub: 'uid-accept-a' } });
  const tokenB = await sign({ payload: { sub: 'uid-accept-b' } });

  geminiAnswer = 'Teal is a calm color.';
  const first = await call(tokenA, { body: { message: 'My favorite color is teal' } });
  assert.equal(first.status, 200);
  const firstBody = await first.json();
  assert.ok(firstBody.conversationId.startsWith('conv_'));
  assert.ok(firstBody.userMessageId.startsWith('msg_'));
  assert.ok(firstBody.assistantMessageId.startsWith('msg_'));

  const conversationId = firstBody.conversationId;
  geminiAnswer = 'Your favorite color is teal.';
  const followUp = await call(tokenA, {
    body: { message: 'What is my favorite color?', conversationId },
  });
  assert.equal(followUp.status, 200);
  const followUpBody = await followUp.json();
  assert.equal(followUpBody.conversationId, conversationId, 'follow-up stays in the same conversation');

  // The provider received the earlier turn as context and the new message once.
  assert.equal(geminiRequests.length, 2);
  const providerContents = geminiRequests[1]?.contents ?? [];
  const texts = providerContents.map((entry) => entry?.parts?.[0]?.text ?? '');
  assert.ok(texts.includes('My favorite color is teal'), 'prior user turn sent as context');
  assert.ok(texts.includes('Teal is a calm color.'), 'prior assistant turn sent as context');
  assert.equal(
    texts.filter((text) => text === 'What is my favorite color?').length,
    1,
    'current message is not duplicated in the model request',
  );

  // Simulated reload: what the frontend fetches when restoring #c=<id>.
  const listed = await call(tokenA, { path: '/api/conversations', method: 'GET' });
  assert.equal(listed.status, 200);
  const listBody = await listed.json();
  assert.equal(listBody.conversations.length, 1);
  assert.equal(listBody.conversations[0].id, conversationId);

  const conversation = await call(tokenA, { path: `/api/conversations/${conversationId}`, method: 'GET' });
  assert.equal(conversation.status, 200);
  const conversationBody = await conversation.json();
  assert.equal(conversationBody.conversation.id, conversationId);
  assert.equal(conversationBody.conversation.title, 'My favorite color is teal');

  const messages = await call(tokenA, { path: `/api/conversations/${conversationId}/messages`, method: 'GET' });
  assert.equal(messages.status, 200);
  const messagesBody = await messages.json();
  assert.deepEqual(
    messagesBody.messages.map((m) => [m.role, m.content]),
    [
      ['user', 'My favorite color is teal'],
      ['assistant', 'Teal is a calm color.'],
      ['user', 'What is my favorite color?'],
      ['assistant', 'Your favorite color is teal.'],
    ],
  );

  // Another verified user can neither see nor continue this conversation.
  const otherList = await call(tokenB, { path: '/api/conversations', method: 'GET' });
  assert.deepEqual((await otherList.json()).conversations, []);

  const otherGet = await call(tokenB, { path: `/api/conversations/${conversationId}`, method: 'GET' });
  assert.equal(otherGet.status, 404);
  const otherMessages = await call(tokenB, { path: `/api/conversations/${conversationId}/messages`, method: 'GET' });
  assert.equal(otherMessages.status, 404);
  const otherChat = await call(tokenB, {
    body: { message: 'Let me into that chat', conversationId },
  });
  assert.equal(otherChat.status, 404);

  const ownerMessages = await call(tokenA, { path: `/api/conversations/${conversationId}/messages`, method: 'GET' });
  assert.equal((await ownerMessages.json()).messages.length, 4, 'rejected cross-user chat wrote nothing');
});

test('R1 acceptance: remember proposal waits for confirmation, memory is used, editable, and deletable', { skip: d1Skip }, async () => {
  const token = await sign({ payload: { sub: 'uid-accept-memory' } });

  geminiAnswer = 'Noted. Review the proposal to save it.';
  const remember = await call(token, { body: { message: 'Remember that my birthday is May 5' } });
  assert.equal(remember.status, 200);
  const rememberBody = await remember.json();
  assert.deepEqual(rememberBody.memoryProposal, {
    type: 'personal',
    title: 'my birthday is May 5',
    content: 'my birthday is May 5',
  });

  const beforeConfirm = await call(token, { path: '/api/memories', method: 'GET' });
  assert.equal(beforeConfirm.status, 200);
  assert.deepEqual((await beforeConfirm.json()).items, [], 'proposal alone stores no memory');

  // Confirm exactly as the chat proposal card does (confirmed flag, no key).
  const confirm = await call(token, {
    path: '/api/memories',
    method: 'POST',
    headers: { 'X-Confirm': 'true' },
    body: rememberBody.memoryProposal,
  });
  assert.equal(confirm.status, 201);
  const confirmBody = await confirm.json();
  const memoryId = confirmBody.memory.id;
  assert.equal(confirmBody.memory.verification, 'confirmed');
  assert.equal(confirmBody.memory.content, 'my birthday is May 5');

  const listed = await call(token, { path: '/api/memories', method: 'GET' });
  assert.equal((await listed.json()).items.length, 1);

  // The confirmed memory reaches the model context on a later question.
  geminiRequests = [];
  geminiAnswer = 'Your birthday is May 5.';
  const ask = await call(token, { body: { message: 'What do you know about my birthday?' } });
  assert.equal(ask.status, 200);
  assert.equal(geminiRequests.length, 1);
  const systemText = geminiRequests[0]?.contents?.[0]?.parts?.[0]?.text ?? '';
  assert.match(systemText, /my birthday is May 5/);

  // Edit from the memory screen (optimistic concurrency + explicit confirm).
  const update = await call(token, {
    path: `/api/memories/${memoryId}`,
    method: 'PATCH',
    headers: { 'X-Confirm': 'true', 'If-Match': confirmBody.memory.updatedAt },
    body: { title: 'Birthday', content: 'My birthday is May 6.' },
  });
  assert.equal(update.status, 200);
  const updateBody = await update.json();
  assert.equal(updateBody.content, 'My birthday is May 6.');
  assert.equal(updateBody.version, 2);

  const staleUpdate = await call(token, {
    path: `/api/memories/${memoryId}`,
    method: 'PATCH',
    headers: { 'X-Confirm': 'true', 'If-Match': confirmBody.memory.updatedAt },
    body: { content: 'Stale write.' },
  });
  assert.equal(staleUpdate.status, 409, 'stale edit is rejected');

  // Delete from the memory screen (purge requires confirmation).
  const purge = await call(token, {
    path: `/api/memories/${memoryId}/purge`,
    method: 'DELETE',
    headers: { 'X-Confirm': 'true' },
  });
  assert.equal(purge.status, 200);
  assert.equal((await purge.json()).purged, true);

  const afterDelete = await call(token, { path: '/api/memories', method: 'GET' });
  assert.deepEqual((await afterDelete.json()).items, []);
});
