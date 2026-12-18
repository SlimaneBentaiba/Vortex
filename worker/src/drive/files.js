// Google Drive file helpers (R7).
//
// Uses the Drive REST API v3 directly with fetch (no npm dependency). The
// The OAuth token carries the full Drive scope, so the app can list, search,
// read and manage the user's files. Input is validated before any network
// call; provider responses and names are treated as data and bounded.
//
// Error messages never include the access token or the provider body.

const DRIVE_API = Object.freeze({
  base: 'https://www.googleapis.com/drive/v3',
  uploadBase: 'https://www.googleapis.com/upload/drive/v3',
});

const DEFAULT_MIME = 'text/plain';
const MAX_NAME = 200;
const MAX_CONTENT_BYTES = 100 * 1024;
const MAX_QUERY = 200;
const MAX_LIMIT = 50;
const DEFAULT_LIMIT = 20;
const MAX_ID = 200;
const MAX_ID_RE = /^[A-Za-z0-9_.-]{1,200}$/;
const GOOGLE_DOC_MIME = 'application/vnd.google-apps.document';
const MAX_MIME = 100;
const MAX_TOKEN = 4096;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const MIME_RE = /^[a-z0-9][a-z0-9.+-]{0,60}\/[a-z0-9][a-z0-9.+-]{0,60}$/i;

export class DriveFilesError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'DriveFilesError';
    this.code = code;
  }
}

const invalid = (message) => new DriveFilesError('invalid_input', message);

function requireToken(accessToken) {
  if (typeof accessToken !== 'string' || accessToken.trim().length === 0
    || accessToken.length > MAX_TOKEN || /[\r\n]/.test(accessToken)) {
    throw invalid('A valid Drive access token is required.');
  }
  return accessToken;
}

function cleanName(value) {
  if (typeof value !== 'string') throw invalid('name must be a string.');
  const name = value.trim();
  if (name.length === 0) throw invalid('name must not be empty.');
  if (name.length > MAX_NAME) throw invalid('name is too long.');
  if (CONTROL_RE.test(name)) throw invalid('name has invalid characters.');
  return name;
}

function cleanMime(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_MIME;
  if (typeof value !== 'string' || value.length > MAX_MIME || !MIME_RE.test(value)) {
    throw invalid('mimeType is not valid.');
  }
  return value;
}

function safeUrl(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) return null;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function cleanId(value) {
  if (typeof value !== 'string' || !MAX_ID_RE.test(value) || value.length > MAX_ID) {
    throw invalid('fileId is not valid.');
  }
  return value;
}

function fileView(raw, fallbackName = '') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.id !== 'string' || raw.id.length === 0 || raw.id.length > MAX_ID) return null;
  const rawName = typeof raw.name === 'string' ? raw.name : fallbackName;
  const name = rawName.replace(CONTROL_RE, ' ').slice(0, MAX_NAME);
  const view = {
    id: raw.id,
    name,
    mimeType: typeof raw.mimeType === 'string' ? raw.mimeType.slice(0, MAX_MIME) : null,
    modifiedTime: typeof raw.modifiedTime === 'string' ? raw.modifiedTime.slice(0, 40) : null,
    webViewLink: safeUrl(raw.webViewLink),
  };
  if (typeof raw.trashed === 'boolean') view.trashed = raw.trashed;
  return view;
}

function limitTimeout(timeoutMs, fallback = 10_000) {
  return Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(Math.floor(timeoutMs), 15_000) : fallback;
}

async function driveFetch(url, init, fetchImpl, timeoutMs) {
  if (typeof fetchImpl !== 'function') throw new DriveFilesError('drive_unavailable', 'Google Drive is unavailable right now.');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), limitTimeout(timeoutMs));
  let response;
  try {
    response = await fetchImpl(url, { ...init, signal: controller.signal });
  } catch {
    throw new DriveFilesError('drive_unavailable', 'Google Drive is unavailable right now.');
  } finally {
    clearTimeout(timer);
  }
  if (!response) throw new DriveFilesError('drive_unavailable', 'Google Drive is unavailable right now.');
  if (response.status === 401 || response.status === 403) {
    throw new DriveFilesError('drive_auth_failed', 'Google Drive access was refused. Reconnect Google Drive.');
  }
  if (response.status === 404) {
    throw new DriveFilesError('not_found', 'The file was not found in Google Drive.');
  }
  if (!response.ok) throw new DriveFilesError('drive_unavailable', 'Google Drive is unavailable right now.');
  try {
    return await response.json();
  } catch {
    throw new DriveFilesError('drive_unavailable', 'Google Drive returned an invalid response.');
  }
}

