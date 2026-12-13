// Tests for migration 0005 terminal-run guards.
//
// Part 1 runs the real migrations on real SQLite (node:sqlite) with PRAGMA foreign_keys=ON.
// Part 2 runs the same guard checks on a REAL local D1 database (workerd via Wrangler) when
// Wrangler is installed. Nothing here contacts Cloudflare; the D1 database is local and temporary.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { startLocalD1, d1Available } from './d1-env.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const sqlOf = (f) => readFileSync(join(ROOT, 'migrations', f), 'utf8');

const FILE_0005 = '0005_agent_runtime_terminal_guards.sql';
const MIGRATION_FILES = [
  '0001_memory_core.sql',
  '0002_agent_runtime.sql',
  '0003_agent_runtime_fixes.sql',
  '0004_agent_runtime_limits.sql',
  FILE_0005,
];

const TERMINAL = ['completed', 'failed', 'cancelled'];
const ACTIVE = ['pending', 'running', 'waiting_approval'];
const TRIGGERS = [
  'trg_task_steps_no_insert_on_terminal_run',
  'trg_task_steps_no_update_on_terminal_run',
  'trg_task_runs_cancel_waiting_steps',
];

const RUN_INSERT = `INSERT INTO task_runs
  (user_id, id, objective, status, max_steps, step_count, created_at, updated_at)
  VALUES (?, ?, 'objective', ?, 20, 0, '2026-12-13T00:00:00.000Z', ?)`;
const STEP_INSERT = `INSERT INTO task_steps
  (user_id, id, run_id, step_order, description, type, status, created_at, updated_at)
  VALUES (?, ?, ?, 0, 'step', 'reasoning', ?, '2026-12-13T00:00:00.000Z', '2026-12-13T00:00:00.000Z')`;
const RUN_UPDATE = 'UPDATE task_runs SET status = ?, updated_at = ? WHERE user_id = ? AND id = ?';
const STEP_UPDATE = 'UPDATE task_steps SET status = ?, updated_at = ? WHERE user_id = ? AND id = ?';

let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {
  DatabaseSync = null;
}
const sqliteSkip = DatabaseSync ? false : 'node:sqlite unavailable (needs Node >= 22.5); real SQLite behaviour NOT verified';

function openSqlite(files = MIGRATION_FILES) {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys = ON');
  for (const f of files) raw.exec(sqlOf(f));
  return raw;
}
const sqliteRun = (raw, sql, ...params) => raw.prepare(sql).run(...params);
const count = (raw, sql, ...params) => Number(raw.prepare(sql).get(...params).n);

function insertRun(raw, user, id, status, updatedAt = '2026-12-13T00:00:00.000Z') {
  return sqliteRun(raw, RUN_INSERT, user, id, status, updatedAt);
}
function insertStep(raw, user, id, runId, status = 'pending') {
  return sqliteRun(raw, STEP_INSERT, user, id, runId, status);
}
function stepStatus(raw, user, id) {
  return raw.prepare('SELECT status s FROM task_steps WHERE user_id = ? AND id = ?').get(user, id)?.s;
}
function triggerNames(raw) {
  return raw.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all().map((r) => r.name);
}

// ---------- migration shape and application ----------

test('0005 is additive and declares the three terminal-run guards', () => {
  const sql = sqlOf(FILE_0005);
  assert.doesNotMatch(sql, /\bDROP\s+TABLE\b|\bALTER\s+TABLE\b|\bDELETE\s+FROM\b/i, '0005 must be trigger-only and additive');
  for (const trigger of TRIGGERS) {
    assert.match(sql, new RegExp(`CREATE\\s+TRIGGER\\s+${trigger}\\b`, 'i'), `${trigger} must be declared`);
  }
  assert.equal((sql.match(/RAISE\(ABORT,\s*'vortex:run_terminal'\)/g) || []).length, 2, 'both step guards must abort with the stable marker');
});

