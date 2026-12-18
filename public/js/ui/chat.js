// Chat log: renders messages. Messages exist only in memory (nothing is saved).

const RTL_CHARS = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;
const LTR_CHARS = /[A-Za-z\u00C0-\u024F\u0400-\u058F]/;

/**
 * Picks the direction of one message from its first strong character.
 * The app frame stays left-to-right; only the message text flips.
 * @param {string} text
 * @returns {'rtl'|'ltr'}
 */
export function textDirection(text) {
  for (const char of String(text || '')) {
    if (RTL_CHARS.test(char)) return 'rtl';
    if (LTR_CHARS.test(char)) return 'ltr';
  }
  return 'ltr';
}

const MARKDOWN_RE = /(\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`|^#{1,6}\s|^```|^\s*[-+*]\s|^\s*\d+[.)]\s)/m;

/**
 * Parse basic Markdown into block tokens. This never produces HTML: the DOM
 * renderer below inserts every piece of text with textContent, so untrusted
 * model output cannot inject markup.
 * @param {string} text
 * @returns {object[]}
 */
export function parseMarkdown(text) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (/^```/.test(line.trim())) {
      const codeLines = [];
      i += 1;
      while (i < lines.length && !/^```/.test(lines[i].trim())) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ type: 'code', text: codeLines.join('\n') });
      continue;
    }
    if (line.trim() === '') {
      i += 1;
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      blocks.push({ type: 'heading', level: heading[1].length, text: heading[2].trim() });
      i += 1;
      continue;
    }
    if (/^\s*[-+*]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-+*]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-+*]\s+/, '').trim());
        i += 1;
      }
      blocks.push({ type: 'list', ordered: false, items });
      continue;
    }
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+[.)]\s+/, '').trim());
        i += 1;
      }
      blocks.push({ type: 'list', ordered: true, items });
      continue;
    }
    const para = [];
    while (
      i < lines.length
      && lines[i].trim() !== ''
      && !/^```/.test(lines[i].trim())
      && !/^#{1,6}\s/.test(lines[i])
      && !/^\s*[-+*]\s+/.test(lines[i])
      && !/^\s*\d+[.)]\s+/.test(lines[i])
    ) {
      para.push(lines[i]);
      i += 1;
    }
    blocks.push({ type: 'paragraph', lines: para });
  }
  return blocks;
}

function makeTextNode(doc, value) {
  if (doc && typeof doc.createTextNode === 'function') return doc.createTextNode(value);
  const span = doc.createElement('span');
  span.textContent = value;
  return span;
}

function appendInline(doc, parent, text) {
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*)/g;
  let last = 0;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > last) parent.append(makeTextNode(doc, text.slice(last, match.index)));
    const token = match[0];
    if (token.startsWith('`')) {
      const code = doc.createElement('code');
      code.className = 'message__inline-code';
      code.textContent = token.slice(1, -1);
      parent.append(code);
    } else if (token.startsWith('**')) {
      const strong = doc.createElement('strong');
      appendInline(doc, strong, token.slice(2, -2));
      parent.append(strong);
    } else {
      const em = doc.createElement('em');
      appendInline(doc, em, token.slice(1, -1));
      parent.append(em);
    }
    last = match.index + token.length;
  }
  if (last < text.length) parent.append(makeTextNode(doc, text.slice(last)));
}

/** Render basic Markdown with DOM nodes only (no innerHTML, zero XSS risk). */
export function renderMarkdown(doc, text) {
  const body = doc.createElement('div');
  body.className = 'message__body';
  for (const block of parseMarkdown(text)) {
    if (block.type === 'code') {
      const pre = doc.createElement('pre');
      pre.className = 'message__codeblock';
      const code = doc.createElement('code');
      code.textContent = block.text;
      pre.append(code);
      body.append(pre);
    } else if (block.type === 'heading') {
      const heading = doc.createElement(block.level <= 1 ? 'h2' : 'h3');
      heading.className = `message__heading message__heading--${block.level}`;
      appendInline(doc, heading, block.text);
      body.append(heading);
    } else if (block.type === 'list') {
      const list = doc.createElement(block.ordered ? 'ol' : 'ul');
      list.className = `message__list ${block.ordered ? 'message__list--ordered' : 'message__list--bullet'}`;
      for (const item of block.items) {
        const li = doc.createElement('li');
        appendInline(doc, li, item);
        list.append(li);
      }
      body.append(list);
    } else {
      const p = doc.createElement('p');
      p.className = 'message__paragraph';
      block.lines.forEach((line, index) => {
        if (index > 0) p.append(doc.createElement('br'));
        appendInline(doc, p, line);
      });
      body.append(p);
    }
  }
  return body;
}

