// R4: natural-language proposals. The parser only proposes; nothing is stored.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  parsePlannerProposal,
  parseNaturalDate,
  validateModelProposal,
} from '../../worker/src/planner/nl.js';

const TODAY = '2026-12-14'; // a Monday

test('R4 nl: a date can be written as a day and a month name', () => {
  assert.equal(parseNaturalDate('20 January', TODAY), '2027-01-20');
  assert.equal(parseNaturalDate('20 January 2027', TODAY), '2027-01-20');
  assert.equal(parseNaturalDate('20/01/2027', TODAY), '2027-01-20');
  assert.equal(parseNaturalDate('2027-01-20', TODAY), '2027-01-20');
  assert.equal(parseNaturalDate('today', TODAY), '2026-12-14');
  assert.equal(parseNaturalDate('tomorrow', TODAY), '2026-12-15');
  assert.equal(parseNaturalDate('no date here', TODAY), null);
  assert.equal(parseNaturalDate('31 February', TODAY), null);
});

test('R4 nl: "exam on 20 January" becomes an event proposal with confirmation', () => {
  const result = parsePlannerProposal('exam on 20 January', { today: TODAY });
  assert.equal(result.kind, 'event');
  assert.equal(result.requiresConfirmation, true);
  assert.equal(result.proposal.title, 'Exam');
  assert.equal(result.proposal.date, '2027-01-20');
  assert.equal(result.proposal.recurrence, 'none');
});

test('R4 nl: "training every Monday" becomes a weekly proposal', () => {
  const result = parsePlannerProposal('training every Monday', { today: TODAY });
  assert.equal(result.kind, 'event');
  assert.equal(result.proposal.recurrence, 'weekly');
  assert.equal(result.proposal.date, '2026-12-14');
});

test('R4 nl: "buy milk tomorrow" becomes a task proposal', () => {
  const result = parsePlannerProposal('buy milk tomorrow', { today: TODAY });
  assert.equal(result.kind, 'task');
  assert.equal(result.proposal.title, 'Buy milk');
  assert.equal(result.proposal.scheduledDate, '2026-12-15');
  assert.equal(result.requiresConfirmation, true);
});

test('R4 nl: "train every day" becomes a habit proposal', () => {
  const result = parsePlannerProposal('train every day', { today: TODAY });
  assert.equal(result.kind, 'habit');
  assert.equal(result.proposal.title, 'Train');
  assert.equal(result.proposal.cadence, 'daily');
});

test('R4 nl: "plan my day" proposes at most 3 priorities without storing anything', () => {
  const tasks = [
    { id: 'a', title: 'A', status: 'todo', priority: 2, estimateMinutes: 100 },
    { id: 'b', title: 'B', status: 'todo', priority: 1, estimateMinutes: 100 },
    { id: 'c', title: 'C', status: 'todo', priority: 3, estimateMinutes: 100 },
    { id: 'd', title: 'D', status: 'todo', priority: null, estimateMinutes: 100 },
  ];
  const result = parsePlannerProposal('plan my day', {
    today: TODAY, tasks, availableMinutes: 240,
  });
  assert.equal(result.kind, 'day_plan');
  assert.equal(result.requiresConfirmation, true);
  assert.deepEqual(result.proposal.priorities.map((t) => t.id), ['b', 'a', 'c']);
  assert.equal(result.proposal.overload.overloaded, true);
  assert.equal(result.proposal.overload.excessMinutes, 160);
});

test('R4 nl: text with no planning intent returns kind none', () => {
  assert.deepEqual(parsePlannerProposal('hello there', { today: TODAY }), {
    kind: 'none', requiresConfirmation: false, proposal: null,
  });
  assert.throws(() => parsePlannerProposal('', { today: TODAY }), /text/i);
  assert.throws(() => parsePlannerProposal('x', { today: '2026-02-30' }), /date/i);
});

test('R4 nl: valid model JSON for a goal breakdown is accepted', () => {
  const result = validateModelProposal({
    kind: 'goal_breakdown',
    parentGoalId: 'goal_1',
    children: [
      { level: 'month', title: 'January', periodStart: '2027-01-01', periodEnd: '2027-01-31' },
      { level: 'month', title: 'February', periodStart: '2027-02-01', periodEnd: '2027-02-28' },
    ],
  });
  assert.equal(result.ok, true);
  assert.equal(result.proposal.children.length, 2);
});

test('R4 nl: invalid model JSON is rejected, never accepted for storage', () => {
  const cases = [
    'not json',
    'null',
    '[]',
    {},
    { kind: 'goal_breakdown', parentGoalId: 'g', children: [] },
    { kind: 'goal_breakdown', parentGoalId: 'g', children: [{ level: 'decade', title: 'X', periodStart: '2027-01-01', periodEnd: '2027-12-31' }] },
    { kind: 'goal_breakdown', parentGoalId: 'g', children: [{ level: 'week', title: 'X', periodStart: '2027-01-01', periodEnd: '2027-12-31' }] },
    { kind: 'goal_breakdown', parentGoalId: 'g', children: [{ level: 'month', title: 'X', periodStart: '2027-02-30', periodEnd: '2027-03-01' }] },
    { kind: 'goal_breakdown', parentGoalId: 'g', children: [{ level: 'month', title: 'X', periodStart: '2027-01-01', periodEnd: '2027-01-31', extra: true }] },
    { kind: 'unknown', parentGoalId: 'g', children: [] },
  ];
  for (const value of cases) {
    const result = validateModelProposal(value);
    assert.equal(result.ok, false, JSON.stringify(value));
    assert.equal(typeof result.error, 'string');
  }
});

test('R4 nl: the parser never writes; the result only describes a proposal', () => {
  const result = parsePlannerProposal('exam on 20 January', { today: TODAY });
  assert.equal(result.stored, undefined);
  assert.equal(result.requiresConfirmation, true);
  assert.deepEqual(Object.keys(result).sort(), ['kind', 'proposal', 'requiresConfirmation']);
});
