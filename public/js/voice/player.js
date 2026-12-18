// Voice playback for the PWA (R9).
//
// Audio is never started on page load: speak() is called only from an explicit
// user action (a speaker button or a tap-to-listen briefing control). Server
// TTS is tried first; when quota is exhausted or providers are unavailable the
// browser speechSynthesis API is used as a fallback. Synthesized audio is kept
// in a small in-memory cache for the current session.

export function createVoicePlayer({
  synthesize = null,
  onStatus = null,
  onStateChange = null,
  speechSynthesis = typeof globalThis !== 'undefined' ? globalThis.speechSynthesis ?? null : null,
  SpeechSynthesisUtterance = typeof globalThis !== 'undefined'
    ? globalThis.SpeechSynthesisUtterance ?? null
    : null,
  createObjectURL = typeof globalThis !== 'undefined' && globalThis.URL
    && typeof globalThis.URL.createObjectURL === 'function'
    ? globalThis.URL.createObjectURL.bind(globalThis.URL)
    : null,
  revokeObjectURL = typeof globalThis !== 'undefined' && globalThis.URL
    && typeof globalThis.URL.revokeObjectURL === 'function'
    ? globalThis.URL.revokeObjectURL.bind(globalThis.URL)
    : null,
  createAudio = (src) => new globalThis.Audio(src),
  maxCacheEntries = 12,
} = {}) {
  const limit = Number.isInteger(maxCacheEntries) && maxCacheEntries > 0 ? maxCacheEntries : 12;
  const cache = new Map();
  let currentAudio = null;
  let currentUrl = null;
  let speaking = false;
  let playbackToken = 0;

  function setSpeaking(next) {
    if (speaking === next) return;
    speaking = next;
    try {
      if (typeof onStateChange === 'function') onStateChange(speaking);
    } catch {
      // UI state callbacks must never break playback.
    }
  }

  function report(message) {
    try {
      if (typeof onStatus === 'function') onStatus(message);
    } catch {
      // Status reporting must never break playback.
    }
  }

  function clearAudio() {
    if (currentAudio) {
      try { currentAudio.pause?.(); } catch { /* ignore */ }
      currentAudio = null;
    }
    if (currentUrl) {
      try { revokeObjectURL?.(currentUrl); } catch { /* ignore */ }
      currentUrl = null;
    }
  }

  function stop() {
    playbackToken += 1;
    clearAudio();
    setSpeaking(false);
    if (speechSynthesis && typeof speechSynthesis.cancel === 'function') {
      try { speechSynthesis.cancel(); } catch { /* ignore */ }
    }
  }

  function browserSpeak(text, token = playbackToken) {
    if (!text || !speechSynthesis || typeof speechSynthesis.speak !== 'function'
      || typeof SpeechSynthesisUtterance !== 'function') {
      return false;
    }
    try {
      if (typeof speechSynthesis.cancel === 'function') speechSynthesis.cancel();
      const utterance = new SpeechSynthesisUtterance(text);
      const done = () => {
        if (token === playbackToken) setSpeaking(false);
      };
      utterance.onend = done;
      utterance.onerror = done;
      speechSynthesis.speak(utterance);
      setSpeaking(true);
      return true;
    } catch {
      return false;
    }
  }

  function remember(text, entry) {
    if (cache.has(text)) cache.delete(text);
    cache.set(text, entry);
    while (cache.size > limit) {
      const oldest = cache.keys().next().value;
      cache.delete(oldest);
    }
  }

  async function playServerAudio(entry) {
    let url = null;
    try {
      let src;
      if (typeof entry.audio === 'string') {
        src = entry.audio;
      } else {
        if (typeof createObjectURL !== 'function') throw new Error('object_url_unavailable');
        url = createObjectURL(entry.audio);
        currentUrl = url;
        src = url;
      }
      const audio = createAudio(src);
      currentAudio = audio;
      if (audio && typeof audio.addEventListener === 'function') {
        audio.addEventListener('ended', () => {
          if (currentAudio !== audio) return;
          currentAudio = null;
          if (url && currentUrl === url) {
            try { revokeObjectURL?.(url); } catch { /* ignore */ }
            currentUrl = null;
          }
          setSpeaking(false);
        });
      }
      setSpeaking(true);
      await audio.play();
    } catch (error) {
      clearAudio();
      setSpeaking(false);
      throw error;
    }
  }

  async function speak(text, { kind = 'reply' } = {}) {
    const normalized = typeof text === 'string' ? text.trim() : '';
    if (!normalized) return { ok: false, error: 'invalid_input' };

    stop();
    const token = playbackToken;
    setSpeaking(true);
    const cachedEntry = cache.get(normalized);
    let entry = cachedEntry ?? null;
    let fromCache = Boolean(cachedEntry);

    if (!entry && typeof synthesize === 'function') {
      let result;
      try {
        result = await synthesize(normalized, { kind });
      } catch {
        result = { ok: false, error: 'unreachable', fallback: 'browser' };
      }
      if (token !== playbackToken) return { ok: false, error: 'cancelled' };
      if (result && result.ok && result.audio) {
        entry = {
          audio: result.audio,
          mimeType: result.mimeType || 'audio/mpeg',
          provider: result.provider ?? null,
          cached: Boolean(result.cached),
        };
        remember(normalized, entry);
      } else {
        const errorCode = typeof result?.error === 'string' ? result.error : 'tts_unavailable';
        if (browserSpeak(normalized, token)) {
          if (errorCode === 'quota_exhausted' || errorCode === 'rate_limit_exceeded') {
            report('Voice quota is used up. Using the browser voice.');
          } else {
            report('Voice is unavailable. Using the browser voice.');
          }
          return { ok: true, source: 'browser', fallback: true };
        }
        setSpeaking(false);
        report('Voice is not available right now.');
        return { ok: false, error: errorCode };
      }
    }

    if (!entry) {
      if (browserSpeak(normalized, token)) {
        report('Voice is unavailable. Using the browser voice.');
        return { ok: true, source: 'browser', fallback: true };
      }
      setSpeaking(false);
      report('Voice is not available right now.');
      return { ok: false, error: 'unconfigured' };
    }

    try {
      await playServerAudio(entry);
    } catch (error) {
      if (token !== playbackToken) return { ok: false, error: 'cancelled' };
      if (error?.name === 'NotAllowedError') {
        setSpeaking(false);
        report('Tap the speaker to play.');
        return { ok: false, error: 'playback_blocked' };
      }
      if (browserSpeak(normalized, token)) {
        report('Could not play audio. Using the browser voice.');
        return { ok: true, source: 'browser', fallback: true };
      }
      setSpeaking(false);
      report('Could not play the voice reply.');
      return { ok: false, error: 'playback_failed' };
    }
    if (token !== playbackToken) return { ok: false, error: 'cancelled' };
    return {
      ok: true,
      source: 'server',
      provider: entry.provider ?? null,
      cached: fromCache || Boolean(entry.cached),
    };
  }

  return {
    speak,
    stop,
    isSpeaking: () => speaking,
  };
}
