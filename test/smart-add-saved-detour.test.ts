import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dailyRoadEligibility, loadDailyRoadContext } from '../src/modules/itineraries/services/daily-optimization-scheduler';
import type { SavedDay } from '../src/modules/itineraries/services/daily-optimization.types';
import { exactAdditions, planSmart, smartChoices } from '../src/modules/itineraries/services/smart-add-planner';
import type { RoadLeg } from '../src/modules/itineraries/services/trip-advisor-road';
import { explainElasticDetour } from '../src/modules/itineraries/services/elastic-detour';

function fixture() {
  const refs = ['start', 'h1', 'h2', 'h3', 'h4', 'end'];
  const points = refs.map((ref, index) => ({ ref, name: ref, point: { lat: 9.9 + index / 100, lon: 78.1 } }));
  const day: SavedDay = {
    quoteId: 'QA-DETOUR', routeId: 55, day: 2, savedDate: '2026-12-21', date: '2026-12-21',
    route: { from: 'City', to: 'City' }, start: 540, deadline: 1200, arrival: null,
    departureKind: null, departure: null, lunch: false, vehicle: 'active', sightseeingAllowed: true,
    points, vias: [], fixed: [], blockers: [], warnings: [], approved: [],
    candidates: [1, 2, 3, 4].map(id => ({
      id, name: 'Temple ' + id, membership: ['source'], type: 'temple', priority: id, rating: 4, duration: 30,
      windows: [{ start: 540, end: 1200 }], weeklyClosures: [], hours: 'master', sources: [], preference: null,
    })),
    saved: {
      stops: [1, 2].map((id, i) => ({ ref: 'h' + id, name: 'Temple ' + id, kind: 'visit', start: 570 + i * 55, end: 600 + i * 55 })),
      arrival: 715, scheduledDriveMinutes: 80, recordedDriveMinutes: 65, recordedKm: 73, discrepancies: [],
    },
  };
  const far = new Set(['h1', 'h4']);
  const matrix = refs.map(from => refs.map((to): RoadLeg | null => {
    if (from === to) return [0, 0];
    return far.has(from) || far.has(to) ? [15, 35] : [8, 3];
  }));
  return { day, roads: { refs, matrix } };
}

test('a rejected insertion keeps the measured road delta and the fixed-visit gap separate', () => {
  const { day, roads } = fixture();
  day.fixed = [{ ...day.saved.stops[1], id: 2, start: 625, end: 655 }];
  day.candidates[2] = { ...day.candidates[2], duration: 60, windows: [{ start: 582, end: 660 }] };
  const slot = { entranceId: 3, requestable: true, reason: '', duration: 60, windows: day.candidates[2].windows };
  const target = { context: dailyRoadEligibility(day, roads, undefined, false, true),
    bounds: { earliest: day.start, latest: day.deadline } };
  const saved = JSON.stringify(day);
  const result = explainElasticDetour(3, 'Temple 3', day, slot, target, 'No fit');
  assert.deepEqual(result.details.gap, { start: 582, end: 625, minutes: 43, shortfall: 17 });
  assert.match(result.details.reason, /longest open gap is 43 minutes/);
  assert.equal(result.details.insertion?.minutes, 8);
  assert.equal(result.details.insertion?.km, 3);
  assert.equal(result.points?.length, 3);
  assert.equal(JSON.stringify(day), saved);
  const missing = explainElasticDetour(3, 'Temple 3', day, slot, undefined, 'Road evidence is missing.');
  assert.equal(missing.details.reason, 'Road evidence is missing.');
  assert.ok(missing.pin);
  assert.equal(missing.details.insertion, undefined);
});

test('the detour clock starts at the preceding saved visit and never reports upstream disruptions', () => {
  const { day, roads } = fixture();
  for (const from of ['start', 'h1']) roads.matrix[roads.refs.indexOf(from)][roads.refs.indexOf('h3')] = [70, 40];
  const slot = { entranceId: 3, requestable: true, reason: '', duration: 30, windows: [{ start: 540, end: 650 }] };
  day.candidates[2] = { ...day.candidates[2], windows: slot.windows };
  const context = dailyRoadEligibility(day, roads, undefined, false, true);
  const evidence = explainElasticDetour(3, 'Temple 3', day, slot,
    { context, bounds: { earliest: day.start, latest: day.deadline } }, 'No fit');
  assert.equal(evidence.details.insertion?.from, 'h2');
  assert.ok(evidence.details.insertion!.visit!.start > day.saved.stops[1].end!);
  assert.deepEqual(evidence.details.insertion?.conflicts.map(conflict => conflict.name), ['Temple 3']);
  assert.match(evidence.details.insertion!.conflicts[0].reason, /after it closes at 10:50/);
});

