// Placeholder for voice input. Intentionally does nothing except explain itself.
// A later milestone will replace this with browser speech recognition
// (SpeechRecognition / webkitSpeechRecognition) where supported.

/**
 * @param {{ button: HTMLElement, say: (message: string) => void }} opts
 */
export function initMicPlaceholder({ button, say }) {
  button.addEventListener('click', () => {
    say("Voice input isn't available yet. Type your message instead.");
  });
}
