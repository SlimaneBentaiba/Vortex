// R8b Target write API tests: confirmation-gated propose/apply/undo routes,
// strict allowlist, optimistic concurrency, undo/replay protection, missing
// credentials and safe error mapping. Mocked Google/Firestore only.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../../worker/src/index.js';
import { resetKeyCache } from '../../worker/src/lib/jwt.js';
import { resetRateLimits } from '../../worker/src/lib/rate-limit.js';
import { resetChatRateLimits } from '../../worker/src/lib/chat-rate-limit.js';

const PROJECT = 'test-project';
const OWNER = 'owner@example.com';
const TARGET_PROJECT = 'tracker-854c4';
const TARGET_UID = 'target-user-1';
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
  TARGET_PROJECT_ID: TARGET_PROJECT,
  TARGET_UID,
  TARGET_SERVICE_ACCOUNT_JSON: JSON.stringify({
    client_email: 'writer@tracker-854c4.iam.gserviceaccount.com',
    private_key: SA_KEY,
    token_uri: 'https://oauth2.googleapis.com/token',
  }),
};
const ENV = {
  ALLOWED_ORIGINS: 'https://app.test',
  FIREBASE_PROJECT_ID: PROJECT,
  ALLOWED_EMAILS: OWNER,
  ...TARGET_ENV,
};
const NO_TARGET_ENV = {
  ALLOWED_ORIGINS: 'https://app.test',
  FIREBASE_PROJECT_ID: PROJECT,
  ALLOWED_EMAILS: OWNER,
};

const TIMES = [
  '2026-12-15T10:00:00.000Z',
  '2026-12-15T10:00:01.000Z',
  '2026-12-15T10:00:02.000Z',
  '2026-12-15T10:00:03.000Z',
  '2026-12-15T10:00:04.000Z',
  '2026-12-15T10:00:05.000Z',
];
const s = (value) => ({ stringValue: value });
const i = (value) => ({ integerValue: String(value) });
const DOC_URL = `https://firestore.googleapis.com/v1/projects/${TARGET_PROJECT}/databases/(default)/documents/users/${TARGET_UID}`;

function initialFields() {
  return {
    todosByDate: s(JSON.stringify({
      '2026-12-15': [{ text: 'Read', done: false, carried: true }],
    })),
    todosMonthly: s(JSON.stringify({ '2026-12': [{ text: 'Plan', done: false }] })),
    cycles: s(JSON.stringify([{ id: 'c1', days: [{ journal: 'PRIVATE JOURNAL' }] }])),
    journalHistory: s(JSON.stringify({ '2026-12-15': 'PRIVATE JOURNAL HISTORY' })),
    updatedAt: i(1_700_000_000_000),
  };
}

const realFetch = globalThis.fetch;
const upstream = {
  calls: [],
  doc: null,
  tokenResponder: null,
  getResponder: null,
  patchResponder: null,
};

