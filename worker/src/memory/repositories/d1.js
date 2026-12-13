// Cloudflare D1 repository. Implements the contract in ../repository.js.
//
// Isolation: EVERY statement includes `user_id = ?` bound to the verified uid passed by the service.
// Atomicity: multi-write operations use db.batch(), which D1 runs as one transaction (all or nothing).
// Dependent writes are guarded so they only happen if the primary write really applied
// (optimistic-concurrency conflicts therefore leave no partial state).
// Never logs, and never puts record content in errors: DB errors become a fixed MemoryError.

import { MemoryError } from '../errors.js';
import { assertVisibility } from '../repository.js';

const CURRENT_SQL = `('active','pending_confirmation')`;
const CHUNK = 50; // bound parameters per statement stay well below D1's limit
const BATCH_STATEMENTS = 80;

const COLUMNS = {
  id: 'id', type: 'type', key: 'key', title: 'title', content: 'content', data: 'data', tags: 'tags', status: 'status',
  verification: 'verification', confidence: 'confidence', sensitivity: 'sensitivity', sensitivityTags: 'sensitivity_tags',
  source: 'source', createdBy: 'created_by', provenance: 'provenance', contentHash: 'content_hash', version: 'version',
  supersedesId: 'supersedes_id', supersededById: 'superseded_by_id', createdAt: 'created_at', updatedAt: 'updated_at',
  observedAt: 'observed_at', expiresAt: 'expires_at', archivedAt: 'archived_at', confirmedAt: 'confirmed_at',
};
const JSON_FIELDS = new Set(['data', 'tags', 'sensitivityTags', 'provenance']);
const PATCHABLE = new Set([
  'tags', 'expiresAt', 'sensitivity', 'sensitivityTags', 'status', 'verification', 'confidence', 'source',
  'provenance', 'confirmedAt', 'archivedAt', 'observedAt', 'updatedAt',
]);
const INSERT_FIELDS = Object.keys(COLUMNS);
const SELECT_LIST = INSERT_FIELDS.map((f) => COLUMNS[f]).join(', ');

const toDb = (field, value) => (JSON_FIELDS.has(field) ? JSON.stringify(value ?? (field === 'tags' || field === 'sensitivityTags' ? [] : {})) : value ?? null);

function fromRow(row) {
  if (!row) return null;
  const out = { userId: row.user_id };
  for (const f of INSERT_FIELDS) out[f] = JSON_FIELDS.has(f) ? JSON.parse(row[COLUMNS[f]]) : row[COLUMNS[f]];
  return out;
}

const relationFromRow = (r) => ({ id: r.id, fromId: r.from_id, toId: r.to_id, relation: r.relation, createdAt: r.created_at });
const auditFromRow = (r) => ({ id: r.id, memoryId: r.memory_id, action: r.action, actor: r.actor, requestId: r.request_id, at: r.at, details: JSON.parse(r.details) });
const placeholders = (n) => Array.from({ length: n }, () => '?').join(',');

