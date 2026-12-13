// Shared helpers for memory tests: a controllable clock, deterministic ids and actor builders.
import { createMemoryService } from '../../worker/src/memory/service.js';

export function makeClock(start = '2026-12-01T10:00:00.000Z') {
  let t = Date.parse(start);
  return { now: () => new Date(t), advance: (ms) => { t += ms; }, seconds: () => Math.floor(t / 1000) };
}

export function makeIds() {
  let n = 0;
  const hex = (prefix) => { n += 1; return `${prefix}_${n.toString(16).padStart(32, '0')}`; };
  return { memory: () => hex('mem'), audit: () => hex('aud'), relation: () => hex('rel') };
}

export function makeService(repo, opts = {}) {
  const clock = makeClock();
  const service = createMemoryService({ repo, now: clock.now, newId: makeIds(), ...opts });
  const user = (userId = 'u1', extra = {}) => ({ userId, kind: 'user', authTime: clock.seconds() - 10, requestId: 'req1', ...extra });
  const agent = (userId = 'u1', extra = {}) => ({ userId, kind: 'agent', agent: 'planner', requestId: 'req2', ...extra });
  return { service, clock, user, agent };
}

export const basic = (over = {}) => ({ type: 'personal', title: 'Favourite drink', content: 'Prefers green tea in the morning', ...over });

export async function rejects(promise, code) {
  try { await promise; } catch (e) {
    if (e.code !== code) throw new Error(`expected ${code}, got ${e.code ?? e.message}`);
    return e;
  }
  throw new Error(`expected rejection ${code}, but it resolved`);
}
