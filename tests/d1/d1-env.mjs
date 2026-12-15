// Starts a REAL local D1 database (Cloudflare's workerd/miniflare via Wrangler), applies the
// version-controlled migrations with `wrangler d1 migrations apply --local`, and exposes the binding.
// Nothing here talks to Cloudflare's network: the config uses a placeholder database_id and --local.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const CONFIG = join(HERE, 'wrangler.test.toml');
const WRANGLER = join(ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js');

export const d1Available = (() => {
  try { execFileSync(process.execPath, [WRANGLER, '--version'], { stdio: 'ignore' }); return true; } catch { return false; }
})();

export async function startLocalD1() {
  const dir = mkdtempSync(join(tmpdir(), 'vortex-d1-'));
  const env = { ...process.env, WRANGLER_SEND_METRICS: 'false', CLOUDFLARE_API_TOKEN: '', CI: '1' };
  const migrate = () => execFileSync(process.execPath, [WRANGLER, 'd1', 'migrations', 'apply', 'vortex-test', '--local', '--config', CONFIG, '--persist-to', dir], { cwd: ROOT, env, encoding: 'utf8', stdio: 'pipe' });
  const output = migrate();
  const second = migrate(); // must be a no-op the second time
  const { getPlatformProxy } = await import('wrangler');
  const proxy = await getPlatformProxy({ configPath: CONFIG, persist: { path: join(dir, 'v3') } });
  const db = proxy.env.DB;
  return {
    db,
    migrationOutput: output,
    secondRunOutput: second,
    async reset() {
      // Child-first order so foreign keys never block the cleanup.
      const tables = [
        'voice_audio_cache',
        'tool_actions', 'google_drive_connections',
        'notification_proposals', 'notification_log', 'push_subscriptions', 'notification_settings',
        'habit_entries', 'habits', 'events', 'tasks',
        'approval_requests', 'task_steps', 'task_runs', 'messages', 'conversations',
        'memory_audit', 'memory_relations', 'memories',
      ];
      for (const table of tables) await db.prepare(`DELETE FROM ${table}`).run();
      // Goals reference their parent with RESTRICT: delete leaves before roots.
      for (const level of ['day', 'week', 'month', 'year']) {
        await db.prepare('DELETE FROM goals WHERE level = ?').bind(level).run();
      }
    },
    async stop() { await proxy.dispose(); rmSync(dir, { recursive: true, force: true }); },
  };
}
