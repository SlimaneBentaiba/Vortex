// Tool Planner — P1.4 Agent Core.
//
// Tool planning abstraction only. Tool planning never executes tools, never
// calls external APIs, and never exposes credentials. It produces validated
// ToolRequest objects that describe *what* should be done, not *how* it is
// executed. Execution is intentionally left unimplemented (zero-cost,
// free-only enforcement).

import {
  validateToolRequest,
  REQUEST_LIMITS,
  TOOL_TYPES,
  createAgentError,
  AGENT_ERROR_CODES,
} from './contracts.js';

const TOOL_DESC_REASONS = {
  missing: 'No tool-relevant keywords found in the message.',
  unsupported: 'Tool type is not supported by Agent Core v1.',
};

/**
 * Tool types supported by Agent Core v1 planning. These are planning
 * categories, not executable integrations. Authoritative list from contracts.
 */
// TOOL_TYPES is imported from contracts.js above.

const KEYWORD_TO_TOOL = [
  { type: 'web_search', keywords: ['search', 'web search', 'look up', 'find online', 'google', 'browse'] },
  { type: 'calendar_lookup', keywords: ['calendar', 'appointment', 'meeting', 'schedule', 'book', 'reserve'] },
  { type: 'task_create', keywords: ['create task', 'add task', 'new task', 'todo', 'to-do'] },
  { type: 'task_complete', keywords: ['complete task', 'mark done', 'finish task', 'task done'] },
  { type: 'memory_write', keywords: ['remember', 'save memory', 'store memory', 'note this'] },
];

function normalize(text) {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

function keywordMatch(text, keywords) {
  return keywords.some((kw) => text.includes(kw));
}

/**
 * Plans tool requests from an intent result. Returns validated ToolRequest[]
 * or throws a TOOL_PLANNING_FAILURE on invalid input.
 *
 * Tool requests are descriptions only. No external action is taken.
 *
 * @param {object} params
 * @param {object} params.intent - Validated IntentResult.
 * @param {string} [params.message] - Original user message (used for keyword matching).
 * @param {string} [params.requestId] - Request ID for tracing.
 * @returns {object[]} Validated ToolRequest[] (may be empty).
 */
export function planTools({ intent, message, requestId } = {}) {
  if (!intent) {
    throw createAgentError({
      code: AGENT_ERROR_CODES.TOOL_PLANNING_FAILURE,
      message: 'Intent result is required for tool planning.',
      source: 'tool',
      retryable: false,
    });
  }

  const normalized = message ? normalize(message) : '';

  // Filter out tool-related intent when clarification is needed.
  if (intent.clarificationNeeded) {
    return [];
  }

  // If intent does not suggest tools may be required, return empty.
  if (!intent.toolsMayBeRequired) {
    return [];
  }

  const toolRequests = [];
  const seenTypes = new Set();

  // Match keywords to tool types.
  for (const rule of KEYWORD_TO_TOOL) {
    if (seenTypes.has(rule.type)) continue;
    if (keywordMatch(normalized, rule.keywords)) {
      seenTypes.add(rule.type);
      toolRequests.push({
        id: `tool_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
        type: rule.type,
        description: `Perform ${rule.type} for user request: ${(intent.objective || '').slice(0, 200)}`,
        authorizationRequired: true,
        parameters: {},
      });
    }
  }

  // Fallback: if toolsMayBeRequired but no keyword match, still emit a
  // generic reasoning step? No — tool planning is explicit. Return empty.
  return toolRequests.map((tr) => validateToolRequest(tr));
}

/**
 * Builds a tool request plan entry for a single tool type.
 * Validates input and returns a ToolRequest-shaped object without
 * validating through contracts (caller must call validateToolRequest).
 * @param {string} type - Tool type.
 * @param {string} description - Human-readable description.
 * @returns {object}
 */
export function buildToolRequest({ type, description, parameters = {} }) {
  return {
    id: `tool_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
    type,
    description: description || '',
    authorizationRequired: true,
    parameters,
  };
}

/**
 * Determines whether any tool requests require user authorization.
 * @param {object[]} toolRequests - Validated ToolRequest[].
 * @returns {boolean}
 */
export function anyToolRequiresAuthorization(toolRequests = []) {
  return toolRequests.some((tr) => tr.authorizationRequired);
}
