// Google Drive token encryption (R7).
//
// Uses only the standard Web Crypto API, so there is no npm dependency.
// The refresh token is encrypted with AES-256-GCM before it reaches D1.
// The encryption key is derived from one Worker secret (DRIVE_TOKEN_KEY:
// 32 random bytes, base64url) with a domain label, so the same secret yields
// two separate keys: one for tokens, one for signing OAuth state.
//
// The verified user id is bound as additional authenticated data (AAD): a
// ciphertext stored for one user can never be decrypted for another user.

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive';
export const DRIVE_LEGACY_SCOPE = 'https://www.googleapis.com/auth/drive.file';

const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BITS = 128;
const MAX_TOKEN_BYTES = 4096;
const MAX_USER_ID = 128;
const BASE64URL_RE = /^[A-Za-z0-9_-]+={0,2}$/;

function toBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(value) {
  if (typeof value !== 'string' || value.length === 0 || !BASE64URL_RE.test(value)) {
    throw new RangeError('The value must be base64url.');
  }
  const padded = value.replace(/-/g, '+').replace(/_/g, '/')
    + '='.repeat((4 - (value.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function parseSecret(secret) {
  let bytes;
  try {
    bytes = fromBase64Url(secret);
  } catch {
    throw new RangeError('DRIVE_TOKEN_KEY must be 32 bytes, base64url.');
  }
  if (bytes.length !== KEY_BYTES) {
    throw new RangeError('DRIVE_TOKEN_KEY must be 32 bytes, base64url.');
  }
  return bytes;
}

async function deriveBytes(secret, label) {
  const raw = parseSecret(secret);
  const base = await crypto.subtle.importKey(
    'raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  return new Uint8Array(await crypto.subtle.sign('HMAC', base, encoder.encode(label)));
}

/** Derive the AES-256-GCM key used for refresh tokens. */
export async function deriveTokenKey(secret) {
  const bytes = await deriveBytes(secret, 'vortex-drive-token-key-v1');
  return crypto.subtle.importKey('raw', bytes, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

/** Derive the HMAC key used to sign OAuth state values. */
export async function deriveStateKey(secret) {
  const bytes = await deriveBytes(secret, 'vortex-drive-state-key-v1');
  return crypto.subtle.importKey(
    'raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'],
  );
}

function requireUserId(userId) {
  if (typeof userId !== 'string' || userId.trim().length === 0 || userId.length > MAX_USER_ID) {
    throw new RangeError('A valid user id is required.');
  }
  return userId;
}

function additionalData(userId) {
  return encoder.encode(`vortex-drive-token:v1:${userId}`);
}

/**
 * Encrypt one refresh token for one user.
 * @returns {Promise<{ciphertext: string, iv: string}>} base64url values safe to store.
 */
export async function encryptRefreshToken(token, userId, secret) {
  const uid = requireUserId(userId);
  if (typeof token !== 'string' || token.length === 0) {
    throw new RangeError('A refresh token is required.');
  }
  const tokenBytes = encoder.encode(token);
  if (tokenBytes.length > MAX_TOKEN_BYTES) throw new RangeError('The refresh token is too large.');

  const key = await deriveTokenKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const encrypted = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: additionalData(uid), tagLength: TAG_BITS },
    key,
    tokenBytes,
  ));
  return { ciphertext: toBase64Url(encrypted), iv: toBase64Url(iv) };
}

/**
 * Decrypt one stored refresh token for one user. Any failure gives the same
 * safe message so a wrong key, tampered value or wrong user cannot be told apart.
 */
export async function decryptRefreshToken(sealed, userId, secret) {
  let plaintext;
  try {
    const uid = requireUserId(userId);
    if (!sealed || typeof sealed !== 'object') throw new RangeError('sealed value');
    const iv = fromBase64Url(sealed.iv);
    const ciphertext = fromBase64Url(sealed.ciphertext);
    if (iv.length !== IV_BYTES || ciphertext.length < 16 || ciphertext.length > 2048) {
      throw new RangeError('sealed value');
    }
    const key = await deriveTokenKey(secret);
    plaintext = new Uint8Array(await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: additionalData(uid), tagLength: TAG_BITS },
      key,
      ciphertext,
    ));
  } catch {
    throw new Error('The stored token could not be decrypted.');
  }
  return decoder.decode(plaintext);
}

export { toBase64Url, fromBase64Url };
