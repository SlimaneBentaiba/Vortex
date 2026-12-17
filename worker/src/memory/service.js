// MemoryService: the ONLY entry point to memory. Routes and agents call it; nobody touches a repository.
//
// Enforced here (not in the routes, not in the storage layer):
//  - ownership: every repository call is scoped by actor.userId taken from a verified token
//  - agents: read only what visibleToAgent allows; write only AI-inferred, unverified memories;
//    cannot confirm, edit, archive, delete, link, audit-read, export or import
//  - sensitive memories stay `pending_confirmation` until the owner confirms them
//  - secrets are rejected and never stored
//  - history is preserved by versioning (supersede chain); only purge removes data
//  - no memory content is ever written to logs, errors or the audit trail

import { MemoryError } from './errors.js';
import {
  LIMITS, EXPORT_FORMAT, EXPORT_FORMAT_VERSION, validateCreate, validateUpdate, validateListFilter,
  validateAuditFilter, validateRelationInput, validateImportDocument, memoryIdOf, encodeCursor,
} from './schema.js';
import {
  normalizeActor, requireUser, requireFreshAuth, actorLabel, visibleToAgent, visibilityFor, ownerView,
  agentView, detectSecret, classifySensitivity, sensitivityRank, maxSensitivity, AGENT_CONFIDENCE_CAP,
} from './policy.js';
import { assertRepository } from './repository.js';

const SENSITIVE_RANK = sensitivityRank('sensitive');
const CURRENT = ['active', 'pending_confirmation'];

function randomHex(bytes) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const defaultIds = {
  memory: () => `mem_${randomHex(16)}`,
  audit: () => `aud_${randomHex(16)}`,
  relation: () => `rel_${randomHex(16)}`,
};

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const norm = (s) => s.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
const hashOf = (type, title, content) => sha256Hex(`${type}\n${norm(title)}\n${norm(content)}`);

function dataStrings(data) {
  const out = [];
  for (const v of Object.values(data ?? {})) {
    if (typeof v === 'string') out.push(v);
    else if (Array.isArray(v)) for (const x of v) if (typeof x === 'string') out.push(x);
  }
  return out;
}

