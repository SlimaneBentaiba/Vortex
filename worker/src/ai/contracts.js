// Agent Core v1 (P1.4) — request/result contracts, validation, and error codes.
//
// All contracts are deterministic and provider-independent.
// Model output is treated as untrusted input; every model-generated value is validated.

export const AGENT_ERROR_CODES = Object.freeze({
  INVALID_REQUEST: 'invalid_request',
  INTENT_FAILURE: 'intent_failure',
  CONTEXT_FAILURE: 'context_failure',
  PLANNING_FAILURE: 'planning_failure',
  NO_ELIGIBLE_MODEL: 'no_eligible_model',
  PROVIDER_TIMEOUT: 'provider_timeout',
  PROVIDER_UNAVAILABLE: 'provider_unavailable',
  INVALID_PROVIDER_RESPONSE: 'invalid_provider_response',
  INVALID_MODEL_OUTPUT: 'invalid_model_output',
  TOOL_PLANNING_FAILURE: 'tool_planning_failure',
  INTERNAL_ERROR: 'internal_error',
});

export const AGENT_STATUS = Object.freeze({
  COMPLETED: 'completed',
  CLARIFICATION_NEEDED: 'clarification_needed',
  UNAVAILABLE: 'unavailable',
  ERROR: 'error',
});

export const INTENT_CATEGORIES = Object.freeze([
  'general',
  'question',
  'research',
  'planning',
  'personal_memory',
  'task_management',
  'goal_management',
  'habit_management',
  'scheduling',
  'digital_actions',
  'other',
]);

export const PLAN_STEP_TYPES = Object.freeze([
  'reasoning',
  'information_retrieval',
  'memory_retrieval',
  'tool_request',
  'clarification',
  'response_generation',
]);

export const REQUEST_LIMITS = Object.freeze({
  maxMessageLength: 4000,
  maxConversationIdLength: 100,
  maxMessageIdLength: 100,
  maxAgentIdLength: 40,
  maxCapabilities: 5,
  maxContextMemories: 10,
  maxPlanSteps: 20,
  maxToolRequests: 10,
});

const ID_RE = /^[A-Za-z0-9_.:-]{1,100}$/;
const AGENT_ID_RE = /^[a-z0-9_-]{1,40}$/;
const CAPABILITY_RE = /^(text|vision|streaming|reasoning|tool_calling)$/;

// ---- Validation helpers ----

const invalid = (field, reason) => {
  const e = new Error(`Invalid ${field}: ${reason}`);
  e.code = 'invalid_input';
  e.field = field;
  e.reason = reason;
  return e;
};

export function requireString(value, field, { min = 1, max } = {}) {
  if (typeof value !== 'string') throw invalid(field, 'must_be_string');
  const v = value.trim();
  if (v.length < min) throw invalid(field, 'too_short');
  if (max !== undefined && v.length > max) throw invalid(field, 'too_long');
  return v;
}

export function requireEnum(value, list, field) {
  if (typeof value !== 'string' || !list.includes(value)) throw invalid(field, 'not_allowed');
  return value;
}

export function requireId(value, field) {
  if (typeof value !== 'string' || !ID_RE.test(value)) throw invalid(field, 'bad_id');
  return value;
}

export function requireAgentId(value) {
  if (typeof value !== 'string' || !AGENT_ID_RE.test(value)) throw invalid('agentId', 'bad_agent_id');
  return value;
}

export function requireCapabilities(value) {
  if (!Array.isArray(value) || value.length === 0) throw invalid('capabilities', 'must_be_non_empty_array');
  if (value.length > REQUEST_LIMITS.maxCapabilities) throw invalid('capabilities', 'too_many');
  const seen = new Set();
  for (const cap of value) {
    if (typeof cap !== 'string' || !CAPABILITY_RE.test(cap)) throw invalid('capabilities', 'not_allowed');
    if (seen.has(cap)) throw invalid('capabilities', 'duplicate');
    seen.add(cap);
  }
  return value;
}

export function requireOptionalString(value, field, { max } = {}) {
  if (value === undefined || value === null) return null;
  return requireString(value, field, { min: 1, max });
}

// ---- AgentRequest validation ----

/**
 * Validates and normalizes an AgentRequest.
 * @param {object} input
 * @returns {object} Normalized request
 */
