// Memory errors. The message is ALWAYS a fixed string chosen here, never built from user input,
// so an error can be logged or returned without leaking memory content or secrets.
// `details` may only hold short fixed identifiers (a field name, a reason code, a secret CATEGORY).

const CATALOG = {
  invalid_input: [400, 'The memory request is not valid.'],
  secret_detected: [422, 'This looks like a secret or credential, so it was not stored.'],
  not_found: [404, 'Memory not found.'],
  forbidden: [403, 'This action is not allowed.'],
  conflict: [409, 'This conflicts with an existing memory.'],
  not_current: [409, 'This memory is no longer current.'],
  reauth_required: [403, 'Please sign in again to do this.'],
  confirmation_required: [400, 'Explicit confirmation is required.'],
  quota_exceeded: [409, 'The memory limit has been reached.'],
  unavailable: [503, 'Memory storage is not available.'],
};

export class MemoryError extends Error {
  constructor(code, details = null) {
    const [status, message] = CATALOG[code] ?? [400, 'The memory request failed.'];
    super(message);
    this.name = 'MemoryError';
    this.code = code;
    this.status = status;
    this.details = details;
  }

  toJSON() {
    return { error: this.code, message: this.message, ...(this.details ? { details: this.details } : {}) };
  }
}
