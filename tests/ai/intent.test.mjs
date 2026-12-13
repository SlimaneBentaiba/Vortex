// Intent understanding tests — P1.4.
// No network, no real models. Keyword fallback only.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { understandIntent, capabilitiesFromIntent } from '../../worker/src/ai/intent.js';

// ---- understandIntent keyword fallback ----

test('understandIntent classifies a question via keyword fallback', async () => {
  const result = await understandIntent({ message: 'What is the capital of France?' });
  assert.equal(result.category, 'question');
  assert.ok(result.confidence > 0);
  assert.ok(result.confidence <= 0.4);
  assert.equal(result.clarificationNeeded, false);
  assert.equal(result.memoryRelevant, false);
});

test('understandIntent classifies research via keyword fallback', async () => {
  const result = await understandIntent({ message: 'Research quantum computing' });
  assert.equal(result.category, 'research');
  assert.ok(result.confidence > 0);
});

test('understandIntent classifies planning via keyword fallback', async () => {
  const result = await understandIntent({ message: 'Plan a trip to Tokyo' });
  assert.equal(result.category, 'planning');
});

test('understandIntent classifies personal_memory via keyword fallback', async () => {
  const result = await understandIntent({ message: 'recall my memory' });
  assert.equal(result.category, 'personal_memory');
  assert.equal(result.memoryRelevant, true);
});

test('understandIntent returns other when no keywords match', async () => {
  const result = await understandIntent({ message: 'blah blah blah xyzzy' });
  assert.equal(result.category, 'other');
  assert.equal(result.clarificationNeeded, true);
  assert.ok(result.clarificationReason);
});

test('understandIntent requires a message', async () => {
  let err = null;
  try {
    await understandIntent({});
  } catch (e) {
    err = e;
  }
  assert.ok(err);
  assert.match(err.message, /Message is required/);
});

test('understandIntent requires a string message', async () => {
  let err = null;
  try {
    await understandIntent({ message: 123 });
  } catch (e) {
    err = e;
  }
  assert.ok(err);
  assert.match(err.message, /Message is required/);
});

test('understandIntent caps fallback confidence at 0.4', async () => {
  const result = await understandIntent({ message: 'what who when where why how ?' });
  assert.ok(result.confidence <= 0.4);
});

// ---- capabilitiesFromIntent ----

test('capabilitiesFromIntent returns text by default', () => {
  const caps = capabilitiesFromIntent({ category: 'question', memoryRelevant: false, toolsMayBeRequired: false });
  assert.deepEqual(caps, ['text']);
});

test('capabilitiesFromIntent adds reasoning for planning', () => {
  const caps = capabilitiesFromIntent({ category: 'planning', memoryRelevant: false, toolsMayBeRequired: false });
  assert.ok(caps.includes('reasoning'));
});