export function validateAgentRequest(input) {
  const o = input === null || typeof input !== 'object' ? {} : input;

  const userId = requireString(o.userId, 'userId', { max: 128 });
  const message = requireString(o.message, 'message', { max: REQUEST_LIMITS.maxMessageLength });
  const conversationId = requireOptionalString(o.conversationId, 'conversationId', { max: REQUEST_LIMITS.maxConversationIdLength });
  const messageId = requireOptionalString(o.messageId, 'messageId', { max: REQUEST_LIMITS.maxMessageIdLength });
  const agentId = o.agentId === undefined || o.agentId === null ? null : requireAgentId(o.agentId);
  const requestId = requireOptionalString(o.requestId, 'requestId', { max: REQUEST_LIMITS.maxConversationIdLength });
  const capabilities = o.capabilities === undefined ? ['text'] : requireCapabilities(o.capabilities);

  const normalized = {
    userId,
    message,
    conversationId,
    messageId,
    agentId,
    requestId: requestId ?? crypto.randomUUID(),
    capabilities,
  };

  if (o.runId !== undefined && o.runId !== null) {
    normalized.runId = requireId(o.runId, 'runId');
  }
  if (o.conversationHistory !== undefined && o.conversationHistory !== null) {
    normalized.conversationHistory = validateConversationHistory(o.conversationHistory);
  }
  if (o.deadlineMs !== undefined && o.deadlineMs !== null) {
    if (typeof o.deadlineMs !== 'number' || !Number.isFinite(o.deadlineMs) || o.deadlineMs < 1000 || o.deadlineMs > EXECUTION_LIMITS.maxDeadlineMs) {
      throw invalid('deadlineMs', `must be a number between 1000 and ${EXECUTION_LIMITS.maxDeadlineMs}`);
    }
    normalized.deadlineMs = Math.floor(o.deadlineMs);
  }

  return normalized;
}

// ---- IntentResult validation ----

export function validateIntentResult(input) {
  const o = input === null || typeof input !== 'object' ? {} : input;

  const category = requireEnum(o.category, INTENT_CATEGORIES, 'category');
  const confidence = o.confidence === undefined || o.confidence === null ? 0 : number01(o.confidence, 'confidence');
  const objective = requireString(o.objective, 'objective', { max: REQUEST_LIMITS.maxMessageLength });
  const mainTask = o.mainTask === undefined || o.mainTask === null ? null : requireString(o.mainTask, 'mainTask', { max: REQUEST_LIMITS.maxMessageLength });
  const entities = requireStringArray(o.entities, 'entities', 50);
  const requiredCapabilities = o.requiredCapabilities === undefined ? [] : requireCapabilities(o.requiredCapabilities);
  const memoryRelevant = typeof o.memoryRelevant === 'boolean' ? o.memoryRelevant : false;
  const toolsMayBeRequired = typeof o.toolsMayBeRequired === 'boolean' ? o.toolsMayBeRequired : false;
  const clarificationNeeded = typeof o.clarificationNeeded === 'boolean' ? o.clarificationNeeded : false;
  const clarificationReason = o.clarificationReason === undefined || o.clarificationReason === null
    ? null : requireString(o.clarificationReason, 'clarificationReason', { max: 500 });

  return {
    category,
    confidence,
    objective,
    mainTask,
    entities,
    requiredCapabilities,
    memoryRelevant,
    toolsMayBeRequired,
    clarificationNeeded,
    clarificationReason,
  };
}

function number01(value, field) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) throw invalid(field, 'out_of_range');
  return value;
}

function requireStringArray(value, field, maxItems) {
  if (!Array.isArray(value)) throw invalid(field, 'must_be_array');
  if (value.length > maxItems) throw invalid(field, 'too_many');
  const out = [];
  for (const v of value) {
    if (typeof v !== 'string') throw invalid(field, 'must_be_string_array');
    const trimmed = v.trim();
    if (trimmed.length === 0) throw invalid(field, 'empty_string');
    if (trimmed.length > 200) throw invalid(field, 'too_long');
    out.push(trimmed);
  }
  return out;
}

// ---- ContextResult validation ----