function chunks(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

export function createD1Repository(db) {
  if (!db || typeof db.prepare !== 'function' || typeof db.batch !== 'function') {
    throw new MemoryError('unavailable'); // binding missing or wrong type
  }

  const stmt = (sql, ...params) => db.prepare(sql).bind(...params);

  async function safe(fn) {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof MemoryError) throw error;
      throw new MemoryError('unavailable'); // fixed message: D1 errors are not forwarded
    }
  }

  const insertMemoryStmt = (userId, m, guard = null) => {
    const cols = ['user_id', ...INSERT_FIELDS.map((f) => COLUMNS[f])];
    const values = [userId, ...INSERT_FIELDS.map((f) => toDb(f, m[f]))];
    if (!guard) return stmt(`INSERT INTO memories (${cols.join(',')}) VALUES (${placeholders(cols.length)})`, ...values);
    return stmt(`INSERT INTO memories (${cols.join(',')}) SELECT ${placeholders(cols.length)} WHERE ${guard.sql}`, ...values, ...guard.params);
  };

  const relationStmt = (userId, r, guard = null) => {
    const sql = `INSERT OR IGNORE INTO memory_relations (user_id,id,from_id,to_id,relation,created_at)`;
    if (!guard) return stmt(`${sql} VALUES (?,?,?,?,?,?)`, userId, r.id, r.fromId, r.toId, r.relation, r.createdAt);
    return stmt(`${sql} SELECT ?,?,?,?,?,? WHERE ${guard.sql}`, userId, r.id, r.fromId, r.toId, r.relation, r.createdAt, ...guard.params);
  };

  const auditStmt = (userId, e, guard = null) => {
    const sql = `INSERT INTO memory_audit (user_id,id,memory_id,action,actor,request_id,at,details)`;
    const vals = [userId, e.id, e.memoryId ?? null, e.action, e.actor, e.requestId ?? null, e.at, JSON.stringify(e.details ?? {})];
    if (!guard) return stmt(`${sql} VALUES (?,?,?,?,?,?,?,?)`, ...vals);
    return stmt(`${sql} SELECT ?,?,?,?,?,?,?,? WHERE ${guard.sql}`, ...vals, ...guard.params);
  };

  /** Audit statements that only run if the first one's guard holds, and the rest follow the first. */
  const auditStmts = (userId, events, guard) => events.map((e, i) => auditStmt(userId, e, i === 0 ? guard : {
    sql: 'EXISTS (SELECT 1 FROM memory_audit WHERE user_id = ? AND id = ?)', params: [userId, events[0].id],
  }));

  return {
    async insertMemory({ userId, memory, relations = [], audit = [], supersede = null }) {
      if (memory.userId !== userId) throw new Error('Memory repository: user mismatch');
      return safe(async () => {
        const statements = [];
        const exists = { sql: 'EXISTS (SELECT 1 FROM memories WHERE user_id = ? AND id = ? AND superseded_by_id = ?)', params: [userId, supersede?.id, memory.id] };
        if (supersede) {
          // Step 1: mark the old record superseded only if it is still current and unchanged.
          statements.push(stmt(
            `UPDATE memories SET status = 'superseded', superseded_by_id = ?, updated_at = ?
             WHERE user_id = ? AND id = ? AND status IN ${CURRENT_SQL}${supersede.expectUpdatedAt ? ' AND updated_at = ?' : ''}`,
            supersede.supersededById, supersede.at, userId, supersede.id, ...(supersede.expectUpdatedAt ? [supersede.expectUpdatedAt] : []),
          ));
          // Step 2..n: everything else is guarded by "the old record now points at the new one".
          statements.push(insertMemoryStmt(userId, memory, exists));
          if (supersede.moveRelations) {
            statements.push(stmt(`UPDATE OR IGNORE memory_relations SET from_id = ? WHERE user_id = ? AND from_id = ? AND ${exists.sql}`, memory.id, userId, supersede.id, ...exists.params));
            statements.push(stmt(`UPDATE OR IGNORE memory_relations SET to_id = ? WHERE user_id = ? AND to_id = ? AND ${exists.sql}`, memory.id, userId, supersede.id, ...exists.params));
            statements.push(stmt(`DELETE FROM memory_relations WHERE user_id = ? AND (from_id = ? OR to_id = ?) AND ${exists.sql}`, userId, supersede.id, supersede.id, ...exists.params));
          }
          for (const r of relations) statements.push(relationStmt(userId, r, exists));
          statements.push(...auditStmts(userId, audit, exists));
          const results = await db.batch(statements);
          if (!results[0].meta.changes) throw new MemoryError('conflict');
          return;
        }
        statements.push(insertMemoryStmt(userId, memory));
        for (const r of relations) statements.push(relationStmt(userId, r));
        for (const e of audit) statements.push(auditStmt(userId, e));
        await db.batch(statements);
      });
    },

    async getById(userId, id) {
      return safe(async () => fromRow(await stmt(`SELECT user_id, ${SELECT_LIST} FROM memories WHERE user_id = ? AND id = ?`, userId, id).first()));
    },

    async findByHash(userId, hash, statuses) {
      return safe(async () => fromRow(await stmt(
        `SELECT user_id, ${SELECT_LIST} FROM memories WHERE user_id = ? AND content_hash = ? AND status IN (${placeholders(statuses.length)}) LIMIT 1`,
        userId, hash, ...statuses,
      ).first()));
    },

    async findCurrentByKey(userId, type, key) {
      return safe(async () => fromRow(await stmt(
        `SELECT user_id, ${SELECT_LIST} FROM memories WHERE user_id = ? AND type = ? AND key = ? AND status = 'active' LIMIT 1`, userId, type, key,
      ).first()));
    },

    async list(userId, filter) {
      assertVisibility(filter);
      return safe(async () => {
        const where = ['user_id = ?'];
        const params = [userId];
        where.push(`status IN (${placeholders(filter.statuses.length)})`); params.push(...filter.statuses);
        where.push(`sensitivity IN (${placeholders(filter.sensitivities.length)})`); params.push(...filter.sensitivities);
        if (filter.confirmedOnlySensitivities.length) {
          where.push(`NOT (sensitivity IN (${placeholders(filter.confirmedOnlySensitivities.length)}) AND verification <> 'confirmed')`);
          params.push(...filter.confirmedOnlySensitivities);
        }
        if (filter.excludeDisputed) where.push(`verification <> 'disputed'`);
        if (!filter.includeExpired) { where.push('(expires_at IS NULL OR expires_at > ?)'); params.push(filter.nowIso); }
        if (filter.type) { where.push('type = ?'); params.push(filter.type); }
        if (filter.key) { where.push('key = ?'); params.push(filter.key); }
        if (filter.tag) { where.push('EXISTS (SELECT 1 FROM json_each(memories.tags) WHERE value = ?)'); params.push(filter.tag); }
        if (filter.q) {
          // instr() treats the query literally (no LIKE wildcards).
          where.push(`instr(lower(title || char(10) || content || char(10) || COALESCE(key, '') || char(10) || tags), ?) > 0`);
          params.push(filter.q.toLowerCase());
        }
        if (filter.cursor) { where.push('(updated_at < ? OR (updated_at = ? AND id < ?))'); params.push(filter.cursor.updatedAt, filter.cursor.updatedAt, filter.cursor.id); }
        const limit = filter.limit ?? 20;
        const { results } = await stmt(
          `SELECT user_id, ${SELECT_LIST} FROM memories WHERE ${where.join(' AND ')} ORDER BY updated_at DESC, id DESC LIMIT ?`, ...params, limit + 1,
        ).all();
        const rows = results.map(fromRow);
        const items = rows.slice(0, limit);
        return { items, nextCursor: rows.length > limit ? { updatedAt: items.at(-1).updatedAt, id: items.at(-1).id } : null };
      });
    },

    async updateInPlace(userId, id, patch, audit = [], { expectUpdatedAt } = {}) {
      for (const key of Object.keys(patch)) if (!PATCHABLE.has(key)) throw new Error('Memory repository: field is not patchable');
      return safe(async () => {
        const fields = Object.keys(patch);
        const sets = fields.map((f) => `${COLUMNS[f]} = ?`).join(', ');
        const statements = [stmt(
          `UPDATE memories SET ${sets} WHERE user_id = ? AND id = ?${expectUpdatedAt ? ' AND updated_at = ?' : ''}`,
          ...fields.map((f) => toDb(f, patch[f])), userId, id, ...(expectUpdatedAt ? [expectUpdatedAt] : []),
        )];
        // The first audit row is written only if the UPDATE changed a row (changes() is per connection/transaction).
        statements.push(...auditStmts(userId, audit, { sql: '(SELECT changes()) > 0', params: [] }));
        const results = await db.batch(statements);
        if (!results[0].meta.changes) {
          const current = await stmt('SELECT 1 AS present FROM memories WHERE user_id = ? AND id = ?', userId, id).first();
          if (!current) return null;
          throw new MemoryError('conflict');
        }
        return fromRow(await stmt(`SELECT user_id, ${SELECT_LIST} FROM memories WHERE user_id = ? AND id = ?`, userId, id).first());
      });
    },

    async getChain(userId, id) {
      return safe(async () => {
        const get = async (rid) => fromRow(await stmt(`SELECT user_id, ${SELECT_LIST} FROM memories WHERE user_id = ? AND id = ?`, userId, rid).first());
        const start = await get(id);
        if (!start) return [];
        let cursor = start;
        const seenBackward = new Set([cursor.id]);
        for (let i = 0; i < 1000 && cursor.supersedesId; i += 1) {
          const prev = await get(cursor.supersedesId);
          if (!prev || seenBackward.has(prev.id)) break;
          seenBackward.add(prev.id);
          cursor = prev;
        }
        const chain = [cursor];
        for (let i = 0; i < 1000 && cursor.supersededById; i += 1) {
          const next = await get(cursor.supersededById);
          if (!next || chain.some((c) => c.id === next.id)) break;
          chain.push(next);
          cursor = next;
        }
        return chain.sort((a, b) => a.version - b.version);
      });
    },

    async listRelations(userId, id) {
      return safe(async () => {
        const { results } = await stmt('SELECT id, from_id, to_id, relation, created_at FROM memory_relations WHERE user_id = ? AND (from_id = ? OR to_id = ?) ORDER BY created_at, id', userId, id, id).all();
        return results.map(relationFromRow);
      });
    },

    async addRelation(userId, relation, audit = []) {
      return safe(async () => {
        const statements = [relationStmt(userId, relation)];
        statements.push(...auditStmts(userId, audit, { sql: '(SELECT changes()) > 0', params: [] }));
        const results = await db.batch(statements);
        return { created: results[0].meta.changes > 0 };
      });
    },

    async removeRelation(userId, { fromId, toId, relation }, audit = []) {
      return safe(async () => {
        const statements = [stmt('DELETE FROM memory_relations WHERE user_id = ? AND from_id = ? AND to_id = ? AND relation = ?', userId, fromId, toId, relation)];
        statements.push(...auditStmts(userId, audit, { sql: '(SELECT changes()) > 0', params: [] }));
        const results = await db.batch(statements);
        return { removed: results[0].meta.changes > 0 };
      });
    },

    async purgeChain(userId, ids, audit = []) {
      return safe(async () => {
        const statements = [];
        for (const part of chunks(ids, CHUNK)) {
          statements.push(stmt(`DELETE FROM memory_relations WHERE user_id = ? AND (from_id IN (${placeholders(part.length)}) OR to_id IN (${placeholders(part.length)}))`, userId, ...part, ...part));
        }
        const deleteStart = statements.length;
        for (const part of chunks(ids, CHUNK)) {
          statements.push(stmt(`DELETE FROM memories WHERE user_id = ? AND id IN (${placeholders(part.length)})`, userId, ...part));
        }
        const deleteEnd = statements.length;
        for (const e of audit) statements.push(auditStmt(userId, e));
        const results = await db.batch(statements);
        return results.slice(deleteStart, deleteEnd).reduce((n, r) => n + r.meta.changes, 0);
      });
    },

    async countMemories(userId) {
      return safe(async () => (await stmt('SELECT COUNT(*) AS n FROM memories WHERE user_id = ?', userId).first()).n);
    },

    async appendAudit(userId, event) {
      return safe(async () => { await auditStmt(userId, event).run(); });
    },

    async listAudit(userId, { memoryId, action, limit = 20, cursor } = {}) {
      return safe(async () => {
        const where = ['user_id = ?'];
        const params = [userId];
        if (memoryId) { where.push('memory_id = ?'); params.push(memoryId); }
        if (action) { where.push('action = ?'); params.push(action); }
        if (cursor) { where.push('(at < ? OR (at = ? AND id < ?))'); params.push(cursor.updatedAt, cursor.updatedAt, cursor.id); }
        const { results } = await stmt(`SELECT id, memory_id, action, actor, request_id, at, details FROM memory_audit WHERE ${where.join(' AND ')} ORDER BY at DESC, id DESC LIMIT ?`, ...params, limit + 1).all();
        const rows = results.map(auditFromRow);
        const items = rows.slice(0, limit);
        return { items, nextCursor: rows.length > limit ? { updatedAt: items.at(-1).at, id: items.at(-1).id } : null };
      });
    },

    async exportAll(userId) {
      return safe(async () => {
        const mem = await stmt(`SELECT user_id, ${SELECT_LIST} FROM memories WHERE user_id = ? ORDER BY created_at, version, id`, userId).all();
        const rel = await stmt('SELECT id, from_id, to_id, relation, created_at FROM memory_relations WHERE user_id = ? ORDER BY created_at, id', userId).all();
        const aud = await stmt('SELECT id, memory_id, action, actor, request_id, at, details FROM memory_audit WHERE user_id = ? ORDER BY at, id', userId).all();
        return { memories: mem.results.map(fromRow), relations: rel.results.map(relationFromRow), audit: aud.results.map(auditFromRow) };
      });
    },

    // Import is idempotent (INSERT OR IGNORE by id) and applied in batches of <= 80 statements.
    // Each batch is atomic; the whole import is NOT one transaction. Re-running completes a partial import.
    async importAll(userId, { memories, relations = [], audit = [] }, { dryRun = false } = {}) {
      return safe(async () => {
        const existing = new Set();
        for (const part of chunks(memories.map((m) => m.id), CHUNK)) {
          const { results } = await stmt(`SELECT id FROM memories WHERE user_id = ? AND id IN (${placeholders(part.length)})`, userId, ...part).all();
          for (const r of results) existing.add(r.id);
        }
        const fresh = memories.filter((m) => !existing.has(m.id));
        const result = { inserted: fresh.length, skipped: memories.length - fresh.length, relationsInserted: 0, auditInserted: 0 };
        if (dryRun) return result;

        const run = async (statements, onResult) => {
          for (const part of chunks(statements, BATCH_STATEMENTS)) {
            const out = await db.batch(part);
            for (const r of out) onResult(r.meta.changes);
          }
        };
        await run(fresh.map((m) => insertMemoryStmt(userId, m)), () => {});
        const bothExist = (r) => ({ sql: 'EXISTS (SELECT 1 FROM memories WHERE user_id = ? AND id = ?) AND EXISTS (SELECT 1 FROM memories WHERE user_id = ? AND id = ?)', params: [userId, r.fromId, userId, r.toId] });
        await run(relations.map((r) => relationStmt(userId, r, bothExist(r))), (changes) => { result.relationsInserted += changes; });
        await run(audit.map((e) => stmt(
          'INSERT OR IGNORE INTO memory_audit (user_id,id,memory_id,action,actor,request_id,at,details) VALUES (?,?,?,?,?,?,?,?)',
          userId, e.id, e.memoryId ?? null, e.action, e.actor, e.requestId ?? null, e.at, JSON.stringify(e.details ?? {}),
        )), (changes) => { result.auditInserted += changes; });
        return result;
      });
    },
  };
}
