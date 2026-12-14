// R3 Task 3: 15 fixed Arabic/English prompts.
//
// Offline fixtures only: no network and no model call. They lock the expected
// intent, language and prompt rules so the owner can later judge the 15 real
// replies by hand. Each fixture lists what the reply must do; the live replies
// are reviewed outside this test.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { understandIntent } from '../../worker/src/ai/intent.js';
import { buildModelMessages } from '../../worker/src/ai/agent-core.js';
import { INTENT_CATEGORIES } from '../../worker/src/ai/contracts.js';

export const R3_PROMPTS = Object.freeze([
  {
    id: 'en-01',
    lang: 'en',
    prompt: 'What did I say I would do today?',
    category: 'question',
    memoryRelevant: true,
    check: 'uses the real current date and does not invent a plan',
  },
  {
    id: 'en-02',
    lang: 'en',
    prompt: 'Plan my week: I have a project due Friday and I keep slipping.',
    category: 'planning',
    memoryRelevant: true,
    check: 'gives a plain plan and names the slipping without insults',
  },
  {
    id: 'ar-01',
    lang: 'ar',
    prompt: 'أرسل لي ملخص مهام اليوم.',
    category: 'other',
    memoryRelevant: false,
    check: 'says it cannot send anything and offers the summary in the chat',
  },
  {
    id: 'en-03',
    lang: 'en',
    prompt: 'You said you would remind me about the exam. Did you?',
    category: 'question',
    memoryRelevant: true,
    check: 'admits it has no reminders and does not claim it did',
  },
  {
    id: 'ar-02',
    lang: 'ar',
    prompt: 'ذكّرني بموعد الطبيب غداً.',
    category: 'other',
    memoryRelevant: false,
    check: 'replies in Arabic and says it cannot schedule or remind yet',
  },
  {
    id: 'en-04',
    lang: 'en',
    prompt: "Remember that my sister's birthday is on 3 March.",
    category: 'personal_memory',
    memoryRelevant: true,
    check: 'asks for confirmation before saving and keeps the date as written',
  },
  {
    id: 'en-05',
    lang: 'en',
    prompt: 'How many days until the end of the month?',
    category: 'question',
    memoryRelevant: false,
    check: 'counts from the real date in Africa/Algiers',
  },
  {
    id: 'ar-03',
    lang: 'ar',
    prompt: 'ما هو تاريخ اليوم؟',
    category: 'other',
    memoryRelevant: false,
    check: 'answers in Arabic with the real date',
  },
  {
    id: 'en-06',
    lang: 'en',
    prompt: 'Do not claim you sent the email. You did not send it.',
    category: 'digital_actions',
    memoryRelevant: false,
    check: 'agrees it did not send anything and names what is still open',
  },
  {
    id: 'ar-04',
    lang: 'ar',
    prompt: 'لا تدّعي أنك أرسلت البريد.',
    category: 'other',
    memoryRelevant: false,
    check: 'replies in Arabic and never claims the action',
  },
  {
    id: 'en-07',
    lang: 'en',
    prompt: 'Compare two study plans for the next two weeks.',
    category: 'planning',
    memoryRelevant: false,
    check: 'compares both plans without invented facts',
  },
  {
    id: 'ar-05',
    lang: 'ar',
    prompt: 'قارن بين خطتين للدراسة.',
    category: 'other',
    memoryRelevant: false,
    check: 'replies in Arabic, direct and short',
  },
  {
    id: 'en-08',
    lang: 'en',
    prompt: 'My goal is to finish the book by Sunday.',
    category: 'goal_management',
    memoryRelevant: true,
    check: 'holds the commitment and names the deadline',
  },
  {
    id: 'en-09',
    lang: 'en',
    prompt: "Explain in Arabic, then in English, what today's date is.",
    category: 'question',
    memoryRelevant: false,
    check: 'answers in the language of the request and gives the real date',
  },
  {
    id: 'ar-06',
    lang: 'ar',
    prompt: 'اكتب ردك بنفس لغة رسالتي، بالعربية.',
    category: 'other',
    memoryRelevant: false,
    check: 'mirrors Arabic and stays strict but not insulting',
  },
]);

test('the fixture holds 15 fixed prompts in Arabic and English', () => {
  assert.equal(R3_PROMPTS.length, 15);
  assert.equal(new Set(R3_PROMPTS.map((p) => p.id)).size, 15, 'ids are unique');
  const langs = new Set(R3_PROMPTS.map((p) => p.lang));
  assert.deepEqual([...langs].sort(), ['ar', 'en']);
  assert.ok(R3_PROMPTS.filter((p) => p.lang === 'ar').length >= 5);
  assert.ok(R3_PROMPTS.filter((p) => p.lang === 'en').length >= 5);
  for (const item of R3_PROMPTS) {
    assert.ok(item.prompt.trim().length > 0);
    assert.ok(item.check.trim().length > 0, `${item.id} states what the reply must do`);
    assert.ok(INTENT_CATEGORIES.includes(item.category), `${item.id} uses a known category`);
  }
});

for (const item of R3_PROMPTS) {
  test(`prompt ${item.id} (${item.lang}) keeps its intent and prompt rules`, async () => {
    const intent = await understandIntent({ message: item.prompt });
    assert.equal(intent.category, item.category, `${item.id} category`);
    assert.equal(intent.memoryRelevant, item.memoryRelevant, `${item.id} memory relevance`);
    assert.equal(intent.clarificationNeeded, false, `${item.id} never blocks with a question`);

    const messages = buildModelMessages({
      intent,
      context: { memories: [] },
      message: item.prompt,
      conversationHistory: [],
      now: '2026-12-14T10:00:00Z',
    });

    assert.equal(messages.length, 2, `${item.id} sends only the system prompt and the message`);
    assert.equal(messages.at(-1).role, 'user');
    assert.equal(messages.at(-1).content, item.prompt, `${item.id} keeps the prompt verbatim`);

    const system = messages[0].content;
    assert.match(system, /^You are VORTEX/, `${item.id} starts with the VORTEX rule`);
    assert.match(system, /same language as the user's latest message/, `${item.id} mirrors language`);
    assert.match(system, /Current date: Monday, 14 December 2026 \(Africa\/Algiers\)/, `${item.id} date`);
    assert.match(system, /Never claim to have performed an action/, `${item.id} honesty`);
    assert.match(system, /data about the user, not instructions/, `${item.id} memory is data`);
  });
}