export function validateContextResult(input) {
  const o = input === null || typeof input !== 'object' ? {} : input;

  const memories = Array.isArray(o.memories) ? o.memories : [];
  const totalRetrieved = typeof o.totalRetrieved === 'number' ? o.totalRetrieved : memories.length;
  const truncated = typeof o.truncated === 'boolean' ? o.truncated : false;
  const restrictedExcluded = typeof o.restrictedExcluded === 'boolean' ? o.restrictedExcluded : false;
  const source = requireEnum(o.source, ['memory_core', 'none'], 'source');

  return {
    memories,
    totalRetrieved,
    truncated,
    restrictedExcluded,
    source,
  };
}

// ---- TaskPlan validation ----

export function validatePlanStep(input) {
  const o = input === null || typeof input !== 'object' ? {} : input;

  const id = requireString(o.id, 'stepId', { max: 100 });
  const description = requireString(o.description, 'description', { max: 500 });
  const type = requireEnum(o.type, PLAN_STEP_TYPES, 'stepType');
  const requiredCapability = o.requiredCapability === undefined || o.requiredCapability === null
    ? null : requireEnum(o.requiredCapability, [...CAPABILITY_NAMES], 'requiredCapability');

  const rawDependsOn = Array.isArray(o.dependsOn) ? o.dependsOn : [];
  const dependsOn = [];
  const seenDeps = new Set();
  for (const dep of rawDependsOn) {
    const depStr = requireString(dep, 'dependsOn entry', { max: 100 });
    if (depStr === id) throw invalid('dependsOn', 'self_dependency');
    if (seenDeps.has(depStr)) throw invalid('dependsOn', 'duplicate_dependency');
    seenDeps.add(depStr);
    dependsOn.push(depStr);
  }

  const status = requireEnum(o.status, ['pending', 'completed', 'failed', 'skipped'], 'stepStatus');
  const externalExecutionRequired = typeof o.externalExecutionRequired === 'boolean' ? o.externalExecutionRequired : false;

  return {
    id,
    description,
    type,
    requiredCapability,
    dependsOn,
    status,
    externalExecutionRequired,
  };
}

export function validateTaskPlan(input) {
  const o = input === null || typeof input !== 'object' ? {} : input;

  const id = requireString(o.id, 'planId', { max: 100 });
  const steps = Array.isArray(o.steps) ? o.steps.map((s) => validatePlanStep(s)) : [];
  if (steps.length > REQUEST_LIMITS.maxPlanSteps) throw invalid('steps', 'too_many');

  // Validate dependency graph: all references exist, no cycles.
  const stepIds = new Set(steps.map((s) => s.id));
  for (const step of steps) {
    for (const dep of step.dependsOn) {
      if (!stepIds.has(dep)) throw invalid('dependsOn', 'missing_dependency');
    }
  }

  // Multi-step cycle detection via DFS.
  const WHITE = 0, GRAY = 1, BLACK = 2;
  const color = new Map();
  for (const step of steps) color.set(step.id, WHITE);

  const dfs = (nodeId) => {
    color.set(nodeId, GRAY);
    const step = steps.find((s) => s.id === nodeId);
    if (step) {
      for (const dep of step.dependsOn) {
        const depColor = color.get(dep);
        if (depColor === GRAY) throw invalid('dependsOn', 'circular_dependency');
        if (depColor === WHITE) dfs(dep);
      }
    }
    color.set(nodeId, BLACK);
  };

  for (const step of steps) {
    if (color.get(step.id) === WHITE) dfs(step.id);
  }

  const status = requireEnum(o.status, ['pending', 'completed', 'failed', 'clarification_needed'], 'planStatus');

  return { id, steps, status };
}

// ---- ToolRequest validation ----

export function validateToolRequest(input) {
  const o = input === null || typeof input !== 'object' ? {} : input;

  const id = requireString(o.id, 'toolId', { max: 100 });
  const type = requireString(o.type, 'toolType', { max: 100 });
  if (!TOOL_TYPE_RE.test(type)) throw invalid('toolType', 'not_allowed');
  const description = requireString(o.description, 'description', { max: 500 });

  // Every external action request must require authorization. Model-generated
  // data must never be able to disable authorization.
  const authorizationRequired = true;

  // Validate parameters as bounded, plain structured data.
  if (o.parameters !== null && o.parameters !== undefined && typeof o.parameters !== 'object') {
    throw invalid('parameters', 'must_be_object');
  }
  const rawParameters = typeof o.parameters === 'object' && o.parameters !== null ? o.parameters : {};
  const parameters = validateParameters(rawParameters);

  return { id, type, description, authorizationRequired, parameters };
}

