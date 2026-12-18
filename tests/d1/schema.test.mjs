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
  '0007_notifications.sql',
  '0008_tools.sql',
  '0009_google_drive.sql',
  '0010_voice.sql',
  '0011_voice_cache_gemini.sql',
  '0012_drive_full_scope.sql',
];

const TABLES = [
  'memories', 'memory_relations', 'memory_audit',
  'conversations', 'messages',
  'task_runs', 'task_steps', 'approval_requests',
  'goals', 'tasks', 'events', 'habits', 'habit_entries',
  'notification_settings', 'push_subscriptions', 'notification_log', 'notification_proposals',
  'tool_actions',
  'google_drive_connections',
  'voice_audio_cache',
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
  'idx_push_subscriptions_user', 'idx_notification_log_user_date', 'idx_notification_proposals_user',
  'idx_tool_actions_user', 'idx_tool_actions_run',
  'idx_drive_connections_active',
  'idx_voice_audio_cache_expiry',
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
  notification_settings: [
    'user_id', 'timezone', 'briefing_enabled', 'briefing_weekday_times', 'briefing_sections',
    'weekly_review_enabled', 'weekly_review_time', 'monthly_review_enabled', 'yearly_review_enabled',
    'review_time', 'daily_cap', 'quiet_start', 'quiet_end', 'weather_place', 'weather_lat',
    'weather_lon', 'created_at', 'updated_at',
  ],
  push_subscriptions: [
    'user_id', 'id', 'endpoint', 'p256dh', 'auth', 'user_agent', 'created_at', 'updated_at',
    'last_success_at', 'failure_count', 'disabled_at',
  ],
  notification_log: ['user_id', 'id', 'kind', 'local_date', 'slot', 'dedupe_key', 'status', 'sent_at', 'created_at'],
  notification_proposals: [
    'user_id', 'id', 'task_id', 'kind', 'from_date', 'to_date', 'reason', 'status',
    'created_at', 'updated_at',
  ],
  tool_actions: [
    'user_id', 'id', 'run_id', 'step_id', 'tool_type', 'risk_level', 'status', 'summary',
    'parameters_json', 'result_json', 'undo_json', 'idempotency_key', 'created_at', 'undone_at',
  ],
  google_drive_connections: [
    'user_id', 'id', 'refresh_token_ciphertext', 'refresh_token_iv', 'scope',
    'created_at', 'updated_at', 'revoked_at',
  ],
  voice_audio_cache: [
    'user_id', 'cache_key', 'provider', 'voice', 'mime_type', 'audio_base64',
    'byte_length', 'created_at', 'expires_at',
  ],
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

  test('R2: every migration 0001 -> 0012 is recorded once and a second apply is a no-op', async () => {
    const { results } = await env.db.prepare('SELECT name FROM d1_migrations ORDER BY id').all();
    assert.deepEqual(results.map((row) => row.name), MIGRATIONS);
    assert.match(env.secondRunOutput, /No migrations to apply|no migrations|up to date/i);
  });

  test('R2: every expected table exists and no 0003 backup table remains', async () => {
    const tables = await namesOf(env.db, 'table');
    for (const table of TABLES) assert.ok(tables.includes(table), `${table} must exist`);
    assert.ok(!tables.some((name) => name.startsWith('_bak_')), `backup tables must be dropped: ${tables.join(', ')}`);
  });

  test('R2: every table has all columns declared by 0001 -> 0010', async () => {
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

  test('R5: notification settings default to the approved schedule and reject invalid values', async () => {
    const insert = (userId, column = null, value = null) => env.db.prepare(
      `INSERT INTO notification_settings (user_id, created_at, updated_at${column ? `, ${column}` : ''})
       VALUES (?, '2026-12-14T00:00:00.000Z', '2026-12-14T00:00:00.000Z'${column ? ', ?' : ''})`,
    ).bind(userId, ...(column ? [value] : [])).run();

    await insert('u1');
    const row = await env.db.prepare('SELECT * FROM notification_settings WHERE user_id = ?').bind('u1').first();
    assert.equal(row.timezone, 'Africa/Algiers');
    assert.equal(row.briefing_enabled, 1);
    assert.equal(row.daily_cap, 4);
    assert.equal(row.quiet_start, '22:00');
    assert.equal(row.quiet_end, '06:00');
    assert.equal(row.weekly_review_time, '18:00');
    assert.equal(JSON.parse(row.briefing_weekday_times)['6'], '06:00');
    assert.deepEqual(JSON.parse(row.briefing_sections), ['priorities', 'events', 'habits', 'weather', 'inbox']);

    await assert.rejects(() => insert('u1'), /UNIQUE|PRIMARY KEY/i, 'one settings row per user');
    await assert.rejects(() => insert('u2', 'daily_cap', 0), /CHECK constraint failed|constraint/i);
    await assert.rejects(() => insert('u3', 'daily_cap', 21), /CHECK constraint failed|constraint/i);
    await assert.rejects(() => insert('u4', 'briefing_sections', 'not-json'), /CHECK constraint failed|constraint/i);
  });

  test('R5: push endpoints are unique per user and failures start at zero', async () => {
    const insert = (userId, id, endpoint) => env.db.prepare(
      `INSERT INTO push_subscriptions (user_id, id, endpoint, p256dh, auth, created_at, updated_at)
       VALUES (?, ?, ?, 'p256dh', 'auth', '2026-12-14T00:00:00.000Z', '2026-12-14T00:00:00.000Z')`,
    ).bind(userId, id, endpoint).run();

    await insert('u1', 's1', 'https://push.example/abc');
    await assert.rejects(() => insert('u1', 's2', 'https://push.example/abc'), /UNIQUE|PRIMARY KEY/i);
    await insert('u2', 's3', 'https://push.example/abc');
    const row = await env.db.prepare("SELECT failure_count, disabled_at FROM push_subscriptions WHERE user_id = 'u1' AND id = 's1'").first();
    assert.equal(row.failure_count, 0);
    assert.equal(row.disabled_at, null);
  });

  test('R5: the send log stops duplicate sends per user and per dedupe key', async () => {
    const insert = (userId, id, dedupeKey, kind = 'briefing') => env.db.prepare(
      `INSERT INTO notification_log (user_id, id, kind, local_date, slot, dedupe_key, status, sent_at, created_at)
       VALUES (?, ?, ?, '2026-12-14', '06:00', ?, 'sent', '2026-12-14T05:00:00.000Z', '2026-12-14T05:00:00.000Z')`,
    ).bind(userId, id, kind, dedupeKey).run();

    await insert('u1', 'n1', 'briefing:2026-12-14:06:00');
    await assert.rejects(() => insert('u1', 'n2', 'briefing:2026-12-14:06:00'), /UNIQUE|PRIMARY KEY/i);
    await insert('u2', 'n3', 'briefing:2026-12-14:06:00');
    await assert.rejects(() => insert('u1', 'n4', 'x', 'spam'), /CHECK constraint failed|constraint/i);
    await assert.rejects(() => insert('u1', 'n5', 'y', 'briefing').then(() => env.db.prepare(
      "UPDATE notification_log SET status = 'unknown' WHERE user_id = 'u1' AND id = 'n5'",
    ).run()), /CHECK constraint failed|constraint/i);
  });

  test('R6: tool actions are user scoped, replay safe and undo safe', async () => {
    const insert = (userId, id, key = null, status = 'executed') => env.db.prepare(
      `INSERT INTO tool_actions (user_id, id, tool_type, risk_level, status, summary, parameters_json, idempotency_key, created_at)
       VALUES (?, ?, 'task_create', 'internal_write', ?, 'Create task', '{}', ?, '2026-12-14T00:00:00.000Z')`,
    ).bind(userId, id, status, key).run();

    await insert('u1', 'a1', 'key-1');
    await assert.rejects(() => insert('u1', 'a2', 'key-1'), /UNIQUE|PRIMARY KEY/i, 'replay guard');
    await insert('u2', 'a1', 'key-1');
    await assert.rejects(() => insert('u1', 'a3', null, 'unknown'), /CHECK constraint failed|constraint/i);
    await assert.rejects(() => env.db.prepare(
      `INSERT INTO tool_actions (user_id, id, tool_type, risk_level, status, summary, parameters_json, created_at)
       VALUES ('u1', 'a4', 'task_create', 'internal_write', 'executed', 'Bad JSON', 'not-json', '2026-12-14T00:00:00.000Z')`,
    ).run(), /CHECK constraint failed|constraint/i);
    await assert.rejects(() => env.db.prepare(
      `UPDATE tool_actions SET undone_at = '2026-12-14T01:00:00.000Z' WHERE user_id = 'u1' AND id = 'a1'`,
    ).run(), /CHECK constraint failed|constraint/i, 'undone_at requires status undone');
  });

  test('R5: proposals are user scoped and disappear with their task', async () => {
    await env.db.prepare(
      `INSERT INTO tasks (user_id, id, title, status, is_inbox, created_at, updated_at)
       VALUES ('u1', 't1', 'Train', 'todo', 0, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
    ).run();
    const insert = (userId, id) => env.db.prepare(
      `INSERT INTO notification_proposals (user_id, id, task_id, kind, from_date, to_date, reason, created_at, updated_at)
       VALUES (?, ?, 't1', 'reschedule', '2026-12-14', '2026-12-19', 'missed twice', '2026-12-14T00:00:00.000Z', '2026-12-14T00:00:00.000Z')`,
    ).bind(userId, id).run();

    await insert('u1', 'p1');
    await assert.rejects(() => insert('u2', 'p2'), /FOREIGN KEY constraint failed|constraint/i, 'cross-user task reference');
    await assert.rejects(() => insert('u1', 'p3').then(() => env.db.prepare(
      "UPDATE notification_proposals SET to_date = '2026-12-14' WHERE user_id = 'u1' AND id = 'p3'",
    ).run()), /CHECK constraint failed|constraint/i);
    await env.db.prepare("DELETE FROM tasks WHERE user_id = 'u1' AND id = 't1'").run();
    const row = await env.db.prepare("SELECT COUNT(*) AS n FROM notification_proposals WHERE user_id = 'u1'").first();
    assert.equal(Number(row.n), 0);
  });

  test('R7: drive connections are user scoped, single-active and scope restricted', async () => {
    const insert = (userId, id, scope = 'https://www.googleapis.com/auth/drive', revokedAt = null) => env.db.prepare(
      `INSERT INTO google_drive_connections
         (user_id, id, refresh_token_ciphertext, refresh_token_iv, scope, created_at, updated_at, revoked_at)
       VALUES (?, ?, 'ciphertext-value-1234', 'iv-value-1234', ?, '2026-12-15T00:00:00.000Z', '2026-12-15T00:00:00.000Z', ?)`,
    ).bind(userId, id, scope, revokedAt).run();

    await insert('u1', 'conn-1');
    // One active connection per user.
    await assert.rejects(() => insert('u1', 'conn-2'), /UNIQUE|PRIMARY KEY/i);
    // Same id belongs to each user separately.
    await insert('u2', 'conn-1');
    // Legacy drive.file stays allowed so old tokens can prompt a reconnect;
    // other scopes are refused.
    await insert('u3', 'conn-3', 'https://www.googleapis.com/auth/drive.file');
    await assert.rejects(
      () => insert('u5', 'conn-5', 'https://www.googleapis.com/auth/drive.readonly'),
      /CHECK constraint failed|constraint/i,
    );
    // Empty secrets are refused.
    await assert.rejects(() => env.db.prepare(
      `INSERT INTO google_drive_connections
         (user_id, id, refresh_token_ciphertext, refresh_token_iv, scope, created_at, updated_at)
       VALUES ('u4', 'conn-4', '', 'iv-value-1234', 'https://www.googleapis.com/auth/drive.file', '2026-12-15T00:00:00.000Z', '2026-12-15T00:00:00.000Z')`,
    ).run(), /CHECK constraint failed|constraint/i);
    // A revoked row frees the active slot, but it is still not the active one.
    await env.db.prepare(
      "UPDATE google_drive_connections SET revoked_at = '2026-12-15T01:00:00.000Z' WHERE user_id = 'u1' AND id = 'conn-1'",
    ).run();
    await insert('u1', 'conn-2');
    const active = await env.db.prepare(
      "SELECT COUNT(*) AS n FROM google_drive_connections WHERE user_id = 'u1' AND revoked_at IS NULL",
    ).first();
    assert.equal(Number(active.n), 1);
  });

  test('R9: voice audio cache is user scoped and constrains stored audio metadata', async () => {
    const key = 'a'.repeat(64);
    const insert = ({
      userId = 'v1', cacheKey = key, provider = 'elevenlabs', voice = 'voice-1',
      mime = 'audio/mpeg', audio = 'YWJjZA==', bytes = 4,
      created = '2026-12-15T00:00:00.000Z', expires = '2027-01-14T00:00:00.000Z',
    } = {}) => env.db.prepare(
      `INSERT INTO voice_audio_cache
         (user_id, cache_key, provider, voice, mime_type, audio_base64, byte_length, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(userId, cacheKey, provider, voice, mime, audio, bytes, created, expires).run();

    await insert();
    // Gemini is the default provider and must be allowed by the cache constraint.
    await insert({ cacheKey: '0'.repeat(64), provider: 'gemini', voice: 'Erinome', mime: 'audio/wav' });
    // Same key is isolated per user.
    await insert({ userId: 'v2' });
    await assert.rejects(() => insert(), /UNIQUE|PRIMARY KEY/i);
    // Only allowlisted providers and audio types.
    await assert.rejects(() => insert({ cacheKey: 'b'.repeat(64), provider: 'other' }), /CHECK constraint failed|constraint/i);
    await assert.rejects(() => insert({ cacheKey: 'c'.repeat(64), mime: 'audio/flac' }), /CHECK constraint failed|constraint/i);
    // Cache keys are SHA-256 hex and stored audio is bounded.
    await assert.rejects(() => insert({ cacheKey: 'short' }), /CHECK constraint failed|constraint/i);
    await assert.rejects(() => insert({ cacheKey: 'd'.repeat(64), bytes: 0 }), /CHECK constraint failed|constraint/i);
    await assert.rejects(() => insert({ cacheKey: 'e'.repeat(64), bytes: 524289 }), /CHECK constraint failed|constraint/i);
    await assert.rejects(() => insert({ cacheKey: 'f'.repeat(64), voice: '' }), /CHECK constraint failed|constraint/i);
    // Expiry must be after creation.
    await assert.rejects(
      () => insert({
        cacheKey: '1'.repeat(64),
        created: '2026-12-15T00:00:00.000Z',
        expires: '2026-12-15T00:00:00.000Z',
      }),
      /CHECK constraint failed|constraint/i,
    );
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
