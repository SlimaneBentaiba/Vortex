// R5: weather lookup and morning briefing builder tests.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { fetchWeather, describeWeatherCode } from '../../worker/src/notifications/weather.js';
import { buildBriefing } from '../../worker/src/notifications/briefing.js';
import { defaultSettings } from '../../worker/src/notifications/repository.js';
import { localDateTimeToIso } from '../../worker/src/planner/rules.js';

const NOW = localDateTimeToIso('2026-12-14', '06:00');

test('R5 weather: codes map to short plain text', () => {
  assert.equal(describeWeatherCode(0), 'clear sky');
  assert.equal(describeWeatherCode(2), 'partly cloudy');
  assert.equal(describeWeatherCode(45), 'fog');
  assert.equal(describeWeatherCode(61), 'rain');
  assert.equal(describeWeatherCode(95), 'thunderstorm');
  assert.equal(describeWeatherCode(123), 'unknown');
  assert.equal(describeWeatherCode('x'), 'unknown');
});

test('R5 weather: Open-Meteo response becomes a small weather object', async () => {
  let calledUrl = null;
  const weather = await fetchWeather({
    latitude: 36.7538,
    longitude: 3.0588,
    place: 'Algiers',
    fetchImpl: async (url) => {
      calledUrl = new URL(url);
      return new Response(JSON.stringify({ current: { temperature_2m: 14.4, weather_code: 1 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  });
  assert.equal(calledUrl.origin + calledUrl.pathname, 'https://api.open-meteo.com/v1/forecast');
  assert.equal(calledUrl.searchParams.get('latitude'), '36.7538');
  assert.equal(calledUrl.searchParams.get('longitude'), '3.0588');
  assert.equal(calledUrl.searchParams.get('current'), 'temperature_2m,weather_code');
  assert.deepEqual(weather, {
    ok: true, place: 'Algiers', temperature: 14, unit: '°C', condition: 'mostly clear',
  });
});

test('R5 weather: failures never throw and report a safe reason', async () => {
  assert.deepEqual(await fetchWeather({ latitude: 100, longitude: 0, fetchImpl: async () => { throw new Error('x'); } }),
    { ok: false, reason: 'invalid_location' });
  assert.deepEqual(
    await fetchWeather({ latitude: 36, longitude: 3, fetchImpl: async () => new Response('no', { status: 500 }) }),
    { ok: false, reason: 'http_error' },
  );
  assert.deepEqual(
    await fetchWeather({ latitude: 36, longitude: 3, fetchImpl: async () => new Response('{}', { status: 200 }) }),
    { ok: false, reason: 'bad_response' },
  );
  assert.deepEqual(
    await fetchWeather({ latitude: 36, longitude: 3, fetchImpl: async () => { throw new TypeError('offline'); } }),
    { ok: false, reason: 'unreachable' },
  );
});

test('R5 briefing: default sections show counts and times only, never titles', () => {
  const tasks = [
    { id: 't1', title: 'SECRET-TASK-A', status: 'todo', scheduledDate: '2026-12-14' },
    { id: 't2', title: 'SECRET-TASK-B', status: 'todo', scheduledDate: '2026-12-14' },
    { id: 't3', title: 'SECRET-TASK-C', status: 'done', scheduledDate: '2026-12-14' },
  ];
  const events = [
    {
      id: 'e1', title: 'SECRET-EVENT', allDay: false,
      startsAt: localDateTimeToIso('2026-12-14', '09:30'),
      endsAt: localDateTimeToIso('2026-12-14', '10:00'),
    },
  ];
  const habits = [
    { title: 'SECRET-HABIT', status: 'active', targetMet: true },
    { title: 'Other habit', status: 'active', targetMet: false },
  ];
  const briefing = buildBriefing({
    settings: defaultSettings(),
    now: NOW,
    tasks,
    events,
    habits,
    inboxCount: 3,
    weather: { ok: true, place: 'Algiers', temperature: 14, unit: '°C', condition: 'clear sky' },
  });

  assert.equal(briefing.title, 'Morning briefing, Mon 14 Dec');
  assert.deepEqual(briefing.sections.map((s) => s.section), ['priorities', 'events', 'habits', 'weather', 'inbox']);
  assert.equal(briefing.sections[0].text, 'Tasks: 2 open today.');
  assert.equal(briefing.sections[1].text, 'Events: 1 today, next at 09:30.');
  assert.equal(briefing.sections[2].text, 'Habits: 1 of 2 done.');
  assert.equal(briefing.sections[3].text, 'Weather: Algiers, 14°C, clear sky.');
  assert.equal(briefing.sections[4].text, 'Inbox: 3 items waiting.');
  assert.match(briefing.body, /Tasks: 2 open today\./);
  for (const secret of ['SECRET-TASK-A', 'SECRET-TASK-B', 'SECRET-TASK-C', 'SECRET-EVENT', 'SECRET-HABIT']) {
    assert.ok(!briefing.body.includes(secret), `briefing must not include ${secret}`);
    assert.ok(!briefing.title.includes(secret));
  }
});

test('R5 briefing: the user chooses sections and their order', () => {
  const settings = { ...defaultSettings(), briefingSections: ['inbox', 'weather'] };
  const weather = { ok: true, place: 'Oran', temperature: 20, unit: '°C', condition: 'overcast' };
  const briefing = buildBriefing({ settings, now: NOW, inboxCount: 0, weather });
  assert.deepEqual(briefing.sections.map((s) => s.section), ['inbox', 'weather']);
  assert.equal(briefing.body, 'Inbox: empty.\nWeather: Oran, 20°C, overcast.');
});

test('R5 briefing: missing weather and finished events produce safe lines', () => {
  const settings = defaultSettings();
  const events = [{
    id: 'e1', title: 'Early',
    startsAt: localDateTimeToIso('2026-12-14', '05:00'),
    endsAt: localDateTimeToIso('2026-12-14', '05:30'),
  }];
  const briefing = buildBriefing({
    settings, now: NOW, events, weather: { ok: false, reason: 'timeout' },
  });
  const byName = Object.fromEntries(briefing.sections.map((s) => [s.section, s.text]));
  assert.equal(byName.events, 'Events: 1 today, all finished.');
  assert.equal(byName.weather, 'Weather: not available.');
  assert.equal(byName.priorities, 'Tasks: none open today.');
  assert.equal(byName.habits, 'Habits: none yet.');
  assert.equal(byName.inbox, 'Inbox: empty.');
});

test('R5 briefing: more than three open tasks shows the hidden count without names', () => {
  const tasks = [1, 2, 3, 4, 5].map((i) => ({
    id: `t${i}`, title: `Hidden ${i}`, status: 'todo', priority: i <= 3 ? i : null, scheduledDate: '2026-12-14',
  }));
  const briefing = buildBriefing({ settings: { ...defaultSettings(), briefingSections: ['priorities'] }, now: NOW, tasks });
  assert.equal(briefing.body, 'Tasks: 5 open, top 3 are priorities.');
  assert.ok(!briefing.body.includes('Hidden'));
  assert.throws(() => buildBriefing({ settings: null, now: NOW }), RangeError);
  assert.throws(() => buildBriefing({ settings: defaultSettings(), now: 'nope' }), RangeError);
});