beforeEach(() => {
  resetKeyCache();
  resetRateLimits();
  resetChatRateLimits();
  upstream.calls = [];
  upstream.doc = { fields: initialFields(), updateTime: TIMES[0], timeIndex: 1 };
  upstream.tokenResponder = async () => new Response(
    JSON.stringify({ access_token: 'target-token-1', expires_in: 3600 }),
    { status: 200 },
  );
  upstream.getResponder = null;
  upstream.patchResponder = null;

  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target.includes('securetoken@system.gserviceaccount.com')) {
      return new Response(JSON.stringify({ keys: [KEY.jwk] }), {
        status: 200, headers: { 'Cache-Control': 'public, max-age=21600' },
      });
    }
    const method = init.method ?? 'GET';
    upstream.calls.push({ url: target, method });
    if (target === 'https://oauth2.googleapis.com/token') {
      return upstream.tokenResponder(new URLSearchParams(init.body));
    }
    if (target.startsWith('https://firestore.googleapis.com/')) {
      const parsed = new URL(target);
      if (parsed.origin + parsed.pathname !== DOC_URL) assert.fail(`unexpected Target document path: ${target}`);
      if (method === 'GET') {
        if (upstream.getResponder) return upstream.getResponder(parsed, init);
        return new Response(JSON.stringify({
          name: `projects/${TARGET_PROJECT}/databases/(default)/documents/users/${TARGET_UID}`,
          fields: upstream.doc.fields,
          updateTime: upstream.doc.updateTime,
        }), { status: 200 });
      }
      assert.equal(method, 'PATCH');
      if (upstream.patchResponder) return upstream.patchResponder(parsed, init);
      if (parsed.searchParams.get('currentDocument.updateTime') !== upstream.doc.updateTime) {
        return new Response(JSON.stringify({
          error: { code: 400, message: 'precondition failed', status: 'FAILED_PRECONDITION' },
        }), { status: 400 });
      }
      const body = JSON.parse(init.body);
      for (const field of parsed.searchParams.getAll('updateMask.fieldPaths')) {
        upstream.doc.fields[field] = body.fields[field];
      }
      upstream.doc.updateTime = TIMES[upstream.doc.timeIndex];
      upstream.doc.timeIndex += 1;
      return new Response(JSON.stringify({
        name: `projects/${TARGET_PROJECT}/databases/(default)/documents/users/${TARGET_UID}`,
        fields: upstream.doc.fields,
        updateTime: upstream.doc.updateTime,
      }), { status: 200 });
    }
    assert.fail(`unexpected outbound fetch: ${target}`);
  };
});

afterEach(() => { globalThis.fetch = realFetch; });

async function sign(sub, email = OWNER) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT', kid: KEY.kid };
  const payload = {
    iss: `https://securetoken.google.com/${PROJECT}`, aud: PROJECT, sub,
    iat: now - 10, auth_time: now - 10, exp: now + 3500,
    email, email_verified: true,
  };
  const input = `${b64urlJson(header)}.${b64urlJson(payload)}`;
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', KEY.privateKey, enc.encode(input));
  return `${input}.${b64url(new Uint8Array(signature))}`;
}

