// Shared error type and allowlists for voice services (R9).
//
// Errors never carry provider response bodies, API keys or user text.
// `attempts` records only stable provider ids and error codes for fallback
// diagnostics.

export const VOICE_PROVIDERS = Object.freeze(['gemini', 'elevenlabs', 'groq']);
export const VOICE_MIME_TYPES = Object.freeze(['audio/mpeg', 'audio/wav', 'audio/ogg']);
export const MAX_CACHED_AUDIO_BYTES = 524288;

export class VoiceError extends Error {
  /**
   * @param {string} code - Stable machine-readable code.
   * @param {string} message - Safe message for the user.
   * @param {{status?: number|null, attempts?: {provider: string, code: string}[]}} [options]
   */
  constructor(code, message, { status = null, attempts = [] } = {}) {
    super(message);
    this.name = 'VoiceError';
    this.code = code;
    this.status = status;
    this.attempts = Array.isArray(attempts) ? attempts : [];
  }
}
