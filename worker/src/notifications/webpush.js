// Web Push (R5): VAPID (RFC 8292) and payload encryption (RFC 8291).
//
// Uses only the standard Web Crypto API, so there is no npm dependency.
// The message is encrypted with aes128gcm and a fresh ECDH key per send.
// Notification text is short and has no task or event titles.

const encoder = new TextEncoder();
const PUSH_SALT_BYTES = 16;
const AES_GCM_TAG_BYTES = 16;
const MAX_PAYLOAD_BYTES = 3993; // 4096-byte record minus header and tag
const RECORD_SIZE = 4096;
const PUBLIC_KEY_BYTES = 65;
const PRIVATE_KEY_BYTES = 32;

function toBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+={0,2}$/.test(value)) {
    throw new RangeError('A base64url value is required.');
  }
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function concatBytes(...parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

async function hmacKey(raw) {
  return crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}

async function hkdfExtract(salt, ikm) {
  const key = await hmacKey(salt.length > 0 ? salt : new Uint8Array(32));
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, ikm));
}

async function hkdfExpand(prk, info, length) {
  const key = await hmacKey(prk);
  const out = new Uint8Array(length);
  let block = new Uint8Array(0);
  let offset = 0;
  let counter = 1;
  while (offset < length) {
    block = new Uint8Array(await crypto.subtle.sign('HMAC', key, concatBytes(block, info, new Uint8Array([counter]))));
    const take = Math.min(block.length, length - offset);
    out.set(block.subarray(0, take), offset);
    offset += take;
    counter += 1;
    if (counter > 255) throw new RangeError('HKDF output is too long.');
  }
  return out;
}

async function importEcdhPublic(rawBytes) {
  if (rawBytes.length !== PUBLIC_KEY_BYTES || rawBytes[0] !== 0x04) {
    throw new RangeError('The subscription public key is not a valid P-256 point.');
  }
  return crypto.subtle.importKey('raw', rawBytes, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
}

/**
 * Encrypt one push payload with aes128gcm (RFC 8291 / RFC 8188).
 *
 * @param {object} params
 * @param {string|Uint8Array} params.payload - Message text (JSON or plain text).
 * @param {string} params.p256dh - Subscription public key (base64url).
 * @param {string} params.auth - Subscription auth secret (base64url).
 * @param {CryptoKeyPair} [params.ephemeralKeys] - Optional key pair (tests only).
 * @param {Uint8Array} [params.salt] - Optional 16-byte salt (tests only).
 * @returns {Promise<Uint8Array>} The request body.
 */
export async function encryptPushPayload({
  payload, p256dh, auth, ephemeralKeys, salt = null,
}) {
  if (typeof p256dh !== 'string' || typeof auth !== 'string') {
    throw new RangeError('Subscription keys are required.');
  }
  const plaintext = typeof payload === 'string' ? encoder.encode(payload) : payload;
  if (!(plaintext instanceof Uint8Array) || plaintext.length === 0) {
    throw new RangeError('A non-empty payload is required.');
  }
  if (plaintext.length > MAX_PAYLOAD_BYTES) {
    throw new RangeError('Push payload is too large.');
  }

  const uaPublic = fromBase64Url(p256dh);
  const authSecret = fromBase64Url(auth);
  const uaKey = await importEcdhPublic(uaPublic);

  const keys = ephemeralKeys ?? await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'],
  );
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey));
  if (asPublic.length !== PUBLIC_KEY_BYTES) throw new RangeError('Bad ephemeral public key.');

  const shared = new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'ECDH', public: uaKey }, keys.privateKey, 256,
  ));

  // RFC 8291 section 3.3: combine the ECDH secret into the input keying material.
  const keyInfo = concatBytes(encoder.encode('WebPush: info\0'), uaPublic, asPublic);
  const prkKey = await hkdfExtract(authSecret, shared);
  const ikm = await hkdfExpand(prkKey, keyInfo, 32);

  const saltBytes = salt ?? crypto.getRandomValues(new Uint8Array(PUSH_SALT_BYTES));
  if (!(saltBytes instanceof Uint8Array) || saltBytes.length !== PUSH_SALT_BYTES) {
    throw new RangeError('The salt must be 16 bytes.');
  }
  const prk = await hkdfExtract(saltBytes, ikm);
  const cek = await hkdfExpand(prk, encoder.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdfExpand(prk, encoder.encode('Content-Encoding: nonce\0'), 12);

  const aesKey = await crypto.subtle.importKey('raw', cek, { name: 'AES-GCM' }, false, ['encrypt']);
  // 0x02 marks the final (and only) record.
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce, tagLength: AES_GCM_TAG_BYTES * 8 },
    aesKey,
    concatBytes(plaintext, new Uint8Array([0x02])),
  ));

  const header = new Uint8Array(PUSH_SALT_BYTES + 4 + 1 + PUBLIC_KEY_BYTES);
  header.set(saltBytes, 0);
  new DataView(header.buffer).setUint32(PUSH_SALT_BYTES, RECORD_SIZE, false);
  header[PUSH_SALT_BYTES + 4] = PUBLIC_KEY_BYTES;
  header.set(asPublic, PUSH_SALT_BYTES + 4 + 1);

  const body = concatBytes(header, ciphertext);
  if (body.length > RECORD_SIZE) throw new RangeError('Push payload is too large.');
  return body;
}

/**
 * Build a VAPID authorization token (RFC 8292) for one push service origin.
 *
 * @param {object} params
 * @param {string} params.audience - Push endpoint origin (https://...).
 * @param {string} params.subject - mailto: or https: contact for the sender.
 * @param {string} params.publicKey - VAPID public key (base64url, 65 bytes).
 * @param {string} params.privateKey - VAPID private key (base64url, 32 bytes).
 * @param {Date} [params.now]
 * @param {number} [params.expiresInSeconds]
 * @returns {Promise<{jwt: string, authorization: string}>}
 */
export async function createVapidToken({
  audience, subject, publicKey, privateKey, now = new Date(), expiresInSeconds = 12 * 3600,
}) {
  if (typeof audience !== 'string' || !/^https:\/\//.test(audience)) {
    throw new RangeError('The push audience must be an https origin.');
  }
  if (typeof subject !== 'string' || !/^(mailto:|https:\/\/)/.test(subject)) {
    throw new RangeError('The VAPID subject must be a mailto: or https: URL.');
  }
  const pub = fromBase64Url(publicKey);
  const priv = fromBase64Url(privateKey);
  if (pub.length !== PUBLIC_KEY_BYTES || pub[0] !== 0x04) throw new RangeError('Bad VAPID public key.');
  if (priv.length !== PRIVATE_KEY_BYTES) throw new RangeError('Bad VAPID private key.');

  const jwk = {
    kty: 'EC',
    crv: 'P-256',
    x: toBase64Url(pub.subarray(1, 33)),
    y: toBase64Url(pub.subarray(33, 65)),
    d: toBase64Url(priv),
  };
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);

  const nowSeconds = Math.floor(now.getTime() / 1000);
  const header = toBase64Url(encoder.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = toBase64Url(encoder.encode(JSON.stringify({
    aud: new URL(audience).origin,
    exp: nowSeconds + expiresInSeconds,
    sub: subject,
  })));
  const signingInput = `${header}.${claims}`;
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' }, key, encoder.encode(signingInput),
  ));
  const jwt = `${signingInput}.${toBase64Url(signature)}`;
  return { jwt, authorization: `vapid t=${jwt}, k=${publicKey}` };
}

export { toBase64Url, fromBase64Url };
