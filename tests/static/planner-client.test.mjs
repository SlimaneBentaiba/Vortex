// R4: static contract check for the planner API client.
// The functions are thin wrappers; this test proves the routes and names exist.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const source = readFileSync(join(ROOT, 'public/js/api/client.js'), 'utf8');

const FUNCTIONS = [
  'export async function listTasks',
  'export async function createTask',
  'export async function captureTask',
  'export async function updateTask',
  'export async function deleteTask',
  'export async function getToday',
  'export async function listGoals',
  'export async function createGoal',
  'export async function updateGoal',
  'export async function deleteGoal',
  'export async function getGoalProgress',
  'export async function listEvents',
  'export async function createEvent',
  'export async function updateEvent',
  'export async function deleteEvent',
  'export async function listHabits',
  'export async function createHabit',
  'export async function checkInHabit',
  'export async function proposePlan',
];

const PATHS = [
  '/api/tasks',
  '/api/tasks/capture',
  '/api/tasks/today',
  '/api/goals',
  '/api/events',
  '/api/habits',
  '/api/planner/propose',
];

test('R4 client: planner functions and routes are present', () => {
  for (const name of FUNCTIONS) assert.ok(source.includes(name), `missing ${name}`);
  for (const path of PATHS) assert.ok(source.includes(path), `missing route ${path}`);
});

test('R4 client: planner calls use the shared authenticated request helper', () => {
  const section = source.slice(source.indexOf('// ---- Planner'));
  assert.ok(section.length > 0, 'planner section is missing');
  assert.ok(section.includes('apiRequest('), 'planner calls must use apiRequest');
  assert.ok(section.includes('errorResult('), 'planner calls must map errors with errorResult');
  assert.doesNotMatch(section, /\bBearer\b/, 'the client must not build its own auth header');
  assert.doesNotMatch(section, /apiKey|secret|token\s*=/i, 'no secrets in the client');
});
