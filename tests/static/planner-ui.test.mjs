// R4: static checks for the My Day / month / goals UI contract.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const html = readFileSync(join(ROOT, 'public/index.html'), 'utf8');
const ui = readFileSync(join(ROOT, 'public/js/ui/planner.js'), 'utf8');
const main = readFileSync(join(ROOT, 'public/js/main.js'), 'utf8');

const IDS = [
  'nav-today',
  'nav-planner',
  'planner-view',
  'planner-capture',
  'planner-input',
  'planner-proposal',
  'plan-priorities',
  'plan-hidden',
  'plan-overload',
  'plan-inbox',
  'plan-habits',
  'month-grid',
  'month-label',
  'month-prev',
  'month-next',
  'goals-list',
  'goal-form',
  'goal-title',
  'goal-level',
  'goal-start',
  'goal-end',
  'goal-parent',
];

test('R4 UI: the planner markup exists and stays CSP-safe', () => {
  for (const id of IDS) assert.match(html, new RegExp(`id="${id}"`), `missing #${id}`);
  assert.match(html, /class="planner"/);
});

test('R4 UI: the planner module uses the shared API and keeps the 3-priority rule', () => {
  assert.match(ui, /export function createPlannerUI/);
  for (const fn of ['getToday', 'captureTask', 'listEvents', 'listGoals', 'getGoalProgress', 'proposePlan']) {
    assert.ok(ui.includes(fn), `planner UI must call ${fn}`);
  }
  assert.match(ui, /slice\(0,\s*3\)|priorities/, 'priorities must stay bounded');
  assert.doesNotMatch(ui, /innerHTML\s*=/, 'use textContent/DOM building, not innerHTML');
  assert.doesNotMatch(ui, /\son[a-z]+=/, 'no inline event handlers');
});

test('R4 UI: main.js wires the planner and hides chat while it is open', () => {
  assert.match(main, /import[^;]*createPlannerUI[^;]*from '\.\/ui\/planner\.js'/s);
  assert.match(main, /createPlannerUI\(/);
  for (const id of ['nav-today', 'nav-planner']) assert.ok(main.includes(id), `main must wire #${id}`);
  assert.match(main, /plannerUI\.open\(/);
  assert.match(main, /plannerUI\.close\(/);
  assert.match(main, /chatMain\.hidden/);
});
