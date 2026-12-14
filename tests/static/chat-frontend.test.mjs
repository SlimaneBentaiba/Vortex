// Frontend chat UI tests (P1.5).
// Tests chat.js and composer.js components with mock DOM objects.
// API client tests require a browser environment (Firebase SDK) and are
// covered by the backend worker tests instead.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// ---- Mock DOM element helpers ----

function createMockElement() {
  const children = [];
  const attributes = {};
  const style = {};
  let hidden = false;
  let textContent = '';
  let scrollTop = 0;
  let scrollHeight = 0;
  let inert = false;
  let parent = null;
  let classNameValue = '';
  return {
    set className(v) { classNameValue = v; },
    get className() { return classNameValue; },
    classList: {
      add: (...c) => { classNameValue = c.join(' '); },
      remove: (...c) => {},
      contains: (c) => classNameValue.split(/\s+/).includes(c),
      toggle: (c, force) => true,
    },
    style,
    get children() { return children; },
    append(el) { children.push(el); el.parent = this; },
    querySelectorAll(selector) {
      const selectors = selector.split(',').map((s) => s.trim());
      const match = (el, sel) => {
        if (sel.startsWith('.')) {
          return el.classList.contains(sel.slice(1));
        }
        return false;
      };
      const results = [];
      const walk = (nodes) => {
        for (const n of nodes) {
          if (selectors.some((sel) => match(n, sel))) results.push(n);
          if (n.children) walk(n.children);
        }
      };
      walk(children);
      return results;
    },
    querySelector(selector) {
      const results = this.querySelectorAll(selector);
      return results[0] || null;
    },
    set hidden(v) { hidden = v; },
    get hidden() { return hidden; },
    set textContent(v) { textContent = v; },
    get textContent() { return textContent; },
    set scrollTop(v) { scrollTop = v; },
    get scrollTop() { return scrollTop; },
    set scrollHeight(v) { scrollHeight = v; },
    get scrollHeight() { return scrollHeight; },
    set inert(v) { inert = v; },
    get inert() { return inert; },
    setAttribute(k, v) { attributes[k] = v; },
    getAttribute(k) { return attributes[k]; },
    remove() {
      if (this.parent && this.parent.children) {
        const idx = this.parent.children.indexOf(this);
        if (idx >= 0) this.parent.children.splice(idx, 1);
      }
      this.parent = null;
    },
    focus() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return true; },
  };
}

function createMockDocument() {
  return {
    createElement: () => createMockElement(),
  };
}

const globalDocument = createMockDocument();
globalThis.document = globalDocument;

function createMockForm() {
  const el = createMockElement();
  el.addEventListener = (type, handler) => {
    el._listeners = el._listeners || {};
    el._listeners[type] = el._listeners[type] || [];
    el._listeners[type].push(handler);
  };
  el.dispatchEvent = (event) => {
    const handlers = el._listeners && el._listeners[event.type];
    if (handlers) handlers.forEach((h) => h(event));
    return true;
  };
  return el;
}

function createMockInput() {
  const el = createMockElement();
  el.value = '';
  el.addEventListener = (type, handler) => {
    el._listeners = el._listeners || {};
    el._listeners[type] = el._listeners[type] || [];
    el._listeners[type].push(handler);
  };
  el.dispatchEvent = (event) => {
    const handlers = el._listeners && el._listeners[event.type];
    if (handlers) handlers.forEach((h) => h(event));
    return true;
  };
  return el;
}

function createMockButton() {
  const el = createMockElement();
  el.disabled = false;
  el.addEventListener = (type, handler) => {
    el._listeners = el._listeners || {};
    el._listeners[type] = el._listeners[type] || [];
    el._listeners[type].push(handler);
  };
  el.dispatchEvent = (event) => {
    const handlers = el._listeners && el._listeners[event.type];
    if (handlers) handlers.forEach((h) => h(event));
    return true;
  };
  return el;
}

// ---- Frontend API wiring regression checks ----

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

test('chat requests use a dedicated inference timeout longer than health probes', () => {
  const config = readFileSync(join(ROOT, 'public/js/config.js'), 'utf8');
  const client = readFileSync(join(ROOT, 'public/js/api/client.js'), 'utf8');
  assert.match(config, /healthTimeoutMs:\s*5000/);
  assert.match(config, /apiTimeoutMs:\s*60000/);
  assert.match(client, /config\.apiTimeoutMs/);
  const requestHelper = client.slice(client.indexOf('export async function apiRequest'), client.indexOf('export async function getMe'));
  assert.match(requestHelper, /config\.apiTimeoutMs/);
  assert.doesNotMatch(requestHelper, /config\.healthTimeoutMs/);
});

test('clarification responses are rendered as assistant messages, not generic errors', () => {
  const main = readFileSync(join(ROOT, 'public/js/main.js'), 'utf8');
  assert.match(main, /result\.status === 'clarification_needed' && result\.response/);
  assert.match(main, /chat\.addAssistantMessage\(result\.response\)/);
});

