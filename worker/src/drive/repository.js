// Google Drive connection repository (R7).
//
// Stores at most one active OAuth connection per user. Refresh tokens arrive
// already encrypted (see drive/crypto.js); this repository never sees or logs
// plaintext tokens. Views returned to callers omit the ciphertext unless the
// internal getActiveConnection call explicitly asks for it.
//
// Isolation: every statement is scoped by the verified user id. Raw database
// messages are never exposed.

import { DRIVE_SCOPE, DRIVE_LEGACY_SCOPE } from './crypto.js';

const ID_RE = /^[A-Za-z0-9_.:-]{1,100}$/;
const CIPHER_RE = /^[A-Za-z0-9_-]{16,2048}$/;
const IV_RE = /^[A-Za-z0-9_-]{12,64}$/;
const MAX_USER_ID = 128;
const ALLOWED_SCOPES = new Set([DRIVE_SCOPE, DRIVE_LEGACY_SCOPE]);

export class DriveRepositoryError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'DriveRepositoryError';
    this.code = code;
  }
}

const invalid = (message) => new DriveRepositoryError('invalid_input', message);

function requireUserId(userId) {
  if (typeof userId !== 'string' || userId.trim().length === 0 || userId.length > MAX_USER_ID) {
    throw invalid('A valid user id is required.');
  }
  return userId;
}

function requireId(value) {
  if (typeof value !== 'string' || !ID_RE.test(value)) throw invalid('id must be a valid id.');
  return value;
}

function requireScope(value) {
  const scope = value === undefined || value === null ? DRIVE_SCOPE : value;
  if (!ALLOWED_SCOPES.has(scope)) throw invalid('Only the Google Drive scope is allowed.');
  return scope;
}

function requireCiphertext(value) {
  if (typeof value !== 'string' || !CIPHER_RE.test(value)) {
    throw invalid('ciphertext is not a valid encrypted value.');
  }
  return value;
}

function requireIv(value) {
  if (typeof value !== 'string' || !IV_RE.test(value)) {
    throw invalid('iv is not a valid encryption value.');
  }
  return value;
}

function clampLimit(limit) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw invalid('limit must be an integer between 1 and 100.');
  }
  return limit;
}

function nowIso(now) {
  return typeof now === 'function' ? now() : new Date().toISOString();
}

function defaultId(prefix) {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

function normalizeDbError(err) {
  if (err instanceof DriveRepositoryError) return err;
  const msg = typeof err?.message === 'string' ? err.message : '';
  if (/UNIQUE constraint failed|PRIMARY KEY/i.test(msg)) {
    return new DriveRepositoryError('conflict', 'A drive connection already exists for this user.');
  }
  if (/CHECK constraint failed|NOT NULL constraint failed/i.test(msg)) {
    return new DriveRepositoryError('invalid_input', 'The connection violates a storage constraint.');
  }
  return new DriveRepositoryError('storage_error', 'Drive storage operation failed.');
}

function rowToConnection(row, { withToken = false } = {}) {
  if (!row) return null;
  const view = {
    userId: row.user_id,
    id: row.id,
    scope: row.scope,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    revokedAt: row.revoked_at ?? null,
  };
  if (withToken) {
    view.ciphertext = row.refresh_token_ciphertext;
    view.iv = row.refresh_token_iv;
  }
  return view;
}

/**
 * Create a user-scoped Drive connection repository.
 * @param {object} db - D1 database binding.
 * @param {{now?: () => string, newId?: (prefix: string) => string}} [options]
 */
export function createDriveRepository(db, { now, newId = defaultId } = {}) {
  if (!db || typeof db.prepare !== 'function') {
    throw new Error('Drive repository requires a valid D1 database binding.');
  }

  const stmt = (sql, ...params) => {
    const bound = db.prepare(sql).bind(...params);
    return {
      async run() {
        try { return await bound.run(); } catch (err) { throw normalizeDbError(err); }
      },
      async first() {
        try { return await bound.first(); } catch (err) { throw normalizeDbError(err); }
      },
      async all() {
        try { return await bound.all(); } catch (err) { throw normalizeDbError(err); }
      },
    };
  };

  async function getActiveConnection(userId) {
    const uid = requireUserId(userId);
    const row = await stmt(
      'SELECT * FROM google_drive_connections WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at DESC, id DESC LIMIT 1',
      uid,
    ).first();
    return rowToConnection(row, { withToken: true });
  }

  /**
   * Save an active connection for one user. Any previous active connection is
   * removed first so the old encrypted token is not kept.
   */
  async function saveConnection(userId, input = {}) {
    const uid = requireUserId(userId);
    const id = input.id !== undefined ? requireId(input.id) : newId('drive');
    const ciphertext = requireCiphertext(input.ciphertext);
    const iv = requireIv(input.iv);
    const scope = requireScope(input.scope);
    const ts = nowIso(now);

    await stmt(
      'DELETE FROM google_drive_connections WHERE user_id = ? AND revoked_at IS NULL',
      uid,
    ).run();
    await stmt(
      `INSERT INTO google_drive_connections
         (user_id, id, refresh_token_ciphertext, refresh_token_iv, scope, created_at, updated_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
      uid, id, ciphertext, iv, scope, ts, ts,
    ).run();
    return rowToConnection(await stmt(
      'SELECT * FROM google_drive_connections WHERE user_id = ? AND id = ?', uid, id,
    ).first());
  }

  async function listConnections(userId, { includeRevoked = false, limit = 20 } = {}) {
    const uid = requireUserId(userId);
    const max = clampLimit(limit);
    if (typeof includeRevoked !== 'boolean') throw invalid('includeRevoked must be true or false.');
    const clauses = ['user_id = ?'];
    if (!includeRevoked) clauses.push('revoked_at IS NULL');
    const res = await stmt(
      `SELECT * FROM google_drive_connections WHERE ${clauses.join(' AND ')}
       ORDER BY created_at DESC, id DESC LIMIT ?`,
      uid, max,
    ).all();
    return (res?.results ?? []).map((row) => rowToConnection(row));
  }

  /** Mark every active connection of one user as revoked. */
  async function markRevoked(userId) {
    const uid = requireUserId(userId);
    const ts = nowIso(now);
    const res = await stmt(
      `UPDATE google_drive_connections SET revoked_at = ?, updated_at = ?
       WHERE user_id = ? AND revoked_at IS NULL`,
      ts, ts, uid,
    ).run();
    return (res?.meta?.changes ?? 0) > 0;
  }

  /** Disconnect: permanently delete every stored row for one user. */
  async function deleteConnections(userId) {
    const uid = requireUserId(userId);
    const res = await stmt(
      'DELETE FROM google_drive_connections WHERE user_id = ?', uid,
    ).run();
    return (res?.meta?.changes ?? 0) > 0;
  }

  return {
    getActiveConnection,
    saveConnection,
    listConnections,
    markRevoked,
    deleteConnections,
  };
}
