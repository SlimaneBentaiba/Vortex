// Voice recording for the PWA (R9).
//
// Captures a short microphone clip with browser MediaRecorder APIs and hands
// the audio blob to the injected transcription callback (which uploads it to
// the Worker). Provider keys and network calls never live here. Tracks are
// always stopped after recording, so the browser microphone indicator turns
// off promptly, and clips stop automatically at the maximum duration.

const DEFAULT_MAX_DURATION_MS = 60000;

const MIME_CANDIDATES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4',
  'audio/ogg',
];

function defaultGetUserMedia() {
  const mediaDevices = typeof globalThis !== 'undefined'
    ? globalThis.navigator?.mediaDevices
    : null;
  if (!mediaDevices || typeof mediaDevices.getUserMedia !== 'function') return null;
  return mediaDevices.getUserMedia.bind(mediaDevices);
}

function defaultSetTimeout() {
  return typeof globalThis !== 'undefined' && typeof globalThis.setTimeout === 'function'
    ? globalThis.setTimeout.bind(globalThis)
    : null;
}

function defaultClearTimeout() {
  return typeof globalThis !== 'undefined' && typeof globalThis.clearTimeout === 'function'
    ? globalThis.clearTimeout.bind(globalThis)
    : null;
}

function microphoneError(error) {
  const name = String(error?.name || '');
  if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError') {
    return {
      code: 'permission_denied',
      message: 'Microphone permission was denied. Allow microphone access in your browser settings.',
    };
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError') {
    return {
      code: 'no_microphone',
      message: 'No microphone was found on this device.',
    };
  }
  if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') {
    return {
      code: 'microphone_busy',
      message: 'The microphone is busy or unavailable. Close other apps and try again.',
    };
  }
  return {
    code: 'recorder_unavailable',
    message: 'Could not start the microphone.',
  };
}

function transcriptionError(errorCode) {
  if (errorCode === 'no_speech') {
    return { code: 'no_speech', message: 'No speech was detected. Please try again.' };
  }
  if (errorCode === 'rate_limited' || errorCode === 'quota_exhausted') {
    return { code: errorCode, message: 'Speech transcription is busy. Please try again.' };
  }
  if (errorCode === 'invalid_input') {
    return { code: 'invalid_input', message: 'The recording was not valid. Please try again.' };
  }
  return {
    code: typeof errorCode === 'string' && errorCode ? errorCode : 'transcription_failed',
    message: 'Voice input is not available right now. Type your message instead.',
  };
}

/**
 * @param {{
 *   getUserMedia?: Function | null,
 *   MediaRecorder?: Function | null,
 *   transcribe?: Function | null,
 *   onTranscript?: (text: string) => void,
 *   onError?: (message: string, code: string) => void,
 *   onStateChange?: (state: 'idle' | 'recording' | 'processing') => void,
 *   maxDurationMs?: number,
 *   setTimeoutFn?: Function | null,
 *   clearTimeoutFn?: Function | null,
 * }} opts
 */