test('0005 applies on a populated 0004 database without changing stored rows', { skip: sqliteSkip }, () => {
  const raw = openSqlite(MIGRATION_FILES.slice(0, 4));
  insertRun(raw, 'u1', 'r1', 'running');
  insertStep(raw, 'u1', 's1', 'r1', 'waiting_approval');
  raw.exec(`INSERT INTO approval_requests
    (user_id, id, run_id, step_id, action_type, risk_level, summary, status, requested_at)
    VALUES ('u1', 'a1', 'r1', 's1', 'x', 'safe_read', 's', 'pending', '2026-12-13T00:00:00.000Z')`);
  const before = {
    runs: count(raw, 'SELECT COUNT(*) n FROM task_runs'),
    steps: count(raw, 'SELECT COUNT(*) n FROM task_steps'),
    approvals: count(raw, 'SELECT COUNT(*) n FROM approval_requests'),
  };

  raw.exec(sqlOf(FILE_0005));

  assert.deepEqual({
    runs: count(raw, 'SELECT COUNT(*) n FROM task_runs'),
    steps: count(raw, 'SELECT COUNT(*) n FROM task_steps'),
    approvals: count(raw, 'SELECT COUNT(*) n FROM approval_requests'),
  }, before);
  assert.deepEqual(raw.prepare('PRAGMA foreign_key_check').all(), []);
  for (const trigger of TRIGGERS) assert.ok(triggerNames(raw).includes(trigger), `${trigger} must exist after 0005`);
});

test('0005 guards are present after the full 0001 -> 0005 migration chain', { skip: sqliteSkip }, () => {
  const raw = openSqlite(MIGRATION_FILES);
  for (const trigger of TRIGGERS) assert.ok(triggerNames(raw).includes(trigger), `${trigger} missing`);
});

// ---------- guard 1: no new step in a terminal run ----------

for (const status of TERMINAL) {
  test(`0005: inserting a step into a ${status} run is rejected`, { skip: sqliteSkip }, () => {
    const raw = openSqlite(MIGRATION_FILES);
    insertRun(raw, 'u1', 'r1', status);

    assert.throws(() => insertStep(raw, 'u1', 's1', 'r1'), /vortex:run_terminal/);
    assert.equal(count(raw, 'SELECT COUNT(*) n FROM task_steps'), 0, 'rejected insert must not create a step');
  });
}

for (const status of ACTIVE) {
  test(`0005: inserting a step into a ${status} run is allowed`, { skip: sqliteSkip }, () => {
    const raw = openSqlite(MIGRATION_FILES);
    insertRun(raw, 'u1', 'r1', status);
    insertStep(raw, 'u1', 's1', 'r1');

    assert.equal(stepStatus(raw, 'u1', 's1'), 'pending');
    assert.equal(count(raw, 'SELECT COUNT(*) n FROM task_steps'), 1);
    assert.equal(count(raw, "SELECT step_count n FROM task_runs WHERE user_id='u1' AND id='r1'"), 1, '0004 counter must still move');
  });
}

// ---------- guard 2: no step status transition inside a terminal run ----------

for (const status of TERMINAL) {
  test(`0005: a step inside a ${status} run cannot move to another status, but may be cancelled`, { skip: sqliteSkip }, () => {
    const raw = openSqlite(MIGRATION_FILES);
    insertRun(raw, 'u1', 'r1', 'running');
    insertStep(raw, 'u1', 's1', 'r1', 'pending');
    sqliteRun(raw, RUN_UPDATE, status, '2026-12-13T01:00:00.000Z', 'u1', 'r1');

    assert.throws(() => sqliteRun(raw, STEP_UPDATE, 'running', '2026-12-13T01:00:00.000Z', 'u1', 's1'), /vortex:run_terminal/);
    assert.equal(stepStatus(raw, 'u1', 's1'), 'pending', 'rejected update must change nothing');

    sqliteRun(raw, STEP_UPDATE, 'cancelled', '2026-12-13T01:00:00.000Z', 'u1', 's1');
    assert.equal(stepStatus(raw, 'u1', 's1'), 'cancelled', 'system cancellation remains allowed');
  });
}

test('0005: a step inside an active run can still be updated', { skip: sqliteSkip }, () => {
  const raw = openSqlite(MIGRATION_FILES);
  insertRun(raw, 'u1', 'r1', 'running');
  insertStep(raw, 'u1', 's1', 'r1', 'pending');

  sqliteRun(raw, STEP_UPDATE, 'running', '2026-12-13T01:00:00.000Z', 'u1', 's1');
  assert.equal(stepStatus(raw, 'u1', 's1'), 'running');
});

// ---------- guard 3: terminal run cancels waiting_approval steps ----------

