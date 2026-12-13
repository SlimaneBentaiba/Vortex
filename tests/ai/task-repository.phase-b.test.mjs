// Phase B (S4/S5/S6/S7/C1) tests: real SQLite (node:sqlite), migrations 0001..0004, foreign_keys=ON.
// LIMITATION: SQLite, NOT Cloudflare D1. Triggers, ON CONFLICT targets on partial indexes and ALTER TABLE
// are standard SQLite but their behaviour on D1/workerd is NOT verified here.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createTaskRepository, TaskRepositoryError } from '../../worker/src/ai/task-repository.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const MIGRATIONS = ['0001_memory_core.sql', '0002_agent_runtime.sql', '0003_agent_runtime_fixes.sql', '0004_agent_runtime_limits.sql'];
const sqlOf = (f) => readFileSync(join(ROOT, 'migrations', f), 'utf8');

let DatabaseSync = null;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch { DatabaseSync = null; }
const skip = DatabaseSync ? false : 'node:sqlite unavailable (needs Node >= 22.5); real SQLite behaviour NOT verified';

function openDb(files = MIGRATIONS) {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys = ON');
  for (const f of files) raw.exec(sqlOf(f));
  return raw;
}
function d1(raw) {
  return {
    prepare(sql) {
      return {
        bind(...p) {
          return {
            async run() { return { meta: { changes: Number(raw.prepare(sql).run(...p).changes) } }; },
            async first() { return raw.prepare(sql).get(...p) ?? null; },
            async all() { return { results: raw.prepare(sql).all(...p) }; },
          };
        },
      };
    },
  };
}
let seq = 0;
function setup() {
  const raw = openDb();
  const clock = { t: '2026-12-12T12:00:00.000Z' };
  const repo = createTaskRepository(d1(raw), { newId: (p) => `${p}_${++seq}`, now: () => clock.t });
  return { raw, repo, clock };
}
const n = (raw, sql, ...p) => Number(raw.prepare(sql).get(...p).n);
const noRawSql = (e) => !/UNIQUE|FOREIGN KEY|constraint|SQLITE|task_runs\.|task_steps\./i.test(e.message);
const appr = (o = {}) => ({ id: 'a1', runId: 'r1', stepId: 's1', actionType: 'memory_write', riskLevel: 'internal_write', summary: 's', ...o });

async function waitingStep(repo, user = 'u1', runId = 'r1', stepId = 's1', runOpts = {}) {
  await repo.createTaskRun(user, { id: runId, objective: 'o', ...runOpts });
  await repo.createTaskStep(user, { id: stepId, runId, description: 'd', type: 'tool_request' });
  await repo.transitionTaskStepStatus(user, stepId, 'waiting_approval');
}

// ---------- migration 0004 ----------

test('Phase B: 0004 applies on a populated 0003 database; counters kept, stale pending approvals cancelled', { skip }, () => {
  const raw = openDb(MIGRATIONS.slice(0, 3));
  raw.exec(`
    INSERT INTO task_runs (user_id,id,objective,status,step_count,created_at,updated_at) VALUES ('u1','done','o','completed',1,'a','2026-01-01T00:00:00.000Z');
    INSERT INTO task_runs (user_id,id,objective,status,step_count,created_at,updated_at) VALUES ('u1','live','o','running',1,'a','a');
    INSERT INTO task_steps (user_id,id,run_id,step_order,description,type,status,created_at,updated_at) VALUES ('u1','s1','done',0,'d','tool_request','waiting_approval','a','a');
    INSERT INTO task_steps (user_id,id,run_id,step_order,description,type,status,created_at,updated_at) VALUES ('u1','s2','live',0,'d','tool_request','waiting_approval','a','a');
    INSERT INTO approval_requests (user_id,id,run_id,step_id,action_type,risk_level,summary,status,requested_at) VALUES ('u1','a1','done','s1','x','safe_read','s','pending','a');
    INSERT INTO approval_requests (user_id,id,run_id,step_id,action_type,risk_level,summary,status,requested_at) VALUES ('u1','a2','live','s2','x','safe_read','s','pending','a');
  `);
  raw.exec(sqlOf(MIGRATIONS[3]));
  assert.equal(raw.prepare("SELECT status s FROM approval_requests WHERE id='a1'").get().s, 'cancelled');
  assert.equal(raw.prepare("SELECT status s FROM approval_requests WHERE id='a2'").get().s, 'pending');
  assert.equal(raw.prepare("SELECT step_count c FROM task_runs WHERE id='live'").get().c, 1);
  assert.deepEqual(raw.prepare('PRAGMA foreign_key_check').all(), []);
});

