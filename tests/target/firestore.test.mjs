// R8a Target Firestore read-only client tests.
// Mocked Firestore REST responses only: allowlist filtering, JSON-string
// parsing edge cases, privacy redaction (journalHistory and day.journal),
// strict GET-only access, user/uid scoping and failure paths.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  TargetError,
  TARGET_PROFILE_FIELDS,
  TARGET_REDACTED_FIELDS,
  parseTargetDocument,
  fetchTargetDocument,
  readTargetProfile,
} from '../../worker/src/target/firestore.js';

const enc = new TextEncoder();
const b64url = (bytes) => Buffer.from(bytes).toString('base64url');
const b64urlJson = (value) => b64url(enc.encode(JSON.stringify(value)));

const pair = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true,
  ['sign', 'verify'],
);
const PEM_BEGIN = ['-----BEGIN', 'PRIVATE', 'KEY-----'].join(' ');
const PEM_END = ['-----END', 'PRIVATE', 'KEY-----'].join(' ');
const pkcs8 = await crypto.subtle.exportKey('pkcs8', pair.privateKey);
const PRIVATE_KEY = `${PEM_BEGIN}\n${Buffer.from(pkcs8).toString('base64').match(/.{1,64}/g).join('\n')}\n${PEM_END}\n`;
const ENV = {
  TARGET_PROJECT_ID: 'tracker-854c4',
  TARGET_UID: 'target-user-1',
  TARGET_SERVICE_ACCOUNT_JSON: JSON.stringify({
    client_email: 'reader@tracker-854c4.iam.gserviceaccount.com',
    private_key: PRIVATE_KEY,
    token_uri: 'https://oauth2.googleapis.com/token',
  }),
};

const s = (value) => ({ stringValue: value });
const i = (value) => ({ integerValue: String(value) });

const CYCLES = [{
  id: 'c1',
  archived: false,
  startDate: '2026-12-01',
  endDate: '2026-12-31',
  archivedAt: null,
  days: [{
    day: 1,
    date: '2026-12-01',
    water: 8,
    steps: 10000,
    sleep: 7,
    pushups: 30,
    caffeine: 2,
    mood: 4,
    habits: [true, false],
    habitsNegative: [false],
    journal: 'PRIVATE JOURNAL TEXT',
    todos: [{ text: 'Read', done: true }],
  }],
}];

const FULL_FIELDS = {
  challengeStartDate: s('2026-12-01'),
  cycleArchivedStartDate: s('2026-11-01'),
  cycleModel: s('calendar-v1'),
  cycles: s(JSON.stringify(CYCLES)),
  habits: s(JSON.stringify(['Read', 'Train'])),
  habitsHistory: s(JSON.stringify([[true, false], [false, true]])),
  habitsNegative: s(JSON.stringify(['Sugar'])),
  habitsHistoryNegative: s(JSON.stringify([[false], [true]])),
  journalHistory: s(JSON.stringify({ '2026-12-01': 'PRIVATE JOURNAL HISTORY' })),
  missionHistory: s('mission-log'),
  missionPoints: s('12'),
  missionTotal: s('100'),
  caffeineHistory: s(JSON.stringify([2, 1])),
  moodHistory: s(JSON.stringify([4, 3])),
  pushupsHistory: s(JSON.stringify([30, 20])),
  sleepHistory: s(JSON.stringify([7, 6.5])),
  stepsHistory: s(JSON.stringify([10000, 9000])),
  waterHistory: s(JSON.stringify([8, 7])),
  pastChallenges: s(JSON.stringify([{ label: 'No sugar', score: 10, detail: 'ok', date: '2026-11-01', startDate: '2026-10-01' }])),
  todos: s(JSON.stringify({ '2026-12-01': [{ text: 'Read', done: true, carried: false }] })),
  todosByDate: s(JSON.stringify({ '2026-12-01': [{ text: 'Read', done: true, carried: true }] })),
  todosMonthly: s(JSON.stringify({ '2026-12': [{ text: 'Plan', done: false }] })),
  todosLegacy: s('legacy-todos'),
  todosMigrated: s('true'),
  updatedAt: i(1_800_000_000_000),
  unknownField: s('IGNORED UNKNOWN'),
};

const authTokenFetch = (overrides = {}) => async (url, init = {}) => {
  if (String(url) === 'https://oauth2.googleapis.com/token') {
    return new Response(JSON.stringify({ access_token: 'target-token-1', expires_in: 3600 }), { status: 200 });
  }
  if (overrides.onDocument) return overrides.onDocument(url, init);
  assert.fail(`unexpected outbound fetch: ${url}`);
};

