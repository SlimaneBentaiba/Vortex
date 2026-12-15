// R8a Target connector auth tests: config validation, service-account JWT
// assertion signing with Web Crypto, token exchange via mocked Google and
// failure paths. No real Google endpoint is contacted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  TargetError,
  TARGET_SCOPE,
  TARGET_TOKEN_URL,
  targetConfig,
  createServiceAccountAssertion,
  fetchTargetAccessToken,
  getTargetAccessToken,
} from '../../worker/src/target/auth.js';

const enc = new TextEncoder();
const dec = new TextDecoder();
const b64url = (bytes) => Buffer.from(bytes).toString('base64url');
const b64urlJson = (value) => b64url(enc.encode(JSON.stringify(value)));

const pair = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true,
  ['sign', 'verify'],
);
const pkcs8 = await crypto.subtle.exportKey('pkcs8', pair.privateKey);
const pemBody = Buffer.from(pkcs8).toString('base64').match(/.{1,64}/g).join('\n');
const PRIVATE_KEY = `-----BEGIN PRIVATE KEY-----\n${pemBody}\n-----END PRIVATE KEY-----\n`;
const OTHER = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true,
  ['sign', 'verify'],
);
const OTHER_PEM = `-----BEGIN PRIVATE KEY-----\n${Buffer.from(await crypto.subtle.exportKey('pkcs8', OTHER.privateKey)).toString('base64').match(/.{1,64}/g).join('\n')}\n-----END PRIVATE KEY-----\n`;

const SERVICE_ACCOUNT = {
  type: 'service_account',
  project_id: 'tracker-854c4',
  client_email: 'vortex-reader@tracker-854c4.iam.gserviceaccount.com',
  private_key: PRIVATE_KEY,
  token_uri: TARGET_TOKEN_URL,
};

const ENV = {
  TARGET_PROJECT_ID: 'tracker-854c4',
  TARGET_UID: 'target-user-1',
  TARGET_SERVICE_ACCOUNT_JSON: JSON.stringify(SERVICE_ACCOUNT),
};

function errCode(code) {
  return (error) => error instanceof TargetError && error.code === code;
}

test('R8a target config: valid environment yields project, uid and service account fields', () => {
  const cfg = targetConfig(ENV);
  assert.equal(cfg.projectId, 'tracker-854c4');
  assert.equal(cfg.targetUid, 'target-user-1');
  assert.equal(cfg.clientEmail, SERVICE_ACCOUNT.client_email);
  assert.equal(cfg.privateKey, PRIVATE_KEY);
  assert.equal(cfg.tokenUrl, TARGET_TOKEN_URL);
});

test('R8a target config: missing or malformed values fail closed with not_configured', () => {
  for (const env of [
    undefined,
    {},
    { ...ENV, TARGET_PROJECT_ID: '' },
    { ...ENV, TARGET_PROJECT_ID: 'bad project!' },
    { ...ENV, TARGET_UID: '../other' },
    { ...ENV, TARGET_UID: '' },
    { ...ENV, TARGET_SERVICE_ACCOUNT_JSON: '' },
    { ...ENV, TARGET_SERVICE_ACCOUNT_JSON: '{bad' },
    { ...ENV, TARGET_SERVICE_ACCOUNT_JSON: JSON.stringify({ ...SERVICE_ACCOUNT, client_email: '' }) },
    { ...ENV, TARGET_SERVICE_ACCOUNT_JSON: JSON.stringify({ ...SERVICE_ACCOUNT, private_key: 'not-a-pem' }) },
    { ...ENV, TARGET_SERVICE_ACCOUNT_JSON: JSON.stringify({ ...SERVICE_ACCOUNT, token_uri: 'https://evil.test/token' }) },
  ]) {
    assert.throws(() => targetConfig(env), errCode('not_configured'), JSON.stringify(env));
  }
});

test('R8a target config: errors never include the private key or raw secret text', () => {
  const secretMarker = 'SUPER-SECRET-KEY-MARKER';
  try {
    targetConfig({ ...ENV, TARGET_SERVICE_ACCOUNT_JSON: JSON.stringify({ ...SERVICE_ACCOUNT, private_key: secretMarker }) });
    assert.fail('expected error');
  } catch (error) {
    assert.equal(error.message.includes(secretMarker), false);
    assert.equal(error.message.includes(PRIVATE_KEY), false);
  }
  try {
    targetConfig({ ...ENV, TARGET_SERVICE_ACCOUNT_JSON: `{"private_key":"${secretMarker}"` });
    assert.fail('expected error');
  } catch (error) {
    assert.equal(error.message.includes(secretMarker), false);
  }
});