// ---------- S4 ----------

test('S4: deciding an expired approval is refused and persisted as expired (decided_by stays NULL)', { skip }, async () => {
  const { raw, repo, clock } = setup();
  await waitingStep(repo);
  await repo.createApprovalRequest('u1', appr({ expiresAt: '2026-12-12T12:05:00.000Z' }));
  clock.t = '2026-12-12T12:05:00.000Z'; // boundary: expires_at <= now is expired
  await assert.rejects(() => repo.decideApprovalRequest('u1', 'a1', 'approved'), (e) => e.code === 'approval_expired');
  const row = raw.prepare("SELECT status, decided_by FROM approval_requests WHERE id='a1'").get();
  assert.deepEqual({ ...row }, { status: 'expired', decided_by: null });
  await assert.rejects(() => repo.decideApprovalRequest('u1', 'a1', 'approved'), /already finalized/);
});

test('S4: approval can be decided before it expires', { skip }, async () => {
  const { repo, clock } = setup();
  await waitingStep(repo);
  await repo.createApprovalRequest('u1', appr({ expiresAt: '2026-12-12T12:05:00.000Z' }));
  clock.t = '2026-12-12T12:04:59.999Z';
  assert.equal((await repo.decideApprovalRequest('u1', 'a1', 'approved')).status, 'approved');
});

test('S4: invalid or non-future expiresAt is rejected at creation', { skip }, async () => {
  const { repo } = setup();
  await waitingStep(repo);
  for (const bad of ['not a date', '2026-12-12T11:00:00.000Z', '2026-12-12T12:00:00.000Z', 12345]) {
    await assert.rejects(() => repo.createApprovalRequest('u1', appr({ expiresAt: bad })), TaskRepositoryError);
  }
});

test('S4: expireDueApprovals expires only due pending approvals', { skip }, async () => {
  const { repo, clock } = setup();
  await waitingStep(repo);
  await repo.createApprovalRequest('u1', appr({ id: 'due', expiresAt: '2026-12-12T12:01:00.000Z' }));
  await repo.createApprovalRequest('u1', appr({ id: 'later', expiresAt: '2026-12-12T13:00:00.000Z' }));
  await repo.createApprovalRequest('u1', appr({ id: 'never' }));
  clock.t = '2026-12-12T12:30:00.000Z';
  assert.equal(await repo.expireDueApprovals('u2'), 0);
  assert.equal(await repo.expireDueApprovals('u1'), 1);
  assert.equal((await repo.getApprovalRequest('u1', 'due')).status, 'expired');
  assert.equal((await repo.getApprovalRequest('u1', 'later')).status, 'pending');
  assert.equal((await repo.getApprovalRequest('u1', 'never')).status, 'pending');
});

for (const terminal of ['cancelled', 'completed', 'failed']) {
  test(`S4: run -> ${terminal} cancels its pending approvals atomically; decisions are then refused`, { skip }, async () => {
    const { raw, repo } = setup();
    await waitingStep(repo);
    await repo.createApprovalRequest('u1', appr({ id: 'p1' }));
    await repo.createApprovalRequest('u1', appr({ id: 'done' }));
    await repo.decideApprovalRequest('u1', 'done', 'approved');
    await repo.transitionTaskRunStatus('u1', 'r1', 'running');
    assert.equal((await repo.getApprovalRequest('u1', 'p1')).status, 'pending', 'non-terminal transition must not cancel');
    await repo.transitionTaskRunStatus('u1', 'r1', terminal);
    const p1 = await repo.getApprovalRequest('u1', 'p1');
    assert.equal(p1.status, 'cancelled');
    assert.equal(p1.decidedBy, null);
    assert.ok(p1.decidedAt);
    assert.equal((await repo.getApprovalRequest('u1', 'done')).status, 'approved', 'already-decided approvals are untouched');
    await assert.rejects(() => repo.decideApprovalRequest('u1', 'p1', 'approved'), /already finalized/);
    assert.equal(n(raw, "SELECT COUNT(*) n FROM approval_requests WHERE status='pending'"), 0);
  });
}