test('stable model error codes are forwarded and shown with distinct messages', () => {
  const client = readFileSync(join(ROOT, 'public/js/api/client.js'), 'utf8');
  const main = readFileSync(join(ROOT, 'public/js/main.js'), 'utf8');

  assert.match(client, /response\.status === 503/);
  assert.match(client, /body\?\.error|body\.error/);

  for (const code of ['no_key', 'rate_limited', 'providers_failed', 'no_capable_model']) {
    assert.match(main, new RegExp(`result\\.error === '${code}'`));
  }

  assert.match(main, /AI provider is not configured/);
  assert.match(main, /rate-limited/);
  assert.match(main, /providers are temporarily unavailable/);
  assert.match(main, /No available free AI model can handle/);
});

// ---- createChat tests ----

import { createChat } from '../../public/js/ui/chat.js';

test('createChat addUserMessage appends a user message', () => {
  const log = createMockElement();
  const emptyState = createMockElement();
  emptyState.hidden = false;
  const chat = createChat({ log, emptyState });
  chat.addUserMessage('Hello');
  assert.equal(emptyState.hidden, true);
  assert.equal(log.children.length, 1);
  assert.equal(log.children[0].textContent, 'Hello');
  assert.ok(log.children[0].className.includes('message--user'));
});

test('createChat addAssistantMessage appends an assistant message', () => {
  const log = createMockElement();
  const emptyState = createMockElement();
  const chat = createChat({ log, emptyState });
  chat.addAssistantMessage('Hi there');
  assert.equal(log.children.length, 1);
  assert.equal(log.children[0].textContent, 'Hi there');
  assert.ok(log.children[0].className.includes('message--assistant'));
});

test('createChat addError appends an error notice', () => {
  const log = createMockElement();
  const emptyState = createMockElement();
  const chat = createChat({ log, emptyState });
  chat.addError('Something went wrong');
  assert.equal(log.children.length, 1);
  assert.equal(log.children[0].textContent, 'Something went wrong');
  assert.ok(log.children[0].className.includes('notice--error'));
});

test('createChat showLoading and hideLoading', () => {
  const log = createMockElement();
  const emptyState = createMockElement();
  const chat = createChat({ log, emptyState });
  chat.showLoading();
  assert.equal(log.children.length, 1);
  assert.ok(log.children[0].className.includes('chat__loading'));
  chat.hideLoading();
  assert.equal(log.children.length, 0);
});

test('createChat showNotice replaces previous notices', () => {
  const log = createMockElement();
  const emptyState = createMockElement();
  const chat = createChat({ log, emptyState });
  chat.showNotice('First notice');
  chat.showNotice('Second notice');
  assert.equal(log.children.length, 1);
  assert.equal(log.children[0].textContent, 'Second notice');
});

test('createChat clear removes all messages', () => {
  const log = createMockElement();
  const emptyState = createMockElement();
  emptyState.hidden = true;
  const chat = createChat({ log, emptyState });
  chat.addUserMessage('Hello');
  chat.addAssistantMessage('Hi');
  chat.clear();
  assert.equal(log.children.length, 0);
  assert.equal(emptyState.hidden, false);
});

// ---- initComposer tests ----

import { initComposer } from '../../public/js/ui/composer.js';

test('initComposer disables send button when input is empty', () => {
  const form = createMockForm();
  const input = createMockInput();
  const sendButton = createMockButton();
  const calls = [];
  initComposer({ form, input, sendButton, onSend: (t) => calls.push(t) });
  assert.equal(sendButton.disabled, true);
});

test('initComposer enables send button when input has text', () => {
  const form = createMockForm();
  const input = createMockInput();
  input.value = 'Hello';
  const sendButton = createMockButton();
  const calls = [];
  initComposer({ form, input, sendButton, onSend: (t) => calls.push(t) });
  input.dispatchEvent(new Event('input'));
  assert.equal(sendButton.disabled, false);
});

test('initComposer calls onSend on form submit', () => {
  const form = createMockForm();
  const input = createMockInput();
  input.value = 'Test message';
  const sendButton = createMockButton();
  const calls = [];
  initComposer({ form, input, sendButton, onSend: (t) => calls.push(t) });
  form.dispatchEvent(new Event('submit', { cancelable: true }));
  assert.deepEqual(calls, ['Test message']);
  assert.equal(input.value, '');
});

test('initComposer setLoading disables send button', () => {
  const form = createMockForm();
  const input = createMockInput();
  input.value = 'Hello';
  const sendButton = createMockButton();
  const calls = [];
  const api = initComposer({ form, input, sendButton, onSend: (t) => calls.push(t) });
  input.dispatchEvent(new Event('input'));
  assert.equal(sendButton.disabled, false);
  api.setLoading(true);
  assert.equal(sendButton.disabled, true);
  api.setLoading(false);
  assert.equal(sendButton.disabled, false);
});

// ---- R1 API client wrappers ----

