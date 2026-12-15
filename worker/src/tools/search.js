// Web search tool (R6).
//
// Provider: DuckDuckGo Instant Answer API. It is free and needs no API key, so
// there is no secret to leak and no paid quota to exceed. Queries are bounded
// and sent only when the user (or a validated tool call) asks for a search.
//
// Every result is marked `untrusted: true`. Result text is DATA: it is
// sanitized, length-limited and never parsed into a tool call. A tool call
// whose source is 'web' is refused by the registry.

import { ToolError } from './registry.js';

const PROVIDER = 'duckduckgo';
const ENDPOINT = 'https://api.duckduckgo.com/';
const DEFAULT_TIMEOUT_MS = 5000;
const MAX_QUERY_LENGTH = 200;
const MAX_RESULTS = 8;
const MAX_TITLE = 200;
const MAX_SNIPPET = 500;
const MAX_URL = 2048;

const CONTROL_RE = /[\u0000-\u001f\u007f]/;

function cleanText(value, max) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function safeUrl(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_URL) return null;
  let parsed;
  try { parsed = new URL(trimmed); } catch { return null; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  return parsed.toString();
}

function pushResult(out, seen, { title, url, snippet }) {
  if (out.length >= MAX_RESULTS) return;
  const safe = safeUrl(url);
  if (!safe || seen.has(safe)) return;
  const cleanSnippet = cleanText(snippet, MAX_SNIPPET);
  const cleanTitle = cleanText(title, MAX_TITLE) || new URL(safe).hostname;
  if (!cleanSnippet && !cleanTitle) return;
  seen.add(safe);
  out.push({ title: cleanTitle, url: safe, snippet: cleanSnippet });
}

function parsePayload(payload) {
  const out = [];
  const seen = new Set();
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return out;

  if (typeof payload.AbstractText === 'string' && payload.AbstractText.trim().length > 0) {
    pushResult(out, seen, {
      title: payload.Heading ?? payload.AbstractSource ?? PROVIDER,
      url: payload.AbstractURL,
      snippet: payload.AbstractText,
    });
  }

  if (Array.isArray(payload.Results)) {
    for (const item of payload.Results) {
      if (!item || typeof item !== 'object') continue;
      pushResult(out, seen, { title: item.Text, url: item.FirstURL, snippet: item.Text });
    }
  }

  if (Array.isArray(payload.RelatedTopics)) {
    for (const item of payload.RelatedTopics) {
      if (!item || typeof item !== 'object') continue;
      if (Array.isArray(item.Topics)) {
        for (const nested of item.Topics) {
          if (!nested || typeof nested !== 'object') continue;
          pushResult(out, seen, { title: nested.Text, url: nested.FirstURL, snippet: nested.Text });
        }
      } else {
        pushResult(out, seen, { title: item.Text, url: item.FirstURL, snippet: item.Text });
      }
    }
  }

  return out;
}

function validateQuery(value) {
  if (typeof value !== 'string') throw new ToolError('invalid_input', 'query must be a string.');
  const query = value.trim();
  if (query.length === 0) throw new ToolError('invalid_input', 'query must not be empty.');
  if (query.length > MAX_QUERY_LENGTH) throw new ToolError('invalid_input', 'query is too long.');
  if (CONTROL_RE.test(query)) throw new ToolError('invalid_input', 'query has invalid characters.');
  return query;
}

/**
 * Run one keyless web search. Results are returned as untrusted data.
 * @param {{query: string, fetchImpl?: typeof fetch, timeoutMs?: number, now?: string}} options
 */
export async function webSearch({
  query,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  now = new Date().toISOString(),
} = {}) {
  const cleanQuery = validateQuery(query);
  if (typeof fetchImpl !== 'function') {
    throw new ToolError('search_unavailable', 'Web search is unavailable.');
  }
  const limitMs = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? Math.min(Math.floor(timeoutMs), 15_000)
    : DEFAULT_TIMEOUT_MS;

  const url = `${ENDPOINT}?q=${encodeURIComponent(cleanQuery)}&format=json&no_html=1&skip_disambig=1`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), limitMs);

  let response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
  } catch {
    throw new ToolError('search_unavailable', 'Web search is unavailable.');
  } finally {
    clearTimeout(timer);
  }

  if (!response || !response.ok) {
    throw new ToolError('search_unavailable', 'Web search is unavailable.');
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new ToolError('search_unavailable', 'Web search returned an invalid response.');
  }

  return {
    provider: PROVIDER,
    query: cleanQuery,
    results: parsePayload(payload),
    untrusted: true,
    fetchedAt: now,
  };
}

export const WEB_SEARCH_LIMITS = Object.freeze({
  maxQueryLength: MAX_QUERY_LENGTH,
  maxResults: MAX_RESULTS,
  timeoutMs: DEFAULT_TIMEOUT_MS,
});
