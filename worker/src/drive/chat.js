// Google Drive chat integration.
//
// Deterministic helpers used by POST /api/chat:
//  - list/search/read run automatically (read-only Drive calls);
//  - create/edit/rename/delete return a confirmation proposal and never write;
//  - delete always means move to Trash (trashed: true), never permanent delete;
//  - old drive.file connections ask the user to reconnect first.
// No secrets, tokens or raw provider bodies are ever returned to the client.

import { DRIVE_SCOPE, decryptRefreshToken } from './crypto.js';
import {
  DriveOAuthError,
  driveConfig,
  refreshAccessToken,
} from './oauth.js';
import { createDriveRepository } from './repository.js';
import {
  DriveFilesError,
  findDriveFiles,
  readDriveFile,
} from './files.js';

const DRIVE_WORD_RE = /\b(?:drive|google\s+drive)\b/i;
const QUOTES_RE = /^["'“”]+|["'“”]+$/g;
const FOLDER_MIME = 'application/vnd.google-apps.folder';

/** Normalize Arabic letters and drop diacritics for intent matching only. */
function normalizeArabic(value) {
  return String(value || '')
    .replace(/[\u064B-\u0652\u0670\u0640]/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه');
}

class DriveChatError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'DriveChatError';
    this.code = code;
  }
}

function stripName(value) {
  return String(value || '').trim().replace(QUOTES_RE, '').trim();
}

/** Extract a create request in English or Arabic/Darja. */
export function parseDriveCreate(message) {
  const text = String(message || '').trim();
  let match = text.match(
    /^(?:please\s+)?(?:create|make|add)\s+(?:a\s+)?(?:new\s+)?(?:drive\s+)?file\s+([^:]+?)\s*:\s*([\s\S]+)$/i,
  );
  if (!match) {
    match = text.match(
      /^(?:please\s+)?(?:create|make|add)\s+(?:a\s+)?(?:new\s+)?(?:drive\s+)?file\s+(?:named\s+|called\s+)?(.+?)\s+with\s+(?:content|text)\s+([\s\S]+)$/i,
    );
  }
  if (!match) {
    match = text.match(
      /^(?:دير|اعمل|أنشئ|انشئ|سوي|كون|اصنع)\s+(?:لي\s+)?ملف(?:\s+جديد)?\s+(.+?)\s*(?::|فيه|محتواه|محتواها|يحوي)\s*([\s\S]+)$/,
    );
  }
  if (!match) return null;
  const name = stripName(match[1]);
  const content = match[2].trim();
  if (!name || !content) return null;
  return { name, content };
}

/** Extract an edit/update request in English or Arabic/Darja. */
export function parseDriveUpdate(message) {
  const text = String(message || '').trim();
  let match = text.match(
    /^(?:please\s+)?(?:edit|update)\s+(?:the\s+)?(?:drive\s+)?file\s+([^:]+?)\s*:\s*([\s\S]+)$/i,
  );
  if (!match) {
    match = text.match(
      /^(?:please\s+)?(?:edit|update)\s+(?:the\s+)?(?:drive\s+)?file\s+(.+?)\s+(?:with|to)\s+(?:content|text)\s+([\s\S]+)$/i,
    );
  }
  if (!match) {
    match = text.match(
      /^(?:عدل|عدّل|بدل|بدّل|حدث|حدّث)\s+(?:محتوى\s+|محتوي\s+)?(?:ال)?ملف\s+(.+?)\s*:\s*([\s\S]+)$/,
    );
  }
  if (!match) {
    match = text.match(
      /^(?:عدل|عدّل|بدل|بدّل|حدث|حدّث)\s+(?:محتوى\s+|محتوي\s+)?(?:ال)?ملف\s+(.+?)\s+(?:إلى|الى|لـ|ل)\s+([\s\S]+)$/,
    );
  }
  if (!match) return null;
  const name = stripName(match[1]);
  const content = match[2].trim();
  if (!name || !content) return null;
  return { name, content };
}

/** Extract a rename request in English or Arabic/Darja. */
export function parseDriveRename(message) {
  const text = String(message || '').trim();
  let match = text.match(
    /^(?:please\s+)?rename\s+(?:the\s+)?(?:drive\s+)?file\s+(.+?)\s+(?:to|as)\s+(.+?)[.?!]*$/i,
  );
  if (!match) {
    match = text.match(
      /^(?:بدل|بدّل|غير|غيّر|سمي|سمّي)\s+(?:لي\s+)?اسم\s+(?:ال)?(?:ملف\s+)?(.+?)\s+(?:إلى|الى|لـ|ل)\s*(.+?)[.?!]*$/,
    );
  }
  if (!match) return null;
  const name = stripName(match[1]);
  const newName = stripName(match[2]);
  if (!name || !newName) return null;
  return { name, newName };
}

