// Real-SQLite tests for the P1.7.0 agent runtime schema + repository (Phase A remediation).
//
// These run the REAL migrations (0001 -> 0002 -> 0003) on a real SQLite engine (node:sqlite) with
// PRAGMA foreign_keys=ON, and drive the real task-repository through a thin D1-shaped adapter.
//
// LIMITATION: this is SQLite, NOT Cloudflare D1. It does not prove D1/workerd behaviour. A live
// `wrangler d1 migrations apply --local` run is still required (see tests/d1/).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createTaskRepository, TaskStateConflictError } from '../../worker/src/ai/task-repository.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const sqlOf = (f) => readFileSync(join(ROOT, 'migrations', f), 'utf8');

let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {
  DatabaseSync = null;
}
const skip = DatabaseSync ? false : 'node:sqlite unavailable (needs Node >= 22.5); real SQLite behaviour NOT verified';

function openDb(files = ['0001_memory_core.sql', '0002_agent_runtime.sql', '0003_agent_runtime_fixes.sql', '0004_agent_runtime_limits.sql']) {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys = ON');
  for (const f of files) raw.exec(sqlOf(f));
  return raw;
}

// D1-shaped adapter over node:sqlite (prepare().bind().run()/first()/all(), meta.changes).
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
function setup(files) {
  const raw = openDb(files);
  const repo = createTaskRepository(d1(raw), { newId: (p) => `${p}_${++seq}`, now: () => '2026-12-12T12:00:00.000Z' });
  return { raw, repo };
}
const count = (raw, sql, ...p) => Number(raw.prepare(sql).get(...p).n);
const fkClean = (raw) => assert.deepEqual(raw.prepare('PRAGMA foreign_key_check').all(), []);

async function runWithStep(repo, user = 'u1', runId = 'r1', stepId = 's1', { waiting = true } = {}) {
  await repo.createTaskRun(user, { id: runId, objective: 'o' });
  await repo.createTaskStep(user, { id: stepId, runId, description: 'd', type: 'tool_request' });
  if (waiting) await repo.transitionTaskStepStatus(user, stepId, 'waiting_approval');
}
const approvalInput = (o = {}) => ({
  id: 'a1', runId: 'r1', stepId: 's1', actionType: 'memory_write', riskLevel: 'internal_write', summary: 's', ...o,
});

// ---------- Migration sequence ----------

test('SQLite: migrations 0001 -> 0002 -> 0003 apply with foreign_keys=ON and leave integrity clean', { skip }, () => {
  const raw = openDb();
  fkClean(raw);
  const tables = raw.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
  for (const t of ['conversations', 'messages', 'task_runs', 'task_steps', 'approval_requests']) assert.ok(tables.includes(t));
  assert.ok(!tables.some((t) => t.startsWith('_bak_')), 'backup tables must be dropped');
  assert.equal(count(raw, "SELECT COUNT(*) n FROM sqlite_master WHERE type='trigger' AND name='trg_conversations_detach_task_runs'"), 1);
});

test('SQLite: 0003 preserves existing 0002 rows (runs, steps, approvals) and relationships', { skip }, () => {
  const raw = openDb(['0001_memory_core.sql', '0002_agent_runtime.sql']);
  raw.exec(`
    INSERT INTO conversations VALUES ('u1','c1','t','a','a',NULL);
    INSERT INTO task_runs (user_id,id,conversation_id,objective,status,created_at,updated_at) VALUES ('u1','r1','c1','o','running','a','a');
    INSERT INTO task_runs (user_id,id,objective,status,created_at,updated_at) VALUES ('u2','r2','o','pending','a','a');
    INSERT INTO task_steps (user_id,id,run_id,step_order,description,type,status,created_at,updated_at) VALUES ('u1','s1','r1',0,'d','tool_request','waiting_approval','a','a');
    INSERT INTO approval_requests (user_id,id,run_id,step_id,action_type,risk_level,summary,status,requested_at) VALUES ('u1','a1','r1','s1','x','safe_read','s','pending','a');
  `);
  raw.exec(sqlOf('0003_agent_runtime_fixes.sql'));
  assert.equal(count(raw, 'SELECT COUNT(*) n FROM task_runs'), 2);
  assert.equal(count(raw, 'SELECT COUNT(*) n FROM task_steps'), 1);
  assert.equal(count(raw, 'SELECT COUNT(*) n FROM approval_requests'), 1);
  assert.equal(raw.prepare("SELECT conversation_id c FROM task_runs WHERE id='r1'").get().c, 'c1');
  assert.equal(raw.prepare("SELECT status s FROM task_runs WHERE id='r1'").get().s, 'running');
  fkClean(raw);
});

