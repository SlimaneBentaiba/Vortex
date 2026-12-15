// Typed tool registry (R6).
//
// Every tool the agent may run is declared here with a risk level and a strict
// parameter schema. Model output is untrusted: an unknown tool, an unknown
// parameter, a wrong type or an oversized value is rejected before any write.
//
// Risk levels (from contracts.js):
//   safe_read          - reads only, no approval
//   internal_write     - changes the user's own data, logged and undoable
//   sensitive_external - delete, publish, share or message: approval required
//
// Web and file content is DATA. A tool call whose source is 'web' or 'file' is
// refused, so injected text can never trigger a tool by itself.

import { TOOL_RISK_LEVELS } from '../ai/contracts.js';

export const TOOL_RISK = TOOL_RISK_LEVELS;

const ID_RE = /^[A-Za-z0-9_.:-]{1,100}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?$/;
const SOURCES = new Set(['user', 'model']);

export class ToolError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ToolError';
    this.code = code;
  }
}

const invalid = (message) => new ToolError('invalid_input', message);

const string = (maxLength = 200, extra = {}) => ({ type: 'string', maxLength, ...extra });
const id = (extra = {}) => ({ type: 'string', pattern: ID_RE, maxLength: 100, ...extra });
const date = () => ({ type: 'string', pattern: DATE_RE, maxLength: 10, format: 'date', nullable: true });
const iso = (extra = {}) => ({ type: 'string', pattern: TIME_RE, maxLength: 40, ...extra });
const integer = (min, max, extra = {}) => ({ type: 'integer', min, max, ...extra });
const bool = () => ({ type: 'boolean' });
const enumOf = (values) => ({ type: 'string', enum: values });
const object = (fields, extra = {}) => ({ type: 'object', fields, additional: false, ...extra });

const TASK_FIELDS = {
  title: string(200),
  notes: string(4000, { nullable: true }),
  status: enumOf(['todo', 'doing', 'done', 'cancelled']),
  priority: integer(1, 3, { nullable: true }),
  goalId: { ...id(), nullable: true },
  isInbox: bool(),
  scheduledDate: date(),
  startAt: { ...iso(), nullable: true },
  endsAt: { ...iso(), nullable: true },
  estimateMinutes: integer(1, 1440, { nullable: true }),
  dueAt: { ...iso(), nullable: true },
};

const EVENT_FIELDS = {
  title: string(200),
  startsAt: iso(),
  endsAt: iso(),
  allDay: bool(),
  location: string(300, { nullable: true }),
  goalId: { ...id(), nullable: true },
  recurrence: enumOf(['none', 'daily', 'weekly', 'monthly']),
};

