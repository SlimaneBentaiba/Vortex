// Task Planner — P1.4 Agent Core.
//
// Transforms user intent into an ordered, structured task plan.
// Planning and execution remain separate: this module never executes
// external actions. It only produces a plan.

import {
  validateTaskPlan,
  PLAN_STEP_TYPES,
  CAPABILITY_NAMES,
  REQUEST_LIMITS,
  createAgentError,
  AGENT_ERROR_CODES,
} from './contracts.js';

const STEP_TYPE_BY_INTENT = {
  general: 'reasoning',
  question: 'reasoning',
  research: 'information_retrieval',
  planning: 'reasoning',
  personal_memory: 'memory_retrieval',
  task_management: 'reasoning',
  goal_management: 'reasoning',
  habit_management: 'reasoning',
  scheduling: 'reasoning',
  digital_actions: 'tool_request',
  other: 'reasoning',
};

function nextId() {
  return `step_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

/**
 * Builds a structured task plan from an intent result and context.
 *
 * @param {object} params
 * @param {object} params.intent - Validated IntentResult.
 * @param {object} params.context - Validated ContextResult (may be null).
 * @param {object} params.toolRequests - Validated ToolRequest[] (may be empty).
 * @returns {object} Validated TaskPlan.
 */
export function buildTaskPlan({ intent, context, toolRequests } = {}) {
  if (!intent) {
    throw createAgentError({
      code: AGENT_ERROR_CODES.PLANNING_FAILURE,
      message: 'Intent result is required for planning.',
      source: 'planning',
      retryable: false,
    });
  }

  const steps = [];
  const stepIds = new Set();

  // Step 1: Clarification if needed.
  if (intent.clarificationNeeded) {
    const id = nextId();
    stepIds.add(id);
    steps.push({
      id,
      description: 'Request clarification from user before proceeding.',
      type: 'clarification',
      requiredCapability: 'text',
      dependsOn: [],
      status: 'pending',
      externalExecutionRequired: false,
    });
  }

  // Step 2: Memory retrieval if relevant and context has memories.
  if (intent.memoryRelevant && context && context.memories && context.memories.length > 0) {
    const id = nextId();
    stepIds.add(id);
    steps.push({
      id,
      description: 'Retrieve relevant personal memories for context.',
      type: 'memory_retrieval',
      requiredCapability: 'text',
      dependsOn: intent.clarificationNeeded ? [] : [],
      status: 'pending',
      externalExecutionRequired: false,
    });
  }

  // Step 3: Information retrieval for research.
  if (intent.category === 'research' && !intent.clarificationNeeded) {
    const id = nextId();
    stepIds.add(id);
    steps.push({
      id,
      description: 'Gather information to answer the user question.',
      type: 'information_retrieval',
      requiredCapability: 'text',
      dependsOn: [],
      status: 'pending',
      externalExecutionRequired: false,
    });
  }

  // Step 4: Tool requests from tool planner.
  if (toolRequests && toolRequests.length > 0 && !intent.clarificationNeeded) {
    for (const tr of toolRequests) {
      const id = nextId();
      stepIds.add(id);
      steps.push({
        id,
        description: `Tool request: ${tr.description}`,
        type: 'tool_request',
        requiredCapability: 'text',
        dependsOn: [],
        status: 'pending',
        externalExecutionRequired: true,
      });
    }
  }

  // Step 5: Main reasoning / response generation.
  const mainType = STEP_TYPE_BY_INTENT[intent.category] || 'reasoning';
  const mainId = nextId();
  stepIds.add(mainId);
  const dependsOn = steps.map((s) => s.id);

  steps.push({
    id: mainId,
    description: intent.mainTask || 'Generate response to user message.',
    type: mainType,
    requiredCapability: intent.requiredCapabilities && intent.requiredCapabilities.length > 0
      ? intent.requiredCapabilities[0]
      : 'text',
    dependsOn,
    status: intent.clarificationNeeded ? 'skipped' : 'pending',
    externalExecutionRequired: false,
  });

  const plan = {
    id: `plan_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
    steps,
    status: intent.clarificationNeeded ? 'clarification_needed' : 'pending',
  };

  return validateTaskPlan(plan);
}

/**
 * Validates that a plan's dependencies are acyclic and all referenced
 * step IDs exist.
 * @param {object} plan - Validated TaskPlan.
 * @returns {boolean} True if valid.
 */
export function validatePlanDependencies(plan) {
  const ids = new Set(plan.steps.map((s) => s.id));
  for (const step of plan.steps) {
    for (const dep of step.dependsOn) {
      if (!ids.has(dep)) return false;
    }
  }
  // Simple cycle detection: no step can depend on itself.
  for (const step of plan.steps) {
    if (step.dependsOn.includes(step.id)) return false;
  }
  return true;
}

/**
 * Determines the required capabilities for a plan based on its steps.
 * @param {object} plan - Validated TaskPlan.
 * @returns {string[]} Unique capability names.
 */
export function capabilitiesFromPlan(plan) {
  const caps = new Set(['text']);
  for (const step of plan.steps) {
    if (step.requiredCapability) caps.add(step.requiredCapability);
  }
  return [...caps];
}
