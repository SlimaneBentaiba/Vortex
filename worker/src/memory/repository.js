// Repository contract for memory storage.
//
// The MemoryService is the ONLY caller. Agents and routes never receive a repository.
// Implementations: repositories/in-memory.js (tests) and repositories/d1.js (Cloudflare D1).
// A future storage provider only has to implement this contract; the shared test-suite in
// tests/memory/service-suite.mjs runs against every implementation.
//
// Rules every implementation MUST follow:
//  1. Every method takes `userId` first and scopes EVERYTHING by it. There is no cross-user query.
//  2. `list` must apply the mandatory `visibility` constraints it is given (statuses, sensitivities,
//     confirmedOnlySensitivities, excludeDisputed, includeExpired, nowIso) and must refuse to run without them.
//  3. Methods that take several writes (memory + relations + audit) apply them ATOMICALLY.
//  4. The audit table is append-only: there is no update or delete operation for it.
//  5. Methods never log record content.
//
// Record shape (camelCase; implementations map it to their own storage):
//  { userId, id, type, key, title, content, data, tags, status, verification, confidence,
//    sensitivity, sensitivityTags, source, createdBy, provenance, contentHash, version,
//    supersedesId, supersededById, createdAt, updatedAt, observedAt, expiresAt, archivedAt, confirmedAt }
//
// Methods:
//  insertMemory({ userId, memory, relations?, audit?, supersede? })
//      supersede = { id, supersededById, at, expectUpdatedAt?, moveRelations? }. Throws MemoryError('conflict')
//      if the old record is gone, no longer current, or its updatedAt differs from expectUpdatedAt.
//  getById(userId, id)                                  -> record | null
//  findByHash(userId, hash, statuses)                   -> record | null
//  findCurrentByKey(userId, type, key)                  -> active record | null
//  list(userId, filter)                                 -> { items, nextCursor }
//  updateInPlace(userId, id, patch, audit?, { expectUpdatedAt? }) -> record | null
//  getChain(userId, id)                                 -> records of one version chain, ascending by version
//  listRelations(userId, id)                            -> [{ id, fromId, toId, relation, createdAt }] (both directions)
//  addRelation(userId, relation, audit?)                -> { created }
//  removeRelation(userId, { fromId, toId, relation }, audit?) -> { removed }
//  purgeChain(userId, ids, audit?)                      -> number of memories deleted (also deletes their relations)
//  countMemories(userId)                                -> number of rows (all statuses)
//  appendAudit(userId, event)                           -> void
//  listAudit(userId, { memoryId?, action?, limit, cursor? }) -> { items, nextCursor }
//  exportAll(userId)                                    -> { memories, relations, audit }
//  importAll(userId, { memories, relations, audit }, { dryRun? }) -> { inserted, skipped, relationsInserted, auditInserted }

export const REQUIRED_METHODS = Object.freeze([
  'insertMemory', 'getById', 'findByHash', 'findCurrentByKey', 'list', 'updateInPlace', 'getChain',
  'listRelations', 'addRelation', 'removeRelation', 'purgeChain', 'countMemories', 'appendAudit',
  'listAudit', 'exportAll', 'importAll',
]);

export function assertRepository(repo) {
  for (const name of REQUIRED_METHODS) {
    if (typeof repo?.[name] !== 'function') throw new Error(`Memory repository is missing ${name}()`);
  }
  return repo;
}

/** Guard used by implementations: a list query without visibility constraints is a programming error. */
export function assertVisibility(v) {
  const ok = v && Array.isArray(v.statuses) && v.statuses.length > 0 && Array.isArray(v.sensitivities) && v.sensitivities.length > 0
    && Array.isArray(v.confirmedOnlySensitivities) && typeof v.nowIso === 'string';
  if (!ok) throw new Error('Memory repository: list() requires visibility constraints');
}