test('S4: a still-pending approval on a terminal run (legacy/raw state) cannot be decided', { skip }, async () => {
  const { raw, repo } = setup();
  await waitingStep(repo);
  await repo.createApprovalRequest('u1', appr());
  await repo.transitionTaskRunStatus('u1', 'r1', 'cancelled');
  raw.exec("UPDATE approval_requests SET status='pending', decided_at=NULL WHERE id='a1'");
  await assert.rejects(() => repo.decideApprovalRequest('u1', 'a1', 'approved'), (e) => e.code === 'run_terminal');
  assert.equal((await repo.getApprovalRequest('u1', 'a1')).status, 'pending');
});

test('S4: step must be waiting_approval to be decided or to receive an approval request', { skip }, async () => {
  const { raw, repo } = setup();
  await repo.createTaskRun('u1', { id: 'r1', objective: 'o' });
  await repo.createTaskStep('u1', { id: 's1', runId: 'r1', description: 'd', type: 'tool_request' });
  await assert.rejects(() => repo.createApprovalRequest('u1', appr()), (e) => e.code === 'step_not_waiting_approval');
  await repo.transitionTaskStepStatus('u1', 's1', 'waiting_approval');
  await repo.createApprovalRequest('u1', appr());
  raw.exec("UPDATE task_steps SET status='running' WHERE id='s1'");
  await assert.rejects(() => repo.decideApprovalRequest('u1', 'a1', 'approved'), (e) => e.code === 'step_not_waiting_approval');
  assert.equal((await repo.getApprovalRequest('u1', 'a1')).status, 'pending');
});

test('S4: cannot request approval on a terminal run', { skip }, async () => {
  const { repo } = setup();
  await waitingStep(repo);
  await repo.transitionTaskRunStatus('u1', 'r1', 'cancelled');
  await assert.rejects(() => repo.createApprovalRequest('u1', appr()), (e) => e.code === 'run_terminal');
});

test('S4: concurrent decide vs run cancel never leaves a decidable approval behind', { skip }, async () => {
  const { repo } = setup();
  await waitingStep(repo);
  await repo.createApprovalRequest('u1', appr());
  await Promise.allSettled([
    repo.decideApprovalRequest('u1', 'a1', 'approved'),
    repo.transitionTaskRunStatus('u1', 'r1', 'cancelled'),
  ]);
  assert.equal((await repo.getTaskRun('u1', 'r1')).status, 'cancelled');
  assert.notEqual((await repo.getApprovalRequest('u1', 'a1')).status, 'pending');
});

// ---------- S5 ----------

test('S5: same key + same request returns the existing run (sequential)', { skip }, async () => {
  const { raw, repo } = setup();
  const a = await repo.createTaskRun('u1', { id: 'a', objective: 'plan', idempotencyKey: 'k' });
  const b = await repo.createTaskRun('u1', { id: 'b', objective: 'plan', idempotencyKey: 'k' });
  assert.equal(b.id, a.id);
  assert.equal(n(raw, 'SELECT COUNT(*) n FROM task_runs'), 1);
  assert.equal(raw.prepare("SELECT length(request_fingerprint) l FROM task_runs").get().l, 64);
});

test('S5: same key + different request is an idempotency_conflict (objective, maxSteps, conversation)', { skip }, async () => {
  const { raw, repo } = setup();
  await repo.createConversation('u1', { id: 'c1' });
  await repo.createTaskRun('u1', { id: 'a', objective: 'send email', idempotencyKey: 'k' });
  for (const diff of [{ objective: 'delete all' }, { maxSteps: 3 }, { conversationId: 'c1' }]) {
    await assert.rejects(
      () => repo.createTaskRun('u1', { id: 'x', objective: 'send email', idempotencyKey: 'k', ...diff }),
      (e) => e.code === 'idempotency_conflict' && noRawSql(e),
    );
  }
  assert.equal(n(raw, 'SELECT COUNT(*) n FROM task_runs'), 1);
});

test('S5: concurrent identical requests — one row, both callers get the same run, no UNIQUE error', { skip }, async () => {
  const { raw, repo } = setup();
  const res = await Promise.allSettled([
    repo.createTaskRun('u1', { id: 'a', objective: 'o', idempotencyKey: 'k' }),
    repo.createTaskRun('u1', { id: 'b', objective: 'o', idempotencyKey: 'k' }),
    repo.createTaskRun('u1', { id: 'c', objective: 'o', idempotencyKey: 'k' }),
  ]);
  assert.ok(res.every((r) => r.status === 'fulfilled'), JSON.stringify(res.map((r) => r.reason?.message)));
  assert.equal(new Set(res.map((r) => r.value.id)).size, 1);
  assert.equal(n(raw, 'SELECT COUNT(*) n FROM task_runs'), 1);
});

