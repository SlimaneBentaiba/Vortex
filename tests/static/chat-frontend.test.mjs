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
    addEventListener(type, handler) {
      this._listeners = this._listeners || {};
      this._listeners[type] = this._listeners[type] || [];
      this._listeners[type].push(handler);
    },
    removeEventListener(type, handler) {
      const list = this._listeners && this._listeners[type];
      if (list) this._listeners[type] = list.filter((h) => h !== handler);
    },
    dispatchEvent(event) {
      const handlers = this._listeners && this._listeners[event.type];
      if (handlers) handlers.forEach((h) => h(event));
      return true;
    },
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

import { createChat, textDirection } from '../../public/js/ui/chat.js';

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
  assert.doesNotMatch(sw, /CACHE_VERSION = 'v4'/);
});

// ---- R1 Task 6: memory screen ----

const tick = () => new Promise((resolve) => setImmediate(resolve));

function memoryDoc() {
  return { createElement: () => createMockButton() };
}

function makeMemoryApi(items, calls, overrides = {}) {
  return {
    async listMemories() {
      return { ok: true, items: items.map((m) => ({ ...m })), nextCursor: null };
    },
    async createMemory(input, options) {
      calls.push(['create', input, options]);
      if (overrides.create) return overrides.create(input, options);
      items.push({
        id: 'mem_1', type: input.type, title: input.title, content: input.content,
        updatedAt: 't1', status: 'active',
      });
      return { ok: true };
    },
    async updateMemory(id, patch, options) {
      calls.push(['update', id, patch, options]);
      if (overrides.update) return overrides.update(id, patch, options);
      items[0] = { ...items[0], ...patch, updatedAt: 't2' };
      return { ok: true };
    },
    async deleteMemory(id) {
      calls.push(['delete', id]);
      if (overrides.delete) return overrides.delete(id);
      items.length = 0;
      return { ok: true };
    },
  };
}

test('memory screen lists memories after opening from the sidebar', async () => {
  const { createMemoryUI } = await import('../../public/js/ui/memory.js');
  const items = [{
    id: 'mem_1', type: 'knowledge', title: 'First memory', content: 'Body text',
    updatedAt: '2026-01-01T00:00:00.000Z', status: 'active',
  }];
  const mount = createMockElement();
  const root = createMockElement();
  const ui = createMemoryUI({
    mount, root, doc: memoryDoc(),
    api: makeMemoryApi(items, []),
    confirm: () => true,
  });

  const openButton = mount.querySelector('.memory-open');
  assert.ok(openButton, 'sidebar exposes a Memory button');
  assert.equal(openButton.textContent, 'Memory');
  openButton.dispatchEvent({ type: 'click' });
  await tick();

  assert.equal(root.querySelectorAll('.memory-item').length, 1);
  assert.equal(root.querySelector('.memory-item__title').textContent, 'First memory');
  assert.equal(root.querySelector('.memory-item__content').textContent, 'Body text');
  ui.close();
});

test('memory screen adds, edits, and deletes a memory', async () => {
  const { createMemoryUI } = await import('../../public/js/ui/memory.js');
  const items = [];
  const calls = [];
  const confirmations = [];
  const mount = createMockElement();
  const root = createMockElement();
  const ui = createMemoryUI({
    mount, root, doc: memoryDoc(),
    api: makeMemoryApi(items, calls),
    confirm: (message) => { confirmations.push(message); return true; },
  });
  ui.open();
  await tick();

  const form = root.querySelector('.memory-form');
  root.querySelector('.memory-type').value = 'knowledge';
  root.querySelector('.memory-title').value = 'New memory';
  root.querySelector('.memory-content').value = 'Some content';
  form.dispatchEvent({ type: 'submit', preventDefault() {} });
  await tick();

  assert.deepEqual(calls[0], [
    'create',
    { type: 'knowledge', title: 'New memory', content: 'Some content' },
    { confirmed: true },
  ]);
  assert.equal(root.querySelectorAll('.memory-item').length, 1);
  assert.equal(root.querySelector('.memory-title').value, '', 'form resets after save');

  root.querySelector('.memory-item__edit').dispatchEvent({ type: 'click' });
  assert.equal(root.querySelector('.memory-title').value, 'New memory');
  assert.equal(root.querySelector('.memory-content').value, 'Some content');
  root.querySelector('.memory-title').value = 'Updated memory';
  form.dispatchEvent({ type: 'submit', preventDefault() {} });
  await tick();

  assert.equal(calls[1][0], 'update');
  assert.equal(calls[1][1], 'mem_1');
  assert.deepEqual(calls[1][2], { title: 'Updated memory', content: 'Some content' });
  assert.equal(calls[1][3].confirmed, true);
  assert.equal(calls[1][3].expectUpdatedAt, 't1');
  assert.equal(root.querySelector('.memory-item__title').textContent, 'Updated memory');

  root.querySelector('.memory-item__delete').dispatchEvent({ type: 'click' });
  await tick();
  assert.deepEqual(calls[2], ['delete', 'mem_1']);
  assert.equal(confirmations.length, 1);
  assert.equal(root.querySelectorAll('.memory-item').length, 0);
  assert.equal(root.querySelector('.memory-empty').textContent, 'No memories yet.');
});

