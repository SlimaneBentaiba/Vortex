// Chat Target integration: read-only todo lookup, confirmation-gated proposal
// (never writes from chat) and an honest setup message when Target is missing.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../../worker/src/index.js';
import { resetKeyCache } from '../../worker/src/lib/jwt.js';
import { resetRateLimits } from '../../worker/src/lib/rate-limit.js';
import { resetChatRateLimits } from '../../worker/src/lib/chat-rate-limit.js';

const PROJECT = 'test-project';
const OWNER = 'owner@example.com';
const enc = new TextEncoder();
const b64url = (bytes) => Buffer.from(bytes).toString('base64url');
const b64urlJson = (value) => b64url(enc.encode(JSON.stringify(value)));

const pair = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true,
  ['sign', 'verify'],
);
const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
const KEY = { kid: 'kid-a', privateKey: pair.privateKey, jwk: { ...jwk, kid: 'kid-a', alg: 'RS256', use: 'sig' } };

const PEM_BEGIN = ['-----BEGIN', 'PRIVATE', 'KEY-----'].join(' ');
const PEM_END = ['-----END', 'PRIVATE', 'KEY-----'].join(' ');
const keyPair = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true,
  ['sign', 'verify'],
);
const SA_KEY = `${PEM_BEGIN}\n${Buffer.from(await crypto.subtle.exportKey('pkcs8', keyPair.privateKey)).toString('base64').match(/.{1,64}/g).join('\n')}\n${PEM_END}\n`;

const TARGET_ENV = {
  TARGET_PROJECT_ID: 'tracker-854c4',
  TARGET_UID: 'target-user-1',
  TARGET_SERVICE_ACCOUNT_JSON: JSON.stringify({
    client_email: 'reader@tracker-854c4.iam.gserviceaccount.com',
    private_key: SA_KEY,
    token_uri: 'https://oauth2.googleapis.com/token',
  }),
};
const BASE_ENV = {
  ALLOWED_ORIGINS: 'https://app.test',
  FIREBASE_PROJECT_ID: PROJECT,
  ALLOWED_EMAILS: OWNER,
};
const ENV = { ...BASE_ENV, ...TARGET_ENV };

const s = (value) => ({ stringValue: value });
const TODOS = { '2026-12-18': [{ text: 'Buy bread', done: false }, { text: 'Read', done: true }] };
const PROFILE_FIELDS = {
  todosByDate: s(JSON.stringify(TODOS)),
  todosMonthly: s(JSON.stringify({})),
  updatedAt: { integerValue: '1800000000000' },
};

const realFetch = globalThis.fetch;
const calls = [];

beforeEach(() => {
  resetKeyCache();
  resetRateLimits();
  resetChatRateLimits();
  calls.length = 0;
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target.includes('securetoken@system.gserviceaccount.com')) {
      return new Response(JSON.stringify({ keys: [KEY.jwk] }), {
        status: 200, headers: { 'Cache-Control': 'public, max-age=21600' },
      });
    }
    calls.push({ url: target, method: init.method ?? 'GET' });
    if (target === 'https://oauth2.googleapis.com/token') {
      return new Response(JSON.stringify({ access_token: 'target-token-1', expires_in: 3600 }), { status: 200 });
    }
    if (target.startsWith('https://firestore.googleapis.com/')) {
      return new Response(JSON.stringify({
        fields: PROFILE_FIELDS,
        updateTime: '2026-12-18T09:00:00.000Z',
      }), { status: 200 });
    }
    assert.fail(`unexpected outbound fetch: ${target}`);
  };
});

afterEach(() => { globalThis.fetch = realFetch; });

async function sign(sub = 'uid-owner') {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT', kid: KEY.kid };
  const payload = {
    iss: `https://securetoken.google.com/${PROJECT}`, aud: PROJECT, sub,
    iat: now - 10, auth_time: now - 10, exp: now + 3500,
    email: OWNER, email_verified: true,
  };
  const input = `${b64urlJson(header)}.${b64urlJson(payload)}`;
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', KEY.privateKey, enc.encode(input));
  return `${input}.${b64url(new Uint8Array(signature))}`;
}

const chatCall = async (token, message, env = ENV) => worker.fetch(
  new Request('http://worker.test/api/chat', {
    method: 'POST',
    headers: {
      'CF-Connecting-IP': '203.0.113.1',
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ message }),
  }),
  env,
  {},
);

test('target chat: asks for Target todos and returns real data without calling a model', async () => {
  const token = await sign();
  const res = await chatCall(token, 'Show my Target todos for today');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.status, 'completed');
  assert.equal(body.ok, true);
  assert.match(body.response, /Buy bread/);
  assert.match(body.response, /Read/);
  assert.equal(calls.some((c) => c.method === 'PATCH'), false, 'read must not write');
  assert.equal(body.response.includes(targetToken()), false, 'tokens never leak');
});

function targetToken() { return 'target-token-1'; }

test('target chat: adding a todo returns a confirmation proposal and never writes', async () => {
  const token = await sign();
  const res = await chatCall(token, 'Add target todo: Buy milk');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.status, 'completed');
  assert.ok(body.targetProposal, 'proposal card data must be returned');
  assert.equal(body.targetProposal.kind, 'target_todo');
  assert.equal(body.targetProposal.requiresConfirmation, true);
  assert.equal(body.targetProposal.action, 'add');
  assert.equal(body.targetProposal.field, 'todosByDate');
  assert.equal(body.targetProposal.operation.text, 'Buy milk');
  assert.equal(body.targetProposal.preview.result.item.text, 'Buy milk');
  assert.equal(body.targetProposal.expectedUpdateTime, '2026-12-18T09:00:00.000Z');
  assert.equal(calls.some((c) => c.method === 'PATCH'), false, 'proposal must not mutate Target');
  assert.doesNotMatch(JSON.stringify(body), /PRIVATE KEY|target-token-1|SERVICE_ACCOUNT/);
});

test('target chat: missing Target secrets returns an honest setup message', async () => {
  const token = await sign();
  const before = calls.length;
  const res = await chatCall(token, 'Show my Target todos for today', BASE_ENV);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.status, 'completed');
  assert.match(body.response, /not connected|not configured/i);
  assert.match(body.response, /TARGET_PROJECT_ID/);
  assert.equal(calls.length, before, 'no upstream call without Target config');

  const addRes = await chatCall(token, 'Add target todo: Buy milk', BASE_ENV);
  const addBody = await addRes.json();
  assert.equal(addBody.status, 'completed');
  assert.equal(addBody.targetProposal, undefined);
  assert.match(addBody.response, /TARGET_PROJECT_ID/);
});

test('target chat: ordinary messages still go to the normal agent path', async () => {
  const token = await sign();
  const res = await chatCall(token, 'Hello, how are you?');
  const body = await res.json();
  assert.equal(res.status, 503);
  assert.equal(body.status, 'unavailable');
  assert.equal(body.targetProposal, undefined);
});