test('R8a firestore: allowlist matches the verified schema and excludes private journal fields', () => {
  for (const field of [
    'challengeStartDate', 'cycleArchivedStartDate', 'cycleModel', 'cycles', 'habits',
    'habitsHistory', 'habitsNegative', 'habitsHistoryNegative', 'missionHistory',
    'missionPoints', 'missionTotal', 'caffeineHistory', 'moodHistory', 'pushupsHistory',
    'sleepHistory', 'stepsHistory', 'waterHistory', 'pastChallenges', 'todos',
    'todosByDate', 'todosMonthly', 'todosLegacy', 'todosMigrated', 'updatedAt',
  ]) {
    assert.ok(TARGET_PROFILE_FIELDS.includes(field), field);
  }
  assert.equal(TARGET_PROFILE_FIELDS.includes('journalHistory'), false);
  assert.equal(TARGET_PROFILE_FIELDS.includes('unknownField'), false);
  assert.ok(TARGET_REDACTED_FIELDS.includes('journalHistory'));
  assert.equal(Object.isFrozen(TARGET_PROFILE_FIELDS), true);
});

test('R8a firestore: parses all allowlisted fields and redacts journal data', () => {
  const profile = parseTargetDocument({ name: 'projects/tracker-854c4/databases/(default)/documents/users/target-user-1', fields: FULL_FIELDS });
  assert.equal(profile.challengeStartDate, '2026-12-01');
  assert.equal(profile.cycleArchivedStartDate, '2026-11-01');
  assert.equal(profile.cycleModel, 'calendar-v1');
  assert.equal(profile.cycles.length, 1);
  assert.equal(profile.cycles[0].id, 'c1');
  assert.equal(profile.cycles[0].days[0].water, 8);
  assert.deepEqual(profile.cycles[0].days[0].habits, [true, false]);
  assert.deepEqual(profile.cycles[0].days[0].todos, [{ text: 'Read', done: true }]);
  assert.deepEqual(profile.habits, ['Read', 'Train']);
  assert.deepEqual(profile.habitsHistory, [[true, false], [false, true]]);
  assert.deepEqual(profile.habitsNegative, ['Sugar']);
  assert.deepEqual(profile.habitsHistoryNegative, [[false], [true]]);
  assert.equal(profile.missionHistory, 'mission-log');
  assert.equal(profile.missionPoints, '12');
  assert.equal(profile.missionTotal, '100');
  assert.deepEqual(profile.caffeineHistory, [2, 1]);
  assert.deepEqual(profile.sleepHistory, [7, 6.5]);
  assert.deepEqual(profile.pastChallenges, [{ label: 'No sugar', score: 10, detail: 'ok', date: '2026-11-01', startDate: '2026-10-01' }]);
  assert.deepEqual(profile.todos, { '2026-12-01': [{ text: 'Read', done: true, carried: false }] });
  assert.deepEqual(profile.todosByDate, { '2026-12-01': [{ text: 'Read', done: true, carried: true }] });
  assert.deepEqual(profile.todosMonthly, { '2026-12': [{ text: 'Plan', done: false }] });
  assert.equal(profile.todosLegacy, 'legacy-todos');
  assert.equal(profile.todosMigrated, 'true');
  assert.equal(profile.updatedAt, 1_800_000_000_000);

  const text = JSON.stringify(profile);
  assert.equal('journalHistory' in profile, false);
  assert.equal(text.includes('PRIVATE JOURNAL'), false);
  assert.equal(text.includes('IGNORED UNKNOWN'), false);
  assert.equal('journal' in profile.cycles[0].days[0], false);
  assert.equal('unknownField' in profile, false);
});

test('R8a firestore: malformed JSON strings and wrong field types are dropped, not exposed', () => {
  const profile = parseTargetDocument({
    fields: {
      cycleModel: s('calendar-v1'),
      cycles: s('{bad json'),
      habits: s('{"not":"an array"}'),
      caffeineHistory: s('[1, "x", 3]'),
      updatedAt: { timestampValue: '2026-12-01T00:00:00Z' },
      challengeStartDate: i(123),
      pastChallenges: s('[{"label":1,"score":"x","detail":5,"date":true,"startDate":null}]'),
      todos: s(JSON.stringify({ bad: 'not-array', ok: [{ text: 'x' }, { nope: true }] })),
    },
  });
  assert.equal(profile.cycleModel, 'calendar-v1');
  assert.equal('cycles' in profile, false);
  assert.equal('habits' in profile, false);
  assert.deepEqual(profile.caffeineHistory, [1, 3]);
  assert.equal('updatedAt' in profile, false);
  assert.equal('challengeStartDate' in profile, false);
  assert.deepEqual(profile.pastChallenges, [{ label: '', score: 0, detail: '', date: '', startDate: '' }]);
  assert.deepEqual(profile.todos, { ok: [{ text: 'x', done: false }] });
});

