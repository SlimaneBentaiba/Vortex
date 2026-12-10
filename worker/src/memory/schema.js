// Memory record model, enums and strict input validation. No dependencies.
//
// Validation is a whitelist: unknown fields are rejected (this is what stops a client from
// smuggling in `userId`, `source`, `status`, `verification` and similar server-owned fields).
// Validation errors carry only a field name and a fixed reason code, never the offending value.

import { MemoryError } from './errors.js';

export const TYPES = Object.freeze(['personal', 'goal', 'episodic', 'knowledge', 'behavioral']);
export const STATUSES = Object.freeze(['active', 'pending_confirmation', 'superseded', 'archived']);
export const VERIFICATIONS = Object.freeze(['unverified', 'confirmed', 'disputed']);
/** Ascending order: later entries are more sensitive. */
export const SENSITIVITIES = Object.freeze(['normal', 'personal', 'sensitive', 'restricted']);
export const SOURCES = Object.freeze(['user_stated', 'user_confirmed', 'ai_inferred', 'imported', 'system']);
export const RELATION_TYPES = Object.freeze(['supports', 'contradicts', 'related_to', 'part_of', 'derived_from']);
export const AUDIT_ACTIONS = Object.freeze([
  'create', 'create_duplicate', 'create_rejected', 'update', 'confirm',
  'archive', 'restore', 'purge', 'link', 'unlink', 'export', 'import',
]);

export const PERSONAL_CATEGORIES = Object.freeze(['identity', 'preferences', 'relationships', 'work', 'education', 'habits', 'other']);
export const GOAL_STATUSES = Object.freeze(['planned', 'active', 'paused', 'done', 'dropped']);

export const LIMITS = Object.freeze({
  title: 200,
  content: 2000,
  dataBytes: 4096,
  tags: 10,
  relations: 20,
  evidence: 300,
  query: 100,
  listDefault: 20,
  listMax: 50,
  importMemories: 5000,
  importRelations: 20000,
  importAudit: 10000,
  maxMemories: 5000,
  clockSkewMs: 60_000,
});

export const EXPORT_FORMAT = 'vortex-memory-export';
export const EXPORT_FORMAT_VERSION = 1;

const ID_RE = /^mem_[a-f0-9]{32}$/;
const AUDIT_ID_RE = /^aud_[a-f0-9]{32}$/;
const TAG_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const KEY_RE = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
const REF_RE = /^[A-Za-z0-9_.:-]{1,100}$/;
const AGENT_RE = /^[a-z0-9_-]{1,40}$/;
const CREATED_BY_RE = /^(?:user|system|agent:[a-z0-9_-]{1,40})$/;
const HASH_RE = /^[a-f0-9]{64}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CONTROL_SINGLE = /[\u0000-\u001F\u007F]/;
const CONTROL_MULTI = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

export const invalid = (field, reason) => new MemoryError('invalid_input', { field, reason });
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function requireObject(value, field) {
  if (!isObject(value)) throw invalid(field, 'must_be_object');
  return value;
}

function assertKeys(obj, allowed, field) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) throw invalid(field, 'unknown_field'); // never echo the key
  }
}

export function text(value, field, { max, min = 1, multiline = false } = {}) {
  if (typeof value !== 'string') throw invalid(field, 'must_be_string');
  const v = value.normalize('NFC').trim();
  if (v.length < min) throw invalid(field, 'too_short');
  if (v.length > max) throw invalid(field, 'too_long');
  if ((multiline ? CONTROL_MULTI : CONTROL_SINGLE).test(v)) throw invalid(field, 'control_characters');
  return v;
}

export function enumOf(value, list, field) {
  if (typeof value !== 'string' || !list.includes(value)) throw invalid(field, 'not_allowed');
  return value;
}

function integer(value, field, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) throw invalid(field, 'out_of_range');
  return value;
}

function number01(value, field) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) throw invalid(field, 'out_of_range');
  return value;
}

