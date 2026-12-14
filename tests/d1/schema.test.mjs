// R2: schema inventory and migration-chain audit on a REAL local D1 database
// (workerd via Wrangler). Nothing here contacts Cloudflare; the database is local
// and temporary.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { startLocalD1, d1Available } from './d1-env.mjs';

const MIGRATIONS = [
  '0001_memory_core.sql',
  '0002_agent_runtime.sql',
  '0003_agent_runtime_fixes.sql',
  '0004_agent_runtime_limits.sql',
  '0005_agent_runtime_terminal_guards.sql',
  '0006_planner_schema.sql',
];

const TABLES = [
  'memories', 'memory_relations', 'memory_audit',
  'conversations', 'messages',
  'task_runs', 'task_steps', 'approval_requests',
  'goals', 'tasks', 'events', 'habits', 'habit_entries',
];

const INDEXES = [
  'idx_memories_list', 'idx_memories_hash', 'idx_memories_key',
  'idx_memories_sensitivity', 'idx_memories_expiry', 'idx_memories_supersedes',
  'idx_relations_to', 'idx_audit_user_at', 'idx_audit_memory',
  'idx_conversations_list', 'idx_messages_conversation',
  'idx_task_runs_list', 'idx_task_runs_conversation', 'idx_task_runs_idempotency',
  'idx_task_steps_run', 'idx_task_steps_idempotency',
  'idx_approvals_pending', 'idx_approvals_run',
  'idx_goals_user', 'idx_goals_parent',
  'idx_tasks_user_date', 'idx_tasks_goal',
  'idx_events_user_range', 'idx_habits_user',
];

const TRIGGERS = [
  'trg_conversations_detach_task_runs',
  'trg_task_steps_limit',
  'trg_task_steps_count',
  'trg_task_runs_step_count_cap',
  'trg_task_runs_cancel_pending_approvals',
  'trg_task_steps_no_insert_on_terminal_run',
  'trg_task_steps_no_update_on_terminal_run',
  'trg_task_runs_cancel_waiting_steps',
];

const COLUMNS = {
  memories: [
    'user_id', 'id', 'type', 'key', 'title', 'content', 'data', 'tags', 'status', 'verification',
    'confidence', 'sensitivity', 'sensitivity_tags', 'source', 'created_by', 'provenance',
    'content_hash', 'version', 'supersedes_id', 'superseded_by_id', 'created_at', 'updated_at',
    'observed_at', 'expires_at', 'archived_at', 'confirmed_at',
  ],
  memory_relations: ['user_id', 'id', 'from_id', 'to_id', 'relation', 'created_at'],
  memory_audit: ['user_id', 'id', 'memory_id', 'action', 'actor', 'request_id', 'at', 'details'],
  conversations: ['user_id', 'id', 'title', 'created_at', 'updated_at', 'archived_at'],
  messages: [
    'user_id', 'id', 'conversation_id', 'role', 'content', 'provider', 'model', 'request_id', 'created_at',
  ],
  task_runs: [
    'user_id', 'id', 'conversation_id', 'request_id', 'objective', 'status', 'idempotency_key',
    'max_steps', 'step_count', 'deadline_ms', 'error_json', 'created_at', 'updated_at',
    'started_at', 'completed_at', 'request_fingerprint',
  ],
  task_steps: [
    'user_id', 'id', 'run_id', 'step_order', 'description', 'type', 'status', 'risk_level',
    'tool_type', 'parameters_json', 'result_json', 'error_json', 'depends_on_json',
    'attempt_count', 'max_attempts', 'idempotency_key', 'created_at', 'updated_at',
    'started_at', 'completed_at', 'request_fingerprint',
  ],
  approval_requests: [
    'user_id', 'id', 'run_id', 'step_id', 'action_type', 'risk_level', 'summary',
    'parameters_json', 'status', 'requested_at', 'expires_at', 'decided_at', 'decided_by',
  ],
  goals: [
    'user_id', 'id', 'parent_id', 'level', 'title', 'period_start', 'period_end',
    'status', 'created_at', 'updated_at',
  ],
  tasks: [
    'user_id', 'id', 'title', 'notes', 'status', 'priority', 'goal_id', 'is_inbox',
    'scheduled_date', 'start_at', 'ends_at', 'estimate_minutes', 'due_at', 'completed_at',
    'created_at', 'updated_at',
  ],
  events: [
    'user_id', 'id', 'title', 'starts_at', 'ends_at', 'all_day', 'location', 'goal_id',
    'recurrence', 'created_at', 'updated_at',
  ],
  habits: [
    'user_id', 'id', 'goal_id', 'title', 'cadence', 'target_per_period', 'status',
    'created_at', 'updated_at',
  ],
  habit_entries: ['user_id', 'habit_id', 'entry_date', 'done_at'],
};

const namesOf = async (db, type) => {
  const { results } = await db.prepare(
    `SELECT name FROM sqlite_master WHERE type = ? AND name NOT LIKE 'sqlite_%' ORDER BY name`,
  ).bind(type).all();
  return results.map((row) => row.name);
};

const columnsOf = async (db, table) => {
  const { results } = await db.prepare(`PRAGMA table_info(${table})`).all();
  return results.map((row) => row.name);
};