test('SQLite: 0003 applies on an empty 0002 database', { skip }, () => {
  fkClean(openDb(['0001_memory_core.sql', '0002_agent_runtime.sql', '0003_agent_runtime_fixes.sql']));
});

// ---------- D1: conversation deletion ----------

test('SQLite D1-fix: deleting a conversation WITHOUT runs works and cascades messages', { skip }, async () => {
  const { raw, repo } = setup();
  await repo.createConversation('u1', { id: 'c1' });
  await repo.appendMessage('u1', { id: 'm1', conversationId: 'c1', role: 'user', content: 'hi' });
  assert.equal(await repo.deleteConversation('u1', 'c1'), true);
  assert.equal(count(raw, 'SELECT COUNT(*) n FROM messages'), 0);
  assert.equal(await repo.deleteConversation('u1', 'c1'), false);
  fkClean(raw);
});

test('SQLite D1-fix: deleting a conversation WITH one run detaches it, never deletes it, never nulls user_id', { skip }, async () => {
  const { raw, repo } = setup();
  await repo.createConversation('u1', { id: 'c1' });
  await repo.createTaskRun('u1', { id: 'r1', conversationId: 'c1', objective: 'o' });
  await repo.createTaskStep('u1', { id: 's1', runId: 'r1', description: 'd', type: 'reasoning' });
  assert.equal(await repo.deleteConversation('u1', 'c1'), true);
  const run = await repo.getTaskRun('u1', 'r1');
  assert.ok(run, 'run must survive');
  assert.equal(run.userId, 'u1');
  assert.equal(run.conversationId, null);
  assert.equal((await repo.listTaskSteps('u1', 'r1')).length, 1, 'steps must survive');
  fkClean(raw);
});

test('SQLite D1-fix: multiple runs on one conversation are all detached; other users and conversations untouched', { skip }, async () => {
  const { raw, repo } = setup();
  await repo.createConversation('u1', { id: 'c1' });
  await repo.createConversation('u1', { id: 'c2' });
  await repo.createConversation('u2', { id: 'c1' }); // same conversation id, different user
  for (const id of ['r1', 'r2', 'r3']) await repo.createTaskRun('u1', { id, conversationId: 'c1', objective: 'o' });
  await repo.createTaskRun('u1', { id: 'r4', conversationId: 'c2', objective: 'o' });
  await repo.createTaskRun('u2', { id: 'r5', conversationId: 'c1', objective: 'o' });

  assert.equal(await repo.deleteConversation('u1', 'c1'), true);
  for (const id of ['r1', 'r2', 'r3']) {
    const r = await repo.getTaskRun('u1', id);
    assert.equal(r.conversationId, null);
    assert.equal(r.userId, 'u1');
  }
  assert.equal((await repo.getTaskRun('u1', 'r4')).conversationId, 'c2');
  assert.equal((await repo.getTaskRun('u2', 'r5')).conversationId, 'c1', "u2's run must not be detached by u1's delete");
  assert.ok(await repo.getConversation('u2', 'c1'));
  assert.equal(count(raw, 'SELECT COUNT(*) n FROM task_runs'), 5);
  fkClean(raw);
});

test('SQLite D1-fix: raw SQL delete (not via repository) also works; FK still rejects cross-user and dangling refs', { skip }, async () => {
  const { raw, repo } = setup();
  await repo.createConversation('u1', { id: 'c1' });
  await repo.createTaskRun('u1', { id: 'r1', conversationId: 'c1', objective: 'o' });
  raw.exec("DELETE FROM conversations WHERE user_id='u1' AND id='c1'");
  assert.equal(raw.prepare("SELECT conversation_id c FROM task_runs WHERE id='r1'").get().c, null);

  await repo.createConversation('u1', { id: 'c9' });
  // Phase B S7: the database rejects these, and the caller sees a normalized error (no raw SQL text).
  const integrity = (e) => e.code === 'integrity_error' && !/FOREIGN KEY|constraint/i.test(e.message);
  await assert.rejects(() => repo.createTaskRun('u2', { id: 'rx', conversationId: 'c9', objective: 'o' }), integrity);
  await assert.rejects(() => repo.createTaskRun('u1', { id: 'ry', conversationId: 'nope', objective: 'o' }), integrity);
  fkClean(raw);
});