test('memory screen surfaces validation and secret rejection errors', async () => {
  const { createMemoryUI } = await import('../../public/js/ui/memory.js');
  const items = [];
  const calls = [];
  const mount = createMockElement();
  const root = createMockElement();
  const ui = createMemoryUI({
    mount, root, doc: memoryDoc(),
    api: makeMemoryApi(items, calls, {
      create: async () => ({ ok: false, error: 'secret_detected' }),
    }),
    confirm: () => true,
  });
  ui.open();
  await tick();

  const form = root.querySelector('.memory-form');
  root.querySelector('.memory-title').value = '';
  root.querySelector('.memory-content').value = '';
  form.dispatchEvent({ type: 'submit', preventDefault() {} });
  await tick();
  assert.equal(calls.length, 0, 'empty form never calls the API');
  assert.match(root.querySelector('.memory-status').textContent, /required/i);

  root.querySelector('.memory-title').value = 'A title';
  root.querySelector('.memory-content').value = 'password: hunter2';
  form.dispatchEvent({ type: 'submit', preventDefault() {} });
  await tick();
  assert.equal(calls.length, 1);
  const status = root.querySelector('.memory-status');
  assert.equal(status.hidden, false);
  assert.match(status.textContent, /secret/i);
  assert.match(status.className, /notice--error/);
});

test('main wires the memory screen and service worker precaches it', () => {
  const main = readFileSync(join(ROOT, 'public/js/main.js'), 'utf8');
  assert.match(main, /createMemoryUI/);
  assert.match(main, /listMemories/);
  assert.match(main, /createMemory/);
  assert.match(main, /updateMemory/);
  assert.match(main, /deleteMemory/);
  const sw = readFileSync(join(ROOT, 'public/sw.js'), 'utf8');
  assert.match(sw, /'js\/ui\/memory\.js'/);
  assert.doesNotMatch(sw, /CACHE_VERSION = 'v5'/);
});

// ---- R1 Task 8: "Remember that..." confirmation card ----

test('memory proposal card saves only after Confirm and then locks', async () => {
  const log = createMockElement();
  const emptyState = createMockElement();
  const chat = createChat({ log, emptyState });
  const proposal = {
    type: 'personal',
    title: 'My birthday is May 5',
    content: 'My birthday is May 5',
  };
  const confirmed = [];
  chat.addMemoryProposal(proposal, {
    async onConfirm(p) {
      confirmed.push(p);
      return { ok: true };
    },
    onCancel() {
      confirmed.push('cancel');
    },
  });

  const card = log.querySelector('.memory-proposal');
  assert.ok(card);
  assert.equal(card.querySelector('.memory-proposal__content').textContent, proposal.content);
  assert.equal(confirmed.length, 0, 'rendering a proposal never saves it');

  card.querySelector('.memory-proposal__confirm').dispatchEvent({ type: 'click' });
  await tick();
  await tick();
  assert.deepEqual(confirmed, [proposal]);
  assert.equal(card.querySelectorAll('.memory-proposal__confirm').length, 0);
  assert.match(card.querySelector('.memory-proposal__status').textContent, /Saved/i);
});