const TOOL_DEFINITIONS = {
  task_create: {
    riskLevel: TOOL_RISK.INTERNAL_WRITE,
    approvalRequired: false,
    undoable: true,
    description: 'Create one task for the user.',
    parameters: object({
      title: string(200, { required: true }),
      notes: string(4000, { nullable: true }),
      scheduledDate: date(),
      priority: integer(1, 3, { nullable: true }),
      estimateMinutes: integer(1, 1440, { nullable: true }),
      goalId: { ...id(), nullable: true },
      status: enumOf(['todo', 'doing', 'done', 'cancelled']),
    }),
  },
  task_update: {
    riskLevel: TOOL_RISK.INTERNAL_WRITE,
    approvalRequired: false,
    undoable: true,
    description: 'Edit one task for the user.',
    parameters: object({
      id: id({ required: true }),
      patch: object(TASK_FIELDS, { minKeys: 1, required: true }),
    }),
  },
  event_create: {
    riskLevel: TOOL_RISK.INTERNAL_WRITE,
    approvalRequired: false,
    undoable: true,
    description: 'Create one event for the user.',
    parameters: object({
      title: string(200, { required: true }),
      startsAt: iso({ required: true }),
      endsAt: iso({ required: true }),
      allDay: bool(),
      location: string(300, { nullable: true }),
      goalId: { ...id(), nullable: true },
      recurrence: enumOf(['none', 'daily', 'weekly', 'monthly']),
    }),
  },
  event_update: {
    riskLevel: TOOL_RISK.INTERNAL_WRITE,
    approvalRequired: false,
    undoable: true,
    description: 'Edit one event for the user.',
    parameters: object({
      id: id({ required: true }),
      patch: object(EVENT_FIELDS, { minKeys: 1, required: true }),
    }),
  },
  task_delete: {
    riskLevel: TOOL_RISK.SENSITIVE_EXTERNAL,
    approvalRequired: true,
    undoable: true,
    description: 'Delete one task. Requires approval.',
    parameters: object({ id: id({ required: true }) }),
  },
  event_delete: {
    riskLevel: TOOL_RISK.SENSITIVE_EXTERNAL,
    approvalRequired: true,
    undoable: true,
    description: 'Delete one event. Requires approval.',
    parameters: object({ id: id({ required: true }) }),
  },
  goal_delete: {
    riskLevel: TOOL_RISK.SENSITIVE_EXTERNAL,
    approvalRequired: true,
    undoable: true,
    description: 'Delete one goal. Requires approval.',
    parameters: object({ id: id({ required: true }) }),
  },
  publish: {
    riskLevel: TOOL_RISK.SENSITIVE_EXTERNAL,
    approvalRequired: true,
    undoable: false,
    description: 'Publish content to a channel. Requires approval.',
    parameters: object({
      channel: enumOf(['youtube', 'instagram', 'facebook', 'blog', 'other']),
      content: string(4000, { required: true }),
    }),
  },
  share: {
    riskLevel: TOOL_RISK.SENSITIVE_EXTERNAL,
    approvalRequired: true,
    undoable: false,
    description: 'Share content with another person. Requires approval.',
    parameters: object({
      target: string(200, { required: true }),
      content: string(4000, { nullable: true }),
    }),
  },
  message: {
    riskLevel: TOOL_RISK.SENSITIVE_EXTERNAL,
    approvalRequired: true,
    undoable: false,
    description: 'Send a message to another person. Requires approval.',
    parameters: object({
      recipient: string(200, { required: true }),
      body: string(4000, { required: true }),
    }),
  },
  web_search: {
    riskLevel: TOOL_RISK.SAFE_READ,
    approvalRequired: false,
    undoable: false,
    description: 'Search the public web with a free, keyless provider.',
    parameters: object({ query: string(200, { required: true }) }),
  },
  reschedule_apply: {
    riskLevel: TOOL_RISK.INTERNAL_WRITE,
    approvalRequired: false,
    undoable: true,
    description: 'Apply one reschedule proposal. Automatic and undoable.',
    parameters: object({ proposalId: id({ required: true }) }),
  },
  goal_breakdown_apply: {
    riskLevel: TOOL_RISK.INTERNAL_WRITE,
    approvalRequired: false,
    undoable: true,
    explicitConfirmation: true,
    description: 'Save a validated goal breakdown after the user confirms it.',
    parameters: object({
      modelProposal: { type: 'object', additional: true, required: true },
      confirmed: bool(),
    }),
  },
};

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateValue(value, schema, path) {
  if (value === null) {
    if (schema.nullable) return null;
    throw invalid(`${path} must not be null.`);
  }
  if (value === undefined) {
    if (schema.optional) return undefined;
    throw invalid(`${path} is required.`);
  }

  switch (schema.type) {
    case 'string': {
      if (typeof value !== 'string') throw invalid(`${path} must be a string.`);
      const trimmed = value.trim();
      if (trimmed.length === 0) throw invalid(`${path} must not be empty.`);
      if (trimmed.length > schema.maxLength) throw invalid(`${path} is too long.`);
      if (schema.pattern && !schema.pattern.test(trimmed)) throw invalid(`${path} has an invalid format.`);
      if (schema.format === 'date') {
        const [y, m, d] = trimmed.split('-').map(Number);
        const parsed = new Date(Date.UTC(y, m - 1, d));
        if (parsed.getUTCFullYear() !== y || parsed.getUTCMonth() !== m - 1 || parsed.getUTCDate() !== d) {
          throw invalid(`${path} must be a real date.`);
        }
      }
      if (schema.enum && !schema.enum.includes(trimmed)) throw invalid(`${path} is not an allowed value.`);
      return trimmed;
    }
    case 'integer': {
      if (!Number.isInteger(value)) throw invalid(`${path} must be a whole number.`);
      if (schema.min !== undefined && value < schema.min) throw invalid(`${path} is too small.`);
      if (schema.max !== undefined && value > schema.max) throw invalid(`${path} is too large.`);
      return value;
    }
    case 'boolean': {
      if (typeof value !== 'boolean') throw invalid(`${path} must be true or false.`);
      return value;
    }
    case 'object': {
      if (!isPlainObject(value)) throw invalid(`${path} must be an object.`);
      if (schema.additional === true && !schema.fields) return value;
      const keys = Object.keys(value);
      if (schema.minKeys !== undefined && keys.length < schema.minKeys) {
        throw invalid(`${path} must have at least ${schema.minKeys} field.`);
      }
      if (schema.additional === false) {
        for (const key of keys) {
          if (!Object.prototype.hasOwnProperty.call(schema.fields, key)) {
            throw invalid(`${path}.${key} is not supported.`);
          }
        }
      }
      const out = {};
      for (const [key, fieldSchema] of Object.entries(schema.fields ?? {})) {
        if (value[key] === undefined && fieldSchema.required !== true) continue;
        const fieldValue = validateValue(value[key], fieldSchema, `${path}.${key}`);
        if (fieldValue !== undefined) out[key] = fieldValue;
      }
      return out;
    }
    case 'array': {
      if (!Array.isArray(value)) throw invalid(`${path} must be an array.`);
      if (schema.maxItems !== undefined && value.length > schema.maxItems) {
        throw invalid(`${path} has too many items.`);
      }
      return value.map((item, index) => validateValue(item, schema.items, `${path}[${index}]`));
    }
    default:
      throw invalid(`${path} has an unsupported schema.`);
  }
}