test('SQLite: deleting a run still cascades its steps and approvals', { skip }, async () => {
  const { raw, repo } = setup();
  await runWithStep(repo);
  await repo.createApprovalRequest('u1', approvalInput());
  raw.exec("DELETE FROM task_runs WHERE user_id='u1' AND id='r1'");
  assert.equal(count(raw, 'SELECT COUNT(*) n FROM task_steps'), 0);
  assert.equal(count(raw, 'SELECT COUNT(*) n FROM approval_requests'), 0);
  fkClean(raw);
});

// ---------- D2: approval run/step consistency enforced by the database ----------

test('SQLite D2: DB itself rejects an approval whose step belongs to another run', { skip }, async () => {
  const { raw, repo } = setup();
  await runWithStep(repo, 'u1', 'rA', 'sA');
  await repo.createTaskRun('u1', { id: 'rB', objective: 'o' });
  const ins = (user, run, step) => raw.prepare(
    `INSERT INTO approval_requests (user_id,id,run_id,step_id,action_type,risk_level,summary,status,requested_at)
     VALUES (?, ?, ?, ?, 'x','safe_read','s','pending','a')`,
  ).run(user, `ap_${++seq}`, run, step);
  assert.throws(() => ins('u1', 'rB', 'sA'), /FOREIGN KEY/, 'step sA belongs to rA, not rB');
  assert.throws(() => ins('u2', 'rA', 'sA'), /FOREIGN KEY/, 'cross-user reference');
  assert.doesNotThrow(() => ins('u1', 'rA', 'sA'));
  fkClean(raw);
});

test('SQLite D2: repository surfaces mismatched run/step as an error', { skip }, async () => {
  const { repo } = setup();
  await runWithStep(repo, 'u1', 'rA', 'sA');
  await repo.createTaskRun('u1', { id: 'rB', objective: 'o' });
  await assert.rejects(() => repo.createApprovalRequest('u1', approvalInput({ runId: 'rB', stepId: 'sA' })));
});

// ---------- S1: safe initial states ----------

test('SQLite S1: createApprovalRequest is always pending and ignores caller decision metadata', { skip }, async () => {
  const { raw, repo } = setup();
  await runWithStep(repo);
  const a = await repo.createApprovalRequest('u1', approvalInput({
    status: 'approved', decidedBy: 'attacker', decidedAt: '2000-01-01T00:00:00Z',
  }));
  assert.equal(a.status, 'pending');
  assert.equal(a.decidedBy, null);
  assert.equal(a.decidedAt, null);
  const row = raw.prepare("SELECT status, decided_by, decided_at FROM approval_requests WHERE id='a1'").get();
  assert.deepEqual({ ...row }, { status: 'pending', decided_by: null, decided_at: null });
});

test('SQLite S1: createTaskRun / createTaskStep cannot be created in non-initial states', { skip }, async () => {
  const { raw, repo } = setup();
  for (const status of ['completed', 'failed', 'cancelled', 'running', 'waiting_approval']) {
    const r = await repo.createTaskRun('u1', {
      id: `r_${status}`, objective: 'o', status, stepCount: 5, startedAt: 'x', completedAt: 'y', error: { code: 'internal_error', message: 'm', source: 'internal' },
    });
    assert.equal(r.status, 'pending');
    assert.equal(r.stepCount, 0);
    assert.equal(r.startedAt, null);
    assert.equal(r.completedAt, null);
    assert.equal(r.error, null);
    const s = await repo.createTaskStep('u1', {
      id: `s_${status}`, runId: r.id, description: 'd', type: 'reasoning', status, attemptCount: 3, result: { x: 1 }, startedAt: 'x', completedAt: 'y',
    });
    assert.equal(s.status, 'pending');
    assert.equal(s.attemptCount, 0);
    assert.equal(s.result, null);
  }
  assert.equal(count(raw, "SELECT COUNT(*) n FROM task_runs WHERE status != 'pending'"), 0);
  assert.equal(count(raw, "SELECT COUNT(*) n FROM task_steps WHERE status != 'pending'"), 0);
});

// ---------- S2: decision identity ----------

test('SQLite S2: decision identity is the authenticated uid; caller-supplied identity/time cannot override it', { skip }, async () => {
  const { raw, repo } = setup();
  await runWithStep(repo);
  await repo.createApprovalRequest('u1', approvalInput());
  // Extra (legacy) 4th argument must be ignored entirely.
  const d = await repo.decideApprovalRequest('u1', 'a1', 'approved', { decidedBy: 'admin@other', decidedAt: '1999-01-01T00:00:00Z' });
  assert.equal(d.decidedBy, 'u1');
  assert.equal(d.decidedAt, '2026-12-12T12:00:00.000Z');
  const row = raw.prepare("SELECT decided_by, decided_at FROM approval_requests WHERE id='a1'").get();
  assert.equal(row.decided_by, 'u1');
  assert.equal(row.decided_at, '2026-12-12T12:00:00.000Z');
});