test('memory proposal Cancel discards and save errors are shown', async () => {
  const log = createMockElement();
  const emptyState = createMockElement();
  const chat = createChat({ log, emptyState });
  const calls = [];
  chat.addMemoryProposal({
    type: 'personal',
    title: 'Secret note',
    content: 'password: hunter2',
  }, {
    async onConfirm() {
      calls.push('confirm');
      return { ok: false, error: 'secret_detected' };
    },
    onCancel() {
      calls.push('cancel');
    },
  });

  const card = log.querySelector('.memory-proposal');
  card.querySelector('.memory-proposal__confirm').dispatchEvent({ type: 'click' });
  await tick();
  await tick();
  const status = card.querySelector('.memory-proposal__status');
  assert.equal(status.hidden, false);
  assert.match(status.textContent, /secret/i);
  assert.match(status.className, /notice--error/);
  assert.ok(card.querySelector('.memory-proposal__confirm'), 'confirm stays available after failure');

  card.querySelector('.memory-proposal__cancel').dispatchEvent({ type: 'click' });
  assert.deepEqual(calls, ['confirm', 'cancel']);
  assert.equal(log.querySelectorAll('.memory-proposal').length, 0);
});

test('chat clear discards pending memory proposals without saving', () => {
  const log = createMockElement();
  const emptyState = createMockElement();
  const chat = createChat({ log, emptyState });
  let saved = false;
  chat.addMemoryProposal({ type: 'personal', title: 'T', content: 'C' }, {
    async onConfirm() {
      saved = true;
      return { ok: true };
    },
  });
  chat.clear();
  assert.equal(log.querySelectorAll('.memory-proposal').length, 0);
  assert.equal(saved, false);
});

