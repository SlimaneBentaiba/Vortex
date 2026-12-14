// Deterministic "remember that ..." proposal detection.
//
// Decision 9: memories are proposed, then approved by the user. This module
// only recognises explicit remember phrases and returns a bounded proposal;
// it never writes to the database. Secret-like content is ignored so a
// proposal can never echo a credential back to the client.

import { detectSecret } from '../memory/policy.js';

export const MEMORY_PROPOSAL_LIMITS = Object.freeze({
  title: 80,
  content: 500,
});

const EN_REMEMBER = /^(?:please\s+)?remember\s+(?:that|this)\b\s*[:,]?\s*([\s\S]+)$/i;
const AR_REMEMBER = /^(?:من\s+فضلك\s+)?تذكّ?ر\s+(?:ب?أنّ?|ب?انّ?)\s*[،,:]?\s*([\s\S]+)$/u;
const ARABIC_DIACRITICS = /[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED]/g;

function extractRememberedContent(message) {
  const match = message.match(EN_REMEMBER) || message.match(AR_REMEMBER);
  if (match) return match[1];

  // Fall back to a diacritic-insensitive Arabic match, preserving the
  // normalized text only when the strict pattern above did not match.
  const normalized = message.normalize('NFKC').replace(ARABIC_DIACRITICS, '');
  if (normalized === message) return null;
  const normalizedMatch = normalized.match(AR_REMEMBER);
  return normalizedMatch ? normalizedMatch[1] : null;
}

/**
 * Detects an explicit "remember that ..." / "تذكر أن ..." instruction.
 *
 * @param {string} message - Raw user message.
 * @returns {{type: string, title: string, content: string} | null}
 *   A bounded proposal, or null when this is not an explicit remember
 *   instruction, is phrased as a question, or looks like a secret.
 */
export function detectMemoryProposal(message) {
  if (typeof message !== 'string') return null;
  const text = message.trim();
  if (!text) return null;

  // Questions are not instructions to remember something.
  if (/[?؟]\s*$/u.test(text)) return null;

  const rawContent = extractRememberedContent(text);
  if (rawContent === null) return null;

  const content = rawContent.replace(/^[:\-–—،,]+\s*/, '').trim();
  if (!content) return null;

  // Never propose anything that looks like a credential or other secret.
  if (detectSecret([content])) return null;

  return {
    type: 'personal',
    title: content.replace(/\s+/g, ' ').slice(0, MEMORY_PROPOSAL_LIMITS.title),
    content: content.slice(0, MEMORY_PROPOSAL_LIMITS.content),
  };
}
