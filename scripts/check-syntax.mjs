// Syntax-checks every JavaScript file with `node --check` (no dependencies).
import { readdirSync, statSync } from 'node:fs';
import { join, extname } from 'node:path';
import { spawnSync } from 'node:child_process';

const DIRS = ['public', 'worker', 'scripts', 'tests'];
const SKIP = new Set(['node_modules', '.wrangler']);

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* walk(path);
    else if (['.js', '.mjs'].includes(extname(path))) yield path;
  }
}

let failed = 0;
let count = 0;
for (const dir of DIRS) {
  for (const file of walk(dir)) {
    count += 1;
    const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    if (result.status !== 0) {
      failed += 1;
      console.error(`FAIL ${file}\n${result.stderr}`);
    }
  }
}
console.log(`Checked ${count} JavaScript files, ${failed} with errors.`);
process.exit(failed ? 1 : 0);
