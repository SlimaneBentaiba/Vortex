// HTTP helpers shared by all Worker routes: JSON responses and CORS.

/** Build a JSON Response. Responses from this API are never cached. */
export function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders,
    },
  });
}

/** Parse request body as JSON, with size limit. */
export async function readJsonBody(request, maxBytes = 1024 * 1024) {
  const contentLength = request.headers.get('Content-Length');
  if (contentLength !== null) {
    const declaredLength = Number(contentLength);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      throw new Error('Request body too large');
    }
  }
  const text = await request.text();
  // Content-Length is optional and may be absent or untrustworthy. Enforce the
  // limit against the actual UTF-8 payload as well.
  if (new TextEncoder().encode(text).byteLength > maxBytes) {
    throw new Error('Request body too large');
  }
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('Invalid JSON');
  }
}

/** Parse the ALLOWED_ORIGINS variable ("a,b,c") into a clean list. */
export function parseAllowedOrigins(env) {
  return String(env?.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
}

/**
 * Return a copy of `response` with CORS headers added when the request's Origin
 * is on the allow-list. Unknown origins get no CORS headers, so browsers block
 * them. Requests with no Origin (curl, same-origin) are unaffected.
 *
 * There is deliberately no wildcard ("*") fallback: later milestones will send
 * Authorization headers, and an open CORS policy would be a mistake to retrofit.
 */
export function withCors(request, env, response) {
  const origin = request.headers.get('Origin');
  const headers = new Headers(response.headers);
  headers.append('Vary', 'Origin');

  if (origin && parseAllowedOrigins(env).includes(origin)) {
    headers.set('Access-Control-Allow-Origin', origin);
    headers.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS, PATCH, DELETE');
    headers.set('Access-Control-Allow-Headers', 'Content-Type, Authorization, If-Match, X-Confirm, X-Dry-Run');
    headers.set('Access-Control-Max-Age', '86400');
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