test('R8a firestore: invalid document shapes fail closed with invalid_response', () => {
  for (const bad of [null, [], 'text', {}, { fields: [] }, { fields: 'x' }, { fields: { updatedAt: 'plain' } }]) {
    assert.throws(
      () => parseTargetDocument(bad),
      (error) => error instanceof TargetError && error.code === 'invalid_response',
      JSON.stringify(bad),
    );
  }
});

test('R8a firestore: fetchTargetDocument sends one GET with the allowlist mask and no write method', async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({
      name: 'projects/tracker-854c4/databases/(default)/documents/users/target-user-1',
      fields: FULL_FIELDS,
    }), { status: 200 });
  };
  const profile = await fetchTargetDocument({
    projectId: 'tracker-854c4', targetUid: 'target-user-1', accessToken: 'target-token-1', fetchImpl,
  });
  assert.equal(profile.cycleModel, 'calendar-v1');
  assert.equal(calls.length, 1);
  const { url, init } = calls[0];
  assert.equal(init.method, 'GET');
  assert.equal(init.body, undefined);
  assert.equal(init.headers.Authorization, 'Bearer target-token-1');
  const parsed = new URL(url);
  assert.equal(parsed.origin + parsed.pathname,
    'https://firestore.googleapis.com/v1/projects/tracker-854c4/databases/(default)/documents/users/target-user-1');
  assert.equal(parsed.hostname, 'firestore.googleapis.com');
  assert.equal(parsed.protocol, 'https:');
  const mask = parsed.searchParams.getAll('mask.fieldPaths');
  assert.ok(mask.length > 0);
  assert.equal(mask.includes('journalHistory'), false);
  assert.equal(mask.includes('unknownField'), false);
  for (const field of TARGET_PROFILE_FIELDS) assert.ok(mask.includes(field), field);
});

test('R8a firestore: fetchTargetDocument maps HTTP and network failures safely', async () => {
  const base = { projectId: 'tracker-854c4', targetUid: 'target-user-1', accessToken: 'token' };
  const cases = [
    [new Response('missing', { status: 404 }), 'not_found'],
    [new Response('unauthorized', { status: 401 }), 'auth_failed'],
    [new Response('forbidden', { status: 403 }), 'auth_failed'],
    [new Response('down', { status: 503 }), 'unavailable'],
    [new Response('not json', { status: 200 }), 'invalid_response'],
    [new Response(JSON.stringify({ error: 'weird' }), { status: 200 }), 'invalid_response'],
  ];
  for (const [response, code] of cases) {
    await assert.rejects(
      fetchTargetDocument({ ...base, fetchImpl: async () => response }),
      (error) => error instanceof TargetError && error.code === code && !error.message.includes('secret'),
    );
  }
  await assert.rejects(
    fetchTargetDocument({ ...base, fetchImpl: async () => { throw new Error('network secret'); } }),
    (error) => error instanceof TargetError && error.code === 'unavailable' && !error.message.includes('secret'),
  );
  await assert.rejects(fetchTargetDocument({ ...base, targetUid: '../other' }), (error) => error.code === 'not_configured');
  await assert.rejects(fetchTargetDocument({ ...base, accessToken: '' }), (error) => error.code === 'not_configured');
});

test('R8a firestore: readTargetProfile returns not_configured without any network call when env is missing', async () => {
  let called = false;
  await assert.rejects(
    readTargetProfile({}, { fetchImpl: async () => { called = true; throw new Error('should not call'); } }),
    (error) => error instanceof TargetError && error.code === 'not_configured',
  );
  assert.equal(called, false);
});

test('R8a firestore: readTargetProfile exchanges a token then reads only the configured target document', async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (String(url) === 'https://oauth2.googleapis.com/token') {
      return new Response(JSON.stringify({ access_token: 'target-token-1', expires_in: 3600 }), { status: 200 });
    }
    assert.match(String(url), /\/projects\/tracker-854c4\/databases\/\(default\)\/documents\/users\/target-user-1\?/);
    assert.equal(init.method, 'GET');
    assert.equal(init.headers.Authorization, 'Bearer target-token-1');
    return new Response(JSON.stringify({ fields: FULL_FIELDS }), { status: 200 });
  };
  const profile = await readTargetProfile(ENV, { fetchImpl });
  assert.equal(calls.length, 2);
  assert.equal(profile.cycles[0].days[0].journal, undefined);
  assert.equal(JSON.stringify(profile).includes('PRIVATE JOURNAL'), false);
  assert.equal(JSON.stringify(profile).includes('target-token-1'), false);
});

test('R8a firestore: authenticated token failure prevents any Firestore request', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
  };
  await assert.rejects(
    readTargetProfile(ENV, { fetchImpl }),
    (error) => error instanceof TargetError && error.code === 'auth_failed',
  );
  assert.deepEqual(calls, ['https://oauth2.googleapis.com/token']);
});

// Keep the helper used in case future tests need to mint a fake token.
void authTokenFetch;
