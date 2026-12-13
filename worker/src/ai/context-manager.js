// Context Manager — P1.4 Agent Core.
//
// Assembles relevant context from the Memory Core for Agent Core use.
// Respects Memory Core authorization, visibility policies, user ownership,
// and isolation. Agent-only access: user actors are rejected.
// Never retrieves restricted memories for agents.
// Never stores API keys, passwords, tokens, or secrets.

import {
  validateContextResult,
  createAgentError,
  AGENT_ERROR_CODES,
  REQUEST_LIMITS,
} from './contracts.js';

const CONTEXT_QUERY_LIMIT = REQUEST_LIMITS.maxContextMemories;

/**
 * Retrieves relevant memories from the Memory Core for Agent Core context.
 *
 * Requires a trusted Memory Core actor with kind: 'agent'. User actors are
 * rejected because Memory Core user views can contain information that must
 * not enter AI context.
 *
 * @param {object} params
 * @param {object} params.memoryService - Memory Core service instance (createMemoryService).
 * @param {object} params.actor - Normalized Memory Core actor (must be kind: 'agent').
 * @param {string} params.query - Search query from user message.
 * @param {string} params.nowIso - Current ISO timestamp for visibility.
 * @returns {object} Validated ContextResult.
 */
export async function retrieveContext({ memoryService, actor, query, nowIso } = {}) {
  if (!memoryService || typeof memoryService.list !== 'function') {
    throw createAgentError({
      code: AGENT_ERROR_CODES.CONTEXT_FAILURE,
      message: 'Memory service is not available.',
      source: 'context',
      retryable: false,
    });
  }

  if (!actor || typeof actor !== 'object') {
    throw createAgentError({
      code: AGENT_ERROR_CODES.CONTEXT_FAILURE,
      message: 'Actor is required for context retrieval.',
      source: 'context',
      retryable: false,
    });
  }

  // Agent-only: reject user actors for AI context retrieval.
  if (actor.kind !== 'agent') {
    throw createAgentError({
      code: AGENT_ERROR_CODES.CONTEXT_FAILURE,
      message: 'Agent Core context retrieval requires a trusted agent actor.',
      source: 'context',
      retryable: false,
    });
  }

  if (!actor.userId || typeof actor.userId !== 'string') {
    throw createAgentError({
      code: AGENT_ERROR_CODES.CONTEXT_FAILURE,
      message: 'Agent actor must have a userId.',
      source: 'context',
      retryable: false,
    });
  }

  try {
    // Build a targeted list query using only filter keys accepted by
    // Memory Core's validateListFilter: status, q, limit.
    const filter = {
      status: 'active',
      limit: CONTEXT_QUERY_LIMIT,
      includeExpired: false,
    };

    if (query && typeof query === 'string' && query.trim().length > 0) {
      filter.q = query.trim();
    }

    const result = await memoryService.list(actor, filter);

    // Defense-in-depth: apply visibility filtering even if a mocked or faulty
    // Memory Service returns records that should have been excluded.
    const iso = nowIso || new Date().toISOString();
    const allowSensitive = typeof actor.allowSensitive === 'boolean' ? actor.allowSensitive : false;

    const filteredItems = (result.items || []).filter((rec) => {
      if (rec.sensitivity === 'restricted') return false;
      if (rec.sensitivity === 'sensitive') {
        return allowSensitive && rec.verification === 'confirmed';
      }
      return rec.status === 'active' || rec.status === 'pending_confirmation';
    });

    // Map to agent-safe views using agentView-equivalent fields only.
    // Never expose owner-only fields or user-view records to the model.
    const memories = filteredItems.map((rec) => ({
      id: rec.id,
      type: rec.type,
      key: rec.key,
      title: rec.title,
      content: rec.content,
      tags: rec.tags || [],
      sensitivity: rec.sensitivity,
      source: rec.source,
      confidence: rec.confidence,
      trust: rec.trust ?? rec.verification ?? null,
      updatedAt: rec.updatedAt,
      version: rec.version,
    }));

    const restrictedExcluded = (result.items || []).some((r) => r.sensitivity === 'restricted');

    return validateContextResult({
      memories,
      totalRetrieved: memories.length,
      truncated: memories.length >= CONTEXT_QUERY_LIMIT,
      restrictedExcluded,
      source: 'memory_core',
    });
  } catch (error) {
    if (error && error.code === AGENT_ERROR_CODES.CONTEXT_FAILURE) throw error;

    const isMemoryError = error && error.name === 'MemoryError';
    throw createAgentError({
      code: AGENT_ERROR_CODES.CONTEXT_FAILURE,
      message: isMemoryError ? error.message : 'Context retrieval failed.',
      source: 'context',
      retryable: !(isMemoryError && error.code !== 'unavailable'),
    });
  }
}

/**
 * Builds an empty context result when no memory service is available or
 * no relevant memories exist.
 */
export function emptyContext() {
  return validateContextResult({
    memories: [],
    totalRetrieved: 0,
    truncated: false,
    restrictedExcluded: false,
    source: 'none',
  });
}

/**
 * Determines whether a memory should be included in model context based on
 * sensitivity and actor type. Restricted memories are never included for agents.
 * @param {object} memory - Memory record view.
 * @param {string} actorKind - 'user' or 'agent'.
 * @param {boolean} allowSensitive - Whether agent has sensitive access.
 * @returns {boolean}
 */
export function isMemoryVisibleInContext(memory, actorKind, allowSensitive = false) {
  if (memory.sensitivity === 'restricted') return false;
  if (actorKind === 'agent' && memory.sensitivity === 'sensitive') {
    return allowSensitive && memory.trust === 'confirmed';
  }
  return memory.status === 'active' || memory.status === 'pending_confirmation';
}