test('S5: concurrent same key with different requests — exactly one wins, the other gets idempotency_conflict', { skip }, async () => {
  const { raw, repo } = setup();
  const res = await Promise.allSettled([
    repo.createTaskRun('u1', { id: 'a', objective: 'one', idempotencyKey: 'k' }),
    repo.createTaskRun('u1', { id: 'b', objective: 'two', idempotencyKey: 'k' }),
  ]);
  assert.equal(res.filter((r) => r.status === 'fulfilled').length, 1);
  const bad = res.find((r) => r.status === 'rejected').reason;
  assert.equal(bad.code, 'idempotency_conflict');
  assert.ok(noRawSql(bad));
  assert.equal(n(raw, 'SELECT COUNT(*) n FROM task_runs'), 1);
});

test('S5: legacy rows without a stored fingerprint are compared using their stored fields', { skip }, async () => {
  const { raw, repo } = setup();
  raw.exec(`INSERT INTO task_runs (user_id,id,objective,status,idempotency_key,max_steps,deadline_ms,created_at,updated_at)
            VALUES ('u1','old','legacy','pending','k',20,25000,'a','a')`);
  assert.equal((await repo.createTaskRun('u1', { id: 'n', objective: 'legacy', idempotencyKey: 'k' })).id, 'old');
  await assert.rejects(() => repo.createTaskRun('u1', { id: 'n', objective: 'other', idempotencyKey: 'k' }), (e) => e.code === 'idempotency_conflict');
});

test('S5: duplicate primary key is a normalized conflict; same key is independent across users', { skip }, async () => {
  const { repo } = setup();
  await repo.createTaskRun('u1', { id: 'dup', objective: 'o', idempotencyKey: 'k' });
  await assert.rejects(() => repo.createTaskRun('u1', { id: 'dup', objective: 'o' }), (e) => e.code === 'conflict' && noRawSql(e));
  const other = await repo.createTaskRun('u2', { id: 'z', objective: 'o', idempotencyKey: 'k' });
  assert.equal(other.userId, 'u2');
});

test('S5: step idempotency is atomic and fingerprinted', { skip }, async () => {
  const { raw, repo } = setup();
  await repo.createTaskRun('u1', { id: 'r1', objective: 'o' });
  const mk = (id, description = 'd') => repo.createTaskStep('u1', { id, runId: 'r1', description, type: 'reasoning', idempotencyKey: 'sk' });
  const res = await Promise.allSettled([mk('s1'), mk('s2'), mk('s3')]);
  assert.ok(res.every((r) => r.status === 'fulfilled'));
  assert.equal(new Set(res.map((r) => r.value.id)).size, 1);
  assert.equal(n(raw, 'SELECT COUNT(*) n FROM task_steps'), 1);
  assert.equal(n(raw, "SELECT step_count n FROM task_runs WHERE id='r1'"), 1);
  await assert.rejects(() => mk('s4', 'different'), (e) => e.code === 'idempotency_conflict');
});

// ---------- S6 ----------

test('S6: maxSteps is enforced and step_count never exceeds max_steps', { skip }, async () => {
  const { raw, repo } = setup();
  await repo.createTaskRun('u1', { id: 'r1', objective: 'o', maxSteps: 2 });
  for (const i of [0, 1]) await repo.createTaskStep('u1', { id: `s${i}`, runId: 'r1', stepOrder: i, description: 'd', type: 'reasoning' });
  await assert.rejects(() => repo.createTaskStep('u1', { id: 's2', runId: 'r1', stepOrder: 2, description: 'd', type: 'reasoning' }), (e) => e.code === 'limit_exceeded');
  assert.equal(n(raw, 'SELECT COUNT(*) n FROM task_steps'), 2);
  assert.equal(n(raw, "SELECT step_count n FROM task_runs WHERE id='r1'"), 2);
});

