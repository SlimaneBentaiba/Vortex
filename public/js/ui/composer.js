// Composer: auto-growing textarea, Enter to send, Send button state, loading state.

/**
 * @param {{ form: HTMLFormElement, input: HTMLTextAreaElement,
 *           sendButton: HTMLButtonElement, onSend: (text: string) => void }} opts
 */
export function initComposer({ form, input, sendButton, onSend }) {
  function resize() {
    input.style.height = 'auto';
    input.style.height = `${input.scrollHeight}px`;
  }

  function updateState() {
    const empty = input.value.trim() === '';
    sendButton.disabled = empty || isLoading;
    resize();
  }

  let isLoading = false;

  function submit() {
    const text = input.value.trim();
    if (!text) return;
    onSend(text);
    input.value = '';
    updateState();
    input.focus();
  }

  input.addEventListener('input', updateState);

  input.addEventListener('keydown', (event) => {
    // Enter sends; Shift+Enter adds a line. Ignore Enter while an IME
    // (e.g. Arabic, Japanese keyboards) is confirming a character.
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      submit();
    }
  });

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    submit();
  });

  updateState();

  return {
    focus: () => input.focus(),
    /** Disable the composer while a request is in flight. */
    setLoading(loading) {
      isLoading = loading;
      updateState();
    },
  };
}
