import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectSecret, classifySensitivity, normalizeActor, requireFreshAuth, visibleToAgent, visibilityFor } from '../../worker/src/memory/policy.js';

test('policy: detects credentials, tokens, cards and IBANs; returns only a category', () => {
  assert.equal(detectSecret(['my password is Abc12345!']), 'credential');
  assert.equal(detectSecret(['mot de passe: Secret#2024']), 'credential');
  assert.equal(detectSecret(['pin is 4821']), 'credential');
  assert.equal(detectSecret(['4111-1111-1111-1111']), 'payment_card');
  assert.equal(detectSecret(['FR14 2004 1010 0505 0001 3M02 606']), 'bank_account');
  assert.equal(detectSecret(['passport number: X1234567']), 'government_id');
  assert.equal(detectSecret(['sk-ant-abcdefghijklmnopqrstuvwxyz']), 'api_key');
  assert.equal(detectSecret(['pass​word is Abc12345!']), 'credential'); // zero-width evasion
});

test('policy: ordinary text is not flagged', () => {
  for (const t of ['I like green tea', 'order number 1234567890123', 'the password policy is strict', 'call me at 5']) {
    assert.equal(detectSecret([t]), null, t);
  }
});

test('policy: sensitivity classification (en/fr/ar)', () => {
  assert.equal(classifySensitivity(['I see a therapist']).level, 'restricted');
  assert.equal(classifySensitivity(['takes medication']).level, 'sensitive');
  assert.equal(classifySensitivity(['mon salaire est élevé']).level, 'sensitive');
  assert.equal(classifySensitivity(['عندي مرض السكري']).level, 'sensitive');
  assert.equal(classifySensitivity(['likes football']).level, 'normal');
});

test('policy: actor normalization and fresh-auth window', () => {
  assert.throws(() => normalizeActor({ userId: 'u', kind: 'agent', agent: 'Bad Name' }));
  const a = normalizeActor({ userId: 'u', kind: 'user', authTime: 1000 });
  assert.throws(() => requireFreshAuth(a, new Date(2000 * 1000)), (e) => e.code === 'reauth_required');
  assert.doesNotThrow(() => requireFreshAuth(a, new Date(1100 * 1000)));
  assert.throws(() => requireFreshAuth({ authTime: 5000 }, new Date(1000 * 1000)));
});

test('policy: agent visibility', () => {
  const agent = normalizeActor({ userId: 'u', kind: 'agent', agent: 'p' });
  const rec = { status: 'active', verification: 'unverified', sensitivity: 'normal', expiresAt: null };
  const iso = '2026-12-01T00:00:00.000Z';
  assert.equal(visibleToAgent(rec, agent, iso), true);
  assert.equal(visibleToAgent({ ...rec, status: 'pending_confirmation' }, agent, iso), false);
  assert.equal(visibleToAgent({ ...rec, sensitivity: 'sensitive', verification: 'confirmed' }, agent, iso), false);
  assert.equal(visibleToAgent({ ...rec, expiresAt: '2026-11-01T00:00:00.000Z' }, agent, iso), false);
  assert.equal(visibilityFor(agent, iso).statuses.join(), 'active');
});