const api = (token, path, { method = 'POST', env = ENV, body, headers = {}, rawBody } = {}) => {
  const h = { 'CF-Connecting-IP': '203.0.113.1', ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  let payload;
  if (rawBody !== undefined) {
    payload = rawBody;
    if (!('Content-Type' in h)) h['Content-Type'] = 'application/json';
  } else if (body !== undefined) {
    payload = typeof body === 'string' ? body : JSON.stringify(body);
    if (!('Content-Type' in h)) h['Content-Type'] = 'application/json';
  }
  return worker.fetch(
    new Request(`http://worker.test${path}`, { method, headers: h, body: payload }),
    { ...env },
    {},
  );
};

const confirm = { 'X-Confirm': 'true' };
const ADD = { field: 'todosByDate', key: '2026-12-16', action: 'add', text: 'New task' };
const patchCalls = () => upstream.calls.filter((call) => call.url.startsWith('https://firestore.googleapis.com/') && call.method === 'PATCH');

test('R8b target writes API: write routes require an allowed authenticated user', async () => {
  for (const path of ['/api/target/todos/propose', '/api/target/todos', '/api/target/todos/undo']) {
    const headers = { ...confirm, 'Content-Type': 'application/json' };
    const anon = await worker.fetch(new Request(`http://worker.test${path}`, {
      method: 'POST', headers, body: JSON.stringify(ADD),
    }), { ...ENV }, {});
    assert.equal(anon.status, 401, `anon ${path}`);

    const stranger = await sign('uid-stranger', 'stranger@example.com');
    const denied = await api(stranger, path, { headers: confirm, body: ADD });
    assert.equal(denied.status, 403, `stranger ${path}`);
  }
  assert.equal(upstream.calls.length, 0, 'auth failures make no upstream call');
});

test('R8b target writes API: unconfirmed writes are refused before any network call', async () => {
  const token = await sign('uid-a');
  for (const headers of [{}, { 'X-Confirm': 'false' }, { 'X-Confirm': '1' }, { 'X-Confirm': 'TRUE' }, { 'X-Confirm': '' }]) {
    const applyRes = await api(token, '/api/target/todos', { headers, body: ADD });
    assert.equal(applyRes.status, 400);
    assert.equal((await applyRes.json()).error, 'confirmation_required');
    const undoRes = await api(token, '/api/target/todos/undo', { headers, body: { undoToken: 'token' } });
    assert.equal(undoRes.status, 400);
    assert.equal((await undoRes.json()).error, 'confirmation_required');
  }
  const unconfigured = await api(token, '/api/target/todos', { headers: {}, body: ADD, env: NO_TARGET_ENV });
  assert.equal(unconfigured.status, 400);
  assert.equal((await unconfigured.json()).error, 'confirmation_required');
  assert.equal(upstream.calls.length, 0, 'unconfirmed writes make no upstream call');
  assert.equal(patchCalls().length, 0);
});

test('R8b target writes API: propose returns a confirmation card without writing', async () => {
  const token = await sign('uid-a');
  const res = await api(token, '/api/target/todos/propose', { body: ADD });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  const proposal = await res.json();
  assert.equal(proposal.kind, 'target_todo');
  assert.equal(proposal.requiresConfirmation, true);
  assert.equal(proposal.action, 'add');
  assert.equal(proposal.field, 'todosByDate');
  assert.equal(proposal.key, '2026-12-16');
  assert.equal(proposal.expectedUpdateTime, TIMES[0]);
  assert.equal(proposal.preview.previous, null);
  assert.deepEqual(proposal.preview.result, {
    field: 'todosByDate', key: '2026-12-16', index: 0, item: { text: 'New task', done: false },
  });
  assert.equal(typeof proposal.preview.updatedAt, 'number');
  assert.equal(upstream.calls.length, 2);
  assert.equal(upstream.calls[0].url, 'https://oauth2.googleapis.com/token');
  assert.equal(upstream.calls[1].method, 'GET');
  const getUrl = new URL(upstream.calls[1].url);
  assert.deepEqual(getUrl.searchParams.getAll('mask.fieldPaths'), ['todosByDate', 'todosMonthly', 'updatedAt']);
  assert.equal(patchCalls().length, 0, 'propose never PATCHes');
  const text = JSON.stringify(proposal);
  assert.equal(text.includes('target-token-1'), false);
  assert.equal(text.includes(SA_KEY), false);
  assert.equal(text.includes('PRIVATE JOURNAL'), false);
  assert.equal(text.includes('journalHistory'), false);
  assert.equal(text.includes('cycles'), false);
});

test('R8b target writes API: confirmed apply writes only the allowlisted todo field and returns audit + undo token', async () => {
  const token = await sign('uid-a');
  const res = await api(token, '/api/target/todos', {
    headers: confirm,
    body: { field: 'todosByDate', key: '2026-12-15', action: 'toggle', index: 0 },
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  const body = await res.json();
  assert.equal(body.status, 'applied');
  assert.equal(body.action, 'toggle');
  assert.equal(body.field, 'todosByDate');
  assert.equal(body.key, '2026-12-15');
  assert.deepEqual(body.previous, { text: 'Read', done: false, carried: true });
  assert.deepEqual(body.result, {
    field: 'todosByDate', key: '2026-12-15', index: 0, item: { text: 'Read', done: true, carried: true },
  });
  assert.deepEqual(body.audit, {
    field: 'todosByDate',
    key: '2026-12-15',
    action: 'toggle',
    previous: { text: 'Read', done: false, carried: true },
    written: { text: 'Read', done: true, carried: true },
    updateTimeBefore: TIMES[0],
    updateTimeAfter: TIMES[1],
    updatedAt: body.audit.updatedAt,
  });
  assert.equal(typeof body.audit.updatedAt, 'number');
  assert.equal(body.undoable, true);
  assert.equal(typeof body.undoToken, 'string');

  const patches = patchCalls();
  assert.equal(patches.length, 1);
  const patchUrl = new URL(patches[0].url);
  assert.deepEqual(patchUrl.searchParams.getAll('updateMask.fieldPaths'), ['todosByDate', 'updatedAt']);
  assert.equal(patchUrl.searchParams.get('currentDocument.updateTime'), TIMES[0]);
  const patchBody = upstream.doc.fields;
  assert.deepEqual(JSON.parse(patchBody.todosByDate.stringValue)['2026-12-15'],
    [{ text: 'Read', done: true, carried: true }]);
  assert.deepEqual(JSON.parse(patchBody.todosMonthly.stringValue), { '2026-12': [{ text: 'Plan', done: false }] });
  assert.equal(patchBody.cycles.stringValue.includes('PRIVATE JOURNAL'), true, 'cycles untouched');
  assert.equal(patchBody.journalHistory.stringValue.includes('PRIVATE JOURNAL HISTORY'), true);
  assert.equal(body.audit.updatedAt, Number(patchBody.updatedAt.integerValue));

  const text = JSON.stringify(body);
  assert.equal(text.includes('target-token-1'), false);
  assert.equal(text.includes(SA_KEY), false);
  assert.equal(text.includes('PRIVATE JOURNAL'), false);
  assert.equal(text.includes('journalHistory'), false);

  // Monthly todo writes use only todosMonthly + updatedAt.
  upstream.doc = { fields: initialFields(), updateTime: TIMES[0], timeIndex: 1 };
  const monthly = await api(token, '/api/target/todos', {
    headers: confirm,
    body: { field: 'todosMonthly', key: '2026-12', action: 'add', text: 'Review' },
  });
  assert.equal(monthly.status, 200);
  const monthlyBody = await monthly.json();
  assert.deepEqual(monthlyBody.result, {
    field: 'todosMonthly', key: '2026-12', index: 1, item: { text: 'Review', done: false },
  });
  const monthlyPatch = new URL(patchCalls()[1].url);
  assert.deepEqual(monthlyPatch.searchParams.getAll('updateMask.fieldPaths'), ['todosMonthly', 'updatedAt']);
  assert.deepEqual(JSON.parse(upstream.doc.fields.todosMonthly.stringValue)['2026-12'], [
    { text: 'Plan', done: false },
    { text: 'Review', done: false },
  ]);
});

test('R8b target writes API: confirmed undo restores previous item and refuses replay or stale state', async () => {
  const token = await sign('uid-a');
  const add = await api(token, '/api/target/todos', { headers: confirm, body: ADD });
  assert.equal(add.status, 200);
  const added = await add.json();
  assert.equal(patchCalls().length, 1);
  assert.deepEqual(JSON.parse(upstream.doc.fields.todosByDate.stringValue)['2026-12-16'],
    [{ text: 'New task', done: false }]);

  const undoRes = await api(token, '/api/target/todos/undo', {
    headers: confirm, body: { undoToken: added.undoToken },
  });
  assert.equal(undoRes.status, 200);
  const undone = await undoRes.json();
  assert.equal(undone.status, 'undone');
  assert.equal(undone.field, 'todosByDate');
  assert.equal(undone.key, '2026-12-16');
  assert.deepEqual(undone.audit.previous, { text: 'New task', done: false });
  assert.equal(undone.result.item, null);
  assert.equal(undone.audit.updateTimeBefore, TIMES[1]);
  assert.equal(undone.audit.updateTimeAfter, TIMES[2]);
  assert.equal(patchCalls().length, 2);
  assert.deepEqual(JSON.parse(upstream.doc.fields.todosByDate.stringValue), {
    '2026-12-15': [{ text: 'Read', done: false, carried: true }],
  });

  // Replaying the same token is refused without another PATCH.
  const replay = await api(token, '/api/target/todos/undo', {
    headers: confirm, body: { undoToken: added.undoToken },
  });
  assert.equal(replay.status, 409);
  assert.equal((await replay.json()).error, 'target_conflict');
  assert.equal(patchCalls().length, 2);

  // A later Tracker edit makes an older undo token stale.
  const toggle = await api(token, '/api/target/todos', {
    headers: confirm,
    body: { field: 'todosByDate', key: '2026-12-15', action: 'toggle', index: 0 },
  });
  assert.equal(toggle.status, 200);
  const toggled = await toggle.json();
  assert.equal(patchCalls().length, 3);
  upstream.doc.updateTime = TIMES[5]; // Tracker edited after our toggle
  const stale = await api(token, '/api/target/todos/undo', {
    headers: confirm, body: { undoToken: toggled.undoToken },
  });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).error, 'target_conflict');
  assert.equal(patchCalls().length, 3, 'stale undo never PATCHes');

  const bad = await api(token, '/api/target/todos/undo', {
    headers: confirm, body: { undoToken: 'not-a-valid-token' },
  });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error, 'invalid_input');
});