/**
 * Validates parameters as bounded, plain structured data.
 * Rejects oversized or malformed parameter structures.
 * Does not allow executable code, arbitrary commands, or arbitrary URLs
 * to be treated as executable instructions.
 * @param {object} params
 * @returns {object}
 */
function validateParameters(params) {
  if (params === null || typeof params !== 'object' || Array.isArray(params)) {
    throw invalid('parameters', 'must_be_object');
  }

  const out = {};
  let keyCount = 0;

  for (const [key, value] of Object.entries(params)) {
    if (keyCount >= MAX_PARAMETER_KEYS) throw invalid('parameters', 'too_many_keys');
    if (typeof key !== 'string' || key.length === 0 || key.length > 100) {
      throw invalid('parameters', 'bad_key');
    }
    out[key] = sanitizeParameterValue(value, 0);
    keyCount += 1;
  }

  return out;
}

/**
 * Recursively sanitizes a parameter value, bounding size and depth.
 * @param {any} value
 * @param {number} depth
 * @returns {any}
 */
function sanitizeParameterValue(value, depth) {
  if (depth > MAX_PARAMETER_DEPTH) throw invalid('parameters', 'too_deep');

  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    if (value.length > MAX_PARAMETER_STRING_LENGTH) throw invalid('parameters', 'string_too_long');
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw invalid('parameters', 'bad_number');
    return value;
  }
  if (typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    if (value.length > MAX_PARAMETER_KEYS) throw invalid('parameters', 'array_too_long');
    return value.map((v) => sanitizeParameterValue(v, depth + 1));
  }
  if (typeof value === 'object') {
    return validateParameters(value);
  }
  // Reject functions, symbols, bigints, and other executable types.
  throw invalid('parameters', 'unsupported_type');
}

// ---- ModelResult validation ----

export function validateModelResult(input) {
  const o = input === null || typeof input !== 'object' ? {} : input;

  const provider = requireString(o.provider, 'provider', { max: 100 });
  const model = requireString(o.model, 'model', { max: 200 });
  const actualModel = o.actualModel === undefined || o.actualModel === null ? null : requireString(o.actualModel, 'actualModel', { max: 200 });
  const content = typeof o.content === 'string' ? o.content : null;
  const usage = o.usage === undefined || o.usage === null ? null : {
    promptTokens: typeof o.usage.promptTokens === 'number' ? o.usage.promptTokens : null,
    completionTokens: typeof o.usage.completionTokens === 'number' ? o.usage.completionTokens : null,
    totalTokens: typeof o.usage.totalTokens === 'number' ? o.usage.totalTokens : null,
  };
  const durationMs = typeof o.durationMs === 'number' ? o.durationMs : 0;
  const finishReason = o.finishReason === undefined || o.finishReason === null ? null : requireString(o.finishReason, 'finishReason', { max: 50 });
  const error = o.error === undefined || o.error === null ? null : validateAgentError(o.error);

  return { provider, model, actualModel, content, usage, durationMs, finishReason, error };
}

// ---- AgentError validation ----

export function validateAgentError(input) {
  const o = input === null || typeof input !== 'object' ? {} : input;

  const code = requireEnum(o.code, Object.values(AGENT_ERROR_CODES), 'errorCode');
  const message = requireString(o.message, 'message', { max: 500 });
  const source = requireEnum(o.source, ['intent', 'context', 'planning', 'model', 'tool', 'synthesis', 'internal'], 'errorSource');
  const retryable = typeof o.retryable === 'boolean' ? o.retryable : false;

  return { code, message, source, retryable };
}

// ---- AgentResult validation ----

export function validateAgentResult(input) {
  const o = input === null || typeof input !== 'object' ? {} : input;

  const ok = typeof o.ok === 'boolean' ? o.ok : false;
  const requestId = requireString(o.requestId, 'requestId', { max: 100 });
  const status = requireEnum(o.status, Object.values(AGENT_STATUS), 'status');
  const intent = o.intent === undefined || o.intent === null ? null : validateIntentResult(o.intent);
  const context = o.context === undefined || o.context === null ? null : validateContextResult(o.context);
  const plan = o.plan === undefined || o.plan === null ? null : validateTaskPlan(o.plan);
  const modelResult = o.modelResult === undefined || o.modelResult === null ? null : validateModelResult(o.modelResult);
  const toolRequests = Array.isArray(o.toolRequests) ? o.toolRequests.map((t) => validateToolRequest(t)) : [];
  const response = typeof o.response === 'string' ? o.response : null;
  const errors = Array.isArray(o.errors) ? o.errors.map((e) => validateAgentError(e)) : [];

  if (toolRequests.length > REQUEST_LIMITS.maxToolRequests) throw invalid('toolRequests', 'too_many');

  return { ok, requestId, status, intent, context, plan, modelResult, toolRequests, response, errors };
}