const fkTablesOf = async (db, table) => {
  const { results } = await db.prepare(`PRAGMA foreign_key_list(${table})`).all();
  return results.map((row) => row.table);
};

if (!d1Available) {
  test('R2 local D1 schema audit', { skip: 'wrangler is not installed (run npm install); D1 schema was NOT verified' }, () => {});
} else {
  let env;
  before(async () => { env = await startLocalD1(); });
  after(async () => { await env?.stop(); });

  test('R2: 0001 -> 0005 are recorded once and a second apply is a no-op', async () => {
    const { results } = await env.db.prepare('SELECT name FROM d1_migrations ORDER BY id').all();
    assert.deepEqual(results.map((row) => row.name), MIGRATIONS);
    assert.match(env.secondRunOutput, /No migrations to apply|no migrations|up to date/i);
  });

  test('R2: every expected table exists and no 0003 backup table remains', async () => {
    const tables = await namesOf(env.db, 'table');
    for (const table of TABLES) assert.ok(tables.includes(table), `${table} must exist`);
    assert.ok(!tables.some((name) => name.startsWith('_bak_')), `backup tables must be dropped: ${tables.join(', ')}`);
  });

  test('R2: every table has all columns declared by 0001 -> 0005', async () => {
    for (const [table, expected] of Object.entries(COLUMNS)) {
      const actual = await columnsOf(env.db, table);
      for (const column of expected) assert.ok(actual.includes(column), `${table}.${column} must exist`);
    }
  });

  test('R2: 0004 fingerprint columns are present on runs and steps', async () => {
    assert.ok((await columnsOf(env.db, 'task_runs')).includes('request_fingerprint'));
    assert.ok((await columnsOf(env.db, 'task_steps')).includes('request_fingerprint'));
  });

  test('R2: every expected index exists', async () => {
    const indexes = await namesOf(env.db, 'index');
    for (const index of INDEXES) assert.ok(indexes.includes(index), `${index} must exist`);
  });

  test('R2: every expected trigger exists (0003, 0004 and 0005)', async () => {
    const triggers = await namesOf(env.db, 'trigger');
    for (const trigger of TRIGGERS) assert.ok(triggers.includes(trigger), `${trigger} must exist`);
  });

  test('R2: composite foreign keys from 0003 are present', async () => {
    assert.ok((await fkTablesOf(env.db, 'messages')).includes('conversations'));
    assert.ok((await fkTablesOf(env.db, 'task_steps')).includes('task_runs'));
    assert.ok((await fkTablesOf(env.db, 'approval_requests')).includes('task_runs'));
    assert.ok((await fkTablesOf(env.db, 'approval_requests')).includes('task_steps'));
  });

  test('R2: the migrated database has no foreign-key violations', async () => {
    const { results } = await env.db.prepare('PRAGMA foreign_key_check').all();
    assert.deepEqual(results, []);
  });

  test('R4: planner tables enforce user isolation and value constraints', async () => {
    const insertGoal = (userId, id, parentId = null) => env.db.prepare(
      `INSERT INTO goals (user_id, id, parent_id, level, title, period_start, period_end, status, created_at, updated_at)
       VALUES (?, ?, ?, 'year', 'Goal', '2026-01-01', '2026-12-31', 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    ).bind(userId, id, parentId).run();

    await insertGoal('u1', 'g1');
    await insertGoal('u2', 'g1');
    // Composite primary key: the same goal id belongs to exactly one user.
    await assert.rejects(() => insertGoal('u1', 'g1'), /UNIQUE|PRIMARY KEY/i);
    // A goal cannot be its own parent.
    await assert.rejects(() => insertGoal('u1', 'g2', 'g2'), /CHECK constraint failed|constraint/i);

    const insertTask = (priority) => env.db.prepare(
      `INSERT INTO tasks (user_id, id, title, status, priority, is_inbox, created_at, updated_at)
       VALUES ('u1', 't' || ?, 'Task', 'todo', ?, 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    ).bind(priority, priority).run();
    await insertTask(1);
    await assert.rejects(() => insertTask(4), /CHECK constraint failed|constraint/i);
    await assert.rejects(() => insertTask(0), /CHECK constraint failed|constraint/i);

    // A task may not reference another user's goal (composite FK).
    await insertGoal('u1', 'g-private');
    await assert.rejects(() => env.db.prepare(
      `INSERT INTO tasks (user_id, id, title, status, goal_id, is_inbox, created_at, updated_at)
       VALUES ('u2', 't-other', 'Task', 'todo', 'g-private', 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    ).run(), /FOREIGN KEY constraint failed|constraint/i);
  });

  test('R4: habit entries are unique per user, habit and date', async () => {
    await env.db.prepare(
      `INSERT INTO habits (user_id, id, title, cadence, target_per_period, status, created_at, updated_at)
       VALUES ('u1', 'h1', 'Train', 'weekly', 3, 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    ).run();
    const entry = () => env.db.prepare(
      `INSERT INTO habit_entries (user_id, habit_id, entry_date, done_at) VALUES ('u1', 'h1', '2026-01-05', '2026-01-05T10:00:00.000Z')`,
    ).run();
    await entry();
    await assert.rejects(entry, /UNIQUE|PRIMARY KEY/i);
  });
}
