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
      const el = document.createElement('div');
      el.className = 'message message--assistant';
      el.dir = textDirection(text);
      el.textContent = text;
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
      log.querySelectorAll('.message, .notice, .memory-proposal').forEach((n) => n.remove());
      activeSpeakButton = null;
      emptyState.hidden = false;
    },
  };
}