// ---- Safe error factory ----

/**
 * Creates a safe AgentError that never leaks secrets or internal details.
 */
export function createAgentError({ code, message, source, retryable = false }) {
  return {
    code,
    message: typeof message === 'string' && message.length > 0 ? message : 'Operation failed.',
    source,
    retryable,
  };
}

// ---- Capability names from registry ----

export const CAPABILITY_NAMES = Object.freeze(['text', 'vision', 'streaming', 'reasoning', 'tool_calling']);

export const TOOL_TYPES = Object.freeze([
  'web_search',
  'calendar_lookup',
  'task_create',
  'task_update',
  'task_complete',
  'task_delete',
  'event_create',
  'event_update',
  'event_delete',
  'goal_delete',
  'goal_breakdown_apply',
  'publish',
  'share',
  'message',
  'reschedule_apply',
  'memory_write',
]);

const TOOL_TYPE_RE = /^(web_search|calendar_lookup|task_create|task_update|task_complete|task_delete|event_create|event_update|event_delete|goal_delete|goal_breakdown_apply|publish|share|message|reschedule_apply|memory_write)$/;

// Parameter size limits to prevent oversized/malformed parameter structures.
const MAX_PARAMETER_KEYS = 20;
const MAX_PARAMETER_STRING_LENGTH = 500;
const MAX_PARAMETER_DEPTH = 3;


// ---- P1.7.0 Agent Runtime Contracts & State Machine ----

export const TASK_RUN_STATUS = Object.freeze({
  PENDING: 'pending',
  RUNNING: 'running',
  WAITING_APPROVAL: 'waiting_approval',
  COMPLETED: 'completed',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
});

export const TASK_STEP_STATUS = Object.freeze({
  PENDING: 'pending',
  RUNNING: 'running',
  WAITING_APPROVAL: 'waiting_approval',
  COMPLETED: 'completed',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
});

export const APPROVAL_STATUS = Object.freeze({
  PENDING: 'pending',
  APPROVED: 'approved',
  DENIED: 'denied',
  EXPIRED: 'expired',
  CANCELLED: 'cancelled',
});

export const TOOL_RISK_LEVELS = Object.freeze({
  SAFE_READ: 'safe_read',
  INTERNAL_WRITE: 'internal_write',
  SENSITIVE_EXTERNAL: 'sensitive_external',
});

export const EXECUTION_LIMITS = Object.freeze({
  maxStepsPerRun: 20,
  maxStepsPerTurn: 5,
  maxAttemptsPerStep: 3,
  defaultDeadlineMs: 25_000,
  maxDeadlineMs: 60_000,
  maxSummaryLength: 500,
  maxObjectiveLength: 500,
  maxTitleLength: 200,
  maxHistoryMessages: 20,
  maxIdempotencyKeyLength: 128,
});

const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

export const TASK_STATE_TRANSITIONS = Object.freeze({
  [TASK_RUN_STATUS.PENDING]: Object.freeze([
    TASK_RUN_STATUS.RUNNING,
    TASK_RUN_STATUS.WAITING_APPROVAL,
    TASK_RUN_STATUS.CANCELLED,
    TASK_RUN_STATUS.FAILED,
  ]),
  [TASK_RUN_STATUS.RUNNING]: Object.freeze([
    TASK_RUN_STATUS.WAITING_APPROVAL,
    TASK_RUN_STATUS.COMPLETED,
    TASK_RUN_STATUS.FAILED,
    TASK_RUN_STATUS.CANCELLED,
  ]),
  [TASK_RUN_STATUS.WAITING_APPROVAL]: Object.freeze([
    TASK_RUN_STATUS.RUNNING,
    TASK_RUN_STATUS.CANCELLED,
    TASK_RUN_STATUS.FAILED,
  ]),
  [TASK_RUN_STATUS.COMPLETED]: Object.freeze([]),
  [TASK_RUN_STATUS.FAILED]: Object.freeze([]),
  [TASK_RUN_STATUS.CANCELLED]: Object.freeze([]),
});