/** Extract a Trash request (never permanent delete) in English or Arabic. */
export function parseDriveTrash(message) {
  const text = String(message || '').trim();
  let match = text.match(
    /^(?:please\s+)?(?:delete|trash|move\s+to\s+trash)\s+(?:the\s+)?(?:drive\s+)?file\s+(.+?)[.?!]*$/i,
  );
  if (!match) {
    match = text.match(
      /^(?:احذف|إحذف|احذفي|امسح|حذف|ارمي)\s+(?:لي\s+)?(?:(?:ال)?ملف\s+)?(.+?)[.?!]*$/,
    );
  }
  if (!match) {
    match = text.match(
      /^(?:حط|حوط)\s+(.+?)\s+في\s+(?:ال)?سلة[.?!]*$/,
    );
  }
  if (!match) return null;
  const name = stripName(match[1]);
  return name ? { name } : null;
}

/** Extract a read/open request in English or Arabic. */
export function parseDriveRead(message) {
  const text = String(message || '').trim();
  let match = text.match(
    /^(?:please\s+)?(?:read|open)\s+(?:the\s+)?(?:drive\s+)?(?:file\s+)?(.+?)(?:\s+(?:from|in|on)\s+(?:my\s+)?(?:google\s+)?drive)?[.?!]*$/i,
  );
  if (!match) {
    match = text.match(
      /^(?:اقرا|اقرأ|اقرى|قرا|اقري|افتح|فتح|وريني|ورني|اعرض|عرض)\s+(?:لي\s+)?(?:(?:ال)?ملف\s+)?(.+?)(?:\s+(?:من|في|على)\s+(?:ال)?(?:google\s+)?(?:درايف|دريف))?[.?!]*$/,
    );
  }
  if (!match) return null;
  const name = stripName(match[1]);
  if (!name) return null;
  if (/^(?:my\s+|the\s+)?(?:google\s+)?drive$/i.test(name)) return null;
  if (/^(?:ال)?(?:google\s+)?(?:درايف|دريف)$/.test(name)) return null;
  return { name };
}

/** Extract a search/find query in English or Arabic/Darja. */
export function parseDriveSearch(message) {
  const text = String(message || '').trim();
  let match = text.match(
    /^(?:please\s+)?(?:search|find|look\s+for)\s+(?:my\s+)?(?:google\s+)?drive\s+for\s+(.+?)[.?!]*$/i,
  );
  if (!match) {
    match = text.match(
      /^(?:please\s+)?(?:search|find|look\s+for)\s+(?:for\s+)?(.+?)\s+(?:in|on)\s+(?:my\s+)?(?:google\s+)?drive[.?!]*$/i,
    );
  }
  if (!match) {
    match = text.match(
      /^(?:please\s+)?(?:find|search(?:\s+for)?|look\s+for)\s+(.+?)[.?!]*$/i,
    );
  }
  if (!match) {
    match = text.match(
      /^(?:دورلي|دور\s+لي|دور|قلبلي|قلب\s+لي|قلب|ابحث|بحث|فتش)\s+(?:على|علي|عن|في)\s+(.+?)(?:\s+(?:في|على|داخل)\s+(?:ال)?(?:google\s+)?(?:درايف|دريف))?[.?!]*$/,
    );
  }
  if (!match) return null;
  const query = stripName(match[1]);
  return query ? { query } : null;
}