test('S6: concurrent step creation cannot overshoot max_steps (database-enforced)', { skip }, async () => {
  const { raw, repo } = setup();
  await repo.createTaskRun('u1', { id: 'r1', objective: 'o', maxSteps: 3 });
  const res = await Promise.allSettled([0, 1, 2, 3, 4, 5].map((i) =>
    repo.createTaskStep('u1', { id: `s${i}`, runId: 'r1', stepOrder: i, description: 'd', type: 'reasoning' })));
  assert.equal(res.filter((r) => r.status === 'fulfilled').length, 3);
  for (const r of res.filter((x) => x.status === 'rejected')) assert.equal(r.reason.code, 'limit_exceeded');
  assert.equal(n(raw, 'SELECT COUNT(*) n FROM task_steps'), 3);
  assert.equal(n(raw, "SELECT step_count n FROM task_runs WHERE id='r1'"), 3);
});

test('S6: the database itself rejects raw overshoot (insert beyond limit, step_count > max_steps)', { skip }, async () => {
  const { raw, repo } = setup();
  await repo.createTaskRun('u1', { id: 'r1', objective: 'o', maxSteps: 1 });
  await repo.createTaskStep('u1', { id: 's0', runId: 'r1', description: 'd', type: 'reasoning' });
  assert.throws(() => raw.exec(`INSERT INTO task_steps (user_id,id,run_id,step_order,description,type,status,created_at,updated_at)
    VALUES ('u1','sx','r1',9,'d','reasoning','pending','a','a')`), /max_steps_exceeded/);
  assert.throws(() => raw.exec("UPDATE task_runs SET step_count = 99 WHERE id='r1'"), /max_steps_exceeded/);
  assert.equal(n(raw, 'SELECT COUNT(*) n FROM task_steps'), 1);
});

test('S6: a failed step insert (duplicate id) leaves the counter untouched', { skip }, async () => {
  const { raw, repo } = setup();
  await repo.createTaskRun('u1', { id: 'r1', objective: 'o' });
  await repo.createTaskStep('u1', { id: 's1', runId: 'r1', description: 'd', type: 'reasoning' });
  await assert.rejects(() => repo.createTaskStep('u1', { id: 's1', runId: 'r1', stepOrder: 1, description: 'd2', type: 'reasoning' }), (e) => e.code === 'conflict' && noRawSql(e));
  assert.equal(n(raw, "SELECT step_count n FROM task_runs WHERE id='r1'"), 1);
  assert.equal(n(raw, 'SELECT COUNT(*) n FROM task_steps'), 1);
});

test('S6: run status transition cannot clobber a concurrent step_count increment', { skip }, async () => {
  const { raw, repo } = setup();
  await repo.createTaskRun('u1', { id: 'r1', objective: 'o' });
  await Promise.all([
    repo.transitionTaskRunStatus('u1', 'r1', 'running'),
    repo.createTaskStep('u1', { id: 's1', runId: 'r1', description: 'd', type: 'reasoning' }),
  ]);
  assert.equal(n(raw, "SELECT step_count n FROM task_runs WHERE id='r1'"), 1);
  assert.equal((await repo.getTaskRun('u1', 'r1')).status, 'running');
});

test('S6: retrying an existing idempotent step still works when the budget is exhausted', { skip }, async () => {
  const { repo } = setup();
  await repo.createTaskRun('u1', { id: 'r1', objective: 'o', maxSteps: 1 });
  const mk = (id) => repo.createTaskStep('u1', { id, runId: 'r1', description: 'd', type: 'reasoning', idempotencyKey: 'k' });
  const first = await mk('s1');
  assert.equal((await mk('s2')).id, first.id);
});

// ---------- S7 ----------

test('S7: raw database failures are normalized and never leak SQL text or a cause', { skip }, async () => {
  const boom = { prepare() { return { bind() { return {
    async run() { throw new Error('SQLITE_ERROR: no such table: secret_internal_table'); },
    async first() { throw new Error('SQLITE_BUSY secret'); },
    async all() { throw new Error('D1_ERROR secret'); },
  }; } }; } };
  const repo = createTaskRepository(boom);
  for (const call of [() => repo.createConversation('u1', { id: 'c' }), () => repo.getConversation('u1', 'c'), () => repo.listConversations('u1')]) {
    await assert.rejects(call, (e) => e.code === 'storage_error' && e.message === 'Database operation failed.' && e.cause === undefined);
  }
});

test('S7: duplicate / FK / limit errors map to stable codes without SQL text', { skip }, async () => {
  const { repo } = setup();
  await repo.createConversation('u1', { id: 'c' });
  await assert.rejects(() => repo.createConversation('u1', { id: 'c' }), (e) => e.code === 'conflict' && noRawSql(e));
  await assert.rejects(() => repo.createTaskRun('u1', { id: 'r', conversationId: 'nope', objective: 'o' }), (e) => e.code === 'integrity_error' && noRawSql(e));
});