async function driveFetchText(url, init, fetchImpl, timeoutMs) {
  if (typeof fetchImpl !== 'function') throw new DriveFilesError('drive_unavailable', 'Google Drive is unavailable right now.');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), limitTimeout(timeoutMs));
  let response;
  try {
    response = await fetchImpl(url, { ...init, signal: controller.signal });
  } catch {
    throw new DriveFilesError('drive_unavailable', 'Google Drive is unavailable right now.');
  } finally {
    clearTimeout(timer);
  }
  if (!response) throw new DriveFilesError('drive_unavailable', 'Google Drive is unavailable right now.');
  if (response.status === 401 || response.status === 403) {
    throw new DriveFilesError('drive_auth_failed', 'Google Drive access was refused. Reconnect Google Drive.');
  }
  if (response.status === 404) {
    throw new DriveFilesError('not_found', 'The file was not found in Google Drive.');
  }
  if (!response.ok) throw new DriveFilesError('drive_unavailable', 'Google Drive is unavailable right now.');
  try {
    return (await response.text()).slice(0, MAX_CONTENT_BYTES * 2);
  } catch {
    throw new DriveFilesError('drive_unavailable', 'Google Drive returned an invalid response.');
  }
}

/**
 * Create one file in the user's Drive.
 * @returns {Promise<{file: {id: string, name: string, mimeType: string|null, modifiedTime: string|null, webViewLink: string|null}}>}
 */
export async function createDriveFile({
  accessToken, name, content, mimeType, fetchImpl = fetch, timeoutMs,
} = {}) {
  const token = requireToken(accessToken);
  const cleanFileName = cleanName(name);
  const cleanType = cleanMime(mimeType);
  if (typeof content !== 'string') throw invalid('content must be a string.');
  if (new TextEncoder().encode(content).length > MAX_CONTENT_BYTES) {
    throw invalid('content is too large.');
  }

  const boundary = `vortex_${crypto.randomUUID().replace(/-/g, '')}`;
  const metadata = JSON.stringify({ name: cleanFileName, mimeType: cleanType });
  const body = [
    `--${boundary}`,
    'Content-Type: application/json; charset=UTF-8',
    '',
    metadata,
    `--${boundary}`,
    `Content-Type: ${cleanType}`,
    '',
    content,
    `--${boundary}--`,
  ].join('\r\n');

  const url = `${DRIVE_API.uploadBase}/files?uploadType=multipart&fields=${encodeURIComponent('id,name,mimeType,modifiedTime,webViewLink')}`;
  const payload = await driveFetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': `multipart/related; boundary=${boundary}`,
      Accept: 'application/json',
    },
    body,
  }, fetchImpl, timeoutMs);

  const file = fileView(payload, cleanFileName);
  if (!file) throw new DriveFilesError('drive_unavailable', 'Google Drive returned an invalid response.');
  return { file };
}

/**
 * Find files the app can see. An empty query lists recent files.
 * @returns {Promise<{files: Array<object>}>}
 */