/** True when the message asks to list Drive files and/or folders. */
export function isDriveListRequest(message) {
  const text = String(message || '').trim();
  if (!text) return false;

  // "open/read <name> from Drive" is a read request, not a listing.
  if (/^(?:please\s+)?(?:read|open)\b/i.test(text)) {
    if (/^(?:please\s+)?(?:open|view)\s+(?:my\s+|the\s+)?(?:google\s+)?drive[?.!]*$/i.test(text)) return true;
    return false;
  }

  const hasDrive = DRIVE_WORD_RE.test(text);
  if (hasDrive) {
    if (/\b(?:what(?:'s|\s+is|\s+are)?|list|show|display|check|view|see|contents?)\b/i.test(text)) return true;
    if (/\b(?:files?|folders?)\b/i.test(text)) return true;
  }
  if (/\b(?:list|show|display)\s+(?:me\s+)?(?:all\s+)?(?:my\s+|the\s+)?(?:files?|folders?)\b/i.test(text)) return true;
  if (/\blist\b[\s\S]*\b(?:files?|folders?)\b/i.test(text)) return true;
  if (/\bfiles?\s+and\s+folders?\b/i.test(text)) return true;
  if (/\bwhat\b[\s\S]*\b(?:files?|folders?)\b/i.test(text)) return true;

  const ar = normalizeArabic(text);
  const arHasDrive = /(?:درايف|دريف)/.test(ar);
  if (arHasDrive) {
    if (/(?:قائمه|لسته|ملفات|مجلدات|وش|واش|شنو|شو|عندي|شوف|اعرض|عرض|كل)/.test(ar)) return true;
  }
  if (/(?:قائمه|لسته)/.test(ar) && /(?:ملفات|مجلدات|كل|درايف|دريف)/.test(ar)) return true;
  if (/(?:اعطيني|عطيني|هاتلي|وريني|ورني|فريني)/.test(ar)
    && /(?:ملفات|مجلدات|قائمه|لسته)/.test(ar)) return true;
  if (/ملفات/.test(ar) && /مجلدات/.test(ar)) return true;
  return false;
}

function driveErrorMessage(error) {
  if (error instanceof DriveChatError) {
    switch (error.code) {
      case 'not_connected':
        return 'Google Drive is not connected. Open Google Drive and connect it first.';
      case 'reconnect_required':
        return 'Reconnect Drive to grant updated access before using Drive here.';
      case 'drive_not_configured':
        return 'Google Drive is not configured on this server.';
      case 'not_found':
        return 'I could not find that file in Google Drive.';
      case 'drive_auth_failed':
        return 'Google Drive access was refused. Reconnect Google Drive.';
      default:
        return 'Google Drive is unavailable right now. Please try again later.';
    }
  }
  if (error instanceof DriveOAuthError) {
    if (error.code === 'not_configured') return 'Google Drive is not configured on this server.';
    if (error.code === 'reconnect_required') return 'Reconnect Drive to grant updated access before using Drive here.';
    return 'Google Drive is unavailable right now. Please try again later.';
  }
  if (error instanceof DriveFilesError) {
    if (error.code === 'invalid_input') return 'I could not use that Drive request. Please check the file name and text.';
    if (error.code === 'not_found') return 'I could not find that file in Google Drive.';
    if (error.code === 'drive_auth_failed') return 'Google Drive access was refused. Reconnect Google Drive.';
    return 'Google Drive is unavailable right now. Please try again later.';
  }
  return 'Google Drive is unavailable right now. Please try again later.';
}

/** Run one read-only Drive action with a fresh user-scoped access token. */
async function withAccessToken(env, userId, action) {
  if (!userId) throw new DriveChatError('not_connected', 'Connect Google Drive first.');
  if (!env?.DB) throw new DriveChatError('not_connected', 'Connect Google Drive first.');
  let cfg;
  try {
    cfg = driveConfig(env);
  } catch (error) {
    if (error instanceof DriveOAuthError && error.code === 'not_configured') {
      throw new DriveChatError('drive_not_configured', error.message);
    }
    throw error;
  }
  const repo = createDriveRepository(env.DB);
  const connection = await repo.getActiveConnection(userId);
  if (!connection) throw new DriveChatError('not_connected', 'Connect Google Drive first.');
  if (connection.scope !== DRIVE_SCOPE) {
    throw new DriveChatError('reconnect_required', 'Reconnect Drive to grant updated access.');
  }
  let refreshToken;
  try {
    refreshToken = await decryptRefreshToken(
      { ciphertext: connection.ciphertext, iv: connection.iv }, userId, cfg.secret,
    );
  } catch {
    await repo.markRevoked(userId);
    throw new DriveChatError('reconnect_required', 'Reconnect Drive to grant updated access.');
  }
  let accessToken;
  try {
    ({ accessToken } = await refreshAccessToken({
      refreshToken, clientId: cfg.clientId, clientSecret: cfg.clientSecret,
    }));
  } catch (error) {
    if (error instanceof DriveOAuthError && error.code === 'reconnect_required') {
      await repo.markRevoked(userId);
    }
    throw error;
  }
  try {
    return await action(accessToken);
  } catch (error) {
    if (error instanceof DriveFilesError && error.code === 'drive_auth_failed') {
      await repo.markRevoked(userId);
      throw new DriveChatError('reconnect_required', error.message);
    }
    throw error;
  }
}

function formatFiles(files) {
  if (files.length === 0) return 'No files found in Google Drive.';
  const lines = files.map((file) => {
    const date = typeof file.modifiedTime === 'string' ? ` (${file.modifiedTime.slice(0, 10)})` : '';
    const kind = file.mimeType === FOLDER_MIME ? ' [folder]' : '';
    return `- ${file.name}${kind}${date} [id: ${file.id}]`;
  });
  return `Google Drive files:\n${lines.join('\n')}`;
}

async function resolveFile(accessToken, name) {
  const result = await findDriveFiles({ accessToken, query: name, limit: 10 });
  const lower = name.toLowerCase();
  const exact = result.files.find((file) => file.name.toLowerCase() === lower);
  const file = exact || result.files[0] || null;
  if (!file) throw new DriveFilesError('not_found', 'The file was not found in Google Drive.');
  return file;
}

async function proposeFileAction(env, userId, action, name, extra = {}) {
  return withAccessToken(env, userId, async (accessToken) => {
    const file = await resolveFile(accessToken, name);
    return { file, ...extra };
  }).then(({ file, ...rest }) => ({
    kind: 'drive_action',
    requiresConfirmation: true,
    action,
    fileId: file.id,
    name: file.name,
    ...rest,
  }));
}

/**
 * Handle one chat message for Google Drive. Returns { handled: false } for
 * ordinary messages. Writes are only ever proposed here; nothing is written.
 */
export async function handleDriveChat({ env, userId, message } = {}) {
  const text = String(message || '').trim();
  if (!text) return { handled: false };

  const create = parseDriveCreate(text);
  if (create) {
    return {
      handled: true,
      response: `I prepared a Drive proposal: create "${create.name}". Confirm to save it or Cancel to discard.`,
      driveProposal: {
        kind: 'drive_action',
        requiresConfirmation: true,
        action: 'create',
        name: create.name,
        content: create.content,
      },
    };
  }

  const update = parseDriveUpdate(text);
  if (update) {
    try {
      const proposal = await proposeFileAction(env, userId, 'update', update.name, { content: update.content });
      return {
        handled: true,
        response: `I prepared a Drive proposal: replace the content of "${proposal.name}". Confirm to save it or Cancel to discard.`,
        driveProposal: proposal,
      };
    } catch (error) {
      return { handled: true, response: driveErrorMessage(error) };
    }
  }

  const rename = parseDriveRename(text);
  if (rename) {
    try {
      const proposal = await proposeFileAction(env, userId, 'rename', rename.name, { newName: rename.newName });
      return {
        handled: true,
        response: `I prepared a Drive proposal: rename "${proposal.name}" to "${rename.newName}". Confirm to apply it or Cancel to discard.`,
        driveProposal: proposal,
      };
    } catch (error) {
      return { handled: true, response: driveErrorMessage(error) };
    }
  }

  const trash = parseDriveTrash(text);
  if (trash) {
    try {
      const proposal = await proposeFileAction(env, userId, 'trash', trash.name);
      return {
        handled: true,
        response: `I prepared a Drive proposal: move "${proposal.name}" to Trash. Confirm to move it to Trash or Cancel to discard.`,
        driveProposal: proposal,
      };
    } catch (error) {
      return { handled: true, response: driveErrorMessage(error) };
    }
  }

  if (isDriveListRequest(text)) {
    try {
      // Empty query lists all non-trashed Drive items, files and folders alike.
      const result = await withAccessToken(env, userId, (accessToken) => findDriveFiles({
        accessToken, query: '', limit: 20,
      }));
      return { handled: true, response: formatFiles(result.files) };
    } catch (error) {
      return { handled: true, response: driveErrorMessage(error) };
    }
  }

  const read = parseDriveRead(text);
  if (read) {
    try {
      const content = await withAccessToken(env, userId, async (accessToken) => {
        const file = await resolveFile(accessToken, read.name);
        return readDriveFile({ accessToken, fileId: file.id });
      });
      return {
        handled: true,
        response: `Google Drive file "${content.file.name}":\n${content.file.content || '(empty file)'}`,
      };
    } catch (error) {
      return { handled: true, response: driveErrorMessage(error) };
    }
  }

  const search = parseDriveSearch(text);
  if (search) {
    try {
      const result = await withAccessToken(env, userId, (accessToken) => findDriveFiles({
        accessToken, query: search.query, limit: 20,
      }));
      const files = result.files;
      return {
        handled: true,
        response: files.length === 0
          ? `No files found in Google Drive for "${search.query}".`
          : `Google Drive files matching "${search.query}":\n${formatFiles(files).split('\n').slice(1).join('\n')}`,
      };
    } catch (error) {
      return { handled: true, response: driveErrorMessage(error) };
    }
  }

  return { handled: false };
}
