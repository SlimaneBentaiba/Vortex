// Target (Tracker) chat integration.
//
// Deterministic helpers used by POST /api/chat:
//  - read-only lookup of tonight's/today's Target todos (GET only);
//  - propose a todo add (read-only preview, never writes);
//  - honest setup message when Target secrets are missing.
// No secrets, tokens or raw provider bodies are ever returned to the client.

import { TargetError } from './auth.js';
import { readTargetProfile } from './firestore.js';
import { proposeTargetTodo } from './writes.js';
import { localDateOf } from '../planner/rules.js';

const TARGET_WORD_RE = /\b(?:target|tracker)\b|تارجت|تراكر/i;

/** Extract the todo text from an explicit "add target todo ..." request. */
export function parseTargetAdd(message) {
  const text = String(message || '').trim();
  let match = text.match(
    /^(?:please\s+)?(?:add|create|put)\s+(?:a\s+)?(?:new\s+)?(?:target|tracker)\s+(?:todo|task)\s*[:\-]?\s*(.+)$/i,
  );
  if (!match) {
    match = text.match(
      /^(?:please\s+)?(?:add|create|put)\s+(?:a\s+)?(?:todo|task)\s+(.+?)\s+(?:to|in)\s+(?:my\s+)?(?:target|tracker)\b[.?!]*$/i,
    );
  }
  if (!match) {
    match = text.match(
      /^(?:أضف|اضف|زيد)\s+(?:مهمة|تودو|todo)\s+(.+?)\s+(?:إلى|الى|في)\s*(?:تارجت|target|tracker)\b[.?!]*$/i,
    );
  }
  if (!match) return '';
  return match[1].trim().replace(/^["'“”]+|["'“”]+$/g, '').trim();
}

/** True when the message asks to read Target status or todos. */
export function isTargetReadRequest(message) {
  const text = String(message || '').trim();
  if (!TARGET_WORD_RE.test(text)) return false;
  if (!/\b(?:todo|todos|task|tasks|status|check|show|list|what are)\b|مهام|المهام|تودو|حالة/i.test(text)) {
    return false;
  }
  return true;
}

function targetErrorMessage(error) {
  if (error instanceof TargetError) {
    switch (error.code) {
      case 'not_configured':
        return 'Target is not connected yet. Ask the owner to set the TARGET_PROJECT_ID, TARGET_UID and TARGET_SERVICE_ACCOUNT_JSON secrets in the Worker.';
      case 'auth_failed':
        return 'Target could not authenticate. Check the Target service account secrets in the Worker.';
      case 'not_found':
        return 'I could not find the Target profile for this account.';
      case 'invalid_input':
        return 'I could not build that Target todo. Please check the text.';
      case 'conflict':
        return 'Target changed while I was preparing this. Please ask again.';
      default:
        return 'Target is unavailable right now. Please try again later.';
    }
  }
  return 'Target is unavailable right now. Please try again later.';
}

/** Safe read-only summary of Target todos for one local date. */
export function formatTargetTodos(profile, date) {
  const map = profile && typeof profile.todosByDate === 'object' && profile.todosByDate
    ? profile.todosByDate
    : {};
  const list = Array.isArray(map[date]) ? map[date] : [];
  if (list.length === 0) return `Target has no todos for ${date}.`;
  const lines = list.map((todo) => `- [${todo.done ? 'x' : ' '}] ${todo.text}`);
  return `Target todos for ${date}:\n${lines.join('\n')}`;
}

/**
 * Handle one chat message for Target. Returns { handled: false } for ordinary
 * messages. Target todos are only ever proposed here; nothing is written.
 */
export async function handleTargetChat({ env, message, nowIso } = {}) {
  const text = String(message || '').trim();
  const addText = parseTargetAdd(text);
  const iso = typeof nowIso === 'string' && nowIso ? nowIso : new Date().toISOString();
  const date = localDateOf(iso);

  if (addText) {
    const operation = { field: 'todosByDate', key: date, action: 'add', text: addText };
    try {
      const proposal = await proposeTargetTodo(env, operation);
      return {
        handled: true,
        response: `I prepared a Target todo proposal: add "${addText}" for ${date}. Confirm to save it or Cancel to discard.`,
        targetProposal: { ...proposal, operation },
      };
    } catch (error) {
      return { handled: true, response: targetErrorMessage(error) };
    }
  }

  if (isTargetReadRequest(text)) {
    try {
      const profile = await readTargetProfile(env);
      return { handled: true, response: formatTargetTodos(profile, date) };
    } catch (error) {
      return { handled: true, response: targetErrorMessage(error) };
    }
  }

  return { handled: false };
}