/** Strict UTC timestamp. JS silently rolls over "Feb 30", so we round-trip to catch that. */
export function isoDateTime(value, field) {
  if (typeof value !== 'string' || !ISO_RE.test(value)) throw invalid(field, 'bad_timestamp');
  const d = new Date(value);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 19) !== value.slice(0, 19)) throw invalid(field, 'bad_timestamp');
  return d.toISOString();
}

function dateOnly(value, field) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) throw invalid(field, 'bad_date');
  const d = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value) throw invalid(field, 'bad_date');
  return value;
}

export function memoryIdOf(value, field = 'id') {
  if (typeof value !== 'string' || !ID_RE.test(value)) throw invalid(field, 'bad_id');
  return value;
}

export function tagsOf(value, field = 'tags') {
  if (!Array.isArray(value) || value.length > LIMITS.tags) throw invalid(field, 'too_many');
  const out = [];
  for (const raw of value) {
    if (typeof raw !== 'string') throw invalid(field, 'must_be_string');
    const tag = raw.trim().toLowerCase();
    if (!TAG_RE.test(tag)) throw invalid(field, 'bad_tag');
    if (!out.includes(tag)) out.push(tag);
  }
  return out;
}

function keyOf(value) {
  if (typeof value !== 'string' || !KEY_RE.test(value)) throw invalid('key', 'bad_key');
  return value;
}

// ---- Type-specific `data` --------------------------------------------------------------------

const DATA_KEYS = Object.freeze({
  personal: ['category'],
  goal: ['status', 'targetDate', 'progress'],
  episodic: ['occurredAt', 'participants'],
  knowledge: ['sourceUrl', 'sourceTitle'],
  behavioral: ['evidenceCount', 'firstObservedAt', 'lastObservedAt'],
});

export function validateData(type, data) {
  const d = data === undefined ? {} : requireObject(data, 'data');
  assertKeys(d, DATA_KEYS[type], 'data');
  const out = {};
  switch (type) {
    case 'personal':
      if (d.category !== undefined) out.category = enumOf(d.category, PERSONAL_CATEGORIES, 'data.category');
      break;
    case 'goal':
      if (d.status !== undefined) out.status = enumOf(d.status, GOAL_STATUSES, 'data.status');
      if (d.targetDate !== undefined) out.targetDate = dateOnly(d.targetDate, 'data.targetDate');
      if (d.progress !== undefined) out.progress = integer(d.progress, 'data.progress', 0, 100);
      break;
    case 'episodic':
      if (d.occurredAt !== undefined) out.occurredAt = isoDateTime(d.occurredAt, 'data.occurredAt');
      if (d.participants !== undefined) {
        if (!Array.isArray(d.participants) || d.participants.length > 10) throw invalid('data.participants', 'too_many');
        out.participants = d.participants.map((p) => text(p, 'data.participants', { max: 50 }));
      }
      break;
    case 'knowledge':
      if (d.sourceUrl !== undefined) {
        const url = text(d.sourceUrl, 'data.sourceUrl', { max: 500 });
        let parsed;
        try { parsed = new URL(url); } catch { throw invalid('data.sourceUrl', 'bad_url'); }
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw invalid('data.sourceUrl', 'bad_url');
        if (parsed.username || parsed.password) throw invalid('data.sourceUrl', 'bad_url'); // credentials in URLs
        out.sourceUrl = url;
      }
      if (d.sourceTitle !== undefined) out.sourceTitle = text(d.sourceTitle, 'data.sourceTitle', { max: 200 });
      break;
    case 'behavioral':
      if (d.evidenceCount === undefined) throw invalid('data.evidenceCount', 'required');
      out.evidenceCount = integer(d.evidenceCount, 'data.evidenceCount', 1, 100000);
      if (d.firstObservedAt !== undefined) out.firstObservedAt = isoDateTime(d.firstObservedAt, 'data.firstObservedAt');
      if (d.lastObservedAt !== undefined) out.lastObservedAt = isoDateTime(d.lastObservedAt, 'data.lastObservedAt');
      break;
    default:
      throw invalid('type', 'not_allowed');
  }
  if (new TextEncoder().encode(JSON.stringify(out)).length > LIMITS.dataBytes) throw invalid('data', 'too_large');
  return out;
}