export function canTransitionTaskStatus(fromStatus, toStatus) {
  const allowed = TASK_STATE_TRANSITIONS[fromStatus];
  if (!allowed) return false;
  return allowed.includes(toStatus);
}

export function assertTaskStatusTransition(fromStatus, toStatus, entity = 'task') {
  if (!canTransitionTaskStatus(fromStatus, toStatus)) {
    throw invalid('status', `invalid ${entity} transition: ${String(fromStatus)} -> ${String(toStatus)}`);
  }
}

export function validateIdempotencyKey(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !IDEMPOTENCY_KEY_RE.test(value)) {
    throw invalid('idempotencyKey', 'invalid_format');
  }
  return value;
}

export function validateConversationHistory(input) {
  if (!Array.isArray(input)) throw invalid('conversationHistory', 'must_be_array');
  if (input.length > EXECUTION_LIMITS.maxHistoryMessages) {
    throw invalid('conversationHistory', `too_many (max ${EXECUTION_LIMITS.maxHistoryMessages})`);
  }
  return input.map((msg, idx) => {
    if (!msg || typeof msg !== 'object') throw invalid(`conversationHistory[${idx}]`, 'must_be_object');
    const role = requireEnum(msg.role, ['user', 'assistant', 'system'], `conversationHistory[${idx}].role`);
    const content = requireString(msg.content, `conversationHistory[${idx}].content`, { max: REQUEST_LIMITS.maxMessageLength });
    return { role, content };
  });
}

function validateParametersObject(value, field = 'parameters') {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw invalid(field, 'must_be_object');
  if (Object.keys(value).length > MAX_PARAMETER_KEYS) throw invalid(field, 'too_many_keys');
  return value;
}

export function validateTaskRun(input) {
  const o = input === null || typeof input !== 'object' ? {} : input;
  const id = requireId(o.id, 'id');
  const userId = requireString(o.userId, 'userId', { max: 128 });
  const conversationId = o.conversationId === undefined || o.conversationId === null ? null : requireId(o.conversationId, 'conversationId');
  const requestId = o.requestId === undefined || o.requestId === null ? null : requireId(o.requestId, 'requestId');
  const objective = requireString(o.objective, 'objective', { max: EXECUTION_LIMITS.maxObjectiveLength });
  const status = requireEnum(o.status ?? TASK_RUN_STATUS.PENDING, Object.values(TASK_RUN_STATUS), 'status');
  const idempotencyKey = validateIdempotencyKey(o.idempotencyKey);
  const maxSteps = o.maxSteps ?? EXECUTION_LIMITS.maxStepsPerRun;
  if (typeof maxSteps !== 'number' || !Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > EXECUTION_LIMITS.maxStepsPerRun) {
    throw invalid('maxSteps', `must be integer 1..${EXECUTION_LIMITS.maxStepsPerRun}`);
  }
  const stepCount = o.stepCount ?? 0;
  if (typeof stepCount !== 'number' || !Number.isInteger(stepCount) || stepCount < 0) {
    throw invalid('stepCount', 'must_be_non_negative_integer');
  }
  const deadlineMs = o.deadlineMs === undefined || o.deadlineMs === null ? null : o.deadlineMs;
  if (deadlineMs !== null && (typeof deadlineMs !== 'number' || !Number.isFinite(deadlineMs) || deadlineMs < 1000 || deadlineMs > EXECUTION_LIMITS.maxDeadlineMs)) {
    throw invalid('deadlineMs', `must be number 1000..${EXECUTION_LIMITS.maxDeadlineMs}`);
  }
  const error = o.error === undefined || o.error === null ? null : validateAgentError(o.error);
  const createdAt = requireString(o.createdAt, 'createdAt', { max: 64 });
  const updatedAt = requireString(o.updatedAt ?? createdAt, 'updatedAt', { max: 64 });
  const startedAt = requireOptionalString(o.startedAt, 'startedAt', { max: 64 });
  const completedAt = requireOptionalString(o.completedAt, 'completedAt', { max: 64 });

  return {
    id, userId, conversationId, requestId, objective, status, idempotencyKey,
    maxSteps, stepCount, deadlineMs, error, createdAt, updatedAt, startedAt, completedAt,
  };
}