function proposalErrorMessage(error) {
  switch (error) {
    case 'secret_detected':
      return 'That looks like a secret, so it was not saved to memory.';
    case 'conflict':
      return 'A similar memory already exists.';
    case 'invalid_input':
      return 'That memory could not be saved. Please check its content.';
    case 'unauthorized':
    case 'reauth_required':
      return 'Your session has expired. Please sign in again.';
    case 'quota_exceeded':
      return 'Memory limit reached. Delete an old memory first.';
    default:
      return 'Could not save that memory. Please try again.';
  }
}

function driveProposalError(error) {
  switch (error) {
    case 'not_connected':
      return 'Google Drive is not connected. Open Google Drive and connect it first.';
    case 'reconnect_required':
      return 'Reconnect Drive to grant updated access.';
    case 'confirmation_required':
      return 'This change needs explicit confirmation.';
    case 'not_found':
      return 'That file was not found in Google Drive.';
    case 'drive_not_configured':
      return 'Google Drive is not configured on this server.';
    case 'drive_unavailable':
      return 'Google Drive is unavailable right now. Please try again.';
    case 'unauthorized':
    case 'reauth_required':
      return 'Your session has expired. Please sign in again.';
    case 'invalid_input':
      return 'That Drive request could not be saved. Please check the file name and text.';
    default:
      return 'Could not update Google Drive. Please try again.';
  }
}

function driveProposalTitle(proposal) {
  switch (proposal?.action) {
    case 'create': return 'Create this Drive file?';
    case 'update': return 'Update this Drive file?';
    case 'rename': return 'Rename this Drive file?';
    case 'trash': return 'Move this Drive file to Trash?';
    default: return 'Confirm Google Drive change?';
  }
}

function driveProposalText(proposal) {
  const name = proposal?.name || 'file';
  switch (proposal?.action) {
    case 'create':
      return `Create "${name}" in Google Drive.`;
    case 'update':
      return `Replace the content of "${name}" in Google Drive.`;
    case 'rename':
      return `Rename "${name}" to "${proposal?.newName || ''}" in Google Drive.`;
    case 'trash':
      return `Move "${name}" to Trash in Google Drive.`;
    default:
      return `Update "${name}" in Google Drive.`;
  }
}

function targetProposalError(error) {
  switch (error) {
    case 'target_not_configured':
      return 'Target is not connected yet. Ask the owner to set the Target secrets.';
    case 'target_auth_failed':
      return 'Target authentication failed.';
    case 'target_conflict':
    case 'conflict':
      return 'Target changed since this proposal was made. Please ask again.';
    case 'target_unavailable':
      return 'Target is unavailable right now. Please try again.';
    case 'confirmation_required':
      return 'This change needs explicit confirmation.';
    case 'unauthorized':
    case 'reauth_required':
      return 'Your session has expired. Please sign in again.';
    case 'invalid_input':
      return 'That todo could not be saved. Please check the text.';
    default:
      return 'Could not update Target. Please try again.';
  }
}

/**
 * @param {{ log: HTMLElement, emptyState: HTMLElement, onSpeak?: (text: string) => void, onStop?: () => void }} els
 */