export async function findDriveFiles({
  accessToken, query = '', limit = DEFAULT_LIMIT, fetchImpl = fetch, timeoutMs,
} = {}) {
  const token = requireToken(accessToken);
  if (typeof query !== 'string') throw invalid('query must be a string.');
  const cleanQuery = query.trim();
  if (cleanQuery.length > MAX_QUERY) throw invalid('query is too long.');
  if (CONTROL_RE.test(cleanQuery)) throw invalid('query has invalid characters.');
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw invalid(`limit must be an integer between 1 and ${MAX_LIMIT}.`);
  }

  let q = 'trashed = false';
  if (cleanQuery.length > 0) {
    const escaped = cleanQuery.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    q += ` and name contains '${escaped}'`;
  }
  const params = new URLSearchParams({
    q,
    pageSize: String(limit),
    orderBy: 'modifiedTime desc',
    spaces: 'drive',
    fields: 'files(id,name,mimeType,modifiedTime,webViewLink)',
  });
  const payload = await driveFetch(`${DRIVE_API.base}/files?${params.toString()}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
  }, fetchImpl, timeoutMs);

  const rawFiles = Array.isArray(payload?.files) ? payload.files : [];
  const files = [];
  for (const raw of rawFiles) {
    const view = fileView(raw);
    if (view) files.push(view);
    if (files.length >= limit) break;
  }
  return { files };
}

/**
 * Read text content from one Drive file. Google Docs are exported as plain
 * text. Returns the file view plus bounded content.
 */
export async function readDriveFile({
  accessToken, fileId, fetchImpl = fetch, timeoutMs,
} = {}) {
  const token = requireToken(accessToken);
  const id = cleanId(fileId);
  const fields = encodeURIComponent('id,name,mimeType,modifiedTime,webViewLink');
  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
  const meta = await driveFetch(`${DRIVE_API.base}/files/${encodeURIComponent(id)}?fields=${fields}`, {
    method: 'GET',
    headers,
  }, fetchImpl, timeoutMs);
  const view = fileView(meta);
  if (!view) throw new DriveFilesError('drive_unavailable', 'Google Drive returned an invalid response.');

  let content;
  if (view.mimeType === GOOGLE_DOC_MIME) {
    const exportUrl = `${DRIVE_API.base}/files/${encodeURIComponent(id)}/export?mimeType=${encodeURIComponent('text/plain')}`;
    content = await driveFetchText(exportUrl, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}`, Accept: 'text/plain' },
    }, fetchImpl, timeoutMs);
  } else {
    const mediaUrl = `${DRIVE_API.base}/files/${encodeURIComponent(id)}?alt=media&fields=${fields}`;
    content = await driveFetchText(mediaUrl, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    }, fetchImpl, timeoutMs);
  }
  return { file: { ...view, content: content.slice(0, MAX_CONTENT_BYTES) } };
}

/** Replace the text content of one existing Drive file. */
export async function updateDriveFileContent({
  accessToken, fileId, content, fetchImpl = fetch, timeoutMs,
} = {}) {
  const token = requireToken(accessToken);
  const id = cleanId(fileId);
  if (typeof content !== 'string') throw invalid('content must be a string.');
  if (new TextEncoder().encode(content).length > MAX_CONTENT_BYTES) {
    throw invalid('content is too large.');
  }
  const url = `${DRIVE_API.uploadBase}/files/${encodeURIComponent(id)}?uploadType=media&fields=${encodeURIComponent('id,name,mimeType,modifiedTime,webViewLink')}`;
  const payload = await driveFetch(url, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': DEFAULT_MIME,
      Accept: 'application/json',
    },
    body: content,
  }, fetchImpl, timeoutMs);
  const file = fileView(payload);
  if (!file) throw new DriveFilesError('drive_unavailable', 'Google Drive returned an invalid response.');
  return { file };
}

/** Rename one Drive file. */
export async function renameDriveFile({
  accessToken, fileId, name, fetchImpl = fetch, timeoutMs,
} = {}) {
  const token = requireToken(accessToken);
  const id = cleanId(fileId);
  const cleanFileName = cleanName(name);
  const url = `${DRIVE_API.base}/files/${encodeURIComponent(id)}?fields=${encodeURIComponent('id,name,mimeType,modifiedTime,webViewLink')}`;
  const payload = await driveFetch(url, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({ name: cleanFileName }),
  }, fetchImpl, timeoutMs);
  const file = fileView(payload, cleanFileName);
  if (!file) throw new DriveFilesError('drive_unavailable', 'Google Drive returned an invalid response.');
  return { file };
}

/** Move one Drive file to Trash (never a permanent delete). */
export async function trashDriveFile({
  accessToken, fileId, fetchImpl = fetch, timeoutMs,
} = {}) {
  const token = requireToken(accessToken);
  const id = cleanId(fileId);
  const url = `${DRIVE_API.base}/files/${encodeURIComponent(id)}?fields=${encodeURIComponent('id,name,mimeType,modifiedTime,webViewLink,trashed')}`;
  const payload = await driveFetch(url, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({ trashed: true }),
  }, fetchImpl, timeoutMs);
  const file = fileView(payload);
  if (!file) throw new DriveFilesError('drive_unavailable', 'Google Drive returned an invalid response.');
  return { file: { ...file, trashed: true } };
}

export { DRIVE_API, MAX_CONTENT_BYTES };
