// R8b Target Firestore write client tests. Mocked Firestore REST responses
// only: GET latest document with updateTime, preconditioned PATCH with
// updateMask, 409 conflict mapping, strict write allowlist, signed undo tokens,
// undo/replay protection and missing configuration. No live Firebase calls.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  TargetError,
  TARGET_WRITE_READ_FIELDS,
  fetchTargetTodoSnapshot,
  patchTargetTodo,
  signTargetUndoToken,
  verifyTargetUndoToken,
  proposeTargetTodo,
  applyTargetTodo,
  undoTargetTodo,
} from '../../worker/src/target/writes.js';
import { TARGET_TOKEN_URL } from '../../worker/src/target/auth.js';

const PROJECT = 'tracker-854c4';
const TARGET_UID = 'target-user-1';
const T1 = '2026-12-15T10:00:00.000Z';
const T2 = '2026-12-15T10:00:01.000Z';
const T3 = '2026-12-15T10:00:02.000Z';
const T4 = '2026-12-15T10:00:03.000Z';
const T5 = '2026-12-15T10:00:04.000Z';
const NOW = 1_800_000_000_500;

const PEM_BEGIN = ['-----BEGIN', 'PRIVATE', 'KEY-----'].join(' ');
const PEM_END = ['-----END', 'PRIVATE', 'KEY-----'].join(' ');
async function makePem() {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const pkcs8 = await crypto.subtle.exportKey('pkcs8', pair.privateKey);
  return `${PEM_BEGIN}\n${Buffer.from(pkcs8).toString('base64').match(/.{1,64}/g).join('\n')}\n${PEM_END}\n`;
}
const PRIVATE_KEY = await makePem();
const OTHER_PRIVATE_KEY = await makePem();
const ENV = {
  TARGET_PROJECT_ID: PROJECT,
  TARGET_UID,
  TARGET_SERVICE_ACCOUNT_JSON: JSON.stringify({
    client_email: 'vortex-writer@tracker-854c4.iam.gserviceaccount.com',
    private_key: PRIVATE_KEY,
    token_uri: TARGET_TOKEN_URL,
  }),
};