test('0005: terminal transition cancels only that run\'s waiting_approval steps', { skip: sqliteSkip }, () => {
  const raw = openSqlite(MIGRATION_FILES);
  insertRun(raw, 'u1', 'r1', 'running', '2026-12-13T00:00:00.000Z');
  insertStep(raw, 'u1', 'waiting', 'r1', 'waiting_approval');
  insertStep(raw, 'u1', 'pending', 'r1', 'pending');
  insertStep(raw, 'u1', 'running', 'r1', 'running');
  insertStep(raw, 'u1', 'done', 'r1', 'completed');
  insertStep(raw, 'u1', 'failed', 'r1', 'failed');
  insertRun(raw, 'u1', 'r2', 'running');
  insertStep(raw, 'u1', 'other', 'r2', 'waiting_approval');

  sqliteRun(raw, RUN_UPDATE, 'completed', '2026-12-13T01:00:00.000Z', 'u1', 'r1');

  const row = raw.prepare("SELECT status, completed_at, updated_at FROM task_steps WHERE user_id='u1' AND id='waiting'").get();
  assert.deepEqual({ ...row }, {
    status: 'cancelled',
    completed_at: '2026-12-13T01:00:00.000Z',
    updated_at: '2026-12-13T01:00:00.000Z',
  });
  for (const [id, status] of [['pending', 'pending'], ['running', 'running'], ['done', 'completed'], ['failed', 'failed']]) {
    assert.equal(stepStatus(raw, 'u1', id), status, `${id} must not be touched`);
  }
  assert.equal(stepStatus(raw, 'u1', 'other'), 'waiting_approval', 'another run must not be touched');
});

test('0005: terminal guards are scoped by user, not just run id', { skip: sqliteSkip }, () => {
  const raw = openSqlite(MIGRATION_FILES);
  insertRun(raw, 'u1', 'r1', 'completed');
  insertRun(raw, 'u2', 'r1', 'running');

  insertStep(raw, 'u2', 's1', 'r1');
  assert.equal(stepStatus(raw, 'u2', 's1'), 'pending', "u2's run must not be terminal because u1's is");
  assert.throws(() => insertStep(raw, 'u1', 's2', 'r1'), /vortex:run_terminal/);
});

// ---------- real local D1 ----------

const d1Run = (db, sql, ...params) => db.prepare(sql).bind(...params).run();
const d1First = (db, sql, ...params) => db.prepare(sql).bind(...params).first();

if (!d1Available) {
  test('0005 guards on a real local D1 database', { skip: 'wrangler is not installed (run npm install); D1 behaviour was NOT verified' }, () => {});
} else {
  test('0005 guards on a real local D1 database', async () => {
    const env = await startLocalD1();
    try {
      const db = env.db;

      await d1Run(db, RUN_INSERT, 'u1', 'done', 'completed', '2026-12-13T00:00:00.000Z');
      await assert.rejects(() => d1Run(db, STEP_INSERT, 'u1', 's1', 'done', 'pending'), /run_terminal/);

      await d1Run(db, RUN_INSERT, 'u1', 'live', 'running', '2026-12-13T00:00:00.000Z');
      await d1Run(db, STEP_INSERT, 'u1', 'waiting', 'live', 'waiting_approval');
      await d1Run(db, STEP_INSERT, 'u1', 'pending', 'live', 'pending');
      await d1Run(db, RUN_UPDATE, 'cancelled', '2026-12-13T01:00:00.000Z', 'u1', 'live');

      assert.equal((await d1First(db, "SELECT status s FROM task_steps WHERE user_id='u1' AND id='waiting'")).s, 'cancelled');
      assert.equal((await d1First(db, "SELECT status s FROM task_steps WHERE user_id='u1' AND id='pending'")).s, 'pending');
      await assert.rejects(() => d1Run(db, STEP_UPDATE, 'running', '2026-12-13T01:00:00.000Z', 'u1', 'pending'), /run_terminal/);
      assert.equal((await d1First(db, "SELECT status s FROM task_steps WHERE user_id='u1' AND id='pending'")).s, 'pending');
      assert.equal(Number((await d1First(db, 'SELECT COUNT(*) n FROM task_steps')).n), 2);
    } finally {
      await env.stop();
    }
  });
}
