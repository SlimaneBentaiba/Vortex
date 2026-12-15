// Notifications API (R5): settings, Web Push subscriptions, send log and
// reschedule proposals. Every route is authenticated and user scoped.

import { requireAuth } from '../lib/auth.js';
import { json, readJsonBody } from '../lib/http.js';
import { createNotificationsRepository, NotificationsError } from '../notifications/repository.js';
import { createToolExecutor, ToolExecutionError } from '../tools/executor.js';

function repoFor(env) {
  return createNotificationsRepository(env.DB);
}

function settingsView(row) {
  return {
    timezone: row.timezone,
    briefingEnabled: row.briefingEnabled,
    briefingWeekdayTimes: row.briefingWeekdayTimes,
    briefingSections: row.briefingSections,
    weeklyReviewEnabled: row.weeklyReviewEnabled,
    weeklyReviewTime: row.weeklyReviewTime,
    monthlyReviewEnabled: row.monthlyReviewEnabled,
    yearlyReviewEnabled: row.yearlyReviewEnabled,
    reviewTime: row.reviewTime,
    dailyCap: row.dailyCap,
    quietStart: row.quietStart,
    quietEnd: row.quietEnd,
    weatherPlace: row.weatherPlace,
    weatherLat: row.weatherLat,
    weatherLon: row.weatherLon,
    updatedAt: row.updatedAt ?? null,
  };
}

function subscriptionView(row) {
  return {
    id: row.id,
    endpoint: row.endpoint,
    userAgent: row.userAgent,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    lastSuccessAt: row.lastSuccessAt,
    failureCount: row.failureCount,
    disabledAt: row.disabledAt,
  };
}

function logView(row) {
  return {
    id: row.id,
    kind: row.kind,
    localDate: row.localDate,
    slot: row.slot,
    status: row.status,
    sentAt: row.sentAt,
    createdAt: row.createdAt,
  };
}

function proposalView(row) {
  return {
    id: row.id,
    taskId: row.taskId,
    kind: row.kind,
    fromDate: row.fromDate,
    toDate: row.toDate,
    reason: row.reason,
    status: row.status,
  };
}

function badRequest(message) {
  return json({ error: 'invalid_input', message }, 400);
}

function notFound(what) {
  return json({ error: 'not_found', message: `${what} not found.` }, 404);
}

function handleError(error) {
  if (error instanceof NotificationsError) {
    switch (error.code) {
      case 'invalid_input': return badRequest(error.message);
      case 'not_found': return notFound('Record');
      case 'conflict': return json({ error: 'conflict', message: 'Record could not be saved.' }, 409);
      case 'referenced': return json({ error: 'conflict', message: 'The referenced task does not exist.' }, 409);
      default: return json({ error: 'internal_error', message: 'Notification operation failed.' }, 500);
    }
  }
  if (error instanceof ToolExecutionError) {
    switch (error.code) {
      case 'invalid_input': return badRequest(error.message);
      case 'not_found': return notFound('Proposal');
      case 'conflict':
      case 'state_conflict': return json({ error: error.code, message: error.message }, 409);
      default: return json({ error: 'internal_error', message: 'Notification operation failed.' }, 500);
    }
  }
  if (error instanceof RangeError) return badRequest(error.message);
  return json({ error: 'internal_error', message: 'Notification operation failed.' }, 500);
}

async function withAuth(request, env, handler) {
  const auth = await requireAuth(request, env);
  if (auth.response) return auth.response;
  try {
    return await handler(auth.user, request, env);
  } catch (error) {
    return handleError(error);
  }
}

async function readObject(request) {
  const contentType = request.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) return { error: badRequest('Content-Type must be application/json.') };
  let input;
  try { input = await readJsonBody(request); } catch { return { error: badRequest('Invalid JSON body.') }; }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { error: badRequest('Request body must be a JSON object.') };
  }
  return { input };
}

