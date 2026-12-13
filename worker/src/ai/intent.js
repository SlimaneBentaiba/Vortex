// Intent Understanding — P1.4 Agent Core.
//
// Provider-independent intent analysis. Uses a model when available through
// the model coordinator; falls back to a safe keyword-based classification
// when no eligible model exists. All fallback classifications carry low
// confidence and explicit uncertainty.

import {
  INTENT_CATEGORIES,
  CAPABILITY_NAMES,
  validateIntentResult,
  createAgentError,
  AGENT_ERROR_CODES,
} from './contracts.js';

const KEYWORD_RULES = [
  { category: 'question', keywords: ['what', 'who', 'when', 'where', 'why', 'how', '?', 'explain', 'tell me'] },
  { category: 'research', keywords: ['research', 'investigate', 'find information', 'look up', 'search for'] },
  { category: 'planning', keywords: ['plan', 'schedule', 'organize', 'strategy', 'roadmap', 'steps to'] },
  { category: 'personal_memory', keywords: ['remember', 'my memory', 'recall', 'what do i know', 'about me'] },
  { category: 'task_management', keywords: ['task', 'todo', 'to-do', 'task list', 'complete task', 'create task'] },
  { category: 'goal_management', keywords: ['goal', 'objective', 'target', 'achieve', 'reach goal'] },
  { category: 'habit_management', keywords: ['habit', 'routine', 'daily', 'weekly', 'track habit'] },
  { category: 'scheduling', keywords: ['appointment', 'meeting', 'calendar', 'book', 'reserve', 'time slot'] },
  { category: 'digital_actions', keywords: ['send', 'post', 'upload', 'download', 'connect', 'integrate', 'automate'] },
];

const MEMORY_KEYWORDS = ['remember', 'recall', 'my', 'i ', 'me ', 'personal', 'private'];
const TOOL_KEYWORDS = ['search', 'web', 'calendar', 'email', 'send', 'create task', 'update', 'delete', 'book'];

function normalize(text) {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

function keywordScore(text, keywords) {
  let matches = 0;
  for (const kw of keywords) {
    if (text.includes(kw.toLowerCase())) matches += 1;
  }
  return matches;
}

/**
 * Classify intent using a model when available, otherwise a safe keyword fallback.
 * @param {object} params
 * @param {string} params.message - User message text.
 * @param {object} [params.modelCoordinator] - Optional model coordinator for model-based intent.
 * @returns {object} Validated IntentResult.
 */
export async function understandIntent({ message, modelCoordinator } = {}) {
  if (!message || typeof message !== 'string') {
    throw createAgentError({
      code: AGENT_ERROR_CODES.INVALID_REQUEST,
      message: 'Message is required for intent analysis.',
      source: 'intent',
      retryable: false,
    });
  }

  const normalized = normalize(message);

  // Try model-based intent analysis first.
  if (modelCoordinator && typeof modelCoordinator.analyzeIntent === 'function') {
    try {
      const modelResult = await modelCoordinator.analyzeIntent(message);
      if (modelResult && modelResult.ok && modelResult.intent) {
        return validateIntentResult(modelResult.intent);
      }
    } catch {
      // Fall through to fallback: model-based intent failed, use safe fallback.
    }
  }

  // ---- Safe keyword fallback ----
  // Low confidence, explicit uncertainty. Never fabricates entities.
  let bestCategory = 'other';
  let bestScore = 0;

  for (const rule of KEYWORD_RULES) {
    const score = keywordScore(normalized, rule.keywords);
    if (score > bestScore) {
      bestScore = score;
      bestCategory = rule.category;
    }
  }

  const memoryRelevant = keywordScore(normalized, MEMORY_KEYWORDS) > 0;
  const toolsMayBeRequired = keywordScore(normalized, TOOL_KEYWORDS) > 0;
  const clarificationNeeded = bestScore === 0 && normalized.length > 0;

  // Confidence is low for keyword-based classification.
  // Uncertainty is explicit: confidence is capped at 0.4 for fallback.
  const confidence = bestScore > 0 ? Math.min(0.4, 0.2 + bestScore * 0.05) : 0.1;

  const objective = normalized.slice(0, 200);
  const mainTask = bestScore > 0 ? normalized.slice(0, 200) : null;
  const entities = []; // Never fabricate entities in fallback.
  const requiredCapabilities = ['text'];

  return validateIntentResult({
    category: bestCategory,
    confidence,
    objective,
    mainTask,
    entities,
    requiredCapabilities,
    memoryRelevant,
    toolsMayBeRequired,
    clarificationNeeded,
    clarificationReason: clarificationNeeded
      ? 'Intent could not be determined confidently; no eligible model available for analysis.'
      : null,
  });
}

/**
 * Extract required capabilities from intent result.
 * @param {object} intent - Validated IntentResult.
 * @returns {string[]} Capability names.
 */
export function capabilitiesFromIntent(intent) {
  const caps = new Set(['text']);
  if (intent.memoryRelevant) caps.add('text');
  if (intent.category === 'research') caps.add('text');
  if (intent.category === 'planning') caps.add('reasoning');
  if (intent.toolsMayBeRequired) caps.add('text');
  return [...caps];
}