test('S7: transition patches reject unknown / forbidden fields and malformed values', { skip }, async () => {
  const { raw, repo } = setup();
  await repo.createTaskRun('u1', { id: 'r1', objective: 'o' });
  await repo.createTaskStep('u1', { id: 's1', runId: 'r1', description: 'd', type: 'reasoning' });
  const circular = {}; circular.self = circular;
  const badRun = [{ stepCount: 5 }, { updatedAt: 'x' }, { completedAt: 'x' }, { status: 'completed' }, [], null, 'x'];
  for (const patch of badRun) await assert.rejects(() => repo.transitionTaskRunStatus('u1', 'r1', 'running', patch), (e) => e.code === 'invalid_patch');
  await assert.rejects(() => repo.transitionTaskRunStatus('u1', 'r1', 'running', { error: { code: 'nope', message: 'm', source: 'internal' } }), (e) => e.code === 'invalid_input');
  const badStep = [{ attemptCount: 0 }, { updatedAt: 'x' }, { result: circular }, { result: 'x'.repeat(20000) }, { bogus: 1 }];
  for (const patch of badStep) await assert.rejects(() => repo.transitionTaskStepStatus('u1', 's1', 'running', patch), (e) => e.code === 'invalid_patch');
  assert.equal(n(raw, "SELECT COUNT(*) n FROM task_runs WHERE status != 'pending'"), 0, 'rejected patches change nothing');
  assert.equal(n(raw, "SELECT COUNT(*) n FROM task_steps WHERE status != 'pending'"), 0);
});

test('S7: valid patches are validated, normalized and persisted', { skip }, async () => {
  const { repo } = setup();
  await repo.createTaskRun('u1', { id: 'r1', objective: 'o' });
  await repo.createTaskStep('u1', { id: 's1', runId: 'r1', description: 'd', type: 'reasoning' });
  await repo.transitionTaskStepStatus('u1', 's1', 'running');
  const s = await repo.transitionTaskStepStatus('u1', 's1', 'completed', { result: { ok: true } });
  assert.deepEqual((await repo.getTaskStep('u1', 's1')).result, { ok: true });
  assert.equal(s.status, 'completed');
  await repo.transitionTaskRunStatus('u1', 'r1', 'failed', { error: { code: 'internal_error', message: 'boom', source: 'internal', extra: 'dropped' } });
  assert.deepEqual((await repo.getTaskRun('u1', 'r1')).error, { code: 'internal_error', message: 'boom', source: 'internal', retryable: false });
});

// ---------- C1 ----------

test('C1: listMessages returns the NEWEST N messages in chronological order', { skip }, async () => {
  const { repo } = setup();
  await repo.createConversation('u1', { id: 'c' });
  for (let i = 0; i < 30; i++) {
    await repo.appendMessage('u1', { id: `m${String(i).padStart(2, '0')}`, conversationId: 'c', role: i % 2 ? 'assistant' : 'user', content: `m${i}`, createdAt: `2026-01-01T00:00:${String(i).padStart(2, '0')}.000Z` });
  }
  const def = await repo.listMessages('u1', 'c');
  assert.equal(def.length, 20);
  assert.deepEqual(def.map((m) => m.content), Array.from({ length: 20 }, (_, i) => `m${i + 10}`));
  assert.deepEqual((await repo.listMessages('u1', 'c', { limit: 3 })).map((m) => m.content), ['m27', 'm28', 'm29']);
  assert.equal((await repo.listMessages('u1', 'c', { limit: 500 })).length, 30);
  assert.deepEqual(await repo.listMessages('u2', 'c'), []);
});

test('C1: messages with identical timestamps keep a deterministic order and fewer-than-limit returns all', { skip }, async () => {
  const { repo } = setup();
  await repo.createConversation('u1', { id: 'c' });
  for (const id of ['b', 'a', 'c']) await repo.appendMessage('u1', { id, conversationId: 'c', role: 'user', content: id, createdAt: '2026-01-01T00:00:00.000Z' });
  assert.deepEqual((await repo.listMessages('u1', 'c')).map((m) => m.id), ['a', 'b', 'c']);
  assert.deepEqual((await repo.listMessages('u1', 'c', { limit: 2 })).map((m) => m.id), ['b', 'c']);
});