function integerQuery(url, name, { fallback, min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (!url.searchParams.has(name)) return { value: fallback };
  const raw = url.searchParams.get(name);
  if (!/^\d+$/.test(raw)) return { error: badRequest(`${name} must be an integer.`) };
  const value = Number(raw);
  if (value < min || value > max) return { error: badRequest(`${name} is out of range.`) };
  return { value };
}

async function handleGetSettings(user, request, env) {
  const settings = await repoFor(env).getSettings(user.uid);
  return json({ settings: settingsView(settings) });
}

async function handleUpdateSettings(user, request, env) {
  const parsed = await readObject(request);
  if (parsed.error) return parsed.error;
  const settings = await repoFor(env).updateSettings(user.uid, parsed.input);
  return json({ settings: settingsView(settings) });
}

async function handleVapidKey(user, request, env) {
  const publicKey = typeof env?.VAPID_PUBLIC_KEY === 'string' && env.VAPID_PUBLIC_KEY.trim()
    ? env.VAPID_PUBLIC_KEY.trim()
    : null;
  return json({ publicKey });
}

async function handleListSubscriptions(user, request, env) {
  const subscriptions = await repoFor(env).listSubscriptions(user.uid, { activeOnly: false, limit: 50 });
  return json({ subscriptions: subscriptions.map(subscriptionView) });
}

async function handleCreateSubscription(user, request, env) {
  const parsed = await readObject(request);
  if (parsed.error) return parsed.error;
  const subscription = await repoFor(env).addSubscription(user.uid, parsed.input);
  return json({ subscription: subscriptionView(subscription) }, 201);
}

async function handleDeleteSubscription(user, request, env, params) {
  const deleted = await repoFor(env).deleteSubscription(user.uid, params.id);
  if (!deleted) return notFound('Subscription');
  return json({ deleted: true });
}

async function handleListLog(user, request, env) {
  const url = new URL(request.url);
  const limit = integerQuery(url, 'limit', { fallback: 50, min: 1, max: 100 });
  if (limit.error) return limit.error;
  const localDate = url.searchParams.get('date') || null;
  const entries = await repoFor(env).listNotifications(user.uid, { localDate, limit: limit.value });
  return json({ notifications: entries.map(logView) });
}

async function handleListProposals(user, request, env) {
  const url = new URL(request.url);
  const limit = integerQuery(url, 'limit', { fallback: 50, min: 1, max: 100 });
  if (limit.error) return limit.error;
  const raw = url.searchParams.get('status');
  const status = raw === null || raw === '' ? 'proposed' : raw;
  const proposals = await repoFor(env).listProposals(user.uid, { status, limit: limit.value });
  return json({ proposals: proposals.map(proposalView) });
}

async function handleAcceptProposal(user, request, env, params) {
  const executor = createToolExecutor(env.DB);
  const result = await executor.execute(user.uid, {
    tool: 'reschedule_apply',
    parameters: { proposalId: params.id },
  });
  const proposal = await repoFor(env).getProposal(user.uid, params.id);
  return json({
    status: 'accepted',
    proposal: proposal ? proposalView(proposal) : null,
    action: {
      id: result.action.id,
      toolType: result.action.toolType,
      status: result.action.status,
      undoable: result.action.status === 'executed' && result.action.undo !== null,
    },
    result: result.result,
  });
}

async function handleDismissProposal(user, request, env, params) {
  const proposal = await repoFor(env).updateProposalStatus(user.uid, params.id, 'dismissed');
  if (!proposal) return notFound('Proposal');
  return json({ status: 'dismissed', proposal: proposalView(proposal) });
}

export const notificationRoutes = [
  {
    path: '/api/notifications/settings',
    methods: {
      GET: (request, env) => withAuth(request, env, handleGetSettings),
      PATCH: (request, env) => withAuth(request, env, handleUpdateSettings),
    },
  },
  {
    path: '/api/notifications/vapid-key',
    methods: {
      GET: (request, env) => withAuth(request, env, handleVapidKey),
    },
  },
  {
    path: '/api/notifications/subscriptions',
    methods: {
      GET: (request, env) => withAuth(request, env, handleListSubscriptions),
      POST: (request, env) => withAuth(request, env, handleCreateSubscription),
    },
  },
  {
    path: '/api/notifications/subscriptions/:id',
    methods: {
      DELETE: (request, env, ctx, params) => withAuth(request, env, (user) => handleDeleteSubscription(user, request, env, params)),
    },
  },
  {
    path: '/api/notifications/log',
    methods: {
      GET: (request, env) => withAuth(request, env, handleListLog),
    },
  },
  {
    path: '/api/notifications/proposals',
    methods: {
      GET: (request, env) => withAuth(request, env, handleListProposals),
    },
  },
  {
    path: '/api/notifications/proposals/:id/accept',
    methods: {
      POST: (request, env, ctx, params) => withAuth(request, env, (user) => handleAcceptProposal(user, request, env, params)),
    },
  },
  {
    path: '/api/notifications/proposals/:id/dismiss',
    methods: {
      POST: (request, env, ctx, params) => withAuth(request, env, (user) => handleDismissProposal(user, request, env, params)),
    },
  },
];