export function createMemoryService({ repo, now = () => new Date(), newId = defaultIds, maxMemories = LIMITS.maxMemories } = {}) {
  assertRepository(repo);
  const ids = { ...defaultIds, ...newId };

  const nowIso = () => now().toISOString();
  const view = (actor, rec) => (actor.kind === 'user' ? ownerView(rec) : agentView(rec));

  function auditEvent(actor, action, memoryId, details = {}) {
    return { id: ids.audit(), memoryId: memoryId ?? null, action, actor: actorLabel(actor), requestId: actor.requestId, at: nowIso(), details };
  }

  function scan(texts) {
    const category = detectSecret(texts.filter((t) => typeof t === 'string' && t.length > 0));
    return category;
  }

  async function rejectSecret(actor, category) {
    await repo.appendAudit(actor.userId, auditEvent(actor, 'create_rejected', null, { reason: 'secret', category }));
    throw new MemoryError('secret_detected', { category });
  }

  async function loadOwned(actor, id) {
    const rec = await repo.getById(actor.userId, memoryIdOf(id));
    if (!rec) throw new MemoryError('not_found');
    return rec;
  }

  async function resolveRelations(actor, relations) {
    const out = [];
    for (const r of relations) {
      const target = await repo.getById(actor.userId, r.targetId);
      if (!target) throw new MemoryError('not_found'); // same answer for "missing" and "someone else's"
      out.push(r);
    }
    return out;
  }

  // ---- create -----------------------------------------------------------------------------------

  async function create(actorRaw, input, { confirmed = false } = {}) {
    const actor = normalizeActor(actorRaw);
    const at = now();
    const v = validateCreate(input, { now: at });
    const iso = at.toISOString();
    const isAgent = actor.kind === 'agent';

    const secret = scan([v.title, v.content, v.key, v.provenance.evidence, ...v.tags, ...dataStrings(v.data)]);
    if (secret) await rejectSecret(actor, secret);

    const cls = classifySensitivity([v.title, v.content, ...v.tags]);
    const sensitivity = maxSensitivity(v.sensitivity ?? 'normal', cls.level);
    if (actor.kind === 'user' && confirmed === true && sensitivityRank(sensitivity) >= SENSITIVE_RANK) {
      requireFreshAuth(actor, at);
    }
    const needsConfirmation = sensitivityRank(sensitivity) >= SENSITIVE_RANK && !(actor.kind === 'user' && confirmed === true);

    const contentHash = await hashOf(v.type, v.title, v.content);
    const dup = await repo.findByHash(actor.userId, contentHash, CURRENT);
    if (dup) {
      await repo.appendAudit(actor.userId, auditEvent(actor, 'create_duplicate', dup.id, { reason: 'same_content' }));
      if (!isAgent) return { duplicate: true, memory: view(actor, dup) };
      return { accepted: true, duplicate: false, id: visibleToAgent(dup, actor, iso) ? dup.id : null };
    }

    let supersede = null;
    let version = 1;
    let supersedesId = null;
    if (v.key) {
      const existing = await repo.findCurrentByKey(actor.userId, v.type, v.key);
      if (existing) {
        if (isAgent && (existing.verification === 'confirmed' || !visibleToAgent(existing, actor, iso))) {
          await repo.appendAudit(actor.userId, auditEvent(actor, 'create_duplicate', null, { reason: 'key_protected' }));
          return { accepted: true, duplicate: false, id: null }; // silent: an agent may not overwrite or probe
        }
        if (needsConfirmation) throw new MemoryError(isAgent ? 'conflict' : 'confirmation_required');
        supersede = { id: existing.id, supersededById: null, at: iso, expectUpdatedAt: existing.updatedAt, moveRelations: true };
        version = existing.version + 1;
        supersedesId = existing.id;
      }
    }

    if (!supersede && (await repo.countMemories(actor.userId)) >= maxMemories) throw new MemoryError('quota_exceeded');
    const relations = await resolveRelations(actor, v.relations);

    const id = ids.memory();
    if (supersede) supersede.supersededById = id;

    const provenance = { ...v.provenance, origin: isAgent ? 'agent' : 'user', ...(isAgent ? { agent: actor.agent } : {}), ...(actor.requestId ? { requestId: actor.requestId } : {}) };
    let confidence = v.confidence ?? (isAgent ? 0.5 : 1);
    if (isAgent) {
      provenance.inferredConfidence = confidence;
      confidence = Math.min(confidence, AGENT_CONFIDENCE_CAP);
    }

    const userVerified = !isAgent && !needsConfirmation;
    const memory = {
      userId: actor.userId,
      id,
      type: v.type,
      key: v.key,
      title: v.title,
      content: v.content,
      data: v.data,
      tags: v.tags,
      status: needsConfirmation ? 'pending_confirmation' : 'active',
      verification: userVerified ? 'confirmed' : 'unverified',
      confidence,
      sensitivity,
      sensitivityTags: cls.categories,
      source: isAgent ? 'ai_inferred' : 'user_stated',
      createdBy: isAgent ? `agent:${actor.agent}` : 'user',
      provenance,
      contentHash,
      version,
      supersedesId,
      supersededById: null,
      createdAt: iso,
      updatedAt: iso,
      observedAt: v.observedAt ?? iso,
      expiresAt: v.expiresAt,
      archivedAt: null,
      confirmedAt: userVerified ? iso : null,
    };

    await repo.insertMemory({
      userId: actor.userId,
      memory,
      supersede,
      relations: relations.map((r) => ({ id: ids.relation(), fromId: id, toId: r.targetId, relation: r.type, createdAt: iso })),
      audit: [auditEvent(actor, 'create', id, { type: v.type, sensitivity, source: memory.source, status: memory.status, version })],
    });

    if (isAgent) return { accepted: true, duplicate: false, id, status: memory.status };
    return { duplicate: false, memory: view(actor, memory) };
  }

  // ---- read -------------------------------------------------------------------------------------

  async function get(actorRaw, id) {
    const actor = normalizeActor(actorRaw);
    const rec = await repo.getById(actor.userId, memoryIdOf(id));
    if (!rec) throw new MemoryError('not_found');
    if (actor.kind === 'agent') {
      if (!visibleToAgent(rec, actor, nowIso())) throw new MemoryError('not_found'); // indistinguishable from missing
      return agentView(rec);
    }
    return { ...ownerView(rec), relations: await repo.listRelations(actor.userId, rec.id) };
  }

  async function list(actorRaw, filterInput = {}) {
    const actor = normalizeActor(actorRaw);
    const f = validateListFilter(filterInput);
    const iso = nowIso();
    const visibility = visibilityFor(actor, iso, { status: f.status, includeExpired: f.includeExpired });
    const { items, nextCursor } = await repo.list(actor.userId, { ...visibility, type: f.type, tag: f.tag, key: f.key, q: f.q, limit: f.limit, cursor: f.cursor });
    const safe = actor.kind === 'agent' ? items.filter((r) => visibleToAgent(r, actor, iso)) : items; // defense in depth
    return { items: safe.map((r) => view(actor, r)), nextCursor: nextCursor ? encodeCursor(nextCursor.updatedAt, nextCursor.id) : null };
  }

  // ---- update (versioned) -----------------------------------------------------------------------

  async function update(actorRaw, id, input, { confirmed = false, expectUpdatedAt } = {}) {
    const actor = requireUser(normalizeActor(actorRaw));
    const rec = await loadOwned(actor, id);
    if (!CURRENT.includes(rec.status)) throw new MemoryError('not_current');
    if (expectUpdatedAt && rec.updatedAt !== expectUpdatedAt) throw new MemoryError('conflict');
    const at = now();
    const iso = at.toISOString();
    const patch = validateUpdate(input, { now: at, type: rec.type });

    const next = { ...rec, ...patch };
    const secret = scan([next.title, next.content, ...next.tags, ...dataStrings(next.data)]);
    if (secret) await rejectSecret(actor, secret);

    const cls = classifySensitivity([next.title, next.content, ...next.tags]);
    const sensitivity = maxSensitivity(patch.sensitivity ?? rec.sensitivity, cls.level);
    if (confirmed === true && sensitivityRank(sensitivity) >= SENSITIVE_RANK) {
      requireFreshAuth(actor, at);
    }
    const wasConfirmedSensitive = rec.verification === 'confirmed' && sensitivityRank(rec.sensitivity) >= SENSITIVE_RANK;
    const needsConfirmation = sensitivityRank(sensitivity) >= SENSITIVE_RANK && confirmed !== true && !wasConfirmedSensitive;
    if (needsConfirmation && rec.status !== 'pending_confirmation') throw new MemoryError('confirmation_required');

    const substantive = patch.title !== undefined || patch.content !== undefined || patch.data !== undefined;
    const provenance = { ...rec.provenance, lastEditedBy: 'user', editCount: (rec.provenance.editCount ?? 0) + 1 };
    const fields = Object.keys(patch);

    if (!substantive) {
      const stays = needsConfirmation;
      const updated = await repo.updateInPlace(actor.userId, rec.id, {
        ...(patch.tags !== undefined ? { tags: patch.tags } : {}),
        ...(patch.expiresAt !== undefined ? { expiresAt: patch.expiresAt } : {}),
        sensitivity, sensitivityTags: cls.categories, provenance, updatedAt: iso,
        ...(stays ? {} : { status: 'active', verification: 'confirmed', confirmedAt: rec.confirmedAt ?? iso }),
      }, [auditEvent(actor, 'update', rec.id, { fields, inPlace: true })], { expectUpdatedAt: rec.updatedAt });
      if (!updated) throw new MemoryError('not_found');
      return ownerView(updated);
    }

    const contentHash = await hashOf(rec.type, next.title, next.content);
    const dup = await repo.findByHash(actor.userId, contentHash, CURRENT);
    if (dup && dup.id !== rec.id) throw new MemoryError('conflict');

    const newId = ids.memory();
    const memory = {
      ...rec,
      ...patch,
      id: newId,
      status: needsConfirmation ? 'pending_confirmation' : 'active',
      verification: needsConfirmation ? 'unverified' : 'confirmed',
      sensitivity,
      sensitivityTags: cls.categories,
      source: 'user_stated',
      createdBy: 'user',
      provenance,
      contentHash,
      version: rec.version + 1,
      supersedesId: rec.id,
      supersededById: null,
      createdAt: iso,
      updatedAt: iso,
      archivedAt: null,
      confirmedAt: needsConfirmation ? null : iso,
    };
    await repo.insertMemory({
      userId: actor.userId,
      memory,
      supersede: { id: rec.id, supersededById: newId, at: iso, expectUpdatedAt: rec.updatedAt, moveRelations: true },
      audit: [auditEvent(actor, 'update', newId, { fields, previousId: rec.id, version: memory.version })],
    });
    return ownerView(memory);
  }

  // ---- confirm / archive / restore --------------------------------------------------------------

  async function confirm(actorRaw, id) {
    const actor = requireUser(normalizeActor(actorRaw));
    const rec = await loadOwned(actor, id);
    const iso = nowIso();
    if (!CURRENT.includes(rec.status)) throw new MemoryError('not_current');
    if (sensitivityRank(rec.sensitivity) >= SENSITIVE_RANK) requireFreshAuth(actor, now());
    if (rec.key) {
      const other = await repo.findCurrentByKey(actor.userId, rec.type, rec.key);
      if (other && other.id !== rec.id) throw new MemoryError('conflict');
    }
    const updated = await repo.updateInPlace(actor.userId, rec.id, {
      status: 'active', verification: 'confirmed', confirmedAt: iso, updatedAt: iso,
      source: rec.source === 'ai_inferred' ? 'user_confirmed' : rec.source,
      provenance: { ...rec.provenance, confirmedBy: 'user' },
    }, [auditEvent(actor, 'confirm', rec.id, { sensitivity: rec.sensitivity })], { expectUpdatedAt: rec.updatedAt });
    return ownerView(updated);
  }

  async function archive(actorRaw, id) {
    const actor = requireUser(normalizeActor(actorRaw));
    const rec = await loadOwned(actor, id);
    if (!CURRENT.includes(rec.status)) throw new MemoryError('not_current');
    const iso = nowIso();
    const updated = await repo.updateInPlace(actor.userId, rec.id, { status: 'archived', archivedAt: iso, updatedAt: iso },
      [auditEvent(actor, 'archive', rec.id, {})], { expectUpdatedAt: rec.updatedAt });
    return ownerView(updated);
  }

  async function restore(actorRaw, id) {
    const actor = requireUser(normalizeActor(actorRaw));
    const rec = await loadOwned(actor, id);
    if (rec.status !== 'archived') throw new MemoryError('not_current');
    if (rec.key) {
      const other = await repo.findCurrentByKey(actor.userId, rec.type, rec.key);
      if (other) throw new MemoryError('conflict');
    }
    const iso = nowIso();
    const pending = sensitivityRank(rec.sensitivity) >= SENSITIVE_RANK && rec.verification !== 'confirmed';
    const updated = await repo.updateInPlace(actor.userId, rec.id,
      { status: pending ? 'pending_confirmation' : 'active', archivedAt: null, updatedAt: iso },
      [auditEvent(actor, 'restore', rec.id, {})], { expectUpdatedAt: rec.updatedAt });
    return ownerView(updated);
  }

  // ---- purge / history --------------------------------------------------------------------------

  async function purge(actorRaw, id, { confirm: explicit = false } = {}) {
    const actor = requireUser(normalizeActor(actorRaw));
    memoryIdOf(id);
    if (explicit !== true) throw new MemoryError('confirmation_required');
    requireFreshAuth(actor, now());
    const chain = await repo.getChain(actor.userId, id);
    if (chain.length === 0) throw new MemoryError('not_found');
    const deleted = await repo.purgeChain(actor.userId, chain.map((r) => r.id), [auditEvent(actor, 'purge', id, { versions: chain.length })]);
    return { purged: true, versions: deleted };
  }

  async function history(actorRaw, id) {
    const actor = requireUser(normalizeActor(actorRaw));
    const chain = await repo.getChain(actor.userId, memoryIdOf(id));
    if (chain.length === 0) throw new MemoryError('not_found');
    return { items: chain.map(ownerView) };
  }

  // ---- relations / audit ------------------------------------------------------------------------

  async function link(actorRaw, input) {
    const actor = requireUser(normalizeActor(actorRaw));
    const r = validateRelationInput(input);
    const [a, b] = await Promise.all([repo.getById(actor.userId, r.fromId), repo.getById(actor.userId, r.toId)]);
    if (!a || !b) throw new MemoryError('not_found');
    const { created } = await repo.addRelation(actor.userId, { id: ids.relation(), fromId: r.fromId, toId: r.toId, relation: r.relation, createdAt: nowIso() },
      [auditEvent(actor, 'link', r.fromId, { to: r.toId, relation: r.relation })]);
    return { created };
  }

  async function unlink(actorRaw, input) {
    const actor = requireUser(normalizeActor(actorRaw));
    const r = validateRelationInput(input);
    const { removed } = await repo.removeRelation(actor.userId, r, [auditEvent(actor, 'unlink', r.fromId, { to: r.toId, relation: r.relation })]);
    if (!removed) throw new MemoryError('not_found');
    return { removed };
  }

  async function listAudit(actorRaw, filterInput = {}) {
    const actor = requireUser(normalizeActor(actorRaw));
    const f = validateAuditFilter(filterInput);
    const { items, nextCursor } = await repo.listAudit(actor.userId, f);
    return { items, nextCursor: nextCursor ? encodeCursor(nextCursor.updatedAt, nextCursor.id) : null };
  }

  // ---- export / import --------------------------------------------------------------------------

  async function exportAll(actorRaw) {
    const actor = requireUser(normalizeActor(actorRaw));
    requireFreshAuth(actor, now());
    const data = await repo.exportAll(actor.userId);
    await repo.appendAudit(actor.userId, auditEvent(actor, 'export', null, { memories: data.memories.length }));
    return {
      format: EXPORT_FORMAT,
      formatVersion: EXPORT_FORMAT_VERSION,
      schemaVersion: 1,
      exportedAt: nowIso(),
      counts: { memories: data.memories.length, relations: data.relations.length, audit: data.audit.length },
      memories: data.memories.map(ownerView),
      relations: data.relations,
      audit: data.audit,
    };
  }

  async function importAll(actorRaw, doc, { dryRun = false } = {}) {
    const actor = requireUser(normalizeActor(actorRaw));
    if (!dryRun) requireFreshAuth(actor, now());
    const parsed = validateImportDocument(doc);
    const iso = nowIso();

    const memories = [];
    for (const [index, m] of parsed.memories.entries()) {
      const secret = scan([m.title, m.content, m.key, ...m.tags, ...dataStrings(m.data)]);
      if (secret) throw new MemoryError('secret_detected', { category: secret, index });
      const cls = classifySensitivity([m.title, m.content, ...m.tags]);
      const sensitivity = maxSensitivity(m.sensitivity, cls.level);
      const raised = sensitivity !== m.sensitivity;
      const forcePending = raised && sensitivityRank(sensitivity) >= SENSITIVE_RANK && m.verification !== 'confirmed' && m.status === 'active';
      memories.push({
        ...m,
        userId: actor.userId,
        sensitivity,
        sensitivityTags: [...new Set([...m.sensitivityTags, ...cls.categories])],
        status: forcePending ? 'pending_confirmation' : m.status,
        contentHash: await hashOf(m.type, m.title, m.content),
        provenance: { ...m.provenance, importedAt: iso },
      });
    }

    if (!dryRun) {
      const existing = await repo.countMemories(actor.userId);
      if (existing + memories.length > maxMemories) throw new MemoryError('quota_exceeded');
    }

    const relations = parsed.relations.map((r) => ({ id: ids.relation(), ...r }));
    const result = await repo.importAll(actor.userId, { memories, relations, audit: parsed.audit }, { dryRun });
    if (!dryRun) await repo.appendAudit(actor.userId, auditEvent(actor, 'import', null, { inserted: result.inserted, skipped: result.skipped }));
    return { dryRun, ...result };
  }

  return { create, get, list, update, confirm, archive, restore, purge, history, link, unlink, listAudit, exportAll, importAll };
}
