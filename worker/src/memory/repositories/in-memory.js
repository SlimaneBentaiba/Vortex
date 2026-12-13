// In-memory repository: used by tests and local experiments. NOT persistent.
// It follows the same contract as the D1 repository (see ../repository.js), including per-user
// scoping, mandatory visibility constraints and atomic multi-write operations.

import { MemoryError } from '../errors.js';
import { assertVisibility } from '../repository.js';

const CURRENT = ['active', 'pending_confirmation'];
const PATCHABLE = new Set([
  'tags', 'expiresAt', 'sensitivity', 'sensitivityTags', 'status', 'verification', 'confidence', 'source',
  'provenance', 'confirmedAt', 'archivedAt', 'observedAt', 'updatedAt',
]);

const clone = (v) => (v === undefined ? v : structuredClone(v));

export function createInMemoryRepository() {
  const users = new Map();
  const bucket = (userId) => {
    if (!users.has(userId)) users.set(userId, { memories: new Map(), relations: new Map(), audit: [] });
    return users.get(userId);
  };
  const relationKey = (r) => `${r.fromId}|${r.toId}|${r.relation}`;
  const audits = (userId, events) => events.map((e) => ({ ...clone(e), userId }));
  const publicAudit = ({ userId, ...rest }) => clone(rest); // eslint-disable-line no-unused-vars

  function addRelationTo(b, userId, rel) {
    if ([...b.relations.values()].some((r) => relationKey(r) === relationKey(rel))) return false;
    b.relations.set(rel.id, { ...clone(rel), userId });
    return true;
  }

  function matches(rec, f) {
    if (!f.statuses.includes(rec.status)) return false;
    if (!f.sensitivities.includes(rec.sensitivity)) return false;
    if (f.confirmedOnlySensitivities.includes(rec.sensitivity) && rec.verification !== 'confirmed') return false;
    if (f.excludeDisputed && rec.verification === 'disputed') return false;
    if (!f.includeExpired && rec.expiresAt && rec.expiresAt <= f.nowIso) return false;
    if (f.type && rec.type !== f.type) return false;
    if (f.tag && !rec.tags.includes(f.tag)) return false;
    if (f.key && rec.key !== f.key) return false;
    if (f.q) {
      const q = f.q.toLowerCase();
      const hay = [rec.title, rec.content, rec.key ?? '', rec.tags.join(' ')].join('\n').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  }

  const newestFirst = (a, b) => (a.updatedAt === b.updatedAt ? (a.id < b.id ? 1 : -1) : a.updatedAt < b.updatedAt ? 1 : -1);
  const newestFirstAt = (a, b) => (a.at === b.at ? (a.id < b.id ? 1 : -1) : a.at < b.at ? 1 : -1);

  return {
    async insertMemory({ userId, memory, relations = [], audit = [], supersede = null }) {
      const b = bucket(userId);
      if (memory.userId !== userId) throw new Error('Memory repository: user mismatch');
      if (b.memories.has(memory.id)) throw new Error('Memory repository: duplicate id');
      let old = null;
      if (supersede) {
        old = b.memories.get(supersede.id);
        if (!old || !CURRENT.includes(old.status)) throw new MemoryError('conflict');
        if (supersede.expectUpdatedAt && old.updatedAt !== supersede.expectUpdatedAt) throw new MemoryError('conflict');
      }
      // All checks passed: apply every write.
      b.memories.set(memory.id, clone(memory));
      if (old) {
        old.status = 'superseded';
        old.supersededById = supersede.supersededById;
        old.updatedAt = supersede.at;
        if (supersede.moveRelations) {
          for (const rel of b.relations.values()) {
            if (rel.fromId === old.id) rel.fromId = memory.id;
            if (rel.toId === old.id) rel.toId = memory.id;
          }
        }
      }
      for (const rel of relations) addRelationTo(b, userId, rel);
      b.audit.push(...audits(userId, audit));
    },

    async getById(userId, id) {
      return clone(bucket(userId).memories.get(id)) ?? null;
    },

    async findByHash(userId, hash, statuses) {
      for (const rec of bucket(userId).memories.values()) {
        if (rec.contentHash === hash && statuses.includes(rec.status)) return clone(rec);
      }
      return null;
    },

    async findCurrentByKey(userId, type, key) {
      for (const rec of bucket(userId).memories.values()) {
        if (rec.type === type && rec.key === key && rec.status === 'active') return clone(rec);
      }
      return null;
    },

    async list(userId, filter) {
      assertVisibility(filter);
      const limit = filter.limit ?? 20;
      let rows = [...bucket(userId).memories.values()].filter((r) => matches(r, filter)).sort(newestFirst);
      if (filter.cursor) {
        const { updatedAt, id } = filter.cursor;
        rows = rows.filter((r) => r.updatedAt < updatedAt || (r.updatedAt === updatedAt && r.id < id));
      }
      const page = rows.slice(0, limit);
      return { items: page.map(clone), nextCursor: rows.length > limit ? { updatedAt: page.at(-1).updatedAt, id: page.at(-1).id } : null };
    },

    async updateInPlace(userId, id, patch, audit = [], { expectUpdatedAt } = {}) {
      const b = bucket(userId);
      const rec = b.memories.get(id);
      if (!rec) return null;
      if (expectUpdatedAt && rec.updatedAt !== expectUpdatedAt) throw new MemoryError('conflict');
      for (const key of Object.keys(patch)) if (!PATCHABLE.has(key)) throw new Error('Memory repository: field is not patchable');
      Object.assign(rec, clone(patch));
      b.audit.push(...audits(userId, audit));
      return clone(rec);
    },

    async getChain(userId, id) {
      const b = bucket(userId);
      const start = b.memories.get(id);
      if (!start) return [];
      const seen = new Set([start.id]);
      let cursor = start;
      while (cursor.supersedesId && b.memories.has(cursor.supersedesId) && !seen.has(cursor.supersedesId)) {
        cursor = b.memories.get(cursor.supersedesId);
        seen.add(cursor.id);
      }
      const chain = [cursor];
      while (cursor.supersededById && b.memories.has(cursor.supersededById) && !chain.includes(b.memories.get(cursor.supersededById))) {
        cursor = b.memories.get(cursor.supersededById);
        chain.push(cursor);
      }
      return chain.sort((x, y) => x.version - y.version).map(clone);
    },

    async listRelations(userId, id) {
      return [...bucket(userId).relations.values()]
        .filter((r) => r.fromId === id || r.toId === id)
        .map(({ userId: _u, ...rest }) => clone(rest)); // eslint-disable-line no-unused-vars
    },

    async addRelation(userId, relation, audit = []) {
      const b = bucket(userId);
      const created = addRelationTo(b, userId, relation);
      if (created) b.audit.push(...audits(userId, audit));
      return { created };
    },

    async removeRelation(userId, { fromId, toId, relation }, audit = []) {
      const b = bucket(userId);
      for (const [id, r] of b.relations) {
        if (r.fromId === fromId && r.toId === toId && r.relation === relation) {
          b.relations.delete(id);
          b.audit.push(...audits(userId, audit));
          return { removed: true };
        }
      }
      return { removed: false };
    },

    async purgeChain(userId, ids, audit = []) {
      const b = bucket(userId);
      let deleted = 0;
      for (const id of ids) if (b.memories.delete(id)) deleted += 1;
      for (const [rid, r] of b.relations) if (ids.includes(r.fromId) || ids.includes(r.toId)) b.relations.delete(rid);
      b.audit.push(...audits(userId, audit));
      return deleted;
    },

    async countMemories(userId) {
      return bucket(userId).memories.size;
    },

    async appendAudit(userId, event) {
      bucket(userId).audit.push(...audits(userId, [event]));
    },

    async listAudit(userId, { memoryId, action, limit = 20, cursor } = {}) {
      let rows = bucket(userId).audit.filter((e) => (!memoryId || e.memoryId === memoryId) && (!action || e.action === action));
      rows = [...rows].sort(newestFirstAt);
      if (cursor) rows = rows.filter((e) => e.at < cursor.updatedAt || (e.at === cursor.updatedAt && e.id < cursor.id));
      const page = rows.slice(0, limit);
      return { items: page.map(publicAudit), nextCursor: rows.length > limit ? { updatedAt: page.at(-1).at, id: page.at(-1).id } : null };
    },

    async exportAll(userId) {
      const b = bucket(userId);
      return {
        memories: [...b.memories.values()].sort((x, y) => (x.createdAt < y.createdAt ? -1 : x.createdAt > y.createdAt ? 1 : x.version - y.version)).map(clone),
        relations: [...b.relations.values()].map(({ userId: _u, ...rest }) => clone(rest)), // eslint-disable-line no-unused-vars
        audit: b.audit.map(publicAudit),
      };
    },

    async importAll(userId, { memories, relations = [], audit = [] }, { dryRun = false } = {}) {
      const b = bucket(userId);
      const fresh = memories.filter((m) => !b.memories.has(m.id));
      const result = { inserted: fresh.length, skipped: memories.length - fresh.length, relationsInserted: 0, auditInserted: 0 };
      if (dryRun) return result;
      for (const m of fresh) b.memories.set(m.id, { ...clone(m), userId });
      for (const rel of relations) {
        if (b.memories.has(rel.fromId) && b.memories.has(rel.toId) && addRelationTo(b, userId, { id: rel.id, ...rel })) result.relationsInserted += 1;
      }
      const known = new Set(b.audit.map((e) => e.id));
      for (const e of audit) {
        if (!known.has(e.id)) { b.audit.push({ ...clone(e), userId }); result.auditInserted += 1; }
      }
      return result;
    },
  };
}
