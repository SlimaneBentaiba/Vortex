import { test, after, before } from 'node:test';
import { createD1Repository } from '../../worker/src/memory/repositories/d1.js';
import { runServiceSuite } from '../memory/service-suite.mjs';
import { startLocalD1, d1Available } from './d1-env.mjs';

if (!d1Available) {
  test('real local D1 tests', { skip: 'wrangler is not installed (run npm install); D1 behaviour was NOT verified' }, () => {});
} else {
  let env;
  before(async () => { env = await startLocalD1(); });
  after(async () => { await env?.stop(); });
  runServiceSuite('real local D1', async () => { await env.reset(); return createD1Repository(env.db); });
}
