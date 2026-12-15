// Proposal API — POST /api/planner/propose (R4).
//
// Returns a structured proposal for the user to confirm. This endpoint NEVER
// writes a goal, task, event or habit. After approval the client uses the normal
// create/patch endpoints.

import { requireAuth } from '../lib/auth.js';
import { json, readJsonBody } from '../lib/http.js';
import { createPlannerRepository } from '../planner/repository.js';
import { localDateOf, localDayRange } from '../planner/rules.js';
import { parsePlannerProposal, validateModelProposal } from '../planner/nl.js';
import { createToolExecutor, ToolExecutionError } from '../tools/executor.js';

function badRequest(message) {
  return json({ error: 'invalid_input', message }, 400);
}

async function handlePropose(user, request, env) {
  const contentType = request.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) {
    return badRequest('Content-Type must be application/json.');
  }
  let input;
  try { input = await readJsonBody(request); } catch { return badRequest('Invalid JSON body.'); }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return badRequest('Request body must be a JSON object.');
  }

  try {
    if (input.modelProposal !== undefined) {
      const checked = validateModelProposal(input.modelProposal);
      if (!checked.ok) return badRequest(checked.error);
      return json({
        proposal: { kind: 'goal_breakdown', requiresConfirmation: true, proposal: checked.proposal },
      });
    }

    if (typeof input.text !== 'string' || input.text.trim().length === 0) {
      return badRequest('text or modelProposal is required.');
    }
    if (input.date !== undefined && typeof input.date !== 'string') {
      return badRequest('date must be a local date (YYYY-MM-DD).');
    }
    const date = input.date || localDateOf(new Date().toISOString());
    localDayRange(date); // throws RangeError for an invalid local date
    let availableMinutes = 480;
    if (input.availableMinutes !== undefined) {
      if (!Number.isInteger(input.availableMinutes) || input.availableMinutes < 1 || input.availableMinutes > 1440) {
        return badRequest('availableMinutes must be between 1 and 1440.');
      }
      availableMinutes = input.availableMinutes;
    }

    const repo = createPlannerRepository(env.DB);
    const tasks = await repo.listTasks(user.uid, { date, limit: 100 });
    const result = parsePlannerProposal(input.text, { today: date, tasks, availableMinutes });
    return json({ proposal: result });
  } catch (error) {
    if (error instanceof RangeError) return badRequest(error.message);
    return json({ error: 'internal_error', message: 'Proposal failed.' }, 500);
  }
}

async function handleApplyProposal(user, request, env) {
  const contentType = request.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) {
    return badRequest('Content-Type must be application/json.');
  }
  let input;
  try { input = await readJsonBody(request); } catch { return badRequest('Invalid JSON body.'); }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return badRequest('Request body must be a JSON object.');
  }
  if (input.confirmed !== true) {
    return json({
      error: 'confirmation_required',
      message: 'Confirm the goal breakdown before it is saved.',
    }, 400);
  }

  try {
    const executor = createToolExecutor(env.DB);
    const result = await executor.execute(user.uid, {
      tool: 'goal_breakdown_apply',
      parameters: { modelProposal: input.modelProposal, confirmed: true },
      source: 'user',
    });
    return json({
      status: 'applied',
      action: {
        id: result.action.id,
        toolType: result.action.toolType,
        status: result.action.status,
        undoable: result.action.status === 'executed' && result.action.undo !== null,
      },
      result: result.result,
    });
  } catch (error) {
    if (error instanceof ToolExecutionError) {
      switch (error.code) {
        case 'invalid_input': return badRequest(error.message);
        case 'not_found': return json({ error: 'not_found', message: error.message }, 404);
        case 'conflict':
        case 'state_conflict': return json({ error: error.code, message: error.message }, 409);
        default: return json({ error: 'internal_error', message: 'Proposal apply failed.' }, 500);
      }
    }
    return json({ error: 'internal_error', message: 'Proposal apply failed.' }, 500);
  }
}

export const proposeRoutes = [
  {
    path: '/api/planner/propose',
    methods: {
      POST: async (request, env) => {
        const auth = await requireAuth(request, env);
        if (auth.response) return auth.response;
        return handlePropose(auth.user, request, env);
      },
    },
  },
  {
    path: '/api/planner/proposals/apply',
    methods: {
      POST: async (request, env) => {
        const auth = await requireAuth(request, env);
        if (auth.response) return auth.response;
        return handleApplyProposal(auth.user, request, env);
      },
    },
  },
];