test('SQLite S2: another user cannot decide an approval', { skip }, async () => {
  const { repo } = setup();
  await runWithStep(repo);
  await repo.createApprovalRequest('u1', approvalInput());
  assert.equal(await repo.decideApprovalRequest('u2', 'a1', 'approved'), null);
  assert.equal((await repo.getApprovalRequest('u1', 'a1')).status, 'pending');
});

// ---------- S3: conflicts are reported, never reported as success ----------

test('SQLite S3: simultaneous approve/deny — exactly one wins, the loser gets a conflict, persisted state matches the winner', { skip }, async () => {
  const { repo } = setup();
  await runWithStep(repo);
  await repo.createApprovalRequest('u1', approvalInput());
  const res = await Promise.allSettled([
    repo.decideApprovalRequest('u1', 'a1', 'approved'),
    repo.decideApprovalRequest('u1', 'a1', 'denied'),
  ]);
  const ok = res.filter((r) => r.status === 'fulfilled');
  const bad = res.filter((r) => r.status === 'rejected');
  assert.equal(ok.length, 1, 'exactly one decision may succeed');
  assert.equal(bad.length, 1);
  assert.ok(bad[0].reason instanceof TaskStateConflictError);
  assert.equal(bad[0].reason.code, 'state_conflict');
  assert.equal((await repo.getApprovalRequest('u1', 'a1')).status, ok[0].value.status);
});

test('SQLite S3: competing completed/cancelled run transitions — one conflict, persisted matches winner', { skip }, async () => {
  const { repo } = setup();
  await repo.createTaskRun('u1', { id: 'r1', objective: 'o' });
  await repo.transitionTaskRunStatus('u1', 'r1', 'running');
  const res = await Promise.allSettled([
    repo.transitionTaskRunStatus('u1', 'r1', 'completed'),
    repo.transitionTaskRunStatus('u1', 'r1', 'cancelled'),
  ]);
  const ok = res.filter((r) => r.status === 'fulfilled');
  assert.equal(ok.length, 1);
  assert.ok(res.find((r) => r.status === 'rejected').reason instanceof TaskStateConflictError);
  assert.equal((await repo.getTaskRun('u1', 'r1')).status, ok[0].value.status);
});

test('SQLite S3: competing step transitions — one conflict, persisted matches winner', { skip }, async () => {
  const { repo } = setup();
  await runWithStep(repo);
  await repo.transitionTaskStepStatus('u1', 's1', 'running');
  const res = await Promise.allSettled([
    repo.transitionTaskStepStatus('u1', 's1', 'completed', { result: { a: 1 } }),
    repo.transitionTaskStepStatus('u1', 's1', 'failed'),
  ]);
  const ok = res.filter((r) => r.status === 'fulfilled');
  assert.equal(ok.length, 1);
  assert.ok(res.find((r) => r.status === 'rejected').reason instanceof TaskStateConflictError);
  assert.equal((await repo.getTaskStep('u1', 's1')).status, ok[0].value.status);
});

test('SQLite S3: sequential invalid transitions are still rejected by the state machine', { skip }, async () => {
  const { repo } = setup();
  await repo.createTaskRun('u1', { id: 'r1', objective: 'o' });
  await repo.transitionTaskRunStatus('u1', 'r1', 'running');
  await repo.transitionTaskRunStatus('u1', 'r1', 'completed');
  await assert.rejects(() => repo.transitionTaskRunStatus('u1', 'r1', 'running'), /invalid task_run transition/);
  await assert.rejects(() => repo.transitionTaskRunStatus('u1', 'r1', 'pending'), /invalid task_run transition/);
});

test('SQLite: user isolation still holds against the real schema', { skip }, async () => {
  const { repo } = setup();
  await runWithStep(repo);
  assert.equal(await repo.getTaskRun('u2', 'r1'), null);
  assert.deepEqual(await repo.listTaskRuns('u2'), []);
  assert.equal(await repo.transitionTaskRunStatus('u2', 'r1', 'running'), null);
  await assert.rejects(() => repo.createTaskStep('u2', { runId: 'r1', description: 'd', type: 'reasoning' }), /not found/);
});