test('R8b target writes API: malformed bodies, unknown keys and forbidden fields are refused without writes', async () => {
  const token = await sign('uid-a');
  const before = patchCalls().length;

  for (const rawBody of ['{bad', '[]', 'null', '"text"', '42']) {
    for (const path of ['/api/target/todos/propose', '/api/target/todos', '/api/target/todos/undo']) {
      const res = await api(token, path, { headers: confirm, rawBody });
      assert.equal(res.status, 400, `${path} ${rawBody}`);
      assert.equal((await res.json()).error, 'invalid_input');
    }
  }
  const wrongType = await api(token, '/api/target/todos', {
    headers: { ...confirm, 'Content-Type': 'text/plain' }, rawBody: JSON.stringify(ADD),
  });
  assert.equal(wrongType.status, 400);
  assert.equal((await wrongType.json()).error, 'invalid_input');

  const badProposeBodies = [
    { ...ADD, field: 'cycles' },
    { ...ADD, field: 'journalHistory' },
    { ...ADD, field: 'habitsHistory' },
    { ...ADD, field: 'habitsHistoryNegative' },
    { ...ADD, field: 'pastChallenges' },
    { ...ADD, field: 'updatedAt' },
    { ...ADD, field: 'todos' },
    { ...ADD, targetUid: 'someone-else' },
    { ...ADD, path: 'users/someone-else' },
    { ...ADD, projectId: 'other-project' },
    { ...ADD, expectedUpdateTime: TIMES[0] },
    { ...ADD, action: 'delete' },
    { ...ADD, key: '2026-02-30' },
    { ...ADD, text: '' },
    { field: 'todosByDate', key: '2026-12-15', action: 'toggle', index: -1 },
    { field: 'todosByDate', key: '2026-12-15', action: 'update', index: 0 },
    { field: 'todosByDate', key: '2026-12-15', action: 'toggle', index: 0, text: 'x' },
    { field: 'todosMonthly', key: '2026-12-15', action: 'add', text: 'x' },
  ];
  for (const body of badProposeBodies) {
    const res = await api(token, '/api/target/todos/propose', { body });
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal((await res.json()).error, 'invalid_input');
  }

  const badApplyBodies = [
    { ...ADD, targetUid: 'someone-else' },
    { ...ADD, path: 'users/someone-else' },
    { ...ADD, projectId: 'other-project' },
    { ...ADD, confirmed: true },
    { ...ADD, unknown: 'x' },
    { ...ADD, field: 'cycles' },
    { ...ADD, expectedUpdateTime: 'not-a-timestamp' },
    { ...ADD, expectedUpdateTime: 1800000000000 },
    { ...ADD, expectedUpdateTime: null },
    { field: 'todosByDate', key: '2026-12-15', action: 'toggle' },
  ];
  for (const body of badApplyBodies) {
    const res = await api(token, '/api/target/todos', { headers: confirm, body });
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal((await res.json()).error, 'invalid_input');
  }
  const proto = await api(token, '/api/target/todos', {
    headers: confirm,
    rawBody: '{"field":"todosByDate","key":"2026-12-15","action":"add","text":"x","__proto__":{"polluted":true}}',
  });
  assert.equal(proto.status, 400);
  assert.equal((await proto.json()).error, 'invalid_input');
  assert.equal(({}).polluted, undefined);

  for (const body of [
    {}, { undoToken: 'x', targetUid: 'someone-else' }, { undoToken: 42 }, { undoToken: '' }, { undoToken: null },
  ]) {
    const res = await api(token, '/api/target/todos/undo', { headers: confirm, body });
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal((await res.json()).error, 'invalid_input');
  }

  assert.equal(upstream.calls.length, 0, 'validation failures make no upstream call');
  assert.equal(patchCalls().length, before);

  for (const method of ['GET', 'PUT', 'PATCH', 'DELETE']) {
    for (const path of ['/api/target/todos', '/api/target/todos/propose', '/api/target/todos/undo']) {
      const res = await api(token, path, { method });
      assert.equal(res.status, 405, `${method} ${path}`);
    }
  }
});