function validateProvenanceInput(value) {
  const p = requireObject(value, 'provenance');
  assertKeys(p, ['conversationId', 'messageId', 'evidence'], 'provenance');
  const out = {};
  for (const k of ['conversationId', 'messageId']) {
    if (p[k] !== undefined) {
      if (typeof p[k] !== 'string' || !REF_RE.test(p[k])) throw invalid(`provenance.${k}`, 'bad_reference');
      out[k] = p[k];
    }
  }
  if (p.evidence !== undefined) out.evidence = text(p.evidence, 'provenance.evidence', { max: LIMITS.evidence });
  return out;
}

function validateRelationList(value) {
  if (!Array.isArray(value) || value.length > LIMITS.relations) throw invalid('relations', 'too_many');
  const out = [];
  for (const r of value) {
    const rel = requireObject(r, 'relations');
    assertKeys(rel, ['type', 'targetId'], 'relations');
    const item = { type: enumOf(rel.type, RELATION_TYPES, 'relations.type'), targetId: memoryIdOf(rel.targetId, 'relations.targetId') };
    if (!out.some((o) => o.type === item.type && o.targetId === item.targetId)) out.push(item);
  }
  return out;
}

// ---- Create / update / list / audit inputs ---------------------------------------------------

const CREATE_KEYS = ['type', 'key', 'title', 'content', 'data', 'tags', 'sensitivity', 'confidence', 'observedAt', 'expiresAt', 'provenance', 'relations'];

export function validateCreate(input, { now }) {
  const o = requireObject(input, 'body');
  assertKeys(o, CREATE_KEYS, 'body');
  const type = enumOf(o.type, TYPES, 'type');
  const out = {
    type,
    key: o.key === undefined ? null : keyOf(o.key),
    title: text(o.title, 'title', { max: LIMITS.title }),
    content: text(o.content, 'content', { max: LIMITS.content, multiline: true }),
    data: validateData(type, o.data),
    tags: o.tags === undefined ? [] : tagsOf(o.tags),
    sensitivity: o.sensitivity === undefined ? null : enumOf(o.sensitivity, SENSITIVITIES, 'sensitivity'),
    confidence: o.confidence === undefined ? null : number01(o.confidence, 'confidence'),
    observedAt: null,
    expiresAt: null,
    provenance: o.provenance === undefined ? {} : validateProvenanceInput(o.provenance),
    relations: o.relations === undefined ? [] : validateRelationList(o.relations),
  };
  if (o.observedAt !== undefined) {
    out.observedAt = isoDateTime(o.observedAt, 'observedAt');
    if (Date.parse(out.observedAt) > now.getTime() + LIMITS.clockSkewMs) throw invalid('observedAt', 'in_future');
  }
  if (o.expiresAt !== undefined) {
    out.expiresAt = isoDateTime(o.expiresAt, 'expiresAt');
    if (Date.parse(out.expiresAt) <= now.getTime()) throw invalid('expiresAt', 'in_past');
    if (out.observedAt && out.expiresAt <= out.observedAt) throw invalid('expiresAt', 'before_observed');
  }
  return out;
}

const UPDATE_KEYS = ['title', 'content', 'data', 'tags', 'sensitivity', 'expiresAt'];

