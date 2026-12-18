// R7: Google OAuth helper unit tests (state signing, URL building, token
// exchange, refresh and revoke). Only the provider's fetch is mocked.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DRIVE_OAUTH,
  DriveOAuthError,
  createState,
  verifyState,
  buildAuthorizationUrl,
  exchangeCode,
  refreshAccessToken,
  revokeToken,
  driveConfig,
  driveRedirectUri,
} from '../../worker/src/drive/oauth.js';

const SECRET = Buffer.alloc(32, 7).toString('base64url');
const OTHER_SECRET = Buffer.alloc(32, 9).toString('base64url');
const SCOPE = 'https://www.googleapis.com/auth/drive';
const NOW = Date.parse('2026-12-15T10:00:00.000Z');

const expectCode = async (promise, code, pattern = /./) => {
  await assert.rejects(promise, (err) => {
    assert.ok(err instanceof DriveOAuthError, `expected DriveOAuthError, got ${err}`);
    assert.equal(err.code, code);
    assert.match(err.message, pattern);
    return true;
  });
};

test('R7 oauth: constants point at Google and the full Drive scope', () => {
  assert.equal(DRIVE_OAUTH.authorizeUrl, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(DRIVE_OAUTH.tokenUrl, 'https://oauth2.googleapis.com/token');
  assert.equal(DRIVE_OAUTH.revokeUrl, 'https://oauth2.googleapis.com/revoke');
  assert.equal(DRIVE_OAUTH.scope, SCOPE);
});

test('R7 oauth: config requires client id, client secret and token key', () => {
  const full = { GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret', DRIVE_TOKEN_KEY: SECRET };
  assert.deepEqual(driveConfig(full), { clientId: 'id', clientSecret: 'secret', secret: SECRET });
  for (const env of [
    {}, { ...full, GOOGLE_CLIENT_ID: '' }, { ...full, GOOGLE_CLIENT_SECRET: '  ' },
    { ...full, DRIVE_TOKEN_KEY: '' },
  ]) {
    assert.throws(() => driveConfig(env), (err) => err instanceof DriveOAuthError && err.code === 'not_configured');
  }
});

test('R7 oauth: redirect URI is derived from the Worker origin', () => {
  assert.equal(driveRedirectUri('https://worker.example/api/drive/connect?x=1'), 'https://worker.example/api/drive/callback');
});

test('R7 oauth: state round-trips, is bound to the user and expires', async () => {
  const state = await createState({ userId: 'user-a', origin: 'https://app.test', secret: SECRET, now: NOW });
  const parsed = await verifyState(state, { secret: SECRET, now: NOW + 1000 });
  assert.equal(parsed.userId, 'user-a');
  assert.equal(parsed.origin, 'https://app.test');
  assert.equal(parsed.expiresAt, Math.floor(NOW / 1000) + 600);

  await expectCode(verifyState(state, { secret: SECRET, now: NOW + 601_000 }), 'invalid_state');
  await expectCode(verifyState(state, { secret: OTHER_SECRET, now: NOW }), 'invalid_state');
});

test('R7 oauth: tampered or malformed state is rejected', async () => {
  const state = await createState({ userId: 'user-a', origin: 'https://app.test', secret: SECRET, now: NOW });
  const [body, sig] = state.split('.');
  const decoded = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  const forged = Buffer.from(JSON.stringify({ ...decoded, uid: 'user-b' })).toString('base64url');
  await expectCode(verifyState(`${forged}.${sig}`, { secret: SECRET, now: NOW }), 'invalid_state');
  const badSig = `${sig.slice(0, -1)}${sig.endsWith('A') ? 'B' : 'A'}`;
  await expectCode(verifyState(`${body}.${badSig}`, { secret: SECRET, now: NOW }), 'invalid_state');
  for (const bad of ['', 'only-one-part', 'a.b.c', 'not valid.sig', null, 42]) {
    await expectCode(verifyState(bad, { secret: SECRET, now: NOW }), 'invalid_state');
  }
});

test('R7 oauth: createState refuses bad users, origins and lifetimes', async () => {
  await assert.rejects(() => createState({ userId: '', origin: 'https://app.test', secret: SECRET, now: NOW }));
  await assert.rejects(() => createState({ userId: 'u1', origin: 'javascript:alert(1)', secret: SECRET, now: NOW }));
  await assert.rejects(() => createState({ userId: 'u1', origin: 'https://app.test', secret: SECRET, now: NOW, ttlMs: 10 }));
  await assert.rejects(() => createState({ userId: 'u1', origin: 'https://app.test', secret: SECRET, now: NOW, ttlMs: 24 * 3600 * 1000 }));
});

test('R7 oauth: authorization URL uses the Drive scope, offline access and the state', async () => {
  const state = await createState({ userId: 'user-a', origin: 'https://app.test', secret: SECRET, now: NOW });
  const url = new URL(buildAuthorizationUrl({
    clientId: 'client-id', redirectUri: 'https://worker.example/api/drive/callback', state,
  }));
  assert.equal(url.origin + url.pathname, DRIVE_OAUTH.authorizeUrl);
  assert.equal(url.searchParams.get('client_id'), 'client-id');
  assert.equal(url.searchParams.get('redirect_uri'), 'https://worker.example/api/drive/callback');
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('scope'), SCOPE);
  assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.equal(url.searchParams.get('prompt'), 'consent');
  assert.equal(url.searchParams.get('include_granted_scopes'), 'false');
  assert.equal(url.searchParams.get('state'), state);
  assert.equal(url.searchParams.get('client_secret'), null);
  assert.ok(!url.toString().includes('drive.file'));
});

test('R7 oauth: code exchange sends the right request and returns the refresh token', async () => {
  let captured;
  const fetchImpl = async (url, init) => {
    captured = { url, init };
    return new Response(JSON.stringify({
      access_token: 'access-1', expires_in: 3600, refresh_token: 'refresh-1',
      scope: SCOPE, token_type: 'Bearer',
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const result = await exchangeCode({
    code: 'code-1', clientId: 'client-id', clientSecret: 'client-secret',
    redirectUri: 'https://worker.example/api/drive/callback', fetchImpl,
  });
  assert.deepEqual(result, { refreshToken: 'refresh-1', scope: SCOPE });
  assert.equal(captured.url, DRIVE_OAUTH.tokenUrl);
  assert.equal(captured.init.method, 'POST');
  const body = new URLSearchParams(captured.init.body);
  assert.equal(body.get('code'), 'code-1');
  assert.equal(body.get('client_id'), 'client-id');
  assert.equal(body.get('client_secret'), 'client-secret');
  assert.equal(body.get('redirect_uri'), 'https://worker.example/api/drive/callback');
  assert.equal(body.get('grant_type'), 'authorization_code');
});

test('R7 oauth: exchange rejects broader scopes, a missing refresh token and failures safely', async () => {
  const base = {
    code: 'c', clientId: 'id', clientSecret: 'super-secret', redirectUri: 'https://w.example/cb',
  };
  const respond = (payload, status = 200) => async () => new Response(JSON.stringify(payload), { status });

  await expectCode(exchangeCode({
    ...base, fetchImpl: respond({ refresh_token: 'r', scope: `${SCOPE} https://www.googleapis.com/auth/drive.readonly` }),
  }), 'scope_not_allowed');
  await expectCode(exchangeCode({
    ...base, fetchImpl: respond({ refresh_token: 'r', scope: 'https://www.googleapis.com/auth/drive.readonly' }),
  }), 'scope_not_allowed');
  await expectCode(exchangeCode({
    ...base, fetchImpl: respond({ refresh_token: 'r', scope: '' }),
  }), 'scope_not_allowed');
  await expectCode(exchangeCode({
    ...base, fetchImpl: respond({ access_token: 'a', scope: SCOPE }),
  }), 'missing_refresh_token');
  await expectCode(exchangeCode({
    ...base, fetchImpl: respond({ refresh_token: 'r', scope: SCOPE, error_description: 'bad super-secret' }, 400),
  }), 'oauth_failed');

  const failing = await exchangeCode({
    ...base, fetchImpl: respond({ error: 'invalid_grant', client_secret: 'super-secret' }, 400),
  }).catch((err) => err);
  assert.ok(failing instanceof DriveOAuthError);
  assert.ok(!failing.message.includes('super-secret'));
  assert.ok(!failing.message.includes('invalid_grant'));

  await expectCode(exchangeCode({ ...base, fetchImpl: async () => { throw new Error('network'); } }), 'oauth_failed');
  await expectCode(exchangeCode({
    ...base, fetchImpl: async () => new Response('not json', { status: 200 }),
  }), 'oauth_failed');
});

test('R7 oauth: refresh returns an access token and maps invalid_grant to reconnect', async () => {
  let captured;
  const okFetch = async (url, init) => {
    captured = { url, init };
    return new Response(JSON.stringify({ access_token: 'access-2', expires_in: 3600, token_type: 'Bearer' }), { status: 200 });
  };
  const refreshed = await refreshAccessToken({
    refreshToken: 'refresh-1', clientId: 'client-id', clientSecret: 'client-secret', fetchImpl: okFetch,
  });
  assert.equal(refreshed.accessToken, 'access-2');
  assert.equal(refreshed.expiresIn, 3600);
  assert.equal(captured.url, DRIVE_OAUTH.tokenUrl);
  const body = new URLSearchParams(captured.init.body);
  assert.equal(body.get('grant_type'), 'refresh_token');
  assert.equal(body.get('refresh_token'), 'refresh-1');
  assert.equal(body.get('client_secret'), 'client-secret');

  const base = { refreshToken: 'refresh-1', clientId: 'id', clientSecret: 'client-secret' };
  await expectCode(refreshAccessToken({
    ...base, fetchImpl: async () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 }),
  }), 'reconnect_required');
  await expectCode(refreshAccessToken({
    ...base, fetchImpl: async () => new Response(JSON.stringify({ error: 'temporarily_unavailable' }), { status: 503 }),
  }), 'drive_unavailable');
  await expectCode(refreshAccessToken({
    ...base, fetchImpl: async () => new Response('{}', { status: 200 }),
  }), 'drive_unavailable');
  await expectCode(refreshAccessToken({
    ...base, fetchImpl: async () => { throw new Error('offline'); },
  }), 'drive_unavailable');
});

test('R7 oauth: revoke posts the token and reports success without throwing', async () => {
  let captured;
  const revoked = await revokeToken({
    token: 'refresh-1',
    fetchImpl: async (url, init) => {
      captured = { url, init };
      return new Response(null, { status: 200 });
    },
  });
  assert.equal(revoked, true);
  assert.equal(captured.url, DRIVE_OAUTH.revokeUrl);
  assert.equal(captured.init.method, 'POST');
  assert.equal(new URLSearchParams(captured.init.body).get('token'), 'refresh-1');

  assert.equal(await revokeToken({ token: 'r', fetchImpl: async () => new Response(null, { status: 400 }) }), false);
  assert.equal(await revokeToken({ token: 'r', fetchImpl: async () => { throw new Error('offline'); } }), false);
});
