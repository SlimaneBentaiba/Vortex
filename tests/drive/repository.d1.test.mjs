// R7: Google Drive connection repository on REAL local D1 (workerd via Wrangler)
// and on real SQLite (node:sqlite) with the full 0001..0009 migration chain.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createDriveRepository, DriveRepositoryError } from '../../worker/src/drive/repository.js';
import { startLocalD1, d1Available } from '../d1/d1-env.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const MIGRATION = '0009_google_drive.sql';
const SCOPE_MIGRATION = '0012_drive_full_scope.sql';
const SCOPE = 'https://www.googleapis.com/auth/drive';
const NOW = '2026-12-15T10:00:00.000Z';
const CIPHER = 'A'.repeat(64);
const IV = 'B'.repeat(16);

let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {
  DatabaseSync = null;
}
const sqliteSkip = DatabaseSync ? false : 'node:sqlite unavailable (needs Node >= 22.5)';

function sqliteAdapter(raw) {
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

test('R7 SQLite: migration 0009 applies on top of 0001..0008 and enforces the same constraints', { skip: sqliteSkip }, async () => {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys = ON');
  const files = [
    '0001_memory_core.sql', '0002_agent_runtime.sql', '0003_agent_runtime_fixes.sql',
    '0004_agent_runtime_limits.sql', '0005_agent_runtime_terminal_guards.sql',
    '0006_planner_schema.sql', '0007_notifications.sql', '0008_tools.sql', MIGRATION, SCOPE_MIGRATION,
  ];
  for (const file of files) raw.exec(readFileSync(join(ROOT, 'migrations', file), 'utf8'));
  let seq = 0;
  const repo = createDriveRepository(sqliteAdapter(raw), { now: () => NOW, newId: (p) => `${p}_${++seq}` });

  const saved = await repo.saveConnection('u1', { ciphertext: CIPHER, iv: IV, scope: SCOPE });
  assert.equal(saved.scope, SCOPE);
  assert.equal(saved.id, 'drive_1');
  assert.equal((await repo.getActiveConnection('u1')).ciphertext, CIPHER);
  assert.equal(await repo.getActiveConnection('u2'), null);

  assert.throws(
    () => raw.prepare(
      `INSERT INTO google_drive_connections (user_id, id, refresh_token_ciphertext, refresh_token_iv, scope, created_at, updated_at)
       VALUES ('u1', 'raw-1', ?, ?, 'https://www.googleapis.com/auth/drive.readonly', ?, ?)`,
    ).run(CIPHER, IV, NOW, NOW),
    /CHECK constraint failed|constraint/i,
  );
  assert.ok(raw.prepare(
    `INSERT INTO google_drive_connections (user_id, id, refresh_token_ciphertext, refresh_token_iv, scope, created_at, updated_at, revoked_at)
     VALUES ('u1', 'raw-legacy', ?, ?, 'https://www.googleapis.com/auth/drive.file', ?, ?, ?)`,
  ).run(CIPHER, IV, NOW, NOW, NOW), 'legacy drive.file rows remain allowed');
  assert.throws(
    () => raw.prepare(
      `INSERT INTO google_drive_connections (user_id, id, refresh_token_ciphertext, refresh_token_iv, scope, created_at, updated_at)
       VALUES ('u1', 'raw-2', ?, ?, ?, ?, ?)`,
    ).run(CIPHER, IV, SCOPE, NOW, NOW),
    /UNIQUE|PRIMARY KEY/i,
  );
  assert.deepEqual(raw.prepare('PRAGMA foreign_key_check').all(), []);
  raw.close();
});

const d1Skip = d1Available ? false : 'Wrangler unavailable; real local D1 not verified';
let d1;
let repo;

before(async () => { if (d1Available) d1 = await startLocalD1(); });
after(async () => { if (d1) await d1.stop(); });
beforeEach(async () => {
  if (!d1) return;
  await d1.reset();
  repo = createDriveRepository(d1.db, { now: () => NOW });
});

const expectCode = async (promise, code) => {
  await assert.rejects(promise, (err) => {
    assert.ok(err instanceof DriveRepositoryError);
    assert.equal(err.code, code);
    assert.doesNotMatch(err.message, /sqlite|D1_ERROR|constraint failed/i);
    return true;
  });
};

test('R7 repository (D1): saves, reads and isolates connections per user', { skip: d1Skip }, async () => {
  const saved = await repo.saveConnection('u1', { ciphertext: CIPHER, iv: IV });
  assert.equal(saved.userId, 'u1');
  assert.equal(saved.scope, SCOPE);
  assert.equal(saved.revokedAt, null);
  assert.equal(saved.ciphertext, undefined, 'views never expose token fields');
  assert.equal(saved.iv, undefined);

  const active = await repo.getActiveConnection('u1');
  assert.equal(active.ciphertext, CIPHER);
  assert.equal(active.iv, IV);
  assert.equal(active.scope, SCOPE);
  assert.equal(await repo.getActiveConnection('u2'), null);
  assert.deepEqual(await repo.listConnections('u2'), []);

  await repo.saveConnection('u2', { ciphertext: 'C'.repeat(64), iv: 'D'.repeat(16) });
  assert.equal((await repo.getActiveConnection('u1')).ciphertext, CIPHER);
  assert.equal((await repo.getActiveConnection('u2')).ciphertext, 'C'.repeat(64));
});

test('R7 repository (D1): reconnecting replaces the single active connection', { skip: d1Skip }, async () => {
  const first = await repo.saveConnection('u1', { ciphertext: CIPHER, iv: IV });
  const second = await repo.saveConnection('u1', { ciphertext: 'E'.repeat(64), iv: 'F'.repeat(16) });
  assert.notEqual(second.id, first.id);
  const active = await repo.getActiveConnection('u1');
  assert.equal(active.id, second.id);
  assert.equal(active.ciphertext, 'E'.repeat(64));
  const all = await repo.listConnections('u1', { includeRevoked: true });
  assert.equal(all.length, 1, 'the old token is removed, not kept');
  assert.equal(all[0].ciphertext, undefined);
});

test('R7 repository (D1): revoking removes the active connection but keeps the row', { skip: d1Skip }, async () => {
  await repo.saveConnection('u1', { ciphertext: CIPHER, iv: IV });
  assert.equal(await repo.markRevoked('u1'), true);
  assert.equal(await repo.getActiveConnection('u1'), null);
  assert.equal(await repo.markRevoked('u1'), false, 'nothing active to revoke');
  const all = await repo.listConnections('u1', { includeRevoked: true });
  assert.equal(all.length, 1);
  assert.equal(all[0].revokedAt, NOW);
  assert.deepEqual(await repo.listConnections('u1'), []);

  const again = await repo.saveConnection('u1', { ciphertext: 'G'.repeat(64), iv: 'H'.repeat(16) });
  assert.equal(again.revokedAt, null);
  assert.equal((await repo.getActiveConnection('u1')).ciphertext, 'G'.repeat(64));
});

test('R7 repository (D1): disconnect deletes only that user\'s rows', { skip: d1Skip }, async () => {
  await repo.saveConnection('u1', { ciphertext: CIPHER, iv: IV });
  await repo.saveConnection('u2', { ciphertext: 'C'.repeat(64), iv: 'D'.repeat(16) });
  assert.equal(await repo.deleteConnections('u1'), true);
  assert.equal(await repo.getActiveConnection('u1'), null);
  assert.deepEqual(await repo.listConnections('u1', { includeRevoked: true }), []);
  assert.ok(await repo.getActiveConnection('u2'), 'the other user stays connected');
  assert.equal(await repo.deleteConnections('u1'), false);
});

test('R7 repository (D1): validation rejects bad input safely', { skip: d1Skip }, async () => {
  const base = { ciphertext: CIPHER, iv: IV };
  await expectCode(repo.saveConnection('', base), 'invalid_input');
  await expectCode(repo.saveConnection('u1', { ...base, ciphertext: 'short' }), 'invalid_input');
  await expectCode(repo.saveConnection('u1', { ...base, ciphertext: 'not valid!' }), 'invalid_input');
  await expectCode(repo.saveConnection('u1', { ...base, iv: 'tiny' }), 'invalid_input');
  await expectCode(repo.saveConnection('u1', { ...base, id: 'bad id!' }), 'invalid_input');
  await expectCode(repo.saveConnection('u1', { ...base, scope: 'https://www.googleapis.com/auth/drive.readonly' }), 'invalid_input');
  await expectCode(repo.getActiveConnection('x'.repeat(129)), 'invalid_input');
  await expectCode(repo.listConnections('u1', { limit: 0 }), 'invalid_input');
  assert.equal(await repo.getActiveConnection('u1'), null, 'rejected writes store nothing');
});