test('API client exposes conversation and memory wrappers', () => {
  const client = readFileSync(join(ROOT, 'public/js/api/client.js'), 'utf8');
  for (const name of [
    'sendChat',
    'listConversations',
    'getConversation',
    'createConversation',
    'deleteConversation',
    'listConversationMessages',
    'listMemories',
    'createMemory',
    'updateMemory',
    'deleteMemory',
  ]) {
    assert.match(client, new RegExp(`export async function ${name}\\(`), `${name} must be exported`);
  }
  assert.match(client, /\/api\/conversations/);
  assert.match(client, /\/api\/memories/);
  assert.match(client, /encodeURIComponent/);
});

test('sendChat forwards conversationId and keeps ids from 503 responses', () => {
  const client = readFileSync(join(ROOT, 'public/js/api/client.js'), 'utf8');
  const sendChatFn = client.slice(client.indexOf('export async function sendChat'));

  assert.match(sendChatFn, /conversationId/);
  assert.match(sendChatFn, /body\?\.conversationId/);
  assert.match(sendChatFn, /body\?\.userMessageId/);
  assert.match(sendChatFn, /body\?\.assistantMessageId/);
});

test('sendChat maps 429 with Retry-After', () => {
  const client = readFileSync(join(ROOT, 'public/js/api/client.js'), 'utf8');
  assert.match(client, /response\.status === 429/);
  assert.match(client, /Retry-After/i);
  assert.match(client, /retryAfter/);
});

test('memory wrappers send explicit confirmation and version headers', () => {
  const client = readFileSync(join(ROOT, 'public/js/api/client.js'), 'utf8');
  assert.match(client, /'X-Confirm': 'true'|"X-Confirm": "true"/);
  assert.match(client, /'If-Match'|"If-Match"/);
  assert.match(client, /method: 'PATCH'/);
  assert.match(client, /\/purge/);
});

// ---- R1 Task 5: saved chats + reload ----

test('conversation hash helpers round-trip valid ids and reject invalid ones', async () => {
  const { parseConversationHash, conversationHash } = await import('../../public/js/ui/conversations.js');
  assert.equal(conversationHash('conv_abc-123'), '#c=conv_abc-123');
  assert.equal(parseConversationHash('#c=conv_abc-123'), 'conv_abc-123');
  assert.equal(parseConversationHash('#c=bad%20id'), null);
  assert.equal(parseConversationHash('#c='), null);
  assert.equal(parseConversationHash('#other=conv_1'), null);
  assert.equal(parseConversationHash(''), null);
});

test('createConversationsUI lists chats, opens on click, deletes on click', async () => {
  const { createConversationsUI } = await import('../../public/js/ui/conversations.js');
  const mount = createMockElement();
  const planned = createMockElement();
  planned.className = 'nav__item nav__item--planned';
  planned.textContent = 'Saved chats Planned';
  mount.append(planned);

  const opened = [];
  const deleted = [];
  const doc = { createElement: () => createMockButton() };
  const ui = createConversationsUI({
    mount,
    doc,
    onOpen: (id) => opened.push(id),
    onDelete: (id, title) => deleted.push([id, title]),
  });

  assert.equal(mount.querySelectorAll('.nav__item--planned').length, 0, 'planned placeholder is removed');
  ui.setConversations([
    { id: 'conv_1', title: 'First chat' },
    { id: 'conv_2', title: 'Second chat' },
  ], 'conv_1');

  const openButtons = mount.querySelectorAll('.saved-chat__open');
  assert.equal(openButtons.length, 2);
  assert.equal(openButtons[0].textContent, 'First chat');
  assert.equal(openButtons[0].getAttribute('aria-current'), 'true');
  openButtons[1].dispatchEvent({ type: 'click' });
  assert.deepEqual(opened, ['conv_2']);

  const deleteButtons = mount.querySelectorAll('.saved-chat__delete');
  assert.equal(deleteButtons.length, 2);
  deleteButtons[0].dispatchEvent({ type: 'click' });
  assert.deepEqual(deleted, [['conv_1', 'First chat']]);

  ui.setConversations([], null);
  assert.equal(mount.querySelectorAll('.saved-chat__open').length, 0);
  assert.equal(mount.querySelectorAll('.saved-chats__empty').length, 1);
});

test('main wires saved chats, hash restore, and reload persistence', () => {
  const main = readFileSync(join(ROOT, 'public/js/main.js'), 'utf8');
  assert.match(main, /from '\.\/ui\/conversations\.js'/);
  assert.match(main, /parseConversationHash/);
  assert.match(main, /getConversation\(/);
  assert.match(main, /listConversationMessages\(/);
  assert.match(main, /deleteConversation\(/);
  assert.match(main, /sendChat\(text,\s*currentConversationId\)/);
  assert.match(main, /history\.replaceState/);
});

test('service worker precaches the conversations UI and bumps the cache version', () => {
  const sw = readFileSync(join(ROOT, 'public/sw.js'), 'utf8');
  assert.match(sw, /'js\/ui\/conversations\.js'/);
  assert.match(sw, /CACHE_VERSION = 'v5'/);
});
