// R5: Web Push crypto tests (VAPID ES256 and aes128gcm RFC 8291).
// The test decrypts with the subscription private key, as a push service would.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  encryptPushPayload, createVapidToken, toBase64Url, fromBase64Url,
} from '../../worker/src/notifications/webpush.js';

const encoder = new TextEncoder();

async function hmac(raw) {
  return crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}
async function extract(salt, ikm) {
  const key = await hmac(salt);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, ikm));
}
async function expand(prk, info, length) {
  const key = await hmac(prk);
  const out = new Uint8Array(length);
  let block = new Uint8Array(0);
  let offset = 0;
  let counter = 1;
  while (offset < length) {
    block = new Uint8Array(await crypto.subtle.sign('HMAC', key, new Uint8Array([...block, ...info, counter])));
    const take = Math.min(block.length, length - offset);
    out.set(block.subarray(0, take), offset);
    offset += take;
    counter += 1;
  }
  return out;
}
function join(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) { out.set(p, offset); offset += p.length; }
  return out;
}

async function decrypt(body, { privateKey, uaPublic, auth }) {
  const salt = body.subarray(0, 16);
  const idlen = body[20];
  assert.equal(idlen, 65, 'key id is the 65-byte server public key');
  const serverPublic = body.subarray(21, 21 + idlen);
  const ciphertext = body.subarray(21 + idlen);
  const serverKey = await crypto.subtle.importKey('raw', serverPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'ECDH', public: serverKey }, privateKey, 256,
  ));
  const prkKey = await extract(auth, shared);
  const ikm = await expand(prkKey, join(encoder.encode('WebPush: info\0'), uaPublic, serverPublic), 32);
  const prk = await extract(salt, ikm);
  const cek = await expand(prk, encoder.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await expand(prk, encoder.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, { name: 'AES-GCM' }, false, ['decrypt']);
  const plain = new Uint8Array(await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: nonce, tagLength: 128 }, key, ciphertext,
  ));
  assert.equal(plain[plain.length - 1], 0x02, 'final record delimiter');
  return new TextDecoder().decode(plain.subarray(0, plain.length - 1));
}

async function makeSubscription() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const uaPublic = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const auth = crypto.getRandomValues(new Uint8Array(16));
  return {
    privateKey: pair.privateKey,
    uaPublic,
    auth,
    p256dh: toBase64Url(uaPublic),
    authKey: toBase64Url(auth),
  };
}

test('R5 webpush: an aes128gcm payload decrypts back to the exact text', async () => {
  const sub = await makeSubscription();
  const message = 'Morning briefing: 3 priorities, 2 events.';
  const body = await encryptPushPayload({ payload: message, p256dh: sub.p256dh, auth: sub.authKey });
  assert.equal(body[20], 65);
  assert.equal(new DataView(body.buffer).getUint32(16, false), 4096, 'record size');
  assert.equal(await decrypt(body, { privateKey: sub.privateKey, uaPublic: sub.uaPublic, auth: sub.auth }), message);
});

test('R5 webpush: each encryption uses a fresh salt and key', async () => {
  const sub = await makeSubscription();
  const text = '{}';
  const a = await encryptPushPayload({ payload: text, p256dh: sub.p256dh, auth: sub.authKey });
  const b = await encryptPushPayload({ payload: text, p256dh: sub.p256dh, auth: sub.authKey });
  assert.notDeepEqual(a.subarray(0, 16), b.subarray(0, 16), 'salt differs');
  assert.notDeepEqual(a.subarray(21, 86), b.subarray(21, 86), 'ephemeral key differs');
  assert.notDeepEqual(a.subarray(86), b.subarray(86), 'ciphertext differs');
});

test('R5 webpush: payload and key validation reject bad input', async () => {
  const sub = await makeSubscription();
  await assert.rejects(encryptPushPayload({ payload: '', p256dh: sub.p256dh, auth: sub.authKey }), RangeError);
  await assert.rejects(encryptPushPayload({ payload: 'x'.repeat(4000), p256dh: sub.p256dh, auth: sub.authKey }), RangeError);
  await assert.rejects(encryptPushPayload({ payload: 'x', p256dh: 'AAAA', auth: sub.authKey }), RangeError);
  await assert.rejects(encryptPushPayload({ payload: 'x', p256dh: sub.p256dh, auth: 'bad key!' }), RangeError);
  assert.throws(() => fromBase64Url('not base64!'), RangeError);
});

test('R5 webpush: the VAPID token is a valid ES256 JWT for the push origin', async () => {
  const pair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'],
  );
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const publicKey = toBase64Url(raw);
  const privateKey = toBase64Url(fromBase64Url(jwk.d));

  const now = new Date('2026-12-14T10:00:00.000Z');
  const { jwt, authorization } = await createVapidToken({
    audience: 'https://fcm.googleapis.com/fcm/send/abc',
    subject: 'mailto:owner@example.com',
    publicKey,
    privateKey,
    now,
  });
  assert.equal(authorization, `vapid t=${jwt}, k=${publicKey}`);
  const [h, p, s] = jwt.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url').toString()), { typ: 'JWT', alg: 'ES256' });
  const claims = JSON.parse(Buffer.from(p, 'base64url').toString());
  assert.equal(claims.aud, 'https://fcm.googleapis.com');
  assert.equal(claims.sub, 'mailto:owner@example.com');
  assert.equal(claims.exp, Math.floor(now.getTime() / 1000) + 12 * 3600);

  const verifyKey = await crypto.subtle.importKey(
    'jwk', { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y },
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'],
  );
  const ok = await crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' }, verifyKey, fromBase64Url(s), encoder.encode(`${h}.${p}`),
  );
  assert.equal(ok, true, 'signature verifies with the VAPID public key');
  assert.deepEqual([...fromBase64Url(s)].length, 64, 'raw r||s signature');
});

test('R5 webpush: VAPID rejects a bad subject, audience or key', async () => {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const base = {
    audience: 'https://push.example',
    subject: 'mailto:owner@example.com',
    publicKey: toBase64Url(raw),
    privateKey: toBase64Url(fromBase64Url(jwk.d)),
  };
  await assert.rejects(createVapidToken({ ...base, audience: 'http://push.example' }), RangeError);
  await assert.rejects(createVapidToken({ ...base, subject: 'owner@example.com' }), RangeError);
  await assert.rejects(createVapidToken({ ...base, publicKey: 'AAAA' }), RangeError);
  await assert.rejects(createVapidToken({ ...base, privateKey: toBase64Url(new Uint8Array(4)) }), RangeError);
});
