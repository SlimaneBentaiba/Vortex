// Repository-agnostic service tests. Run against every repository implementation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeService, basic, rejects } from './helpers.mjs';

export function runServiceSuite(label, makeRepo) {
  const setup = async (opts) => makeService(await makeRepo(), opts);
  const t = (name, fn) => test(`${label}: ${name}`, fn);

  t('creates and retrieves a memory with provenance and confidence', async () => {
    const { service, user } = await setup();
    const { memory } = await service.create(user(), basic({ confidence: 0.8, provenance: { conversationId: 'c1', evidence: 'said so' } }));
    assert.equal(memory.status, 'active');
    assert.equal(memory.verification, 'confirmed');
    assert.equal(memory.source, 'user_stated');
    assert.equal(memory.confidence, 0.8);
    assert.equal(memory.provenance.conversationId, 'c1');
    assert.equal(memory.provenance.origin, 'user');
    assert.equal(memory.userId, undefined);
    const got = await service.get(user(), memory.id);
    assert.equal(got.title, 'Favourite drink');
    assert.deepEqual(got.relations, []);
  });

  t('rejects unknown and server-owned fields', async () => {
    const { service, user } = await setup();
    for (const extra of [{ userId: 'x' }, { status: 'active' }, { source: 'imported' }, { verification: 'confirmed' }]) {
      await rejects(service.create(user(), basic(extra)), 'invalid_input');
    }
  });

  t('validates fields without echoing values', async () => {
    const { service, user } = await setup();
    const e = await rejects(service.create(user(), basic({ title: '' })), 'invalid_input');
    assert.deepEqual(e.details, { field: 'title', reason: 'too_short' });
    await rejects(service.create(user(), basic({ type: 'nope' })), 'invalid_input');
    await rejects(service.create(user(), basic({ confidence: 2 })), 'invalid_input');
    await rejects(service.create(user(), basic({ expiresAt: '2020-01-01T00:00:00Z' })), 'invalid_input');
    await rejects(service.create(user(), basic({ observedAt: '2027-01-01T00:00:00Z' })), 'invalid_input');
    await rejects(service.create(user(), basic({ type: 'behavioral' })), 'invalid_input'); // evidenceCount required
    await rejects(service.create(user(), basic({ tags: ['Bad Tag!'] })), 'invalid_input');
  });

  t('supports all five memory types', async () => {
    const { service, user } = await setup();
    const inputs = [
      basic(),
      { type: 'goal', title: 'Run 10k', content: 'Run a 10k race', data: { status: 'active', targetDate: '2027-03-01', progress: 10 } },
      { type: 'episodic', title: 'Moved city', content: 'Moved to a new city', data: { occurredAt: '2026-05-01T00:00:00Z' } },
      { type: 'knowledge', title: 'Worker limits', content: 'Workers have CPU limits', data: { sourceUrl: 'https://developers.cloudflare.com/workers/' } },
      { type: 'behavioral', title: 'Night owl', content: 'Works late at night', data: { evidenceCount: 3 } },
    ];
    for (const i of inputs) assert.equal((await service.create(user(), i)).memory.type, i.type);
    assert.equal((await service.list(user())).items.length, 5);
    await rejects(service.create(user(), { ...inputs[3], title: 'x', data: { sourceUrl: 'https://a:b@example.com/' } }), 'invalid_input');
  });

  t('rejects secrets and never stores them', async () => {
    const { service, user } = await setup();
    const secrets = [
      'my password is hunter2!x9', `key ${'AI' + 'za'}${'x'.repeat(35)}`, 'card 4111 1111 1111 1111',
      'token ghp_abcdefghijklmnopqrstuvwxyz0123456789', `-----${'BEGIN'} PRIVATE KEY-----`, 'كلمة المرور هي abc12345',
    ];
    for (const s of secrets) {
      const e = await rejects(service.create(user(), basic({ content: s })), 'secret_detected');
      assert.equal(JSON.stringify(e).includes(s), false);
    }
    assert.equal((await service.list(user())).items.length, 0);
    const audit = await service.listAudit(user());
    assert.equal(audit.items.filter((a) => a.action === 'create_rejected').length, secrets.length);
    assert.equal(JSON.stringify(audit).includes('hunter2'), false);
  });

  t('rejects secrets hidden in title, tags, data and updates', async () => {
    const { service, user } = await setup();
    await rejects(service.create(user(), basic({ title: `api key = ${'sk'}-${'a'.repeat(26)}` })), 'secret_detected');
    const { memory } = await service.create(user(), basic());
    await rejects(service.update(user(), memory.id, { content: 'password: P@ssw0rd123' }), 'secret_detected');
  });

  t('sensitive user memories need explicit confirmation', async () => {
    const { service, user, agent } = await setup();
    const { memory } = await service.create(user(), basic({ title: 'Diagnosis', content: 'I was diagnosed with diabetes' }));
    assert.equal(memory.status, 'pending_confirmation');
    assert.equal(memory.verification, 'unverified');
    assert.equal(memory.sensitivity, 'sensitive');
    assert.equal((await service.list(agent(), {})).items.length, 0);
    const ok = await service.create(user(), basic({ title: 'Allergy', content: 'Allergic to peanuts' }), { confirmed: true });
    assert.equal(ok.memory.status, 'active');
    assert.equal(ok.memory.verification, 'confirmed');
  });

  t('restricted content is never visible to agents, even confirmed', async () => {
    const { service, user, agent } = await setup();
    const { memory } = await service.create(user(), basic({ title: 'Therapy', content: 'Sees a therapist weekly' }), { confirmed: true });
    assert.equal(memory.sensitivity, 'restricted');
    assert.equal((await service.list(agent(), { includeExpired: true })).items.length, 0);
    await rejects(service.get(agent(), memory.id), 'not_found');
    assert.equal((await service.list(agent('u1', { allowSensitive: true }))).items.length, 0);
  });

  t('agent memories are AI-inferred, unverified and capped; sensitive ones are held', async () => {
    const { service, user, agent } = await setup();
    const r = await service.create(agent(), basic({ confidence: 1 }));
    assert.equal(r.accepted, true);
    const rec = await service.get(user(), r.id);
    assert.equal(rec.source, 'ai_inferred');
    assert.equal(rec.verification, 'unverified');
    assert.equal(rec.confidence, 0.9);
    assert.equal(rec.provenance.inferredConfidence, 1);
    assert.equal(rec.provenance.agent, 'planner');
    const seen = await service.get(agent(), r.id);
    assert.equal(seen.trust, 'unverified');
    const held = await service.create(agent(), basic({ title: 'Salary', content: 'Earns a high salary' }));
    assert.equal(held.status, 'pending_confirmation');
    await rejects(service.get(agent(), held.id), 'not_found');
    assert.equal((await service.list(agent())).items.length, 1);
    // Agents cannot claim a sensitive memory is confirmed.
    await rejects(service.confirm(agent(), held.id), 'forbidden');
  });

  t('sensitive memory becomes visible to agents only after owner confirmation and explicit grant', async () => {
    const { service, user, agent } = await setup();
    const held = await service.create(agent(), basic({ title: 'Salary', content: 'Earns a high salary' }));
    const confirmed = await service.confirm(user(), held.id);
    assert.equal(confirmed.status, 'active');
    assert.equal(confirmed.source, 'user_confirmed');
    assert.equal((await service.list(agent())).items.length, 0);
    assert.equal((await service.list(agent('u1', { allowSensitive: true }))).items.length, 1);
  });

  t('confirming a sensitive memory needs a fresh sign-in', async () => {
    const { service, user, agent, clock } = await setup();
    const held = await service.create(agent(), basic({ title: 'Salary', content: 'Earns a high salary' }));
    clock.advance(10 * 60_000);
    await rejects(service.confirm(user('u1', { authTime: clock.seconds() - 3600 }), held.id), 'reauth_required');
    await rejects(service.confirm(user('u1', { authTime: null }), held.id), 'reauth_required');
    assert.equal((await service.confirm(user(), held.id)).status, 'active');
  });

  t('user isolation: no read, update, archive, purge, link or audit across users', async () => {
    const { service, user } = await setup();
    const { memory } = await service.create(user('alice'), basic());
    const bob = user('bob');
    await rejects(service.get(bob, memory.id), 'not_found');
    await rejects(service.update(bob, memory.id, { title: 'x' }), 'not_found');
    await rejects(service.archive(bob, memory.id), 'not_found');
    await rejects(service.confirm(bob, memory.id), 'not_found');
    await rejects(service.purge(bob, memory.id, { confirm: true }), 'not_found');
    await rejects(service.history(bob, memory.id), 'not_found');
    assert.equal((await service.list(bob)).items.length, 0);
    assert.equal((await service.listAudit(bob)).items.length, 0);
    const mine = await service.create(bob, basic({ title: 'Other', content: 'Different content' }));
    await rejects(service.link(bob, { fromId: mine.memory.id, toId: memory.id, relation: 'related_to' }), 'not_found');
    await rejects(service.create(bob, basic({ title: 'Third', content: 'Third item', relations: [{ type: 'supports', targetId: memory.id }] })), 'not_found');
    const ex = await service.exportAll(bob);
    assert.equal(ex.memories.length, 1);
    assert.equal(JSON.stringify(ex).includes(memory.id), false);
    assert.equal((await service.get(user('alice'), memory.id)).title, 'Favourite drink');
  });

  t('same content for two users is not treated as a duplicate', async () => {
    const { service, user } = await setup();
    const a = await service.create(user('alice'), basic());
    const b = await service.create(user('bob'), basic());
    assert.equal(a.duplicate, false);
    assert.equal(b.duplicate, false);
  });

  t('rejects invalid actors', async () => {
    const { service } = await setup();
    for (const bad of [null, {}, { userId: '', kind: 'user' }, { userId: 'u', kind: 'admin' }, { userId: 'u', kind: 'agent' }]) {
      await rejects(service.list(bad), 'forbidden');
    }
  });

  t('agents cannot update, archive, purge, link, export, import or read audit', async () => {
    const { service, user, agent } = await setup();
    const { memory } = await service.create(user(), basic());
    const a = agent();
    await rejects(service.update(a, memory.id, { title: 'x' }), 'forbidden');
    await rejects(service.archive(a, memory.id), 'forbidden');
    await rejects(service.restore(a, memory.id), 'forbidden');
    await rejects(service.purge(a, memory.id, { confirm: true }), 'forbidden');
    await rejects(service.history(a, memory.id), 'forbidden');
    await rejects(service.link(a, { fromId: memory.id, toId: memory.id, relation: 'related_to' }), 'forbidden');
    await rejects(service.listAudit(a), 'forbidden');
    await rejects(service.exportAll(a), 'forbidden');
    await rejects(service.importAll(a, {}), 'forbidden');
  });

  t('duplicates are detected and reported; agents learn nothing about hidden memories', async () => {
    const { service, user, agent } = await setup();
    const first = await service.create(user(), basic());
    const again = await service.create(user(), basic({ content: '  PREFERS green   tea in the morning ' }));
    assert.equal(again.duplicate, true);
    assert.equal(again.memory.id, first.memory.id);
    assert.equal((await service.list(user())).items.length, 1);
    const hidden = await service.create(user(), basic({ title: 'Therapy', content: 'Sees a therapist weekly' }), { confirmed: true });
    const probe = await service.create(agent(), basic({ title: 'Therapy', content: 'Sees a therapist weekly' }));
    assert.equal(probe.id, null);
    assert.equal(JSON.stringify(probe).includes(hidden.memory.id), false);
  });

  t('updating a keyed fact keeps history (supersede chain)', async () => {
    const { service, user } = await setup();
    const v1 = await service.create(user(), basic({ key: 'city', title: 'City', content: 'Lives in Algiers' }));
    const v2 = await service.create(user(), basic({ key: 'city', title: 'City', content: 'Lives in Oran' }));
    assert.equal(v2.memory.version, 2);
    assert.equal(v2.memory.supersedesId, v1.memory.id);
    const current = await service.list(user(), { key: 'city' });
    assert.deepEqual(current.items.map((i) => i.id), [v2.memory.id]);
    const old = await service.get(user(), v1.memory.id);
    assert.equal(old.status, 'superseded');
    assert.equal(old.supersededById, v2.memory.id);
    const chain = await service.history(user(), v2.memory.id);
    assert.deepEqual(chain.items.map((i) => i.version), [1, 2]);
    await rejects(service.update(user(), v1.memory.id, { title: 'x' }), 'not_current');
  });

  t('an agent cannot overwrite a user-confirmed keyed memory', async () => {
    const { service, user, agent } = await setup();
    const v1 = await service.create(user(), basic({ key: 'city', title: 'City', content: 'Lives in Algiers' }));
    const r = await service.create(agent(), basic({ key: 'city', title: 'City', content: 'Lives in Paris' }));
    assert.equal(r.id, null);
    assert.equal((await service.get(user(), v1.memory.id)).status, 'active');
    assert.equal((await service.list(user())).items.length, 1);
  });

  t('update creates a new version, preserves provenance and checks concurrency', async () => {
    const { service, user, clock } = await setup();
    const { memory } = await service.create(user(), basic({ provenance: { conversationId: 'c9' } }));
    clock.advance(1000);
    const u = await service.update(user(), memory.id, { content: 'Prefers black coffee now' }, { expectUpdatedAt: memory.updatedAt });
    assert.equal(u.version, 2);
    assert.notEqual(u.id, memory.id);
    assert.equal(u.provenance.conversationId, 'c9');
    assert.equal(u.provenance.lastEditedBy, 'user');
    assert.equal(u.provenance.editCount, 1);
    await rejects(service.update(user(), u.id, { title: 'x' }, { expectUpdatedAt: memory.updatedAt }), 'conflict');
    await rejects(service.update(user(), u.id, {}), 'invalid_input');
    await rejects(service.update(user(), u.id, { userId: 'z' }), 'invalid_input');
  });

  t('metadata-only update stays in place; tags and expiry can change', async () => {
    const { service, user } = await setup();
    const { memory } = await service.create(user(), basic());
    const u = await service.update(user(), memory.id, { tags: ['drinks'], expiresAt: '2027-01-01T00:00:00Z' });
    assert.equal(u.id, memory.id);
    assert.deepEqual(u.tags, ['drinks']);
    const cleared = await service.update(user(), memory.id, { expiresAt: null });
    assert.equal(cleared.expiresAt, null);
  });

  t('update that makes a memory sensitive needs confirmation; sensitivity cannot drop below the classifier', async () => {
    const { service, user } = await setup();
    const { memory } = await service.create(user(), basic());
    await rejects(service.update(user(), memory.id, { content: 'Takes medication for a chronic illness' }), 'confirmation_required');
    const ok = await service.update(user(), memory.id, { content: 'Takes medication for a chronic illness' }, { confirmed: true });
    assert.equal(ok.sensitivity, 'sensitive');
    const still = await service.update(user(), ok.id, { sensitivity: 'normal', tags: ['x'] });
    assert.equal(still.sensitivity, 'sensitive'); // the user cannot lower it below what the classifier finds in the text
  });

  t('archive and restore; archived memories are hidden from agents and default lists', async () => {
    const { service, user, agent } = await setup();
    const { memory } = await service.create(user(), basic());
    const a = await service.archive(user(), memory.id);
    assert.equal(a.status, 'archived');
    assert.ok(a.archivedAt);
    assert.equal((await service.list(user())).items.length, 0);
    assert.equal((await service.list(user(), { status: 'archived' })).items.length, 1);
    await rejects(service.get(agent(), memory.id), 'not_found');
    await rejects(service.archive(user(), memory.id), 'not_current');
    const r = await service.restore(user(), memory.id);
    assert.equal(r.status, 'active');
    assert.equal(r.archivedAt, null);
    await rejects(service.restore(user(), memory.id), 'not_current');
  });

  t('expired memories are hidden from agents and from default lists but kept for the owner', async () => {
    const { service, user, agent, clock } = await setup();
    const { memory } = await service.create(user(), basic({ expiresAt: '2026-12-01T11:00:00Z' }));
    assert.equal((await service.list(agent())).items.length, 1);
    clock.advance(2 * 3600_000);
    assert.equal((await service.list(agent())).items.length, 0);
    await rejects(service.get(agent(), memory.id), 'not_found');
    assert.equal((await service.list(user())).items.length, 0);
    assert.equal((await service.list(user(), { includeExpired: true })).items.length, 1);
    assert.equal((await service.get(user(), memory.id)).id, memory.id);
  });

  t('search, filters and pagination', async () => {
    const { service, user, clock } = await setup();
    for (let i = 0; i < 5; i += 1) {
      await service.create(user(), basic({ title: `Item ${i}`, content: `Content number ${i} about ${i % 2 ? 'cats' : 'dogs'}`, tags: i % 2 ? ['pets'] : ['other'] }));
      clock.advance(1000);
    }
    assert.equal((await service.list(user(), { q: 'cats' })).items.length, 2);
    assert.equal((await service.list(user(), { tag: 'pets' })).items.length, 2);
    assert.equal((await service.list(user(), { type: 'goal' })).items.length, 0);
    const p1 = await service.list(user(), { limit: 2 });
    assert.equal(p1.items.length, 2);
    assert.ok(p1.nextCursor);
    const p2 = await service.list(user(), { limit: 2, cursor: p1.nextCursor });
    const p3 = await service.list(user(), { limit: 2, cursor: p2.nextCursor });
    const all = [...p1.items, ...p2.items, ...p3.items].map((i) => i.title);
    assert.deepEqual(all, ['Item 4', 'Item 3', 'Item 2', 'Item 1', 'Item 0']);
    assert.equal(p3.nextCursor, null);
    await rejects(service.list(user(), { cursor: '!!!' }), 'invalid_input');
    await rejects(service.list(user(), { limit: 1000 }), 'invalid_input');
    await rejects(service.list(user(), { bogus: 1 }), 'invalid_input');
  });

  t('search treats SQL/LIKE wildcards literally', async () => {
    const { service, user } = await setup();
    await service.create(user(), basic({ title: 'Plain', content: 'nothing special here' }));
    assert.equal((await service.list(user(), { q: '%' })).items.length, 0);
    assert.equal((await service.list(user(), { q: "' OR 1=1 --" })).items.length, 0);
    assert.equal((await service.list(user(), { q: '_' })).items.length, 0);
  });

  t('relations: link, unlink, duplicates and validation', async () => {
    const { service, user } = await setup();
    const a = (await service.create(user(), basic())).memory;
    const b = (await service.create(user(), basic({ title: 'B', content: 'Second memory' }))).memory;
    assert.equal((await service.link(user(), { fromId: a.id, toId: b.id, relation: 'supports' })).created, true);
    assert.equal((await service.link(user(), { fromId: a.id, toId: b.id, relation: 'supports' })).created, false);
    assert.equal((await service.get(user(), b.id)).relations.length, 1);
    await rejects(service.link(user(), { fromId: a.id, toId: a.id, relation: 'supports' }), 'invalid_input');
    await rejects(service.link(user(), { fromId: a.id, toId: b.id, relation: 'weird' }), 'invalid_input');
    await service.unlink(user(), { fromId: a.id, toId: b.id, relation: 'supports' });
    await rejects(service.unlink(user(), { fromId: a.id, toId: b.id, relation: 'supports' }), 'not_found');
  });

  t('relations follow a memory to its new version', async () => {
    const { service, user } = await setup();
    const a = (await service.create(user(), basic())).memory;
    const b = (await service.create(user(), basic({ title: 'B', content: 'Second memory' }))).memory;
    await service.link(user(), { fromId: a.id, toId: b.id, relation: 'related_to' });
    const a2 = await service.update(user(), a.id, { content: 'Changed content' });
    const rels = (await service.get(user(), a2.id)).relations;
    assert.equal(rels.length, 1);
    assert.equal(rels[0].fromId, a2.id);
  });

  t('purge needs explicit confirmation and fresh sign-in, removes all versions, keeps a content-free tombstone', async () => {
    const { service, user, clock } = await setup();
    const v1 = (await service.create(user(), basic({ key: 'k1' }))).memory;
    const v2 = (await service.create(user(), basic({ key: 'k1', content: 'Newer secretless content' }))).memory;
    await rejects(service.purge(user(), v2.id), 'confirmation_required');
    await rejects(service.purge(user('u1', { authTime: clock.seconds() - 3600 }), v2.id, { confirm: true }), 'reauth_required');
    const r = await service.purge(user(), v2.id, { confirm: true });
    assert.equal(r.versions, 2);
    await rejects(service.get(user(), v1.id), 'not_found');
    await rejects(service.get(user(), v2.id), 'not_found');
    await rejects(service.purge(user(), v2.id, { confirm: true }), 'not_found');
    const audit = await service.listAudit(user(), { action: 'purge' });
    assert.equal(audit.items.length, 1);
    assert.equal(JSON.stringify(audit).includes('Newer secretless'), false);
  });

  t('audit trail records actions without content and is filterable and paginated', async () => {
    const { service, user, clock } = await setup();
    const { memory } = await service.create(user(), basic({ content: 'Unique-content-marker-123' }));
    clock.advance(1000);
    await service.update(user(), memory.id, { tags: ['a'] });
    clock.advance(1000);
    await service.archive(user(), memory.id);
    const all = await service.listAudit(user());
    assert.deepEqual(all.items.map((a) => a.action), ['archive', 'update', 'create']);
    assert.equal(JSON.stringify(all).includes('Unique-content-marker'), false);
    assert.equal(all.items[0].actor, 'user');
    assert.equal(all.items[0].requestId, 'req1');
    assert.equal((await service.listAudit(user(), { memoryId: memory.id, action: 'create' })).items.length, 1);
    const page = await service.listAudit(user(), { limit: 2 });
    assert.ok(page.nextCursor);
    assert.equal((await service.listAudit(user(), { limit: 2, cursor: page.nextCursor })).items.length, 1);
  });

  t('quota is enforced', async () => {
    const { service, user } = await setup(undefined);
    const small = makeService(await makeRepo(), { maxMemories: 2 });
    await small.service.create(small.user(), basic({ title: 'a', content: 'one' }));
    await small.service.create(small.user(), basic({ title: 'b', content: 'two' }));
    await rejects(small.service.create(small.user(), basic({ title: 'c', content: 'three' })), 'quota_exceeded');
    assert.ok(service && user);
  });

  t('errors and audit never contain memory content', async () => {
    const { service, user } = await setup();
    const marker = 'zzmarker-password is Abc12345!';
    const e = await rejects(service.create(user(), basic({ content: marker })), 'secret_detected');
    assert.equal(JSON.stringify(e).includes('Abc12345'), false);
    assert.equal(e.message.includes('zzmarker'), false);
    assert.equal(JSON.stringify(await service.listAudit(user())).includes('zzmarker'), false);
  });

  t('export then import into a fresh store restores everything (migration round trip)', async () => {
    const a = await setup();
    const m1 = (await a.service.create(a.user(), basic({ key: 'city', content: 'Lives in Algiers', tags: ['home'] }))).memory;
    const m2 = (await a.service.create(a.user(), basic({ key: 'city', content: 'Lives in Oran' }))).memory;
    const m3 = (await a.service.create(a.user(), basic({ title: 'Goal', content: 'Learn piano', type: 'goal', data: { status: 'active' } }))).memory;
    await a.service.link(a.user(), { fromId: m2.id, toId: m3.id, relation: 'related_to' });
    const held = await a.service.create(a.agent(), basic({ title: 'Salary', content: 'Earns a high salary' }));
    const doc = await a.service.exportAll(a.user());
    assert.equal(doc.format, 'vortex-memory-export');
    assert.equal(doc.counts.memories, 4);
    assert.equal(JSON.stringify(doc).includes('"userId"'), false);

    const b = await setup();
    const dry = await b.service.importAll(b.user('other'), doc, { dryRun: true });
    assert.equal(dry.inserted, 4);
    assert.equal((await b.service.list(b.user('other'))).items.length, 0);
    const res = await b.service.importAll(b.user('other'), doc);
    assert.equal(res.inserted, 4);
    assert.equal(res.relationsInserted, 1);
    const restored = await b.service.list(b.user('other'));
    assert.equal(restored.items.length, 3); // m1 is superseded; held is pending but listed for the owner
    const chain = await b.service.history(b.user('other'), m2.id);
    assert.deepEqual(chain.items.map((i) => i.id), [m1.id, m2.id]);
    const heldBack = await b.service.get(b.user('other'), held.id);
    assert.equal(heldBack.status, 'pending_confirmation');
    assert.equal((await b.service.list(b.agent('other'))).items.length, 2);
    const again = await b.service.importAll(b.user('other'), doc);
    assert.equal(again.inserted, 0);
    assert.equal(again.skipped, 4);
  });

  t('import validates the document and rejects secrets and forged sensitivity', async () => {
    const a = await setup();
    const m = (await a.service.create(a.user(), basic())).memory;
    const doc = await a.service.exportAll(a.user());
    const b = await setup();
    await rejects(b.service.importAll(b.user(), { ...doc, format: 'other' }), 'invalid_input');
    await rejects(b.service.importAll(b.user(), { ...doc, formatVersion: 99 }), 'invalid_input');
    await rejects(b.service.importAll(b.user(), { ...doc, memories: [{ ...doc.memories[0], userId: 'victim' }] }), 'invalid_input');
    await rejects(b.service.importAll(b.user(), { ...doc, memories: [{ ...doc.memories[0], content: 'password is Abc12345!' }] }), 'secret_detected');
    await rejects(b.service.importAll(b.user(), { ...doc, memories: [doc.memories[0], doc.memories[0]] }), 'invalid_input');
    const forged = { ...doc.memories[0], content: 'Takes insulin for diabetes', verification: 'unverified', source: 'ai_inferred' };
    await b.service.importAll(b.user(), { ...doc, memories: [forged], relations: [], audit: [] });
    const got = await b.service.get(b.user(), m.id);
    assert.equal(got.sensitivity, 'sensitive');
    assert.equal(got.status, 'pending_confirmation');
    assert.equal((await b.service.list(b.agent())).items.length, 0);
  });

  t('export and import need a fresh sign-in; dry-run import does not', async () => {
    const { service, user, clock } = await setup();
    await service.create(user(), basic());
    const stale = user('u1', { authTime: clock.seconds() - 3600 });
    await rejects(service.exportAll(stale), 'reauth_required');
    const doc = await service.exportAll(user());
    await rejects(service.importAll(stale, doc), 'reauth_required');
    assert.equal((await service.importAll(stale, doc, { dryRun: true })).dryRun, true);
  });

  t('import enforces the quota', async () => {
    const a = await setup();
    for (let i = 0; i < 3; i += 1) await a.service.create(a.user(), basic({ title: `T${i}`, content: `C${i}` }));
    const doc = await a.service.exportAll(a.user());
    const b = makeService(await makeRepo(), { maxMemories: 2 });
    await rejects(b.service.importAll(b.user(), doc), 'quota_exceeded');
  });

  t('disputed memories are never given to agents', async () => {
    // Verification can only become "disputed" through an import; agents must still not see it.
    const a = await setup();
    const m = (await a.service.create(a.user(), basic())).memory;
    const doc = await a.service.exportAll(a.user());
    const b = await setup();
    await b.service.importAll(b.user(), { ...doc, memories: [{ ...doc.memories[0], verification: 'disputed' }], relations: [], audit: [] });
    assert.equal((await b.service.list(b.agent())).items.length, 0);
    await rejects(b.service.get(b.agent(), m.id), 'not_found');
    assert.equal((await b.service.list(b.user())).items.length, 1);
  });

  t('rejects malformed ids', async () => {
    const { service, user } = await setup();
    for (const bad of ['', 'x', 'mem_zz', '../etc', 'mem_' + 'a'.repeat(33), 5]) {
      await rejects(service.get(user(), bad), 'invalid_input');
    }
  });
}
