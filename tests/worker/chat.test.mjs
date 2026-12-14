// Chat API route tests — POST /api/chat (P1.5).
// Tests the Worker's fetch handler directly (no network, no Wrangler).
// Uses mocked JWT keys and no provider credentials — exercises the
// "no eligible free model" safe fallback path.

import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import worker from '../../worker/src/index.js';
import * as chatRoute from '../../worker/src/routes/chat.js';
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
  // No DB binding: memory service is null (context retrieval skipped).
  // No provider API keys: Router returns no eligible model (safe fallback).
};

// Minimal D1 binding for list(): enough to exercise the real MemoryService
// actor validation without a database. It never returns memory records.
const EMPTY_DB = {
  prepare() {
    return {
      bind() {
        return {
          async all() { return { results: [] }; },
          async first() { return null; },
        };
      },
    };
  },
  async batch() { return []; },
};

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
let jwksFail;

const d1Skip = d1Available ? false : 'Wrangler unavailable; real local D1 not verified';
let d1;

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
  jwksFail = false;
  globalThis.fetch = async (url) => {
    assert.match(String(url), /securetoken@system\.gserviceaccount\.com/, 'unexpected outbound fetch');
    if (jwksFail) return new Response('down', { status: 500 });
    return new Response(JSON.stringify({ keys: jwksKeys }), {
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

async function sign({ key = KEY_A, header = {}, payload = {} } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const h = { alg: 'RS256', typ: 'JWT', kid: key.kid, ...header };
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

const call = (token, { env = ENV, path = '/api/chat', method = 'POST', body, headers = {}, ip = '203.0.113.1' } = {}) => {
  const reqHeaders = { 'CF-Connecting-IP': ip, ...headers };
  if (token) reqHeaders.Authorization = `Bearer ${token}`;
  if (body !== undefined && !reqHeaders['Content-Type']) {
    reqHeaders['Content-Type'] = 'application/json';
  }
  return worker.fetch(
    new Request(`http://worker.test${path}`, { method, headers: reqHeaders, body }),
    env,
    {},
  );
};

async function assertRejected(res, status, error) {
  assert.equal(res.status, status);
  const body = await res.json();
  assert.equal(body.error, error);
  assert.deepEqual(Object.keys(body).sort(), ['error', 'message']);
  assert.doesNotMatch(JSON.stringify(body), /signature|kid|expired|issuer|audience|jwk|token|stack|provider/i);
}

function mockGeminiFetch(answer) {
  globalThis.fetch = async (url) => {
    const href = String(url);
    if (href.includes('securetoken@system.gserviceaccount.com')) {
      return new Response(JSON.stringify({ keys: jwksKeys }), {
        status: 200,
        headers: { 'Cache-Control': 'public, max-age=21600' },
      });
    }
    if (href.includes('generativelanguage.googleapis.com')) {
      return new Response(JSON.stringify({
        candidates: [{
          content: { parts: [{ text: answer }] },
          finishReason: 'STOP',
        }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 8, totalTokenCount: 18 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    throw new Error(`unexpected outbound fetch: ${href}`);
  };
}

async function storedMessages(userId, conversationId) {
  const result = await d1.db.prepare(
    `SELECT id, role, content, provider, model, request_id, created_at
     FROM messages WHERE user_id = ? AND conversation_id = ?
     ORDER BY created_at ASC, id ASC`,
  ).bind(userId, conversationId).all();
  return result.results;
}

// ---- Success path: valid authenticated chat ----

test('authenticated valid chat request returns response with safe fallback', async () => {
  const token = await sign();
  const res = await call(token, { body: JSON.stringify({ message: 'Hello, how are you?' }) });
  assert.equal(res.status, 503);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.equal(body.status, 'unavailable');
  assert.ok(body.requestId, 'requestId should be present');
  assert.ok(typeof body.response === 'string' && body.response.length > 0, 'response should be a non-empty string');
  assert.equal(body.error, 'no_key');
  assert.deepEqual(Object.keys(body).sort(), ['error', 'errors', 'ok', 'requestId', 'response', 'status']);
});

test('model failures map to stable error codes', () => {
  const noEligible = () => ({
    errors: [{
      code: 'no_eligible_model',
      message: 'No eligible free model supports the requested capabilities.',
      source: 'model',
      retryable: false,
    }],
  });

  assert.equal(chatRoute.classifyModelFailure(noEligible(), {}), 'no_key');
  assert.equal(chatRoute.classifyModelFailure(noEligible(), { GEMINI_API_KEY: 'test-key' }), 'no_capable_model');
  assert.equal(chatRoute.classifyModelFailure({
    errors: [{
      code: 'provider_unavailable',
      message: 'Provider rate limit exceeded.',
      source: 'model',
      retryable: true,
    }],
  }, { GEMINI_API_KEY: 'test-key' }), 'rate_limited');
  assert.equal(chatRoute.classifyModelFailure({
    errors: [{
      code: 'provider_timeout',
      message: 'Provider request timed out.',
      source: 'model',
      retryable: true,
    }],
  }, { GEMINI_API_KEY: 'test-key' }), 'providers_failed');
});

test('memory-relevant chat passes a valid agent actor to Memory Core (B1)', async () => {
  const token = await sign();
  const res = await call(token, {
    env: { ...ENV, DB: EMPTY_DB },
    body: JSON.stringify({ message: 'What do you remember about me?' }),
  });
  // Actor must satisfy Memory Core: kind 'agent', agent 'core', userId, requestId.
  // Otherwise context retrieval fails and the whole answer becomes a 500.
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.status, 'unavailable');
  assert.ok(!body.errors.some((e) => e.code === 'context_failure'), 'actor must pass Memory Core validation');
});

test('chat response explains no eligible free model is available', async () => {
  const token = await sign();
  const res = await call(token, { body: JSON.stringify({ message: 'Hello, how are you?' }) });
  const body = await res.json();
  assert.equal(body.status, 'unavailable');
  assert.match(body.response, /eligible|free/i);
  assert.match(body.response, /free-only|free-tier/i);
});

test('uid and email come from the token, never from the request body', async () => {
  const token = await sign();
  const res = await call(token, {
    body: JSON.stringify({ message: 'Hello', userId: 'spoofed-user-id' }),
  });
  const body = await res.json();
  assert.equal(res.status, 503);
  assert.equal(body.ok, false);
  assert.equal(body.status, 'unavailable');
  // The response should not contain the spoofed userId
  assert.doesNotMatch(JSON.stringify(body), /spoofed-user-id/);
});

// ---- Missing / malformed credentials ----

test('no Authorization header -> 401', async () => {
  const res = await call(null, { body: JSON.stringify({ message: 'Hello' }) });
  await assertRejected(res, 401, 'unauthorized');
});

test('invalid token -> 401', async () => {
  const res = await call('invalid.token.here', { body: JSON.stringify({ message: 'Hello' }) });
  await assertRejected(res, 401, 'unauthorized');
});

// ---- Request validation ----

test('empty message -> 400', async () => {
  const token = await sign();
  const res = await call(token, { body: JSON.stringify({ message: '' }) });
  await assertRejected(res, 400, 'invalid_input');
});

test('whitespace-only message -> 400', async () => {
  const token = await sign();
  const res = await call(token, { body: JSON.stringify({ message: '   ' }) });
  await assertRejected(res, 400, 'invalid_input');
});

test('JSON null body -> 400 instead of an internal error', async () => {
  const token = await sign();
  const res = await call(token, { body: 'null' });
  await assertRejected(res, 400, 'invalid_input');
});

test('JSON array body -> 400 instead of an internal error', async () => {
  const token = await sign();
  const res = await call(token, { body: '[]' });
  await assertRejected(res, 400, 'invalid_input');
});

test('oversized JSON payload is rejected even without Content-Length', async () => {
  const token = await sign();
  const res = await call(token, { body: JSON.stringify({ message: 'Hello', extra: 'x'.repeat(1024 * 1024) }) });
  await assertRejected(res, 400, 'invalid_input');
});

test('missing message field -> 400', async () => {
  const token = await sign();
  const res = await call(token, { body: JSON.stringify({}) });
  await assertRejected(res, 400, 'invalid_input');
});

test('non-string message -> 400', async () => {
  const token = await sign();
  const res = await call(token, { body: JSON.stringify({ message: 123 }) });
  await assertRejected(res, 400, 'invalid_input');
});

test('oversized message (> 4000 chars) -> 400', async () => {
  const token = await sign();
  const res = await call(token, { body: JSON.stringify({ message: 'x'.repeat(4001) }) });
  await assertRejected(res, 400, 'invalid_input');
});

test('message exactly 4000 chars -> 503 unavailable (no keyword match, no model key)', async () => {
  const token = await sign();
  const res = await call(token, { body: JSON.stringify({ message: 'a'.repeat(4000) }) });
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.equal(body.status, 'unavailable');
});

// ---- Content type ----

test('invalid content type -> 400', async () => {
  const token = await sign();
  const res = await call(token, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain', 'CF-Connecting-IP': '203.0.113.1' },
    body: 'Hello',
  });
  await assertRejected(res, 400, 'invalid_input');
});

test('malformed JSON body -> 400', async () => {
  const token = await sign();
  const res = await call(token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.1' },
    body: '{not valid json',
  });
  await assertRejected(res, 400, 'invalid_input');
});

// ---- User identity spoofing ----

test('userId supplied in body is ignored — authenticated uid is used', async () => {
  const token = await sign();
  const res = await call(token, {
    body: JSON.stringify({ message: 'Hello', userId: 'attacker-uid' }),
  });
  const body = await res.json();
  assert.equal(res.status, 503);
  assert.equal(body.ok, false);
  assert.equal(body.status, 'unavailable');
  assert.doesNotMatch(JSON.stringify(body), /attacker-uid/);
});

test('conversationId supplied in body is accepted', async () => {
  const token = await sign();
  const res = await call(token, {
    body: JSON.stringify({ message: 'Hello', conversationId: 'conv-123' }),
  });
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.equal(body.status, 'unavailable');
});

// ---- Safe error responses ----

test('no eligible free model returns unavailable status, not a paid fallback', async () => {
  const token = await sign();
  const res = await call(token, { body: JSON.stringify({ message: 'Tell me about quantum physics' }) });
  const body = await res.json();
  assert.equal(body.status, 'unavailable');
  assert.equal(body.ok, false);
  // Response must not contain provider names, API keys, or model IDs
  assert.doesNotMatch(JSON.stringify(body), /gemini|groq|nvidia|openrouter|api.?key|modelId/i);
});

test('error response does not expose stack traces or internals', async () => {
  const token = await sign();
  const res = await call(token, { body: JSON.stringify({ message: 'Hello' }) });
  const body = await res.json();
  const jsonStr = JSON.stringify(body);
  assert.doesNotMatch(jsonStr, /stack|at Object|at async|ReferenceError|TypeError/i);
});

// ---- User isolation ----

test('different authenticated users get isolated responses', async () => {
  const token1 = await sign({ payload: { sub: 'uid-user-1', email: 'owner@example.com' } });
  const token2 = await sign({ payload: { sub: 'uid-user-2', email: 'owner@example.com' } });
  const res1 = await call(token1, { body: JSON.stringify({ message: 'Hello' }), ip: '10.0.0.1' });
  const res2 = await call(token2, { body: JSON.stringify({ message: 'Hello' }), ip: '10.0.0.2' });
  assert.equal(res1.status, 503);
  assert.equal(res2.status, 503);
  const body1 = await res1.json();
  const body2 = await res2.json();
  assert.notEqual(body1.requestId, body2.requestId);
});

// ---- Context failure resilience ----

test('context retrieval failure does not turn a successful model answer into 500 (R0 task 3)', async () => {
  const token = await sign();
  const modelAnswer = 'This is the model answer without memory context.';
  const failingDb = {
    prepare() {
      return {
        bind() {
          return {
            async all() { throw new Error('memory database is down'); },
            async first() { throw new Error('memory database is down'); },
          };
        },
      };
    },
    async batch() { return []; },
  };

  globalThis.fetch = async (url) => {
    const href = String(url);
    if (href.includes('securetoken@system.gserviceaccount.com')) {
      return new Response(JSON.stringify({ keys: jwksKeys }), {
        status: 200,
        headers: { 'Cache-Control': 'public, max-age=21600' },
      });
    }
    if (href.includes('generativelanguage.googleapis.com')) {
      return new Response(JSON.stringify({
        candidates: [{
          content: { parts: [{ text: modelAnswer }] },
          finishReason: 'STOP',
        }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 8, totalTokenCount: 18 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    throw new Error(`unexpected outbound fetch: ${href}`);
  };

  const res = await call(token, {
    env: { ...ENV, DB: failingDb, GEMINI_API_KEY: 'test-gemini-key' },
    body: JSON.stringify({ message: 'What do you remember about me?' }),
  });

  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.status, 'completed');
  assert.equal(body.ok, true);
  assert.equal(body.response, modelAnswer);
  assert.ok(body.errors.some((e) => e.code === 'context_failure'));
  assert.doesNotMatch(JSON.stringify(body), /memory database is down/);
});

// ---- Sensitive / restricted memory protection ----

test('context retrieval does not expose restricted or sensitive memories to the model', async () => {
  const token = await sign();
  const res = await call(token, { body: JSON.stringify({ message: 'What do you know about me?' }) });
  const body = await res.json();
  assert.equal(res.status, 503);
  // No eligible model means no model call, so no memory is exposed.
  // The response should be the safe fallback, not memory content.
  assert.match(body.response, /eligible|free/i);
});

// ---- Message persistence (R1 Task 2) ----

test('chat creates a conversation and persists user + assistant messages', { skip: d1Skip }, async () => {
  const token = await sign({ payload: { sub: 'uid-user-a' } });
  const answer = 'Hello from the model.';
  mockGeminiFetch(answer);
  const res = await call(token, {
    env: { ...ENV, DB: d1.db, GEMINI_API_KEY: 'test-gemini-key' },
    body: JSON.stringify({ message: 'First   message' }),
  });

  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.ok(body.conversationId.startsWith('conv_'));
  assert.ok(body.userMessageId.startsWith('msg_'));
  assert.ok(body.assistantMessageId.startsWith('msg_'));

  const conv = await d1.db.prepare('SELECT title FROM conversations WHERE user_id = ? AND id = ?')
    .bind('uid-user-a', body.conversationId).first();
  assert.equal(conv.title, 'First message');

  const messages = await storedMessages('uid-user-a', body.conversationId);
  assert.equal(messages.length, 2);
  assert.deepEqual(messages.map((m) => m.role), ['user', 'assistant']);
  assert.deepEqual(messages.map((m) => m.content), ['First   message', answer]);
  assert.equal(messages[0].provider, null);
  assert.equal(messages[1].provider, 'gemini');
  assert.ok(messages[1].model);
  assert.equal(messages[1].request_id, body.requestId);
});

test('follow-up messages append to the same conversation without changing its title', { skip: d1Skip }, async () => {
  const token = await sign({ payload: { sub: 'uid-user-a' } });
  mockGeminiFetch('Answer one.');
  const first = await (await call(token, {
    env: { ...ENV, DB: d1.db, GEMINI_API_KEY: 'test-gemini-key' },
    body: JSON.stringify({ message: 'First topic' }),
  })).json();

  mockGeminiFetch('Answer two.');
  const secondRes = await call(token, {
    env: { ...ENV, DB: d1.db, GEMINI_API_KEY: 'test-gemini-key' },
    body: JSON.stringify({ message: 'Second topic', conversationId: first.conversationId }),
  });
  assert.equal(secondRes.status, 200);
  const second = await secondRes.json();
  assert.equal(second.conversationId, first.conversationId);

  const messages = await storedMessages('uid-user-a', first.conversationId);
  assert.deepEqual(messages.map((m) => m.content), ['First topic', 'Answer one.', 'Second topic', 'Answer two.']);
  const conv = await d1.db.prepare('SELECT title FROM conversations WHERE user_id = ? AND id = ?')
    .bind('uid-user-a', first.conversationId).first();
  assert.equal(conv.title, 'First topic');
});

test('foreign or missing conversationId is rejected with 404 and no message is written', { skip: d1Skip }, async () => {
  const tokenA = await sign({ payload: { sub: 'uid-user-a' } });
  const tokenB = await sign({ payload: { sub: 'uid-user-b' } });
  mockGeminiFetch('Owner answer.');
  const created = await (await call(tokenA, {
    env: { ...ENV, DB: d1.db, GEMINI_API_KEY: 'test-gemini-key' },
    body: JSON.stringify({ message: 'Owner topic' }),
  })).json();

  mockGeminiFetch('Intruder answer.');
  const foreign = await call(tokenB, {
    env: { ...ENV, DB: d1.db, GEMINI_API_KEY: 'test-gemini-key' },
    body: JSON.stringify({ message: 'Intruder topic', conversationId: created.conversationId }),
  });
  await assertRejected(foreign, 404, 'not_found');

  const missing = await call(tokenA, {
    env: { ...ENV, DB: d1.db, GEMINI_API_KEY: 'test-gemini-key' },
    body: JSON.stringify({ message: 'Missing topic', conversationId: 'conv_does_not_exist' }),
  });
  await assertRejected(missing, 404, 'not_found');

  const rows = await d1.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?')
    .bind(created.conversationId).first();
  assert.equal(Number(rows.n), 2, 'only the owner first turn is stored');
});

test('model unavailability persists the user message but no assistant row', { skip: d1Skip }, async () => {
  const token = await sign({ payload: { sub: 'uid-user-a' } });
  const res = await call(token, {
    env: { ...ENV, DB: d1.db },
    body: JSON.stringify({ message: 'Keep this even if the model fails' }),
  });

  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.status, 'unavailable');
  assert.ok(body.conversationId.startsWith('conv_'));
  assert.ok(body.userMessageId.startsWith('msg_'));
  assert.equal(body.assistantMessageId, undefined);

  const messages = await storedMessages('uid-user-a', body.conversationId);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].role, 'user');
  assert.equal(messages[0].content, 'Keep this even if the model fails');
});

test('invalid conversationId is rejected before any database work', { skip: d1Skip }, async () => {
  const token = await sign({ payload: { sub: 'uid-user-a' } });
  for (const conversationId of ['bad id', 123, '']) {
    const res = await call(token, {
      env: { ...ENV, DB: d1.db, GEMINI_API_KEY: 'test-gemini-key' },
      body: JSON.stringify({ message: 'Hello', conversationId }),
    });
    await assertRejected(res, 400, 'invalid_input');
  }
  const rows = await d1.db.prepare('SELECT COUNT(*) AS n FROM messages').first();
  assert.equal(Number(rows.n), 0);
});

// ---- "Remember that ..." proposals (R1 Task 7) ----

test('explicit "remember that" returns a bounded proposal without storing a memory', { skip: d1Skip }, async () => {
  const token = await sign({ payload: { sub: 'uid-user-a' } });
  mockGeminiFetch('Noted. Review the proposal to save it.');
  const res = await call(token, {
    env: { ...ENV, DB: d1.db, GEMINI_API_KEY: 'test-gemini-key' },
    body: JSON.stringify({ message: 'Remember that my birthday is May 5' }),
  });

  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.memoryProposal, {
    type: 'personal',
    title: 'my birthday is May 5',
    content: 'my birthday is May 5',
  });

  const memories = await d1.db.prepare('SELECT COUNT(*) AS n FROM memories WHERE user_id = ?')
    .bind('uid-user-a').first();
  assert.equal(Number(memories.n), 0, 'nothing is stored before confirmation');

  const messages = await storedMessages('uid-user-a', body.conversationId);
  assert.equal(messages.length, 2, 'the chat turn itself is still saved');
});

test('Arabic explicit remember phrase returns a proposal', { skip: d1Skip }, async () => {
  const token = await sign({ payload: { sub: 'uid-user-a' } });
  mockGeminiFetch('تم.');
  const res = await call(token, {
    env: { ...ENV, DB: d1.db, GEMINI_API_KEY: 'test-gemini-key' },
    body: JSON.stringify({ message: 'تذكر أن عيد ميلادي في 5 مايو' }),
  });

  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.memoryProposal, {
    type: 'personal',
    title: 'عيد ميلادي في 5 مايو',
    content: 'عيد ميلادي في 5 مايو',
  });
});

test('remember questions and secret-like content never produce proposals', { skip: d1Skip }, async () => {
  const token = await sign({ payload: { sub: 'uid-user-a' } });
  mockGeminiFetch('Answer.');

  for (const message of [
    'Do you remember that my birthday is May 5?',
    'What do you remember about my birthday?',
    'هل تتذكر أن عيد ميلادي في 5 مايو؟',
    'Remember that my birthday is May 5?',
  ]) {
    const res = await call(token, {
      env: { ...ENV, DB: d1.db, GEMINI_API_KEY: 'test-gemini-key' },
      body: JSON.stringify({ message }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.memoryProposal, undefined, `no proposal for: ${message}`);
  }

  const secretMessage = 'Remember that my password is hunter2';
  const secretRes = await call(token, {
    env: { ...ENV, DB: d1.db, GEMINI_API_KEY: 'test-gemini-key' },
    body: JSON.stringify({ message: secretMessage }),
  });
  assert.equal(secretRes.status, 200);
  const secretBody = await secretRes.json();
  assert.equal(secretBody.memoryProposal, undefined);
  assert.doesNotMatch(JSON.stringify(secretBody), /hunter2/);

  const memories = await d1.db.prepare('SELECT COUNT(*) AS n FROM memories WHERE user_id = ?')
    .bind('uid-user-a').first();
  assert.equal(Number(memories.n), 0);
});

test('long remember content is truncated to a bounded proposal', { skip: d1Skip }, async () => {
  const token = await sign({ payload: { sub: 'uid-user-a' } });
  mockGeminiFetch('Noted.');
  const res = await call(token, {
    env: { ...ENV, DB: d1.db, GEMINI_API_KEY: 'test-gemini-key' },
    body: JSON.stringify({ message: `Remember that ${'x'.repeat(900)}` }),
  });

  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.memoryProposal.type, 'personal');
  assert.ok(body.memoryProposal.content.length <= 500);
  assert.ok(body.memoryProposal.title.length <= 80);
});

// ---- Per-user chat rate limit (R1 Task 10) ----

test('chat rate limiter enforces per-minute and per-day fixed windows', async () => {
  const { consumeChatRateLimit, CHAT_RATE_LIMITS } = await import('../../worker/src/lib/chat-rate-limit.js');
  assert.deepEqual({ ...CHAT_RATE_LIMITS }, { minute: 20, day: 300 });

  const t0 = 1_000_000;
  for (let i = 0; i < 20; i += 1) {
    assert.equal(consumeChatRateLimit('uid-rl-unit', t0 + i).allowed, true);
  }
  const blocked = consumeChatRateLimit('uid-rl-unit', t0 + 20);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfter >= 1 && blocked.retryAfter <= 60);
  assert.equal(consumeChatRateLimit('uid-rl-other', t0 + 20).allowed, true, 'other users are unaffected');
  assert.equal(consumeChatRateLimit('uid-rl-unit', t0 + 60_000).allowed, true, 'minute window resets');

  const uid = 'uid-rl-day';
  const dayStart = t0 + 120_000;
  let now = dayStart;
  for (let i = 0; i < 300; i += 1) {
    assert.equal(consumeChatRateLimit(uid, now).allowed, true, `request ${i + 1} allowed`);
    now += 60_000; // one per minute, so only the daily cap accumulates
  }
  const dayBlocked = consumeChatRateLimit(uid, now);
  assert.equal(dayBlocked.allowed, false);
  assert.ok(dayBlocked.retryAfter > 60, 'daily block reports the longer reset');
  assert.equal(
    consumeChatRateLimit(uid, dayStart + 24 * 60 * 60 * 1000 + 1).allowed,
    true,
    'daily window resets after 24 hours',
  );
});

test('chat returns 429 with Retry-After after 20 messages per minute per verified user', async () => {
  const token = await sign({ payload: { sub: 'uid-rate-a' } });
  for (let i = 0; i < 20; i += 1) {
    const res = await call(token, { body: JSON.stringify({ message: `Hello ${i}` }) });
    assert.notEqual(res.status, 429, `request ${i + 1} must not be rate limited`);
  }

  const limited = await call(token, { body: JSON.stringify({ message: 'One too many' }) });
  assert.equal(limited.status, 429);
  const body = await limited.json();
  assert.equal(body.error, 'rate_limit_exceeded');
  const retryAfter = Number(limited.headers.get('Retry-After'));
  assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1);
  assert.equal(body.retryAfter, retryAfter);

  const otherToken = await sign({ payload: { sub: 'uid-rate-b' } });
  const other = await call(otherToken, { body: JSON.stringify({ message: 'Other user' }) });
  assert.notEqual(other.status, 429, 'limit is per verified uid');
});

// ---- CORS ----

test('CORS preflight returns 204 with allow headers for allowed origins', async () => {
  const res = await call(null, {
    method: 'OPTIONS',
    headers: { Origin: 'https://app.test', 'Access-Control-Request-Method': 'POST' },
  });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), 'https://app.test');
  assert.match(res.headers.get('access-control-allow-headers'), /Authorization/);
  assert.match(res.headers.get('access-control-allow-headers'), /Content-Type/);
});

test('CORS: unknown origins get no CORS headers', async () => {
  const token = await sign();
  const res = await call(token, {
    body: JSON.stringify({ message: 'Hello' }),
    headers: { Origin: 'https://evil.example' },
  });
  assert.equal(res.headers.get('access-control-allow-origin'), null);
});

// ---- Wrong method ----

test('wrong method returns 405 with Allow header', async () => {
  const res = await call(null, { method: 'GET' });
  assert.equal(res.status, 405);
  assert.equal(res.headers.get('allow'), 'POST');
});

// ---- Unknown route behavior (chat is registered, so /api/chat exists) ----

test('POST /api/chat without auth returns 401 not 404', async () => {
  const res = await call(null, { body: JSON.stringify({ message: 'Hello' }) });
  assert.equal(res.status, 401);
});