test('Smart Add keeps a saved over-limit stop in order and still rejects a new over-limit stop', async t => {
  const { day, roads } = fixture();
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    code: 'Ok',
    durations: roads.matrix.map(row => row.map(leg => leg && leg[0] * 60)),
    distances: roads.matrix.map(row => row.map(leg => leg && leg[1] * 1000)),
  }));
  const original = JSON.stringify(day);

  const ordinary = await loadDailyRoadContext(day, true);
  assert.deepEqual(ordinary.ineligible.map(stop => stop.id), [1, 4]);
  assert.equal(smartChoices(ordinary).available.length, 0);

  const context = await loadDailyRoadContext(day, true, { smartAdd: true });
  const retained = context.eligible.find(stop => stop.id === 1);
  assert.equal(retained?.detourKm, 67);
  assert.deepEqual(context.ineligible.map(stop => stop.id), [4]);
  assert.deepEqual(smartChoices(context).available.map(stop => stop.id), [3]);
  assert.deepEqual(planSmart(context, [4], 1).selected, []);

  const fit = planSmart(context, [3], 1);
  assert.ok(exactAdditions(day, fit.validation, [3]));
  assert.deepEqual(fit.validation.proposed?.stops.filter(stop => stop.id && stop.id <= 2).map(stop => stop.id), [1, 2]);
  assert.ok(fit.validation.proposed!.arrival <= fit.validation.policy.target);
  assert.deepEqual(planSmart(context, [3], 1), fit);
  assert.equal(JSON.stringify(day), original);
});

test('saved over-limit stops still require road legs, opening hours, admission and the arrival margin', () => {
  const { day, roads } = fixture();
  const original = day.candidates[0];
  for (const hours of ['closed', 'admission-unverified'] as const) {
    const restricted = { ...day, candidates: [{ ...original, hours }, ...day.candidates.slice(1)] };
    const context = dailyRoadEligibility(restricted, roads, undefined, false, true);
    assert.ok(context.ineligible.some(stop => stop.id === 1));
    assert.equal(smartChoices(context).available.length, 0);
  }

  const late = { ...day, deadline: 570 };
  assert.equal(smartChoices(dailyRoadEligibility(late, roads, undefined, false, true)).available.length, 0);
  roads.matrix[0][1] = null;
  const missingRoad = dailyRoadEligibility(day, roads, undefined, false, true);
  assert.ok(missingRoad.ineligible.some(stop => stop.id === 1));
  assert.equal(smartChoices(missingRoad).available.length, 0);
});

test('an optional point omitted from a cached matrix is still required when saved on a route', async t => {
  const { day } = fixture();
  const fetch = t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const address = input instanceof Request ? input.url : String(input);
    const count = new URL(address).pathname.split('/').at(-1)!.split(';').length;
    if (count === day.points.length) return Response.json({
      code: 'NoSegment',
      message: 'Could not find a matching segment for coordinate 3',
    }, { status: 400 });
    const rows = Array.from({ length: count }, (_, i) => Array.from({ length: count }, (__, j) => i === j ? 0 : 120));
    return Response.json({ code: 'Ok', durations: rows, distances: rows });
  });

  const proposed = await loadDailyRoadContext(day, false, { smartAdd: true });
  assert.ok(proposed.roads);
  assert.ok(proposed.roads.matrix.every(row => row[3] === null));
  const before = fetch.mock.callCount();
  const cached = await loadDailyRoadContext(day, false, { smartAdd: true });
  assert.deepEqual(cached.roads, proposed.roads);
  assert.equal(fetch.mock.callCount(), before);

  const saved: SavedDay = { ...day, saved: { ...day.saved, stops: [
    ...day.saved.stops, { ref: 'h3', name: 'Temple 3', kind: 'visit', start: 680, end: 710 },
  ] } };
  const required = await loadDailyRoadContext(saved, false, { smartAdd: true });
  assert.equal(required.roads, null);
  assert.ok(fetch.mock.callCount() > before);
});
