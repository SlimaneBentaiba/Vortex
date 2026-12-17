// R9 acceptance (static): voice in, voice out, tap-to-listen briefings and
// graceful degradation are wired end to end without auto-play or provider
// credentials in the browser.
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
const sw = read('public/sw.js');
const client = read('public/js/api/client.js');
const player = read('public/js/voice/player.js');
const recorder = read('public/js/voice/recorder.js');

test('R9 UI: mic button records, transcribes through the same chat turn and speaks', () => {
  assert.match(html, /id="mic-button"/);
  const micTag = html.slice(html.indexOf('id="mic-button"') - 160, html.indexOf('id="mic-button"') + 200);
  assert.doesNotMatch(micTag, /aria-disabled="true"/, 'mic must be enabled for recording');
  assert.match(micTag, /aria-pressed="false"/);
  assert.match(html, /id="listen-button"/);
  assert.match(html, /id="listen-button"[\s\S]{0,120}hidden/);

  assert.match(main, /import \{ createVoiceRecorder \} from '\.\/voice\/recorder\.js'/);
  assert.match(main, /import \{ createVoicePlayer \} from '\.\/voice\/player\.js'/);
  assert.match(main, /transcribe: \(blob\) => transcribeAudio\(blob\)/);
  assert.match(main, /onTranscript: \(text\) => \{[\s\S]{0,120}submitTurn\(text, \{ speak: true \}\)/);
  assert.match(main, /result\.status === 'clarification_needed' && result\.response/);
  assert.match(main, /chat\.addAssistantMessage\(result\.response\)/);
  assert.doesNotMatch(main, /initMicPlaceholder/, 'the placeholder must not intercept the mic button');

  const submit = main.slice(main.indexOf('async function submitTurn'), main.indexOf('const composer = initComposer'));
  assert.match(submit, /sendChat\(text,\s*currentConversationId\)/);
  assert.match(submit, /if \(speak && canAutoSpeak\(responseText\)\) void voicePlayer\.speak\(responseText, \{ kind: 'reply' \}\)/);
  assert.match(submit, /if \(speak && canAutoSpeak\(result\.response\)\) void voicePlayer\.speak\(result\.response, \{ kind: 'reply' \}\)/);
  assert.match(main, /function canAutoSpeak\(text\)/);
  assert.match(main, /const SENSITIVE_SPEECH_RE/);

  // Assistant messages get a tap-to-play speaker control wired to onSpeak.
  assert.match(chat, /createChat\(\{ log, emptyState, onSpeak \}\)/);
  assert.match(chat, /speakButton\.setAttribute\('aria-label', 'Listen to this reply'\)/);
  assert.match(chat, /speakButton\.addEventListener\('click', \(\) => \{[\s\S]{0,120}onSpeak\(text\)/);
  assert.match(main, /onSpeak: \(text\) => \{ void voicePlayer\.speak\(text, \{ kind: 'reply' \}\); \}/);
});

test('R9 UI: voice player is user-tapped and falls back to browser speech on quota errors', () => {
  assert.match(main, /const voicePlayer = createVoicePlayer\(\{[\s\S]{0,140}synthesize: synthesizeSpeech[\s\S]{0,120}onStatus: \(message\) => say\(message\)/);
  assert.match(player, /browserSpeak/);
  assert.match(player, /fallback: true/);
  assert.match(player, /Voice quota is used up\. Using the browser voice\./);
  assert.match(client, /fallback: 'browser'/);
  assert.match(player, /errorCode === 'quota_exhausted'/);
  // Only explicit user gestures call speak; module import never starts playback.
  assert.match(player, /async function speak\(text/);
  assert.doesNotMatch(player, /onload|DOMContentLoaded|autoplay|setInterval/i);
  // Recorder never uploads directly to a provider and cleans up mic tracks.
  assert.match(recorder, /stopTracks\(\)/);
  assert.doesNotMatch(recorder, /api\.elevenlabs|api\.groq|ELEVENLABS_API_KEY|GROQ_API_KEY/);
});

test('R9 UI: briefing is tap-to-listen only and never auto-plays from hash or service worker', () => {
  assert.match(main, /import \{[\s\S]*getVoiceBriefing,[\s\S]*\} from '\.\/api\/client\.js'/);
  assert.match(main, /async function playBriefing\(kind = listenKind\)/);
  assert.match(main, /const result = await getVoiceBriefing\(kind\)/);
  assert.match(main, /await voicePlayer\.speak\(result\.text, \{ kind: 'briefing' \}\)/);
  assert.match(main, /listenButton\.addEventListener\('click', \(\) => \{ void playBriefing\(\); \}\)/);

  const intent = main.slice(main.indexOf('function listenKindFromHash'), main.indexOf("if ('serviceWorker' in navigator)"));
  assert.doesNotMatch(intent, /playBriefing|voicePlayer\.speak|getVoiceBriefing/, 'loading #listen must only reveal the button');
  assert.match(intent, /if \(kind\) showListenButton\(kind\)/);

  const swMessage = main.slice(main.indexOf("navigator.serviceWorker.addEventListener('message'"));
  assert.match(swMessage, /data\.type === 'voice-briefing'/);
  assert.match(swMessage, /showListenButton\(/);
  assert.doesNotMatch(swMessage.slice(0, 400), /playBriefing|voicePlayer\.speak/, 'push message must not start audio');
});

test('R9 UI: browser code keeps secrets out and only calls the Worker API', () => {
  for (const [name, source] of Object.entries({ main, chat, client, player, recorder })) {
    assert.doesNotMatch(source, /ELEVENLABS_API_KEY|GROQ_API_KEY|xi-api-key|api\.elevenlabs\.io|api\.groq\.com/i, name);
    assert.doesNotMatch(source, /eval\s*\(|innerHTML\s*=/, name);
  }
  assert.match(html, /connect-src 'self' http:\/\/localhost:8787 https:\/\/vortex-worker\.slimaneprs1\.workers\.dev/);
  assert.doesNotMatch(html, /elevenlabs|groq/i);
  assert.match(client, /api\/voice\/status/);
  assert.match(client, /api\/voice\/tts/);
  assert.match(client, /api\/voice\/transcribe/);
  assert.match(client, /api\/voice\/briefing/);
});

test('R9 service worker: voice modules are precached and the cache version is bumped', () => {
  assert.match(sw, /'js\/voice\/player\.js'/);
  assert.match(sw, /'js\/voice\/recorder\.js'/);
  assert.match(sw, /const CACHE_VERSION = 'v14'/);
  assert.doesNotMatch(sw, /CACHE_VERSION = 'v12'/);
  assert.doesNotMatch(sw, /CACHE_VERSION = 'v13'/);
});
