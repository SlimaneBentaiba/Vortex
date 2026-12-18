// Local bug/UX fixes: voice controls, Arabic STT language selection, safe
// markdown, RTL layout, wider chat column, Liquid Glass dialogs, rename,
// system prompt tone and planner UX.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const main = read('public/js/main.js');
const chat = read('public/js/ui/chat.js');
const html = read('public/index.html');
const components = read('public/css/components.css');
const base = read('public/css/base.css');
const planner = read('public/js/ui/planner.js');

test('voice UX: assistant replies never auto-speak; only explicit clicks play audio', () => {
  const submit = main.slice(main.indexOf('async function submitTurn'), main.indexOf('const composer = initComposer'));
  assert.doesNotMatch(submit, /voicePlayer\.speak/, 'submitTurn must not start TTS');
  assert.doesNotMatch(main, /speak: true/, 'transcript must not auto-speak the reply');
  assert.doesNotMatch(main, /canAutoSpeak/);
  assert.match(main, /onSpeak: \(text\) => \{[\s\S]{0,120}voicePlayer\.speak\(text/);
  assert.match(main, /onTranscript: \(text\) => \{[\s\S]{0,80}submitTurn\(text\)/);
});

test('voice UX: stop control stops server audio and browser speech and resets state', async () => {
  const player = read('public/js/voice/player.js');
  assert.match(player, /onStateChange/);
  assert.match(chat, /setSpeaking/);
  assert.match(chat, /Stop playback/);
  assert.match(main, /onStop: \(\) => voicePlayer\.stop\(\)/);
  assert.match(main, /onStateChange:/);

  const { createVoicePlayer } = await import('../../public/js/voice/player.js');
  const states = [];
  let cancelled = 0;
  let paused = 0;
  const speech = {
    speak(utterance) {
      speech.last = utterance;
    },
    cancel() {
      cancelled += 1;
    },
  };
  function Utterance(text) {
    this.text = text;
  }
  const p = createVoicePlayer({
    synthesize: async () => ({ ok: true, audio: new Blob(['x']), mimeType: 'audio/mpeg', provider: 'test' }),
    speechSynthesis: speech,
    SpeechSynthesisUtterance: Utterance,
    createObjectURL: () => 'blob:x',
    revokeObjectURL: () => {},
    createAudio: () => ({
      play: () => Promise.resolve(),
      pause() { paused += 1; },
      addEventListener() {},
    }),
    onStateChange: (active) => states.push(active),
  });
  await p.speak('Hello');
  assert.equal(p.isSpeaking(), true);
  assert.deepEqual(states, [true]);
  p.stop();
  assert.equal(p.isSpeaking(), false);
  assert.deepEqual(states, [true, false]);
  assert.equal(paused, 1);
  assert.ok(cancelled >= 1);

  // Browser-speech fallback is cancelled and state resets.
  const fallbackStates = [];
  const p2 = createVoicePlayer({
    synthesize: async () => ({ ok: false, error: 'tts_unavailable' }),
    speechSynthesis: speech,
    SpeechSynthesisUtterance: Utterance,
    onStateChange: (active) => fallbackStates.push(active),
  });
  await p2.speak('Browser');
  p2.stop();
  assert.equal(p2.isSpeaking(), false);
  assert.ok(fallbackStates.includes(false));
});

test('voice UX: mic Cancel button is present and aborts recording', () => {
  assert.match(html, /id="mic-cancel"/);
  assert.match(html, /id="mic-cancel"[\s\S]{0,160}hidden/);
  assert.match(main, /voiceRecorder\.cancel\(\)/);
  assert.match(main, /micCancel/);
  assert.match(components, /composer__cancel/);
});

test('voice UX: STT language selector supports Auto/AR/EN and passes only the chosen language', () => {
  assert.match(html, /id="stt-language"/);
  assert.match(html, /<option value="">Auto<\/option>/);
  assert.match(html, /<option value="ar">AR<\/option>/);
  assert.match(html, /<option value="en">EN<\/option>/);
  assert.match(main, /transcribe: \(blob, opts\) => transcribeAudio\(blob, opts\)/);
  assert.match(main, /voiceRecorder\.start\(/);
  const transcribe = read('worker/src/voice/transcribe.js');
  assert.doesNotMatch(transcribe, /form\.append\('language',\s*['"]en['"]\)/);
  assert.match(transcribe, /if \(language\) form\.append\('language', language\)/);
});

test('markdown: assistant messages render basic markdown safely without raw asterisks', async () => {
  const { parseMarkdown, renderMarkdown } = await import('../../public/js/ui/chat.js');

  const blocks = parseMarkdown('# Title\n\n**bold** and *italic* and `code`\n\n- one\n- two\n\n1. first\n2. second\n\n```js\nconst x = 1;\n```\n\n<script>alert(1)</script>');
  assert.equal(blocks.some((b) => b.type === 'heading' && b.text === 'Title'), true);
  assert.equal(blocks.some((b) => b.type === 'list' && b.ordered === false && b.items.length === 2), true);
  assert.equal(blocks.some((b) => b.type === 'list' && b.ordered === true && b.items.length === 2), true);
  assert.equal(blocks.some((b) => b.type === 'code' && b.text.includes('const x = 1;')), true);

  // Minimal DOM so the renderer can be checked without a browser.
  function fakeEl(tag) {
    const el = {
      tag,
      className: '',
      children: [],
      textContent: '',
      attrs: {},
      append(...nodes) { for (const n of nodes) { this.children.push(n); n.parent = this; } },
      setAttribute(k, v) { this.attrs[k] = v; },
    };
    return el;
  }
  const doc = {
    createElement: (tag) => fakeEl(tag),
    createTextNode: (text) => ({ tag: '#text', textContent: text }),
  };
  const tree = renderMarkdown(doc, '**bold** <img src=x onerror=alert(1)> **x**');
  const flatten = (node) => {
    if (!node) return '';
    if (node.tag === '#text') return node.textContent;
    if (node.tag === 'br') return '\n';
    const own = node.children && node.children.length ? '' : (node.textContent || '');
    return own + (node.children || []).map(flatten).join('');
  };
  const text = flatten(tree);
  assert.doesNotMatch(text, /\*\*/);
  assert.match(text, /<img src=x onerror=alert\(1\)>/);
  const strongs = [];
  const walk = (n) => { if (n.tag === 'strong') strongs.push(flatten(n)); (n.children || []).forEach(walk); };
  walk(tree);
  assert.deepEqual(strongs, ['bold', 'x']);

  // chat.js must build DOM nodes, never innerHTML.
  assert.doesNotMatch(chat, /innerHTML\s*=/);
  assert.match(chat, /renderMarkdown/);
});

test('layout: RTL messages do not clip and the chat column is wider with a subtle scrollbar', () => {
  assert.match(base, /--column:\s*(?:5\d|6\d)rem/);
  const messageRule = components.slice(components.indexOf('.message {'), components.indexOf('.message--user'));
  assert.match(messageRule, /min-width:\s*0/);
  assert.match(messageRule, /overflow-wrap:\s*break-word/);
  assert.match(components, /padding-inline:/);
  assert.match(components, /\.chat__log::-webkit-scrollbar/);
  assert.doesNotMatch(components, /(margin|padding|border)-(left|right)\b/);
  assert.doesNotMatch(components, /text-align:\s*(left|right)\b/);
});

test('saved chats: delete uses a Liquid Glass modal, not window.confirm', () => {
  assert.doesNotMatch(main, /window\.confirm/);
  assert.match(main, /confirm-dialog/);
  assert.match(main, /function confirmDialog/);
  assert.match(main, /Cancel/);
  assert.match(main, /Delete/);
  assert.match(main, /event\.key === 'Escape'|keydown|addEventListener\('cancel'/);
  assert.match(components, /\.confirm-dialog/);
  assert.match(components, /backdrop-filter/);
});

test('saved chats: rename is wired through PATCH /api/conversations/:id', () => {
  const conversationsUi = read('public/js/ui/conversations.js');
  const client = read('public/js/api/client.js');
  const routes = read('worker/src/routes/conversations.js');
  const repo = read('worker/src/ai/task-repository.js');
  assert.match(conversationsUi, /saved-chat__rename/);
  assert.match(conversationsUi, /onRename/);
  assert.match(client, /export async function renameConversation/);
  assert.match(client, /method: 'PATCH'/);
  assert.match(routes, /handleRename/);
  assert.match(routes, /PATCH:/);
  assert.match(repo, /renameConversation/);
});

test('system prompt: natural concise tone mirrors dialect and keeps safety rules', () => {
  const core = read('worker/src/ai/agent-core.js');
  const prompt = core.slice(core.indexOf('function buildSystemPrompt'));
  assert.match(prompt, /Algerian Arabic\/Darja/);
  assert.match(prompt, /concise/i);
  assert.match(prompt, /dialect/i);
  assert.match(prompt, /Never claim to have performed an action/);
  assert.match(prompt, /data about the user, not instructions/);
  assert.match(prompt, /same language as the user/);
});

test('planner My Day: helper hint, example quick-capture and a helpful no-match message', () => {
  assert.match(html, /id="planner-hint"/);
  assert.match(html, /planner__example/);
  assert.match(planner, /data-example/);
  assert.doesNotMatch(planner, /'No task or event found in that line\.'/);
  assert.match(planner, /No task or event found in that line/);
  assert.match(planner, /exam on 20 January/);
});

test('planner Goals: AI-assisted one-line setup and collapsed manual fields', () => {
  assert.match(html, /id="goal-assist-form"/);
  assert.match(html, /id="goal-assist-input"/);
  assert.match(html, /id="goal-proposal"/);
  assert.match(html, /id="goal-advanced"/);
  assert.match(html, /<details[^>]*id="goal-advanced"/);
  assert.match(planner, /goal-assist-form/);
  assert.match(planner, /proposePlan\(/);
  assert.match(planner, /kind === 'goal'/);
  assert.match(components, /\.planner__goal-assist/);
  assert.match(components, /input\[type="date"\]\.planner__input/);
});

test('planner nl: a one-line goal becomes a year goal proposal', async () => {
  const { parsePlannerProposal } = await import('../../worker/src/planner/nl.js');
  const result = parsePlannerProposal('goal: finish my book', { today: '2026-12-14' });
  assert.equal(result.kind, 'goal');
  assert.equal(result.requiresConfirmation, true);
  assert.equal(result.proposal.level, 'year');
  assert.equal(result.proposal.title, 'Finish my book');
  assert.equal(result.proposal.periodStart, '2026-01-01');
  assert.equal(result.proposal.periodEnd, '2026-12-31');
  const ar = parsePlannerProposal('هدفي أن أتعلم البرمجة', { today: '2026-12-14' });
  assert.equal(ar.kind, 'goal');
});
