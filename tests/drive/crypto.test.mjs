// R7: refresh-token encryption unit tests (Web Crypto, AES-256-GCM).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DRIVE_SCOPE,
  encryptRefreshToken,
  decryptRefreshToken,
  deriveStateKey,
  deriveTokenKey,
} from '../../worker/src/drive/crypto.js';

// 32 random bytes, base64url. Test-only key, never a real secret.
const SECRET = Buffer.alloc(32, 7).toString('base64url');
const OTHER_SECRET = Buffer.alloc(32, 9).toString('base64url');
const TOKEN = '1//0g-test-refresh-token-value_with-unicode-\u0645\u0631\u062d\u0628\u0627';

test('R7 crypto: scope constant is the full Google Drive scope', () => {
  assert.equal(DRIVE_SCOPE, 'https://www.googleapis.com/auth/drive');
});

test('R7 crypto: a refresh token round-trips and the stored values never contain it', async () => {
  const sealed = await encryptRefreshToken(TOKEN, 'user-a', SECRET);
  assert.match(sealed.iv, /^[A-Za-z0-9_-]+$/);
  assert.match(sealed.ciphertext, /^[A-Za-z0-9_-]+$/);
  assert.ok(!sealed.ciphertext.includes(TOKEN));
  assert.notEqual(sealed.ciphertext, TOKEN);
  assert.notEqual(sealed.iv, TOKEN);

  const opened = await decryptRefreshToken(sealed, 'user-a', SECRET);
  assert.equal(opened, TOKEN);
});

test('R7 crypto: every encryption uses a fresh IV', async () => {
  const first = await encryptRefreshToken(TOKEN, 'user-a', SECRET);
  const second = await encryptRefreshToken(TOKEN, 'user-a', SECRET);
  assert.notEqual(first.iv, second.iv);
  assert.notEqual(first.ciphertext, second.ciphertext);
});

test('R7 crypto: ciphertext is bound to one user and one key', async () => {
  const sealed = await encryptRefreshToken(TOKEN, 'user-a', SECRET);
  await assert.rejects(() => decryptRefreshToken(sealed, 'user-b', SECRET), /could not be decrypted/i);
  await assert.rejects(() => decryptRefreshToken(sealed, 'user-a', OTHER_SECRET), /could not be decrypted/i);
});

test('R7 crypto: tampered ciphertext or IV is rejected', async () => {
  const sealed = await encryptRefreshToken(TOKEN, 'user-a', SECRET);
  const flip = (value) => {
    const chars = [...value];
    chars[0] = chars[0] === 'A' ? 'B' : 'A';
    return chars.join('');
  };
  await assert.rejects(
    () => decryptRefreshToken({ ...sealed, ciphertext: flip(sealed.ciphertext) }, 'user-a', SECRET),
    /could not be decrypted/i,
  );
  await assert.rejects(
    () => decryptRefreshToken({ ...sealed, iv: flip(sealed.iv) }, 'user-a', SECRET),
    /could not be decrypted/i,
  );
});

test('R7 crypto: invalid keys, tokens, user ids and sealed values are refused safely', async () => {
  await assert.rejects(() => encryptRefreshToken(TOKEN, 'user-a', 'short'), /key/i);
  await assert.rejects(() => encryptRefreshToken(TOKEN, 'user-a', Buffer.alloc(16, 1).toString('base64url')), /key/i);
  await assert.rejects(() => encryptRefreshToken(TOKEN, 'user-a', 'not+base64/url=='), /key/i);
  await assert.rejects(() => encryptRefreshToken('', 'user-a', SECRET), /token/i);
  await assert.rejects(() => encryptRefreshToken(TOKEN, '', SECRET), /user/i);
  await assert.rejects(() => encryptRefreshToken('x'.repeat(5000), 'user-a', SECRET), /token/i);

  const sealed = await encryptRefreshToken(TOKEN, 'user-a', SECRET);
  await assert.rejects(() => decryptRefreshToken({ ciphertext: 'not valid!', iv: sealed.iv }, 'user-a', SECRET), /could not be decrypted/i);
  await assert.rejects(() => decryptRefreshToken({ ciphertext: sealed.ciphertext, iv: 'tiny' }, 'user-a', SECRET), /could not be decrypted/i);
  await assert.rejects(() => decryptRefreshToken(null, 'user-a', SECRET), /could not be decrypted/i);
});

test('R7 crypto: the encryption key and the state key are different derived keys', async () => {
  const tokenKey = await deriveTokenKey(SECRET);
  const stateKey = await deriveStateKey(SECRET);
  assert.equal(tokenKey.algorithm.name, 'AES-GCM');
  assert.equal(stateKey.algorithm.name, 'HMAC');
  await assert.rejects(() => deriveStateKey('bad'), /key/i);
});