test('R8a target auth: service account assertion is a valid RS256 JWT with the datastore scope', async () => {
  const now = 1_800_000_000_000;
  const jwt = await createServiceAccountAssertion({
    clientEmail: SERVICE_ACCOUNT.client_email,
    privateKey: PRIVATE_KEY,
    tokenUrl: TARGET_TOKEN_URL,
    now,
  });
  const parts = jwt.split('.');
  assert.equal(parts.length, 3);
  const header = JSON.parse(dec.decode(Buffer.from(parts[0], 'base64url')));
  const payload = JSON.parse(dec.decode(Buffer.from(parts[1], 'base64url')));
  assert.equal(header.alg, 'RS256');
  assert.equal(header.typ, 'JWT');
  assert.equal(payload.iss, SERVICE_ACCOUNT.client_email);
  assert.equal(payload.scope, TARGET_SCOPE);
  assert.equal(payload.aud, TARGET_TOKEN_URL);
  assert.equal(payload.iat, Math.floor(now / 1000));
  assert.ok(payload.exp > payload.iat);
  assert.ok(payload.exp - payload.iat <= 3600);

  const valid = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5', pair.publicKey,
    Buffer.from(parts[2], 'base64url'), enc.encode(`${parts[0]}.${parts[1]}`),
  );
  assert.equal(valid, true, 'signature verifies with the service account public key');

  const wrongKey = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5', OTHER.publicKey,
    Buffer.from(parts[2], 'base64url'), enc.encode(`${parts[0]}.${parts[1]}`),
  );
  assert.equal(wrongKey, false);
});

test('R8a target auth: token exchange posts the jwt-bearer grant and returns a token', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ access_token: 'target-token-1', expires_in: 3600, token_type: 'Bearer' }), { status: 200 });
  };
  const result = await fetchTargetAccessToken({
    clientEmail: SERVICE_ACCOUNT.client_email,
    privateKey: PRIVATE_KEY,
    fetchImpl,
    now: 1_800_000_000_000,
  });
  assert.equal(result.accessToken, 'target-token-1');
  assert.equal(result.expiresIn, 3600);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, TARGET_TOKEN_URL);
  assert.equal(calls[0].init.method, 'POST');
  assert.match(calls[0].init.headers['Content-Type'], /application\/x-www-form-urlencoded/);
  const params = new URLSearchParams(calls[0].init.body);
  assert.equal(params.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
  assert.equal(params.get('assertion').split('.').length, 3);
});

test('R8a target auth: token exchange failures map to safe codes and never leak secrets', async () => {
  const base = { clientEmail: SERVICE_ACCOUNT.client_email, privateKey: PRIVATE_KEY };
  for (const [response, code] of [
    [new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'secret detail' }), { status: 400 }), 'auth_failed'],
    [new Response('denied', { status: 403 }), 'auth_failed'],
    [new Response('down', { status: 503 }), 'unavailable'],
    [new Response('not json', { status: 200 }), 'unavailable'],
    [new Response(JSON.stringify({ access_token: '' }), { status: 200 }), 'unavailable'],
    [new Response(JSON.stringify({ access_token: 'a', expires_in: -1 }), { status: 200 }), 'unavailable'],
  ]) {
    await assert.rejects(
      fetchTargetAccessToken({ ...base, fetchImpl: async () => response }),
      errCode(code),
    );
  }
  await assert.rejects(
    fetchTargetAccessToken({ ...base, fetchImpl: async () => { throw new Error('network secret detail'); } }),
    (error) => error instanceof TargetError && error.code === 'unavailable'
      && !error.message.includes('secret detail') && !error.message.includes(PRIVATE_KEY),
  );
  await assert.rejects(
    fetchTargetAccessToken({ ...base, privateKey: 'bad-key', fetchImpl: async () => { throw new Error('must not call'); } }),
    errCode('not_configured'),
  );
});

test('R8a target auth: getTargetAccessToken uses the environment config', async () => {
  let seenUrl = null;
  const fetchImpl = async (url) => {
    seenUrl = url;
    return new Response(JSON.stringify({ access_token: 'env-token', expires_in: 1800 }), { status: 200 });
  };
  const token = await getTargetAccessToken(ENV, { fetchImpl });
  assert.equal(token.accessToken, 'env-token');
  assert.equal(seenUrl, TARGET_TOKEN_URL);

  await assert.rejects(getTargetAccessToken({}, { fetchImpl }), errCode('not_configured'));
});