test('R8b target writes API: missing credentials return 503 target_not_configured without upstream calls', async () => {
  const token = await sign('uid-a');
  const cases = [
    ['/api/target/todos/propose', ADD, {}],
    ['/api/target/todos', ADD, confirm],
    ['/api/target/todos/undo', { undoToken: 'garbage' }, confirm],
  ];
  for (const [path, body, extra] of cases) {
    const res = await api(token, path, { env: NO_TARGET_ENV, body, headers: extra });
    assert.equal(res.status, 503, path);
    const parsed = await res.json();
    assert.equal(parsed.error, 'target_not_configured');
    assert.equal(JSON.stringify(parsed).includes('tracker-854c4'), false);
  }
  assert.equal(upstream.calls.length, 0);
});

test('R8b target writes API: stale proposals, conflicts and upstream failures map to safe error codes', async () => {
  const token = await sign('uid-a');

  const stale = await api(token, '/api/target/todos', {
    headers: confirm,
    body: { ...ADD, expectedUpdateTime: '2026-12-15T09:59:59.999Z' },
  });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).error, 'target_conflict');
  assert.equal(patchCalls().length, 0, 'stale proposal never PATCHes');

  const fresh = await api(token, '/api/target/todos', {
    headers: confirm,
    body: { ...ADD, expectedUpdateTime: TIMES[0] },
  });
  assert.equal(fresh.status, 200);
  assert.equal(patchCalls().length, 1);
  upstream.doc.updateTime = TIMES[1];

  upstream.patchResponder = async () => new Response(JSON.stringify({
    error: { code: 400, status: 'FAILED_PRECONDITION', message: 'secret detail' },
  }), { status: 400 });
  const conflict = await api(token, '/api/target/todos', { headers: confirm, body: { ...ADD, key: '2026-12-17' } });
  assert.equal(conflict.status, 409);
  const conflictBody = await conflict.json();
  assert.equal(conflictBody.error, 'target_conflict');
  assert.equal(JSON.stringify(conflictBody).includes('secret'), false);

  upstream.patchResponder = async () => new Response('conflict', { status: 409 });
  const conflict409 = await api(token, '/api/target/todos', { headers: confirm, body: { ...ADD, key: '2026-12-17' } });
  assert.equal(conflict409.status, 409);
  assert.equal((await conflict409.json()).error, 'target_conflict');
  upstream.patchResponder = null;

  const cases = [
    [async () => new Response('missing', { status: 404 }), 404, 'target_not_found'],
    [async () => new Response('denied', { status: 403 }), 502, 'target_auth_failed'],
    [async () => new Response('denied', { status: 401 }), 502, 'target_auth_failed'],
    [async () => new Response('down', { status: 503 }), 502, 'target_unavailable'],
    [async () => new Response('not json', { status: 200 }), 502, 'target_unavailable'],
    [async () => new Response(JSON.stringify({ fields: 'bad', updateTime: TIMES[0] }), { status: 200 }), 502, 'target_unavailable'],
    [async () => { throw new Error('network secret detail'); }, 502, 'target_unavailable'],
  ];
  for (const [responder, status, code] of cases) {
    upstream.getResponder = responder;
    const res = await api(token, '/api/target/todos', { headers: confirm, body: { ...ADD, key: '2026-12-17' } });
    assert.equal(res.status, status, code);
    const body = await res.json();
    assert.equal(body.error, code);
    assert.equal(JSON.stringify(body).includes('secret'), false);
  }
  upstream.getResponder = null;

  upstream.tokenResponder = async () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
  const authRes = await api(token, '/api/target/todos', { headers: confirm, body: { ...ADD, key: '2026-12-17' } });
  assert.equal(authRes.status, 502);
  assert.equal((await authRes.json()).error, 'target_auth_failed');
});
