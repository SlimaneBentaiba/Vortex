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
];