/** `data`, when present, REPLACES the old data (it is not merged). `expiresAt: null` clears expiry. */
export function validateUpdate(input, { now, type }) {
  const o = requireObject(input, 'body');
  assertKeys(o, UPDATE_KEYS, 'body');
  if (Object.keys(o).length === 0) throw invalid('body', 'empty');
  const out = {};
  if (o.title !== undefined) out.title = text(o.title, 'title', { max: LIMITS.title });
  if (o.content !== undefined) out.content = text(o.content, 'content', { max: LIMITS.content, multiline: true });
  if (o.data !== undefined) out.data = validateData(type, o.data);
  if (o.tags !== undefined) out.tags = tagsOf(o.tags);
  if (o.sensitivity !== undefined) out.sensitivity = enumOf(o.sensitivity, SENSITIVITIES, 'sensitivity');
  if (o.expiresAt !== undefined) {
    if (o.expiresAt === null) out.expiresAt = null;
    else {
      out.expiresAt = isoDateTime(o.expiresAt, 'expiresAt');
      if (Date.parse(out.expiresAt) <= now.getTime()) throw invalid('expiresAt', 'in_past');
    }
  }
  return out;
}

export function encodeCursor(updatedAt, id) {
  return btoa(JSON.stringify({ u: updatedAt, i: id })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function decodeCursor(cursor, field = 'cursor') {
  if (typeof cursor !== 'string' || cursor.length > 300 || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw invalid(field, 'bad_cursor');
  try {
    const padded = cursor.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(cursor.length / 4) * 4, '=');
    const v = JSON.parse(atob(padded));
    if (!isObject(v) || typeof v.u !== 'string' || typeof v.i !== 'string' || v.u.length > 40 || v.i.length > 100) throw new Error('shape');
    return { updatedAt: v.u, id: v.i };
  } catch {
    throw invalid(field, 'bad_cursor');
  }
}

const LIST_KEYS = ['type', 'status', 'tag', 'key', 'q', 'includeExpired', 'limit', 'cursor'];

export function validateListFilter(input = {}) {
  const o = requireObject(input, 'filter');
  assertKeys(o, LIST_KEYS, 'filter');
  const out = { limit: LIMITS.listDefault };
  if (o.type !== undefined) out.type = enumOf(o.type, TYPES, 'type');
  if (o.status !== undefined) out.status = enumOf(o.status, STATUSES, 'status');
  if (o.tag !== undefined) {
    const tag = typeof o.tag === 'string' ? o.tag.trim().toLowerCase() : '';
    if (!TAG_RE.test(tag)) throw invalid('tag', 'bad_tag');
    out.tag = tag;
  }
  if (o.key !== undefined) out.key = keyOf(o.key);
  if (o.q !== undefined) out.q = text(o.q, 'q', { max: LIMITS.query });
  if (o.includeExpired !== undefined) {
    if (typeof o.includeExpired !== 'boolean') throw invalid('includeExpired', 'must_be_boolean');
    out.includeExpired = o.includeExpired;
  }
  if (o.limit !== undefined) out.limit = integer(o.limit, 'limit', 1, LIMITS.listMax);
  if (o.cursor !== undefined) out.cursor = decodeCursor(o.cursor);
  return out;
}

export function validateAuditFilter(input = {}) {
  const o = requireObject(input, 'filter');
  assertKeys(o, ['memoryId', 'action', 'limit', 'cursor'], 'filter');
  const out = { limit: LIMITS.listDefault };
  if (o.memoryId !== undefined) out.memoryId = memoryIdOf(o.memoryId, 'memoryId');
  if (o.action !== undefined) out.action = enumOf(o.action, AUDIT_ACTIONS, 'action');
  if (o.limit !== undefined) out.limit = integer(o.limit, 'limit', 1, LIMITS.listMax);
  if (o.cursor !== undefined) out.cursor = decodeCursor(o.cursor);
  return out;
}

export function validateRelationInput(input) {
  const o = requireObject(input, 'body');
  assertKeys(o, ['fromId', 'toId', 'relation'], 'body');
  const out = { fromId: memoryIdOf(o.fromId, 'fromId'), toId: memoryIdOf(o.toId, 'toId'), relation: enumOf(o.relation, RELATION_TYPES, 'relation') };
  if (out.fromId === out.toId) throw invalid('toId', 'self_relation');
  return out;
}

// ---- Export / import documents ---------------------------------------------------------------

const STORED_PROVENANCE_KEYS = ['conversationId', 'messageId', 'evidence', 'origin', 'agent', 'requestId', 'inferredConfidence', 'confirmedBy', 'lastEditedBy', 'editCount', 'importedAt'];

function validateStoredProvenance(value) {
  const p = requireObject(value ?? {}, 'provenance');
  assertKeys(p, STORED_PROVENANCE_KEYS, 'provenance');
  const out = {};
  for (const k of ['conversationId', 'messageId', 'requestId']) {
    if (p[k] !== undefined) {
      if (typeof p[k] !== 'string' || !REF_RE.test(p[k])) throw invalid(`provenance.${k}`, 'bad_reference');
      out[k] = p[k];
    }
  }
  if (p.evidence !== undefined) out.evidence = text(p.evidence, 'provenance.evidence', { max: LIMITS.evidence });
  if (p.origin !== undefined) out.origin = enumOf(p.origin, ['user', 'agent'], 'provenance.origin');
  if (p.agent !== undefined) {
    if (typeof p.agent !== 'string' || !AGENT_RE.test(p.agent)) throw invalid('provenance.agent', 'bad_agent');
    out.agent = p.agent;
  }
  if (p.inferredConfidence !== undefined) out.inferredConfidence = number01(p.inferredConfidence, 'provenance.inferredConfidence');
  if (p.confirmedBy !== undefined) out.confirmedBy = enumOf(p.confirmedBy, ['user'], 'provenance.confirmedBy');
  if (p.lastEditedBy !== undefined) out.lastEditedBy = enumOf(p.lastEditedBy, ['user'], 'provenance.lastEditedBy');
  if (p.editCount !== undefined) out.editCount = integer(p.editCount, 'provenance.editCount', 0, 100000);
  if (p.importedAt !== undefined) out.importedAt = isoDateTime(p.importedAt, 'provenance.importedAt');
  return out;
}

const STORED_KEYS = [
  'id', 'type', 'key', 'title', 'content', 'data', 'tags', 'status', 'verification', 'confidence',
  'sensitivity', 'sensitivityTags', 'source', 'createdBy', 'provenance', 'contentHash', 'version',
  'supersedesId', 'supersededById', 'createdAt', 'updatedAt', 'observedAt', 'expiresAt', 'archivedAt', 'confirmedAt',
];

const nullable = (v, fn) => (v === null || v === undefined ? null : fn(v));

/** Validates one record from an export file. `userId` is deliberately NOT an allowed key. */
export function validateStoredRecord(rec) {
  const r = requireObject(rec, 'memories');
  assertKeys(r, STORED_KEYS, 'memories');
  const type = enumOf(r.type, TYPES, 'type');
  if (r.contentHash !== undefined && !HASH_RE.test(r.contentHash)) throw invalid('contentHash', 'bad_hash'); // ignored later, recomputed
  if (typeof r.createdBy !== 'string' || !CREATED_BY_RE.test(r.createdBy)) throw invalid('createdBy', 'bad_value');
  const sensTags = Array.isArray(r.sensitivityTags) ? tagsOf(r.sensitivityTags, 'sensitivityTags') : [];
  return {
    id: memoryIdOf(r.id),
    type,
    key: nullable(r.key, keyOf),
    title: text(r.title, 'title', { max: LIMITS.title }),
    content: text(r.content, 'content', { max: LIMITS.content, multiline: true }),
    data: validateData(type, r.data),
    tags: r.tags === undefined ? [] : tagsOf(r.tags),
    status: enumOf(r.status, STATUSES, 'status'),
    verification: enumOf(r.verification, VERIFICATIONS, 'verification'),
    confidence: number01(r.confidence, 'confidence'),
    sensitivity: enumOf(r.sensitivity, SENSITIVITIES, 'sensitivity'),
    sensitivityTags: sensTags,
    source: enumOf(r.source, SOURCES, 'source'),
    createdBy: r.createdBy,
    provenance: validateStoredProvenance(r.provenance),
    version: integer(r.version, 'version', 1, 100000),
    supersedesId: nullable(r.supersedesId, (v) => memoryIdOf(v, 'supersedesId')),
    supersededById: nullable(r.supersededById, (v) => memoryIdOf(v, 'supersededById')),
    createdAt: isoDateTime(r.createdAt, 'createdAt'),
    updatedAt: isoDateTime(r.updatedAt, 'updatedAt'),
    observedAt: isoDateTime(r.observedAt, 'observedAt'),
    expiresAt: nullable(r.expiresAt, (v) => isoDateTime(v, 'expiresAt')),
    archivedAt: nullable(r.archivedAt, (v) => isoDateTime(v, 'archivedAt')),
    confirmedAt: nullable(r.confirmedAt, (v) => isoDateTime(v, 'confirmedAt')),
  };
}

function validateStoredRelation(rel) {
  const r = requireObject(rel, 'relations');
  assertKeys(r, ['id', 'fromId', 'toId', 'relation', 'createdAt'], 'relations');
  const out = { fromId: memoryIdOf(r.fromId, 'fromId'), toId: memoryIdOf(r.toId, 'toId'), relation: enumOf(r.relation, RELATION_TYPES, 'relation'), createdAt: isoDateTime(r.createdAt, 'createdAt') };
  if (out.fromId === out.toId) throw invalid('relations', 'self_relation');
  return out;
}

function validateStoredAudit(ev) {
  const e = requireObject(ev, 'audit');
  assertKeys(e, ['id', 'memoryId', 'action', 'actor', 'requestId', 'at', 'details'], 'audit');
  if (typeof e.id !== 'string' || !AUDIT_ID_RE.test(e.id)) throw invalid('audit.id', 'bad_id');
  if (typeof e.actor !== 'string' || !/^(?:user|agent:[a-z0-9_-]{1,40})$/.test(e.actor)) throw invalid('audit.actor', 'bad_value');
  const details = e.details === undefined ? {} : requireObject(e.details, 'audit.details');
  for (const v of Object.values(details)) {
    const flat = Array.isArray(v) ? v : [v];
    for (const x of flat) if (x !== null && !['string', 'number', 'boolean'].includes(typeof x)) throw invalid('audit.details', 'bad_value');
  }
  if (new TextEncoder().encode(JSON.stringify(details)).length > 1024) throw invalid('audit.details', 'too_large');
  return {
    id: e.id,
    memoryId: nullable(e.memoryId, (v) => memoryIdOf(v, 'audit.memoryId')),
    action: enumOf(e.action, AUDIT_ACTIONS, 'audit.action'),
    actor: e.actor,
    requestId: nullable(e.requestId, (v) => { if (typeof v !== 'string' || !REF_RE.test(v)) throw invalid('audit.requestId', 'bad_reference'); return v; }),
    at: isoDateTime(e.at, 'audit.at'),
    details,
  };
}

export function validateImportDocument(doc) {
  const d = requireObject(doc, 'document');
  assertKeys(d, ['format', 'formatVersion', 'schemaVersion', 'exportedAt', 'counts', 'memories', 'relations', 'audit'], 'document');
  if (d.format !== EXPORT_FORMAT) throw invalid('format', 'unsupported');
  if (d.formatVersion !== EXPORT_FORMAT_VERSION) throw invalid('formatVersion', 'unsupported');
  if (!Array.isArray(d.memories) || d.memories.length > LIMITS.importMemories) throw invalid('memories', 'too_many');
  const relations = d.relations ?? [];
  const audit = d.audit ?? [];
  if (!Array.isArray(relations) || relations.length > LIMITS.importRelations) throw invalid('relations', 'too_many');
  if (!Array.isArray(audit) || audit.length > LIMITS.importAudit) throw invalid('audit', 'too_many');
  const memories = d.memories.map(validateStoredRecord);
  const seen = new Set();
  for (const m of memories) {
    if (seen.has(m.id)) throw invalid('memories', 'duplicate_id');
    seen.add(m.id);
  }
  return { memories, relations: relations.map(validateStoredRelation), audit: audit.map(validateStoredAudit) };
}
