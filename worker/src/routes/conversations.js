// Conversations API — authenticated, user-scoped saved chats and message history.
//
// Identity is derived only from the verified Firebase ID token. Every repository
// call receives that uid, so a caller can never read or delete another user's
// conversation. Public views omit internal userId fields.

import { requireAuth } from '../lib/auth.js';
import { json, readJsonBody } from '../lib/http.js';
import { createTaskRepository, TaskRepositoryError } from '../ai/task-repository.js';

const MAX_TITLE_LENGTH = 200;
const DEFAULT_MESSAGE_LIMIT = 50;
const MAX_MESSAGE_LIMIT = 100;

function repoFor(env) {
  return createTaskRepository(env.DB);
}

function conversationView(row) {
  return {
    id: row.id,
    title: row.title,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    archivedAt: row.archivedAt,
  };
}

function messageView(row) {
  return {
    id: row.id,
    conversationId: row.conversationId,
    role: row.role,
    content: row.content,
    provider: row.provider,
    model: row.model,
    requestId: row.requestId,
    createdAt: row.createdAt,
  };
}

function badRequest(message) {
  return json({ error: 'invalid_input', message }, 400);
}

function notFound() {
  return json({ error: 'not_found', message: 'Conversation not found.' }, 404);
}

function handleError(error) {
  if (error instanceof TaskRepositoryError) {
    if (error.code === 'not_found') return notFound();
    if (error.code === 'conflict') {
      return json({ error: 'conflict', message: 'Conversation already exists.' }, 409);
    }
    return json({ error: 'internal_error', message: 'Conversation operation failed.' }, 500);
  }
  // Contract validation errors carry a safe code but no user value.
  if (error && error.code === 'invalid_input') return badRequest('Invalid conversation input.');
  return json({ error: 'internal_error', message: 'Conversation operation failed.' }, 500);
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

async function handleList(user, request, env) {
  const conversations = await repoFor(env).listConversations(user.uid);
  return json({ conversations: conversations.map(conversationView) });
}

async function handleCreate(user, request, env) {
  const contentType = request.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) {
    return badRequest('Content-Type must be application/json.');
  }

  let input;
  try {
    input = await readJsonBody(request);
  } catch {
    return badRequest('Invalid JSON body.');
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return badRequest('Request body must be a JSON object.');
  }

  let title;
  if (input.title !== undefined) {
    if (typeof input.title !== 'string' || input.title.trim().length === 0) {
      return badRequest('Title must be a non-empty string.');
    }
    if (input.title.trim().length > MAX_TITLE_LENGTH) {
      return badRequest(`Title exceeds ${MAX_TITLE_LENGTH} characters.`);
    }
    title = input.title;
  }

  const conversation = await repoFor(env).createConversation(
    user.uid,
    title === undefined ? {} : { title },
  );
  return json({ conversation: conversationView(conversation) }, 201);
}

async function handleGet(user, request, env, params) {
  const conversation = await repoFor(env).getConversation(user.uid, params.id);
  if (!conversation) return notFound();
  return json({ conversation: conversationView(conversation) });
}

async function handleRename(user, request, env, params) {
  const contentType = request.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) {
    return badRequest('Content-Type must be application/json.');
  }
  let input;
  try {
    input = await readJsonBody(request);
  } catch {
    return badRequest('Invalid JSON body.');
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return badRequest('Request body must be a JSON object.');
  }
  if (typeof input.title !== 'string' || input.title.trim().length === 0) {
    return badRequest('Title must be a non-empty string.');
  }
  if (input.title.trim().length > MAX_TITLE_LENGTH) {
    return badRequest(`Title exceeds ${MAX_TITLE_LENGTH} characters.`);
  }
  const conversation = await repoFor(env).renameConversation(user.uid, params.id, input.title);
  if (!conversation) return notFound();
  return json({ conversation: conversationView(conversation) });
}

async function handleDelete(user, request, env, params) {
  const deleted = await repoFor(env).deleteConversation(user.uid, params.id);
  if (!deleted) return notFound();
  return json({ deleted: true });
}

async function handleMessages(user, request, env, params) {
  const repo = repoFor(env);
  const conversation = await repo.getConversation(user.uid, params.id);
  if (!conversation) return notFound();

  const url = new URL(request.url);
  let limit = DEFAULT_MESSAGE_LIMIT;
  if (url.searchParams.has('limit')) {
    const raw = url.searchParams.get('limit');
    if (!/^\d+$/.test(raw)) {
      return badRequest(`limit must be an integer between 1 and ${MAX_MESSAGE_LIMIT}.`);
    }
    const value = Number(raw);
    if (value < 1 || value > MAX_MESSAGE_LIMIT) {
      return badRequest(`limit must be an integer between 1 and ${MAX_MESSAGE_LIMIT}.`);
    }
    limit = value;
  }

  const messages = await repo.listMessages(user.uid, params.id, { limit });
  return json({ messages: messages.map(messageView) });
}

export const conversationRoutes = [
  {
    path: '/api/conversations',
    methods: {
      GET: (request, env) => withAuth(request, env, handleList),
      POST: (request, env) => withAuth(request, env, handleCreate),
    },
  },
  {
    path: '/api/conversations/:id',
    methods: {
      GET: (request, env, ctx, params) => withAuth(request, env, (user) => handleGet(user, request, env, params)),
      PATCH: (request, env, ctx, params) => withAuth(request, env, (user) => handleRename(user, request, env, params)),
      DELETE: (request, env, ctx, params) => withAuth(request, env, (user) => handleDelete(user, request, env, params)),
    },
  },
  {
    path: '/api/conversations/:id/messages',
    methods: {
      GET: (request, env, ctx, params) => withAuth(request, env, (user) => handleMessages(user, request, env, params)),
    },
  },
];