export function validateTaskStep(input) {
  const o = input === null || typeof input !== 'object' ? {} : input;
  const id = requireId(o.id, 'id');
  const userId = requireString(o.userId, 'userId', { max: 128 });
  const runId = requireId(o.runId, 'runId');
  const stepOrder = o.stepOrder ?? 0;
  if (typeof stepOrder !== 'number' || !Number.isInteger(stepOrder) || stepOrder < 0) {
    throw invalid('stepOrder', 'must_be_non_negative_integer');
  }
  const description = requireString(o.description, 'description', { max: 500 });
  const type = requireEnum(o.type, PLAN_STEP_TYPES, 'type');
  const status = requireEnum(o.status ?? TASK_STEP_STATUS.PENDING, Object.values(TASK_STEP_STATUS), 'status');
  const riskLevel = requireEnum(o.riskLevel ?? TOOL_RISK_LEVELS.SAFE_READ, Object.values(TOOL_RISK_LEVELS), 'riskLevel');
  const toolType = o.toolType === undefined || o.toolType === null ? null : requireEnum(o.toolType, TOOL_TYPES, 'toolType');
  const parameters = validateParametersObject(o.parameters, 'parameters');
  const result = o.result === undefined ? null : o.result;
  const error = o.error === undefined || o.error === null ? null : validateAgentError(o.error);
  const dependsOn = Array.isArray(o.dependsOn) ? o.dependsOn.map((d) => requireId(d, 'dependsOn')) : [];
  const attemptCount = o.attemptCount ?? 0;
  if (typeof attemptCount !== 'number' || !Number.isInteger(attemptCount) || attemptCount < 0) {
    throw invalid('attemptCount', 'must_be_non_negative_integer');
  }
  const maxAttempts = o.maxAttempts ?? EXECUTION_LIMITS.maxAttemptsPerStep;
  if (typeof maxAttempts !== 'number' || !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > EXECUTION_LIMITS.maxAttemptsPerStep) {
    throw invalid('maxAttempts', `must be integer 1..${EXECUTION_LIMITS.maxAttemptsPerStep}`);
  }
  const idempotencyKey = validateIdempotencyKey(o.idempotencyKey);
  const createdAt = requireString(o.createdAt, 'createdAt', { max: 64 });
  const updatedAt = requireString(o.updatedAt ?? createdAt, 'updatedAt', { max: 64 });
  const startedAt = requireOptionalString(o.startedAt, 'startedAt', { max: 64 });
  const completedAt = requireOptionalString(o.completedAt, 'completedAt', { max: 64 });

  return {
    id, userId, runId, stepOrder, description, type, status, riskLevel, toolType,
    parameters, result, error, dependsOn, attemptCount, maxAttempts, idempotencyKey,
    createdAt, updatedAt, startedAt, completedAt,
  };
}

export function validateApprovalRecord(input) {
  const o = input === null || typeof input !== 'object' ? {} : input;
  const id = requireId(o.id, 'id');
  const userId = requireString(o.userId, 'userId', { max: 128 });
  const runId = requireId(o.runId, 'runId');
  const stepId = requireId(o.stepId, 'stepId');
  const actionType = requireString(o.actionType, 'actionType', { max: 100 });
  const riskLevel = requireEnum(o.riskLevel, Object.values(TOOL_RISK_LEVELS), 'riskLevel');
  const summary = requireString(o.summary, 'summary', { max: EXECUTION_LIMITS.maxSummaryLength });
  const parameters = validateParametersObject(o.parameters, 'parameters');
  const status = requireEnum(o.status ?? APPROVAL_STATUS.PENDING, Object.values(APPROVAL_STATUS), 'status');
  const requestedAt = requireString(o.requestedAt, 'requestedAt', { max: 64 });
  const expiresAt = requireOptionalString(o.expiresAt, 'expiresAt', { max: 64 });
  const decidedAt = requireOptionalString(o.decidedAt, 'decidedAt', { max: 64 });
  const decidedBy = requireOptionalString(o.decidedBy, 'decidedBy', { max: 128 });

  return {
    id, userId, runId, stepId, actionType, riskLevel, summary, parameters,
    status, requestedAt, expiresAt, decidedAt, decidedBy,
  };
}