const s = (value) => ({ stringValue: value });
const i = (value) => ({ integerValue: String(value) });
const errCode = (code) => (error) => error instanceof TargetError && error.code === code;
const DOC_URL = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/users/${TARGET_UID}`;
const tokenResponse = () => new Response(JSON.stringify({ access_token: 'target-access-token', expires_in: 3600 }), { status: 200 });

function baseFields() {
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

function docResponse(updateTime, fields) {
  return new Response(JSON.stringify({
    name: `projects/${PROJECT}/databases/(default)/documents/users/${TARGET_UID}`,
    fields,
    updateTime,
  }), { status: 200 });
}

test('R8b writes: snapshot GET requests only write-relevant fields and returns updateTime plus todo maps', async () => {
  assert.deepEqual([...TARGET_WRITE_READ_FIELDS], ['todosByDate', 'todosMonthly', 'updatedAt']);
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return docResponse(T1, baseFields());
  };
  const snapshot = await fetchTargetTodoSnapshot({
    projectId: PROJECT, targetUid: TARGET_UID, accessToken: 'target-access-token', fetchImpl,
  });
  assert.equal(snapshot.updateTime, T1);
  assert.deepEqual(snapshot.todosByDate, { '2026-12-15': [{ text: 'Read', done: false, carried: true }] });
  assert.deepEqual(snapshot.todosMonthly, { '2026-12': [{ text: 'Plan', done: false }] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.body, undefined);
  assert.equal(calls[0].init.headers.Authorization, 'Bearer target-access-token');
  const url = new URL(calls[0].url);
  assert.equal(url.origin + url.pathname, DOC_URL);
  assert.deepEqual(url.searchParams.getAll('mask.fieldPaths'), ['todosByDate', 'todosMonthly', 'updatedAt']);
  assert.equal(calls[0].url.includes('journalHistory'), false);
  assert.equal(calls[0].url.includes('cycles'), false);
  const text = JSON.stringify(snapshot);
  assert.equal(text.includes('PRIVATE JOURNAL'), false);
  assert.equal(text.includes('journalHistory'), false);
  assert.equal(text.includes('cycles'), false);
  assert.equal(text.includes('target-access-token'), false);

  const missing = await fetchTargetTodoSnapshot({
    projectId: PROJECT, targetUid: TARGET_UID, accessToken: 'target-access-token',
    fetchImpl: async () => docResponse(T1, {}),
  });
  assert.deepEqual(missing, { updateTime: T1, todosByDate: {}, todosMonthly: {} });
});

test('R8b writes: snapshot maps HTTP, malformed document and network failures safely', async () => {
  const base = { projectId: PROJECT, targetUid: TARGET_UID, accessToken: 'target-access-token' };
  for (const [response, code] of [
    [new Response('missing', { status: 404 }), 'not_found'],
    [new Response('unauthorized', { status: 401 }), 'auth_failed'],
    [new Response('forbidden', { status: 403 }), 'auth_failed'],
    [new Response('down', { status: 503 }), 'unavailable'],
    [new Response('not json', { status: 200 }), 'invalid_response'],
    [new Response(JSON.stringify({ fields: null, updateTime: T1 }), { status: 200 }), 'invalid_response'],
    [new Response(JSON.stringify({ fields: {}, updateTime: 'not-a-timestamp' }), { status: 200 }), 'invalid_response'],
    [new Response(JSON.stringify({ fields: [], updateTime: T1 }), { status: 200 }), 'invalid_response'],
    [new Response(JSON.stringify({ fields: { todosByDate: s('{bad') }, updateTime: T1 }), { status: 200 }), 'invalid_response'],
  ]) {
    await assert.rejects(
      fetchTargetTodoSnapshot({ ...base, fetchImpl: async () => response }),
      (error) => error instanceof TargetError && error.code === code,
    );
  }
  await assert.rejects(
    fetchTargetTodoSnapshot({ ...base, fetchImpl: async () => { throw new Error('network secret'); } }),
    (error) => error instanceof TargetError && error.code === 'unavailable' && !error.message.includes('secret'),
  );
  for (const bad of [
    { ...base, projectId: '../other' },
    { ...base, targetUid: 'users/other' },
    { ...base, accessToken: '' },
    { ...base, fetchImpl: null },
  ]) {
    await assert.rejects(fetchTargetTodoSnapshot(bad), errCode('not_configured'));
  }
});

test('R8b writes: PATCH sends only allowlisted fields with updateMask and updateTime precondition', async () => {
  const calls = [];
  const map = { '2026-12-15': [{ text: 'Read', done: true, carried: true }] };
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return docResponse(T2, baseFields());
  };
  const result = await patchTargetTodo({
    projectId: PROJECT,
    targetUid: TARGET_UID,
    accessToken: 'target-access-token',
    field: 'todosByDate',
    map,
    updatedAt: NOW,
    updateTime: T1,
    fetchImpl,
  });
  assert.equal(result.updateTime, T2);
  assert.equal(calls.length, 1);
  const { url, init } = calls[0];
  assert.equal(init.method, 'PATCH');
  assert.equal(init.headers.Authorization, 'Bearer target-access-token');
  assert.match(init.headers['Content-Type'], /application\/json/);
  const parsed = new URL(url);
  assert.equal(parsed.origin + parsed.pathname, DOC_URL);
  assert.deepEqual(parsed.searchParams.getAll('updateMask.fieldPaths'), ['todosByDate', 'updatedAt']);
  assert.equal(parsed.searchParams.get('currentDocument.updateTime'), T1);
  const body = JSON.parse(init.body);
  assert.deepEqual(Object.keys(body.fields).sort(), ['todosByDate', 'updatedAt']);
  assert.deepEqual(JSON.parse(body.fields.todosByDate.stringValue), map);
  assert.deepEqual(body.fields.updatedAt, { integerValue: String(NOW) });
  assert.equal(init.body.includes('cycles'), false);
  assert.equal(init.body.includes('journalHistory'), false);
});

test('R8b writes: PATCH maps precondition failures to conflict and other failures safely', async () => {
  const base = {
    projectId: PROJECT,
    targetUid: TARGET_UID,
    accessToken: 'target-access-token',
    field: 'todosByDate',
    map: {},
    updatedAt: NOW,
    updateTime: T1,
  };
  for (const response of [
    new Response(JSON.stringify({ error: { code: 400, message: 'secret precondition detail', status: 'FAILED_PRECONDITION' } }), { status: 400 }),
    new Response(JSON.stringify({ error: { code: 409, message: 'secret aborted detail', status: 'ABORTED' } }), { status: 409 }),
    new Response('conflict', { status: 409 }),
  ]) {
    await assert.rejects(
      patchTargetTodo({ ...base, fetchImpl: async () => response }),
      (error) => error instanceof TargetError && error.code === 'conflict'
        && !error.message.includes('secret') && !error.message.includes('PRIVATE'),
    );
  }
  for (const [response, code] of [
    [new Response(JSON.stringify({ error: { code: 400, status: 'INVALID_ARGUMENT' } }), { status: 400 }), 'invalid_response'],
    [new Response('missing', { status: 404 }), 'not_found'],
    [new Response('denied', { status: 403 }), 'auth_failed'],
    [new Response('unauthorized', { status: 401 }), 'auth_failed'],
    [new Response('down', { status: 503 }), 'unavailable'],
    [new Response('not json', { status: 200 }), 'invalid_response'],
    [new Response(JSON.stringify({ updateTime: 'bad' }), { status: 200 }), 'invalid_response'],
  ]) {
    await assert.rejects(
      patchTargetTodo({ ...base, fetchImpl: async () => response }),
      errCode(code),
    );
  }
  await assert.rejects(
    patchTargetTodo({ ...base, fetchImpl: async () => { throw new Error('network secret detail'); } }),
    errCode('unavailable'),
  );

  let called = false;
  const fetchImpl = async () => { called = true; return docResponse(T2, {}); };
  for (const field of ['cycles', 'habitsHistory', 'habitsHistoryNegative', 'journalHistory', 'pastChallenges', 'updatedAt', 'todos']) {
    await assert.rejects(
      patchTargetTodo({ ...base, field, fetchImpl }),
      errCode('invalid_input'),
      field,
    );
  }
  await assert.rejects(
    patchTargetTodo({ ...base, updateTime: 'bad', fetchImpl }),
    errCode('invalid_input'),
  );
  await assert.rejects(
    patchTargetTodo({ ...base, updatedAt: -1, fetchImpl }),
    errCode('invalid_input'),
  );
  await assert.rejects(
    patchTargetTodo({ ...base, targetUid: '../other', fetchImpl }),
    errCode('not_configured'),
  );
  assert.equal(called, false, 'invalid write arguments never reach Target');
});

test('R8b writes: signed undo tokens are bound to config and reject tampering', async () => {
  const payload = {
    v: 1,
    afterUpdateTime: T2,
    undoPlan: {
      kind: 'restore_item',
      field: 'todosByDate',
      key: '2026-12-15',
      index: 0,
      previous: { text: 'Read', done: false },
      written: { text: 'Read', done: true },
    },
  };
  const parts = { privateKey: PRIVATE_KEY, projectId: PROJECT, targetUid: TARGET_UID };
  const token = await signTargetUndoToken(payload, parts);
  assert.equal(typeof token, 'string');
  assert.deepEqual(await verifyTargetUndoToken(token, parts), payload);
  assert.equal(token.includes(PRIVATE_KEY), false);
  assert.equal(token.includes(PROJECT), false);
  assert.equal(token.includes(TARGET_UID), false);

  await assert.rejects(
    verifyTargetUndoToken(`${token}x`, parts),
    errCode('invalid_input'),
  );
  for (const badParts of [
    { ...parts, privateKey: OTHER_PRIVATE_KEY },
    { ...parts, projectId: 'other-project' },
    { ...parts, targetUid: 'other-user' },
  ]) {
    await assert.rejects(verifyTargetUndoToken(token, badParts), errCode('invalid_input'));
  }
  for (const bad of ['', 'x', 'a.b', 'not_base64!!.sig', `${'a'.repeat(40_000)}.b`]) {
    await assert.rejects(verifyTargetUndoToken(bad, parts), errCode('invalid_input'));
  }
  await assert.rejects(
    verifyTargetUndoToken(await signTargetUndoToken({ ...payload, undoPlan: { ...payload.undoPlan, field: 'cycles' } }, parts), parts),
    errCode('invalid_input'),
  );
  await assert.rejects(signTargetUndoToken(payload, { ...parts, privateKey: '' }), errCode('not_configured'));
});

test('R8b writes: propose reads latest Target and never writes', async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const target = String(url);
    calls.push({ target, method: init.method ?? 'GET' });
    if (target === TARGET_TOKEN_URL) {
      assert.equal(init.method, 'POST');
      return tokenResponse();
    }
    assert.ok(target.startsWith(`${DOC_URL}?`));
    assert.equal(init.method, 'GET');
    return docResponse(T1, baseFields());
  };
  const proposal = await proposeTargetTodo(ENV, {
    field: 'todosByDate', key: '2026-12-16', action: 'add', text: 'New task',
  }, { fetchImpl, now: NOW });
  assert.equal(proposal.requiresConfirmation, true);
  assert.equal(proposal.kind, 'target_todo');
  assert.equal(proposal.action, 'add');
  assert.equal(proposal.field, 'todosByDate');
  assert.equal(proposal.key, '2026-12-16');
  assert.equal(proposal.expectedUpdateTime, T1);
  assert.equal(proposal.preview.previous, null);
  assert.deepEqual(proposal.preview.result, {
    field: 'todosByDate', key: '2026-12-16', index: 0, item: { text: 'New task', done: false },
  });
  assert.equal(proposal.preview.updatedAt, NOW);
  assert.equal(calls.length, 2);
  assert.equal(calls.some((call) => call.method === 'PATCH'), false);
  const text = JSON.stringify(proposal);
  assert.equal(text.includes('target-access-token'), false);
  assert.equal(text.includes(PRIVATE_KEY), false);
  assert.equal(text.includes('PRIVATE JOURNAL'), false);
});

test('R8b writes: apply PATCHes with updateTime precondition, returns audit and undo token, and undo restores the item', async () => {
  let doc = { fields: baseFields(), updateTime: T1 };
  let patchCount = 0;
  const times = [T2, T3, T4, T5];
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const target = String(url);
    const method = init.method ?? 'GET';
    calls.push({ target, method, init });
    if (target === TARGET_TOKEN_URL) return tokenResponse();
    const parsed = new URL(target);
    assert.equal(parsed.origin + parsed.pathname, DOC_URL);
    if (method === 'GET') return docResponse(doc.updateTime, doc.fields);
    assert.equal(method, 'PATCH');
    if (parsed.searchParams.get('currentDocument.updateTime') !== doc.updateTime) {
      return new Response(JSON.stringify({ error: { code: 400, status: 'FAILED_PRECONDITION' } }), { status: 400 });
    }
    const body = JSON.parse(init.body);
    const mask = parsed.searchParams.getAll('updateMask.fieldPaths');
    assert.deepEqual(mask.sort(), ['todosByDate', 'updatedAt']);
    assert.deepEqual(Object.keys(body.fields).sort(), ['todosByDate', 'updatedAt']);
    for (const field of mask) doc.fields[field] = body.fields[field];
    patchCount += 1;
    doc.updateTime = times[patchCount - 1];
    return docResponse(doc.updateTime, doc.fields);
  };

  const applied = await applyTargetTodo(ENV, {
    field: 'todosByDate', key: '2026-12-16', action: 'add', text: 'New task',
  }, { fetchImpl, now: NOW, expectedUpdateTime: T1 });
  assert.equal(applied.status, 'applied');
  assert.equal(applied.action, 'add');
  assert.equal(applied.previous, null);
  assert.deepEqual(applied.result, {
    field: 'todosByDate', key: '2026-12-16', index: 0, item: { text: 'New task', done: false },
  });
  assert.deepEqual(applied.audit, {
    field: 'todosByDate',
    key: '2026-12-16',
    action: 'add',
    previous: null,
    written: { text: 'New task', done: false },
    updateTimeBefore: T1,
    updateTimeAfter: T2,
    updatedAt: NOW,
  });
  assert.equal(applied.undoable, true);
  assert.equal(typeof applied.undoToken, 'string');
  assert.equal(patchCount, 1);
  const afterAdd = JSON.parse(doc.fields.todosByDate.stringValue);
  assert.deepEqual(afterAdd['2026-12-15'], [{ text: 'Read', done: false, carried: true }]);
  assert.deepEqual(afterAdd['2026-12-16'], [{ text: 'New task', done: false }]);
  assert.equal(doc.fields.cycles.stringValue.includes('PRIVATE JOURNAL'), true, 'cycles untouched');
  assert.equal(doc.fields.journalHistory.stringValue.includes('PRIVATE JOURNAL HISTORY'), true);
  assert.equal(doc.fields.updatedAt.integerValue, String(NOW));
  const text = JSON.stringify(applied);
  assert.equal(text.includes('target-access-token'), false);
  assert.equal(text.includes(PRIVATE_KEY), false);
  assert.equal(text.includes('PRIVATE JOURNAL'), false);

  const toggled = await applyTargetTodo(ENV, {
    field: 'todosByDate', key: '2026-12-15', action: 'toggle', index: 0,
  }, { fetchImpl, now: NOW + 1 });
  assert.deepEqual(toggled.previous, { text: 'Read', done: false, carried: true });
  assert.deepEqual(toggled.result.item, { text: 'Read', done: true, carried: true });
  assert.equal(toggled.audit.updateTimeBefore, T2);
  assert.equal(toggled.audit.updateTimeAfter, T3);

  const updated = await applyTargetTodo(ENV, {
    field: 'todosByDate', key: '2026-12-15', action: 'update', index: 0, text: 'Read more',
  }, { fetchImpl, now: NOW + 2 });
  assert.deepEqual(updated.previous, { text: 'Read', done: true, carried: true });
  assert.deepEqual(updated.result.item, { text: 'Read more', done: true, carried: true });
  assert.equal(updated.audit.updateTimeAfter, T4);

  const undone = await undoTargetTodo(ENV, updated.undoToken, { fetchImpl, now: NOW + 3 });
  assert.equal(undone.status, 'undone');
  assert.equal(undone.field, 'todosByDate');
  assert.equal(undone.key, '2026-12-15');
  assert.deepEqual(undone.audit.previous, { text: 'Read more', done: true, carried: true });
  assert.deepEqual(undone.result.item, { text: 'Read', done: true, carried: true });
  assert.equal(undone.audit.updateTimeBefore, T4);
  assert.equal(undone.audit.updateTimeAfter, T5);
  assert.ok(patchCount >= 4);
  assert.deepEqual(
    JSON.parse(doc.fields.todosByDate.stringValue)['2026-12-15'][0],
    { text: 'Read', done: true, carried: true },
  );
  const patchesBeforeReplay = patchCount;
  await assert.rejects(
    undoTargetTodo(ENV, updated.undoToken, { fetchImpl, now: NOW + 4 }),
    errCode('conflict'),
  );
  assert.equal(patchCount, patchesBeforeReplay, 'replayed undo never writes');

  // Undo of add removes the added item and restores the original map.
  doc = { fields: baseFields(), updateTime: T1 };
  patchCount = 0;
  const added = await applyTargetTodo(ENV, {
    field: 'todosByDate', key: '2026-12-16', action: 'add', text: 'Temporary',
  }, { fetchImpl, now: NOW + 5 });
  const undoAdd = await undoTargetTodo(ENV, added.undoToken, { fetchImpl, now: NOW + 6 });
  assert.equal(undoAdd.status, 'undone');
  assert.deepEqual(undoAdd.audit.previous, { text: 'Temporary', done: false });
  assert.equal(undoAdd.result.item, null);
  assert.deepEqual(JSON.parse(doc.fields.todosByDate.stringValue), {
    '2026-12-15': [{ text: 'Read', done: false, carried: true }],
  });
});

test('R8b writes: stale proposal, concurrent edit conflict and changed Target refuse writes', async () => {
  let doc = { fields: baseFields(), updateTime: T3 };
  let patches = 0;
  let failPatch = false;
  const fetchImpl = async (url, init = {}) => {
    if (String(url) === TARGET_TOKEN_URL) return tokenResponse();
    const method = init.method ?? 'GET';
    if (method === 'GET') return docResponse(doc.updateTime, doc.fields);
    patches += 1;
    if (failPatch) {
      return new Response(JSON.stringify({ error: { code: 400, status: 'FAILED_PRECONDITION' } }), { status: 400 });
    }
    return docResponse(T4, doc.fields);
  };
  await assert.rejects(
    applyTargetTodo(ENV, {
      field: 'todosByDate', key: '2026-12-16', action: 'add', text: 'New',
    }, { fetchImpl, expectedUpdateTime: T1 }),
    errCode('conflict'),
  );
  assert.equal(patches, 0, 'stale proposal never PATCHes');

  failPatch = true;
  await assert.rejects(
    applyTargetTodo(ENV, {
      field: 'todosByDate', key: '2026-12-16', action: 'add', text: 'New',
    }, { fetchImpl }),
    errCode('conflict'),
  );
  assert.equal(patches, 1, 'precondition failure maps to conflict');

  doc = { fields: baseFields(), updateTime: T1 };
  failPatch = false;
  patches = 0;
  const applied = await applyTargetTodo(ENV, {
    field: 'todosByDate', key: '2026-12-16', action: 'add', text: 'New',
  }, { fetchImpl });
  assert.equal(patches, 1);
  doc = { fields: baseFields(), updateTime: T2 }; // someone edited Tracker after our write
  await assert.rejects(
    undoTargetTodo(ENV, applied.undoToken, { fetchImpl }),
    errCode('conflict'),
  );
  assert.equal(patches, 1, 'stale undo never PATCHes');
});

test('R8b writes: missing credentials fail closed before any network call', async () => {
  let called = false;
  const fetchImpl = async () => { called = true; throw new Error('must not call'); };
  const operation = { field: 'todosByDate', key: '2026-12-15', action: 'add', text: 'Read' };
  await assert.rejects(proposeTargetTodo({}, operation, { fetchImpl }), errCode('not_configured'));
  await assert.rejects(applyTargetTodo({}, operation, { fetchImpl }), errCode('not_configured'));
  await assert.rejects(undoTargetTodo({}, 'token', { fetchImpl }), errCode('not_configured'));
  await assert.rejects(proposeTargetTodo(ENV, { ...operation, field: 'cycles' }, { fetchImpl }), errCode('invalid_input'));
  await assert.rejects(undoTargetTodo(ENV, 'garbage', { fetchImpl }), errCode('invalid_input'));
  assert.equal(called, false);
});

test('R8b writes: token exchange failure prevents any Firestore GET or PATCH', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
  };
  await assert.rejects(
    applyTargetTodo(ENV, {
      field: 'todosByDate', key: '2026-12-15', action: 'add', text: 'Read',
    }, { fetchImpl }),
    errCode('auth_failed'),
  );
  assert.deepEqual(calls, [TARGET_TOKEN_URL]);
});