export function createVoiceRecorder({
  getUserMedia,
  MediaRecorder,
  transcribe = null,
  onTranscript = null,
  onError = null,
  onStateChange = null,
  maxDurationMs = DEFAULT_MAX_DURATION_MS,
  setTimeoutFn,
  clearTimeoutFn,
} = {}) {
  const gum = getUserMedia !== undefined ? getUserMedia : defaultGetUserMedia();
  const Recorder = MediaRecorder !== undefined
    ? MediaRecorder
    : (typeof globalThis !== 'undefined' ? globalThis.MediaRecorder ?? null : null);
  const schedule = setTimeoutFn !== undefined ? setTimeoutFn : defaultSetTimeout();
  const cancelSchedule = clearTimeoutFn !== undefined ? clearTimeoutFn : defaultClearTimeout();
  const maxMs = Number.isFinite(maxDurationMs) && maxDurationMs > 0
    ? maxDurationMs
    : DEFAULT_MAX_DURATION_MS;

  let state = 'idle';
  let starting = false;
  let recorder = null;
  let stream = null;
  let tracksStopped = false;
  let chunks = [];
  let timer = null;
  let selectedMime = null;
  let language = undefined;
  let cancelled = false;

  function setState(next) {
    if (state === next) return;
    state = next;
    try {
      if (typeof onStateChange === 'function') onStateChange(state);
    } catch {
      // UI callbacks must never break recording cleanup.
    }
  }

  function reportError(code, message) {
    try {
      if (typeof onError === 'function') onError(message, code);
    } catch {
      // Ignore UI errors.
    }
  }

  function stopTracks() {
    if (tracksStopped) return;
    tracksStopped = true;
    const tracks = stream && typeof stream.getTracks === 'function' ? stream.getTracks() : [];
    for (const track of tracks) {
      try { track.stop?.(); } catch { /* ignore */ }
    }
    stream = null;
  }

  function clearTimer() {
    if (timer === null) return;
    const handle = timer;
    timer = null;
    try { cancelSchedule?.(handle); } catch { /* ignore */ }
  }

  function pickMimeType() {
    if (!Recorder || typeof Recorder.isTypeSupported !== 'function') return null;
    for (const candidate of MIME_CANDIDATES) {
      try {
        if (Recorder.isTypeSupported(candidate)) return candidate;
      } catch {
        return null;
      }
    }
    return null;
  }

  function isSupported() {
    return typeof gum === 'function' && typeof Recorder === 'function';
  }

  async function finish() {
    const activeRecorder = recorder;
    recorder = null;
    clearTimer();
    stopTracks();
    setState('processing');

    const type = activeRecorder?.mimeType || selectedMime || 'audio/webm';
    const blob = new Blob(chunks, { type });
    chunks = [];
    if (blob.size === 0) {
      setState('idle');
      reportError('no_speech', 'No speech was detected. Please try again.');
      return;
    }
    if (typeof transcribe !== 'function') {
      setState('idle');
      reportError('unconfigured', 'Voice input is not available right now. Type your message instead.');
      return;
    }

    let result;
    try {
      result = language
        ? await transcribe(blob, { language })
        : await transcribe(blob);
    } catch {
      result = { ok: false, error: 'transcription_failed' };
    }
    if (!result || result.ok !== true || typeof result.text !== 'string' || !result.text.trim()) {
      const mapped = transcriptionError(result && typeof result.error === 'string' ? result.error : 'transcription_failed');
      setState('idle');
      reportError(mapped.code, mapped.message);
      return;
    }
    const text = result.text.trim();
    setState('idle');
    try {
      if (typeof onTranscript === 'function') onTranscript(text);
    } catch {
      // Ignore UI errors.
    }
  }

  function handleRecorderError() {
    if (cancelled) return;
    recorder = null;
    chunks = [];
    clearTimer();
    stopTracks();
    setState('idle');
    reportError('recording_failed', 'Voice recording failed. Please try again.');
  }

  async function start({ language: hint } = {}) {
    if (starting || state !== 'idle') {
      return { ok: false, error: 'already_recording' };
    }
    if (!isSupported()) {
      reportError('unsupported', 'Voice recording is not supported in this browser. Type your message instead.');
      return { ok: false, error: 'unsupported' };
    }
    starting = true;
    cancelled = false;
    language = typeof hint === 'string' && hint.trim() ? hint.trim() : undefined;

    try {
      stream = await gum({ audio: true });
    } catch (error) {
      starting = false;
      const mapped = microphoneError(error);
      reportError(mapped.code, mapped.message);
      return { ok: false, error: mapped.code };
    }
    if (cancelled) {
      starting = false;
      stopTracks();
      return { ok: false, error: 'cancelled' };
    }

    try {
      selectedMime = pickMimeType();
      const instance = selectedMime
        ? new Recorder(stream, { mimeType: selectedMime })
        : new Recorder(stream);
      chunks = [];
      tracksStopped = false;
      instance.ondataavailable = (event) => {
        const data = event?.data;
        if (data && (typeof data.size !== 'number' || data.size > 0)) chunks.push(data);
      };
      instance.onerror = handleRecorderError;
      instance.onstop = () => {
        if (cancelled) return;
        finish();
      };
      instance.start();
      recorder = instance;
    } catch {
      starting = false;
      stopTracks();
      selectedMime = null;
      reportError('recorder_unavailable', 'Could not start the microphone.');
      return { ok: false, error: 'recorder_unavailable' };
    }

    starting = false;
    setState('recording');
    if (typeof schedule === 'function') {
      try {
        timer = schedule(() => {
          timer = null;
          if (state === 'recording') stop();
        }, maxMs);
      } catch {
        timer = null;
      }
    }
    return { ok: true };
  }

  function stop() {
    if (state !== 'recording' || !recorder) {
      return { ok: false, error: 'not_recording' };
    }
    setState('processing');
    clearTimer();
    stopTracks();
    const activeRecorder = recorder;
    try {
      activeRecorder.stop();
    } catch {
      recorder = null;
      chunks = [];
      setState('idle');
      reportError('recording_failed', 'Voice recording failed. Please try again.');
      return { ok: false, error: 'recording_failed' };
    }
    return { ok: true };
  }

  function cancel() {
    if (state !== 'recording') {
      return { ok: false, error: 'not_recording' };
    }
    cancelled = true;
    const activeRecorder = recorder;
    recorder = null;
    chunks = [];
    clearTimer();
    stopTracks();
    try { activeRecorder?.stop?.(); } catch { /* ignore */ }
    setState('idle');
    return { ok: true };
  }

  return {
    isSupported,
    getState: () => state,
    isRecording: () => state === 'recording',
    start,
    stop,
    cancel,
  };
}