test('main confirms proposals through the memory API and service worker bumps cache', () => {
  const main = readFileSync(join(ROOT, 'public/js/main.js'), 'utf8');
  assert.match(main, /result\.memoryProposal/);
  const proposalBlock = main.slice(main.indexOf('addMemoryProposal'), main.indexOf('addMemoryProposal') + 600);
  assert.match(proposalBlock, /createMemory\(/);
  assert.match(proposalBlock, /confirmed: true/);
  const sw = readFileSync(join(ROOT, 'public/sw.js'), 'utf8');
  assert.doesNotMatch(sw, /CACHE_VERSION = 'v6'/);
});

// ---- R1 Task 9: settings shell ----

test('settings UI shows signed-in/out states, memory link, and sign out', async () => {
  const { createSettingsUI } = await import('../../public/js/ui/settings.js');
  const mount = createMockElement();
  const planned = createMockElement();
  planned.className = 'nav__item nav__item--planned';
  planned.textContent = 'Settings Planned';
  mount.append(planned);

  const root = createMockElement();
  const calls = [];
  const ui = createSettingsUI({
    mount,
    root,
    doc: { createElement: () => createMockButton() },
    onOpenMemory: () => calls.push('memory'),
    onSignOut: () => calls.push('signout'),
  });

  assert.equal(mount.querySelectorAll('.nav__item--planned').length, 0, 'planned Settings is replaced');
  assert.ok(mount.querySelector('.settings-open'));

  ui.setAccount({ signedIn: true, email: 'person@example.test' });
  assert.match(root.querySelector('.settings-account').textContent, /person@example\.test/);
  const signOutButton = root.querySelector('.settings-signout');
  const memoryButton = root.querySelector('.settings-memory');
  assert.equal(signOutButton.hidden, false);
  assert.equal(memoryButton.disabled, false);

  ui.setBackendStatus('online');
  assert.match(root.querySelector('.settings-backend').textContent, /online/i);

  ui.open();
  memoryButton.dispatchEvent({ type: 'click' });
  signOutButton.dispatchEvent({ type: 'click' });
  assert.deepEqual(calls, ['memory', 'signout']);

  ui.setAccount({ signedIn: false });
  assert.match(root.querySelector('.settings-account').textContent, /Not signed in/);
  assert.equal(signOutButton.hidden, true);
  assert.equal(memoryButton.disabled, true);
});

// ---- R3 Task 4: per-message right-to-left layout ----

test('each message takes the direction of its own text', () => {
  assert.equal(textDirection('غداً عندي موعد'), 'rtl');
  assert.equal(textDirection('Good morning'), 'ltr');
  assert.equal(textDirection('OK يا صديقي'), 'ltr', 'first strong character wins');
  assert.equal(textDirection('1234 2026'), 'ltr');
  assert.equal(textDirection(''), 'ltr');

  const log = createMockElement();
  const chat = createChat({ log, emptyState: createMockElement() });
  chat.addUserMessage('غداً عندي موعد');
  chat.addAssistantMessage('غداً عندك موعد مع الطبيب.');
  assert.equal(log.children[0].dir, 'rtl');
  assert.equal(log.children[1].dir, 'rtl');

  const logEn = createMockElement();
  const chatEn = createChat({ log: logEn, emptyState: createMockElement() });
  chatEn.addUserMessage('Tomorrow I have an appointment.');
  assert.equal(logEn.children[0].dir, 'ltr');
});

test('the app frame stays left-to-right while messages flip', () => {
  const html = readFileSync(join(ROOT, 'public/index.html'), 'utf8');
  assert.match(html, /<html lang="en">/);
  assert.doesNotMatch(html, /<html[^>]*dir=/);
});

test('stylesheets use logical properties for right-to-left safety', () => {
  for (const file of ['public/css/base.css', 'public/css/layout.css', 'public/css/components.css']) {
    const css = readFileSync(join(ROOT, file), 'utf8');
    assert.doesNotMatch(css, /(margin|padding|border)-(left|right)\b/, `${file} must not use a physical side`);
    assert.doesNotMatch(css, /text-align:\s*(left|right)\b/, `${file} must align to start/end`);
  }
  const layout = readFileSync(join(ROOT, 'public/css/layout.css'), 'utf8');
  assert.match(layout, /inset-inline: 0 auto/);
});

// ---- R3 Task 5: loading and error states ----

test('the loading state shows three dots and announces itself', () => {
  const log = createMockElement();
  const chat = createChat({ log, emptyState: createMockElement() });
  chat.showLoading();

  const loading = log.querySelector('.chat__loading');
  assert.ok(loading);
  assert.equal(loading.getAttribute('role'), 'status');
  assert.equal(loading.querySelectorAll('.chat__loading-dot').length, 3);
  assert.equal(log.querySelector('.visually-hidden').textContent, 'VORTEX is thinking…');
});

test('the reply replaces the loading state instead of stacking on it', () => {
  const log = createMockElement();
  const chat = createChat({ log, emptyState: createMockElement() });
  chat.showLoading();
  chat.addAssistantMessage('Here is the answer.');
  assert.equal(log.querySelectorAll('.chat__loading').length, 0);
  assert.equal(log.querySelectorAll('.message--assistant').length, 1);
});

test('errors are announced as alerts and keep their own direction', () => {
  const log = createMockElement();
  const chat = createChat({ log, emptyState: createMockElement() });
  chat.addError('Cannot reach the backend.');
  const error = log.querySelector('.notice--error');
  assert.equal(error.getAttribute('role'), 'alert');
  assert.equal(error.dir, 'ltr');
  assert.equal(log.querySelectorAll('.chat__loading').length, 0);
});

test('loading dots stop moving when the person asks for less motion', () => {
  const css = readFileSync(join(ROOT, 'public/css/components.css'), 'utf8');
  assert.match(css, /@keyframes loading-pulse/);
  assert.match(css, /\.chat__loading-dot\s*\{/);
  assert.match(css, /\.notice--error\s*\{/);

  const base = readFileSync(join(ROOT, 'public/css/base.css'), 'utf8');
  assert.match(base, /prefers-reduced-motion: reduce/);
  assert.match(base, /animation: none !important/);
});

test('settings module has no hardcoded email and is wired by main', () => {
  const settings = readFileSync(join(ROOT, 'public/js/ui/settings.js'), 'utf8');
  assert.doesNotMatch(settings, /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
  assert.doesNotMatch(settings, /firebase|api[_-]?key|secret|token/i);

  const main = readFileSync(join(ROOT, 'public/js/main.js'), 'utf8');
  assert.match(main, /createSettingsUI/);
  assert.match(main, /onOpenMemory/);
  assert.match(main, /onSignOut/);
  assert.match(main, /settingsUI\.setAccount/);
  assert.match(main, /settingsUI\.setBackendStatus/);

  const sw = readFileSync(join(ROOT, 'public/sw.js'), 'utf8');
  assert.match(sw, /'js\/ui\/settings\.js'/);
  assert.doesNotMatch(sw, /CACHE_VERSION = 'v7'/);
});