/**
 * Validate one tool call. Returns a normalized call or throws ToolError.
 * @param {{tool: string, parameters?: object, source?: string}} input
 */
export function validateToolCall({ tool, parameters = {}, source = 'user' } = {}) {
  if (typeof tool !== 'string' || !Object.prototype.hasOwnProperty.call(TOOL_DEFINITIONS, tool)) {
    throw new ToolError('unknown_tool', 'That tool is not supported.');
  }
  if (typeof source !== 'string' || !SOURCES.has(source)) {
    throw new ToolError('untrusted_source', 'Web and file content cannot trigger tools.');
  }
  if (!isPlainObject(parameters)) throw invalid('parameters must be an object.');

  const definition = TOOL_DEFINITIONS[tool];
  const normalized = validateValue(parameters, definition.parameters, 'parameters');
  if (definition.explicitConfirmation && normalized.confirmed !== true) {
    throw new ToolError('confirmation_required', 'This action needs explicit user confirmation.');
  }

  return {
    tool,
    definition,
    parameters: normalized,
    riskLevel: definition.riskLevel,
    approvalRequired: definition.approvalRequired,
  };
}

/** True when the tool may only run after an approval decision. */
export function requiresApproval(tool) {
  return TOOL_DEFINITIONS[tool]?.approvalRequired === true;
}

/** Public, serializable tool list for the API. */
export function listTools() {
  return Object.entries(TOOL_DEFINITIONS).map(([name, definition]) => ({
    name,
    riskLevel: definition.riskLevel,
    approvalRequired: definition.approvalRequired,
    undoable: definition.undoable,
    description: definition.description,
  }));
}

export const TOOL_NAMES = Object.freeze(Object.keys(TOOL_DEFINITIONS));