export function createChat({ log, emptyState, onSpeak, onStop }) {
  let activeSpeakButton = null;

  function resetSpeakButton() {
    if (!activeSpeakButton) return;
    const button = activeSpeakButton;
    activeSpeakButton = null;
    button.setAttribute('aria-label', 'Listen to this reply');
    button.setAttribute('aria-pressed', 'false');
    button.classList.remove('message__speak--active');
    button.textContent = '\u{1F50A}';
  }

  function scrollToEnd() {
    log.scrollTop = log.scrollHeight;
  }

  function append(element) {
    emptyState.hidden = true;
    log.append(element);
    scrollToEnd();
  }

  function removeLoading() {
    const existing = log.querySelectorAll('.chat__loading');
    existing.forEach((el) => el.remove());
  }

  return {
    /** Add the person's own message. textContent keeps it safe from HTML injection. */
    addUserMessage(text) {
      removeLoading();
      const el = document.createElement('div');
      el.className = 'message message--user';
      el.dir = textDirection(text);
      el.textContent = text;
      append(el);
    },

    /** Add the assistant's response. */
    addAssistantMessage(text, modelInfo) {
      removeLoading();
      const doc = log.ownerDocument || (typeof document !== 'undefined' ? document : null);
      const el = document.createElement('div');
      el.className = 'message message--assistant';
      el.dir = textDirection(text);
      const raw = String(text ?? '');
      if (doc && MARKDOWN_RE.test(raw)) {
        el.append(renderMarkdown(doc, raw));
      } else {
        el.className = 'message message--assistant message--plain';
        el.textContent = raw;
      }
      if (modelInfo && (modelInfo.provider || modelInfo.model)) {
        const meta = document.createElement('div');
        meta.className = 'message__meta';
        meta.textContent = [modelInfo.provider, modelInfo.model].filter(Boolean).join(' · ');
        el.append(meta);
      }
      if (typeof onSpeak === 'function') {
        const speakButton = document.createElement('button');
        speakButton.type = 'button';
        speakButton.className = 'icon-button message__speak';
        speakButton.setAttribute('aria-label', 'Listen to this reply');
        speakButton.setAttribute('aria-pressed', 'false');
        speakButton.textContent = '🔊';
        speakButton.addEventListener('click', () => {
          if (activeSpeakButton === speakButton) {
            if (typeof onStop === 'function') onStop();
            resetSpeakButton();
            return;
          }
          resetSpeakButton();
          activeSpeakButton = speakButton;
          speakButton.setAttribute('aria-label', 'Stop playback');
          speakButton.setAttribute('aria-pressed', 'true');
          speakButton.classList.add('message__speak--active');
          speakButton.textContent = '\u23F9';
          if (typeof onSpeak === 'function') onSpeak(text);
        });
        el.append(speakButton);
      }
      append(el);
    },

    /** Show an error message in the chat log. */
    addError(text) {
      removeLoading();
      const el = document.createElement('p');
      el.className = 'notice notice--error';
      el.setAttribute('role', 'alert');
      el.dir = textDirection(text);
      el.textContent = text;
      append(el);
    },

    /**
     * Add a "remember this?" proposal. Nothing is stored until the person
     * clicks Confirm; Cancel discards the card locally.
     */
    addMemoryProposal(proposal, { onConfirm, onCancel } = {}) {
      removeLoading();
      const card = document.createElement('div');
      card.className = 'memory-proposal';

      const title = document.createElement('p');
      title.className = 'memory-proposal__title';
      title.textContent = 'Remember this?';

      const content = document.createElement('p');
      content.className = 'memory-proposal__content';
      content.textContent = proposal?.content || proposal?.title || '';

      const actions = document.createElement('div');
      actions.className = 'memory-proposal__actions';

      const confirmButton = document.createElement('button');
      confirmButton.type = 'button';
      confirmButton.className = 'nav__item nav__item--action memory-proposal__confirm';
      confirmButton.textContent = 'Confirm';

      const cancelButton = document.createElement('button');
      cancelButton.type = 'button';
      cancelButton.className = 'nav__item memory-proposal__cancel';
      cancelButton.textContent = 'Cancel';

      const status = document.createElement('p');
      status.className = 'notice memory-proposal__status';
      status.hidden = true;
      status.setAttribute('role', 'status');

      let busy = false;
      confirmButton.addEventListener('click', async () => {
        if (busy) return;
        busy = true;
        confirmButton.disabled = true;
        cancelButton.disabled = true;
        status.hidden = true;

        try {
          const result = typeof onConfirm === 'function' ? await onConfirm(proposal) : null;
          if (result && result.ok) {
            card.className = 'memory-proposal memory-proposal--saved';
            confirmButton.remove();
            cancelButton.remove();
            status.className = 'notice memory-proposal__status memory-proposal__status--saved';
            status.hidden = false;
            status.textContent = 'Saved to memory.';
            return;
          }

          busy = false;
          confirmButton.disabled = false;
          cancelButton.disabled = false;
          status.className = 'notice notice--error memory-proposal__status';
          status.hidden = false;
          status.textContent = proposalErrorMessage(result && result.error);
        } catch {
          busy = false;
          confirmButton.disabled = false;
          cancelButton.disabled = false;
          status.className = 'notice notice--error memory-proposal__status';
          status.hidden = false;
          status.textContent = proposalErrorMessage('unreachable');
        }
      });

      cancelButton.addEventListener('click', () => {
        if (busy) return;
        card.remove();
        if (typeof onCancel === 'function') onCancel();
      });

      actions.append(confirmButton);
      actions.append(cancelButton);
      card.append(title);
      card.append(content);
      card.append(actions);
      card.append(status);
      append(card);
    },

    /**
     * Confirmation card for one Target todo proposal. Nothing is written
     * until the person clicks Confirm; Cancel discards the card.
     */
    addTargetTodoProposal(proposal, { onConfirm, onCancel } = {}) {
      removeLoading();
      const card = document.createElement('div');
      card.className = 'memory-proposal target-proposal';

      const title = document.createElement('p');
      title.className = 'memory-proposal__title';
      title.textContent = 'Add to Target?';

      const text = proposal?.operation?.text
        || proposal?.preview?.result?.item?.text
        || proposal?.preview?.result?.text
        || '';
      const key = proposal?.operation?.key || proposal?.key || '';
      const content = document.createElement('p');
      content.className = 'memory-proposal__content';
      content.textContent = key ? `Add todo "${text}" for ${key}.` : `Add todo "${text}" to Target.`;

      const actions = document.createElement('div');
      actions.className = 'memory-proposal__actions';

      const confirmButton = document.createElement('button');
      confirmButton.type = 'button';
      confirmButton.className = 'nav__item nav__item--action memory-proposal__confirm target-proposal__confirm';
      confirmButton.textContent = 'Confirm';

      const cancelButton = document.createElement('button');
      cancelButton.type = 'button';
      cancelButton.className = 'nav__item memory-proposal__cancel target-proposal__cancel';
      cancelButton.textContent = 'Cancel';

      const status = document.createElement('p');
      status.className = 'notice memory-proposal__status';
      status.hidden = true;
      status.setAttribute('role', 'status');

      let busy = false;
      confirmButton.addEventListener('click', async () => {
        if (busy) return;
        busy = true;
        confirmButton.disabled = true;
        cancelButton.disabled = true;
        status.hidden = true;
        try {
          const result = typeof onConfirm === 'function' ? await onConfirm(proposal) : null;
          if (result && result.ok) {
            card.className = 'memory-proposal target-proposal memory-proposal--saved';
            confirmButton.remove();
            cancelButton.remove();
            status.className = 'notice memory-proposal__status memory-proposal__status--saved';
            status.hidden = false;
            status.textContent = 'Added to Target.';
            return;
          }
          busy = false;
          confirmButton.disabled = false;
          cancelButton.disabled = false;
          status.className = 'notice notice--error memory-proposal__status';
          status.hidden = false;
          status.textContent = targetProposalError(result && result.error);
        } catch {
          busy = false;
          confirmButton.disabled = false;
          cancelButton.disabled = false;
          status.className = 'notice notice--error memory-proposal__status';
          status.hidden = false;
          status.textContent = targetProposalError('unreachable');
        }
      });

      cancelButton.addEventListener('click', () => {
        if (busy) return;
        card.remove();
        if (typeof onCancel === 'function') onCancel();
      });

      actions.append(confirmButton);
      actions.append(cancelButton);
      card.append(title);
      card.append(content);
      card.append(actions);
      card.append(status);
      append(card);
    },

    /**
     * Confirmation card for one Google Drive proposal. Nothing is written
     * until the person clicks Confirm; Cancel discards the card.
     */
    addDriveProposal(proposal, { onConfirm, onCancel } = {}) {
      removeLoading();
      const card = document.createElement('div');
      card.className = 'memory-proposal drive-proposal';

      const title = document.createElement('p');
      title.className = 'memory-proposal__title';
      title.textContent = driveProposalTitle(proposal);

      const content = document.createElement('p');
      content.className = 'memory-proposal__content';
      content.textContent = driveProposalText(proposal);

      const actions = document.createElement('div');
      actions.className = 'memory-proposal__actions';

      const confirmButton = document.createElement('button');
      confirmButton.type = 'button';
      confirmButton.className = 'nav__item nav__item--action memory-proposal__confirm drive-proposal__confirm';
      confirmButton.textContent = 'Confirm';

      const cancelButton = document.createElement('button');
      cancelButton.type = 'button';
      cancelButton.className = 'nav__item memory-proposal__cancel drive-proposal__cancel';
      cancelButton.textContent = 'Cancel';

      const status = document.createElement('p');
      status.className = 'notice memory-proposal__status';
      status.hidden = true;
      status.setAttribute('role', 'status');

      let busy = false;
      confirmButton.addEventListener('click', async () => {
        if (busy) return;
        busy = true;
        confirmButton.disabled = true;
        cancelButton.disabled = true;
        status.hidden = true;
        try {
          const result = typeof onConfirm === 'function' ? await onConfirm(proposal) : null;
          if (result && result.ok) {
            card.className = 'memory-proposal drive-proposal memory-proposal--saved';
            confirmButton.remove();
            cancelButton.remove();
            status.className = 'notice memory-proposal__status memory-proposal__status--saved';
            status.hidden = false;
            status.textContent = proposal?.action === 'trash'
              ? 'Moved to Trash.'
              : proposal?.action === 'rename'
                ? 'Renamed.'
                : proposal?.action === 'update'
                  ? 'Updated.'
                  : 'Created.';
            return;
          }
          busy = false;
          confirmButton.disabled = false;
          cancelButton.disabled = false;
          status.className = 'notice notice--error memory-proposal__status';
          status.hidden = false;
          status.textContent = driveProposalError(result && result.error);
        } catch {
          busy = false;
          confirmButton.disabled = false;
          cancelButton.disabled = false;
          status.className = 'notice notice--error memory-proposal__status';
          status.hidden = false;
          status.textContent = driveProposalError('unreachable');
        }
      });

      cancelButton.addEventListener('click', () => {
        if (busy) return;
        card.remove();
        if (typeof onCancel === 'function') onCancel();
      });

      actions.append(confirmButton);
      actions.append(cancelButton);
      card.append(title);
      card.append(content);
      card.append(actions);
      card.append(status);
      append(card);
    },

    /**
     * Show the loading state while the reply is in flight: three pulsing dots
     * plus a screen-reader label. The dots are decorative; the label carries
     * the meaning. Motion stops under prefers-reduced-motion (base.css).
     */
    showLoading() {
      removeLoading();
      const el = document.createElement('div');
      el.className = 'notice chat__loading';
      el.setAttribute('role', 'status');
      el.setAttribute('aria-live', 'polite');

      const dots = document.createElement('span');
      dots.className = 'chat__loading-dots';
      dots.setAttribute('aria-hidden', 'true');
      for (let i = 0; i < 3; i += 1) {
        const dot = document.createElement('span');
        dot.className = 'chat__loading-dot';
        dots.append(dot);
      }

      const label = document.createElement('span');
      label.className = 'visually-hidden';
      label.textContent = 'VORTEX is thinking…';

      el.append(dots);
      el.append(label);
      append(el);
    },

    /** Hide the loading indicator. */
    hideLoading() {
      removeLoading();
    },

    /** Show a system notice. Only the latest notice is kept to avoid clutter. */
    showNotice(text) {
      log.querySelectorAll('.notice').forEach((n) => n.remove());
      const el = document.createElement('p');
      el.className = 'notice';
      el.textContent = text;
      append(el);
    },

    /** Reflect voice player state on the active speaker button. */
    setSpeaking(active) {
      if (!active) resetSpeakButton();
    },

    /** Reset to the empty state ("New chat"). */
    clear() {
      log.querySelectorAll('.message, .notice, .memory-proposal, .target-proposal, .drive-proposal').forEach((n) => n.remove());
      activeSpeakButton = null;
      emptyState.hidden = false;
    },
  };
}
