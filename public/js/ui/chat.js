// Chat log: renders messages. Messages exist only in memory (nothing is saved).

/**
 * @param {{ log: HTMLElement, emptyState: HTMLElement }} els
 */
export function createChat({ log, emptyState }) {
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
      el.textContent = text;
      append(el);
    },

    /** Add the assistant's response. */
    addAssistantMessage(text, modelInfo) {
      removeLoading();
      const el = document.createElement('div');
      el.className = 'message message--assistant';
      el.textContent = text;
      if (modelInfo && (modelInfo.provider || modelInfo.model)) {
        const meta = document.createElement('div');
        meta.className = 'message__meta';
        meta.textContent = [modelInfo.provider, modelInfo.model].filter(Boolean).join(' · ');
        el.append(meta);
      }
      append(el);
    },

    /** Show an error message in the chat log. */
    addError(text) {
      removeLoading();
      const el = document.createElement('p');
      el.className = 'notice notice--error';
      el.textContent = text;
      append(el);
    },

    /** Show a loading indicator while waiting for a response. */
    showLoading() {
      removeLoading();
      const el = document.createElement('p');
      el.className = 'notice chat__loading';
      el.textContent = 'VORTEX is thinking&hellip;';
      el.setAttribute('aria-live', 'polite');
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

    /** Reset to the empty state ("New chat"). */
    clear() {
      log.querySelectorAll('.message, .notice').forEach((n) => n.remove());
      emptyState.hidden = false;
    },
  };
}
