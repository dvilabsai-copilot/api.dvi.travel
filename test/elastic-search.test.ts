import assert from 'node:assert/strict';
import { test } from 'node:test';
import { solveElasticStay, type ElasticSequence, type ElasticVisit } from '../src/modules/itineraries/services/elastic-stay-search';
import { permittedElasticBounds, elasticAtBounds } from '../src/modules/itineraries/services/elastic-policy';
import { capacityBlocker, longestOpenGap } from '../src/modules/itineraries/services/elastic-option-evidence';
import { dailyRoadEligibility } from '../src/modules/itineraries/services/daily-optimization-scheduler';
import type { DraftRoads, SavedDay } from '../src/modules/itineraries/services/daily-optimization.types';
import { changesPolicy } from '../src/modules/itineraries/services/smart-arrangement';
import { lunchVenueCandidates } from '../src/modules/itineraries/services/en-route-lunch';

const auto = (venueId: number, priority: number, routeId = 22, routes = [22]): ElasticVisit => ({
  venueId, source: 'auto', rowId: 100 + venueId, routeId, priority, entrances: new Map(routes.map(route => [route, venueId])),
});
const manual = (venueId: number, manualSequence: number, routes = [22]): ElasticVisit => ({
  venueId, source: 'manual', manualSequence, priority: 2, entrances: new Map(routes.map(route => [route, venueId])),
});
const fit = (ids: number[], extraMinutes = 0) => ({ status: 'fit' as const,
  value: { data: ids, extraMinutes, earlyMinutes: extraMinutes, lateMinutes: 0, waiting: 0, driving: 10, km: 2 } });
const common = () => ({ routeIds: [22], deadline: Date.now() + 5_000, maxChecks: 20_000, preference: 'neutral' as const });

test('retained automatic visits are movable while locked, booked and manual visits stay protected', async () => {
  const db = {
    dvi_global_settings: { findFirst: async () => null },
    dvi_destination_planning_runs: { findMany: async () => [] },
    dvi_destination_intelligence_versions: { findMany: async () => [] },
    dvi_hotspot_place: { findMany: async () => [] },
    dvi_itinerary_route_activity_details: { findMany: async () => [{ route_hotspot_ID: 3, hotspot_ID: 103 }] },
  } as unknown as Parameters<typeof changesPolicy>[0];
  const state = {
    plan: { itinerary_plan_ID: 1 }, routes: [{ itinerary_route_ID: 22 }],
  } as unknown as Parameters<typeof changesPolicy>[1];
  const rows = [1, 2, 3, 4, 5].map(id => ({
    status: 1, deleted: 0, item_type: 4, hotspot_ID: 100 + id, route_hotspot_ID: id,
    itinerary_route_ID: 22, selection_source: id === 5 ? 'elastic-manual' : 'retained',
    selection_locked: id === 2, hotspot_plan_own_way: id === 4 ? 1 : 0,
  })) as Parameters<typeof changesPolicy>[2];
  const policy = await changesPolicy(db, state, rows);
  assert.deepEqual(policy.controls.filter(stop => stop.auto).map(stop => stop.id), [101]);
  assert.deepEqual(policy.controls.filter(stop => stop.locked).map(stop => stop.id), [102, 103, 104]);
});

test('the first complete normal cross-day plan keeps all priority visits', () => {
  const result = solveElasticStay({
    ...common(), routeIds: [22, 23],
    saved: [auto(101, 8, 22, [22,23]), auto(102, 1)], requested: [manual(1, 1)],
    evaluate: (sequence, normalOnly) => {
      const ids = sequence.stops.map(item => item.venueId);
      return ids.length <= 2 ? fit(ids) : normalOnly ? { status: 'no_fit' } : fit(ids, 30);
    },
  });
  assert.equal(result.options[0].removed.length, 0);
  assert.equal(result.options[0].days[0].extraMinutes, 0);
  assert.ok(result.options[0].order[1].stops.some(visit => visit.venueId === 101));
  assert.ok(result.options.some(option => option.days.some(day => day.extraMinutes === 30)));
});

test('keeps an explicitly verified timing variant alongside the same normal-hour route', () => {
  const result = solveElasticStay({
    ...common(), saved: [auto(101, 1)], requested: [manual(1, 1)],
    evaluate: (sequence, _normalOnly, differentHours) =>
      fit(sequence.stops.map(stop => stop.venueId), differentHours ? 30 : 0),
  });
  assert.ok(result.options.some(option => option.days[0].extraMinutes === 0));
  assert.ok(result.options.some(option => option.days[0].extraMinutes === 30));
  assert.ok(result.options.every(option => !option.omitted.length && !option.removed.length));
});

test('compares an expanded day that restores an automatic visit with the current-hours replacement', () => {
  const result = solveElasticStay({
    ...common(), compareTiming: true, saved: [auto(101, 9), auto(102, 1)], requested: [manual(1, 1)],
    evaluate: (sequence, normalOnly) => {
      const ids = sequence.stops.map(stop => stop.venueId);
      if (ids.length === 3) return normalOnly ? { status: 'no_fit' } : fit(ids, 40);
      return fit(ids);
    },
  });
  const timing = result.options.find(option => option.days[0].extraMinutes > 0);
  const current = result.options.find(option => option.days[0].extraMinutes === 0);
  assert.deepEqual(timing?.removed, []);
  assert.ok(timing?.order[0].stops.some(stop => stop.venueId === 101));
  assert.deepEqual(current?.removed.map(stop => stop.venueId), [101]);
  assert.ok(result.options.every(option => !option.omitted.length));
});

test('Keep all rejects plans that only fit by removing a saved automatic visit', () => {
  const result = solveElasticStay({
    ...common(), saved: [auto(101, 1)], requested: [manual(1, 1)], keepAllOnly: true,
    evaluate: sequence => sequence.stops.length > 1
      ? { status: 'no_fit' } : fit(sequence.stops.map(stop => stop.venueId)),
  });
  assert.deepEqual(result.options, []);
});

test('priority removal is proven before FIFO, with selection sequence independent of IDs', () => {
  const priorities = [auto(101, 8), auto(102, 5), auto(103, 3), auto(104, 1)];
  const requests = [manual(61, 1), manual(35, 2), manual(20, 3), manual(7, 4), manual(2, 5)];
  const evaluate = (sequence: ElasticSequence) => sequence.stops.length <= 4
    ? fit(sequence.stops.map(item => item.venueId)) : { status: 'no_fit' as const };
  for (let count = 1; count <= 5; count++) {
    const result = solveElasticStay({ ...common(), saved: priorities, requested: requests.slice(0, count), evaluate,
      canAllocate: (_route, stops) => stops.length <= 4 });
    assert.deepEqual(result.options[0].removed.map(item => item.venueId), [101, 102, 103, 104, 61].slice(0, count));
    assert.deepEqual(result.options[0].omitted, count === 5 ? [61] : []);
  }
});

test('reverses a recorded replacement and restores sibling visits before dropping unrelated automatic stops', () => {
  const incumbent = { ...manual(100, 1), routeId: 22, rowId: 200 };
  const retained = auto(101, 9);
  const requested = manual(1, 2);
  const sibling = { ...auto(2, 1), rowId: undefined, routeId: undefined };
  for (const bothFit of [true, false]) {
    const input = { ...common(), saved: [incumbent, retained], requested: [incumbent, requested],
      replacements: [{ incumbent, candidates: [sibling] }], evaluate: (sequence: ElasticSequence) => {
        const ids = sequence.stops.map(stop => stop.venueId);
        return ids.includes(100) && ids.includes(1) || !bothFit && ids.includes(2)
          ? { status: 'no_fit' as const } : fit(ids);
      } };
    const result = solveElasticStay(input);
    assert.deepEqual(result.options[0].removed.map(stop => stop.venueId), [100]);
    assert.deepEqual(result.options[0].omitted, []);
    assert.deepEqual([...result.options[0].days[0].data].sort((a,b) => a-b), bothFit ? [1, 2, 101] : [1, 101]);
    assert.equal(solveElasticStay({ ...input, keepAllOnly: true }).options.length, 0);
  }
});

test('replacement leaves a lower-priority stop on an unrelated day in the saved plan', () => {
  const unrelated = auto(101, 9, 23, [23]);
  const nearby = auto(102, 3);
  const result = solveElasticStay({
    ...common(), routeIds: [22, 23], saved: [unrelated, nearby], requested: [manual(1, 1)],
    evaluate: sequence => sequence.routeId === 22 && sequence.stops.length > 1
      ? { status: 'no_fit' } : fit(sequence.stops.map(v => v.venueId)),
  });
  assert.deepEqual(result.options[0].removed.map(stop => stop.venueId), [102]);
  assert.ok(result.options[0].order[1].stops.includes(unrelated));
});

test('a definite failure on a completed day does not exhaust the budget on other days', () => {
  const unrelated = Array.from({ length: 6 }, (_, index) => auto(101 + index, 9, 23, [23]));
  const result = solveElasticStay({
    ...common(), maxChecks: 10, routeIds: [22, 23], saved: unrelated, requested: [manual(1, 1)],
    evaluate: sequence => sequence.routeId === 22 ? { status: 'no_fit' } : fit([]),
  });
  assert.equal(result.coverage, 'complete');
  assert.equal(result.options.length, 0);
  assert.equal(result.checks.evaluated, 2);
});

test('five feasible requests do not trigger FIFO and limited or missing evidence cannot justify a removal', () => {
  const saved = [auto(101, 8)];
  const requested = [10, 50, 8, 2, 17].map((id, index) => manual(id, index + 1));
  const options = solveElasticStay({ ...common(), saved: [], requested, evaluate: () => fit([]) });
  assert.equal(options.options[0].omitted.length, 0);
  for (const status of ['limited', 'missing_data'] as const) {
    const result = solveElasticStay({ ...common(), saved, requested,
      evaluate: sequence => sequence.stops.length >= 6 ? { status } : fit([]), alternatives: true });
    assert.equal(result.coverage, status);
    assert.ok(result.options.every(option => option.removed.length === 0));
  }
});

test('manual alternatives keep the saved visit and check the largest feasible subset of five', () => {
  const result = solveElasticStay({
    ...common(), saved: [auto(101, 1)], requested: [1, 2, 3, 4, 5].map(id => manual(id, id)),
    keepSavedOnly: true, alternatives: true,
    evaluate: sequence => {
      const ids = sequence.stops.map(item => item.venueId);
      return ids.length <= 4 && ids.includes(101) && ids.includes(1) ? fit(ids) : { status: 'no_fit' };
    },
  });
  assert.equal(result.coverage, 'complete');
  assert.ok(result.options.length > 1);
  for (const option of result.options) {
    const ids = option.order[0].stops.map(item => item.venueId);
    assert.ok(ids.includes(101) && ids.includes(1));
    assert.equal(option.omitted.length, 2);
    assert.deepEqual(option.removed, []);
    assert.ok(option.omitted.every(id => !ids.includes(id)));
  }
});

function dayAndRoads(): { day: SavedDay; roads: NonNullable<DraftRoads> } {
  const points = ['start', 'h1', 'h2', 'end'].map((ref, i) => ({ ref, name: ref, point: { lat: 10 + i / 100, lon: 77 } }));
  const date = '2099-01-02';
  const day: SavedDay = { quoteId: 'Synthetic', routeId: 22, day: 2, savedDate: date, date, route: { from: 'A', to: 'A' },
    start: 540, deadline: 1080, arrival: null, departureKind: null, departure: null, lunch: true, vehicle: 'active',
    sightseeingAllowed: true, points, vias: [], fixed: [], blockers: [], warnings: [], approved: [],
    candidates: [1, 2].map(id => ({ id, name: 'Visit ' + id, membership: ['destination'], type: 'temple',
      priority: 1, rating: 4, duration: 30, windows: id === 1 ? [{ start: 480, end: 520 }] : [{ start: 1040, end: 1070 }],
      weeklyClosures: [], hours: 'official', sources: [], preference: null })),
    saved: { stops: [{ ref: 'h1', kind: 'visit', name: 'Visit 1', start: 480, end: 510 }], arrival: 1080,
      scheduledDriveMinutes: 60, recordedDriveMinutes: 60, recordedKm: 10, discrepancies: [] },
  };
  const roads = { refs: points.map(p => p.ref), matrix: points.map((_, i) =>
    points.map((__, j): [number, number] => i === j ? [0, 0] : [10, 5])) };
  return { day, roads };
}

test('Smart Add routes both sides of a full lunch break before dropping a requested visit', () => {
  const { day } = dayAndRoads();
  day.start = 600;
  day.deadline = 1200;
  day.points[0].point = { lat: 9.93, lon: 76.27 };
  day.points[3].point = { lat: 10.07, lon: 77.06 };
  day.candidates[0].duration = 60;
  day.candidates[0].windows = [{ start: 600, end: 720 }];
  day.candidates[1].duration = 20;
  day.candidates[1].windows = [{ start: 480, end: 1020 }];
  day.saved.stops = [];
  const [lunch] = lunchVenueCandidates(day);
  const roads: NonNullable<DraftRoads> = {
    refs: ['start', 'h1', 'h2', 'end', lunch.ref],
    matrix: [
      [[0, 0], [5, 3.6], [145, 125.7], [137, 120], [54, 53]],
      [[5, 3.6], [0, 0], [150, 129.2], [141, 123.6], [58, 56.6]],
      [[145, 125.7], [150, 129.2], [0, 0], [9, 5.9], [99, 81.5]],
      [[137, 120], [141, 123.6], [9, 5.9], [0, 0], [95, 75]],
      [[54, 53], [58, 56.6], [99, 81.5], [95, 75], [0, 0]],
    ],
  };
  const run = (ids: number[], maxKm = 450) => {
    const context = dailyRoadEligibility(day, roads, undefined, false, true, true, new Set(ids));
    return elasticAtBounds(context, day, ids, ids, ids, { earliest: 600, latest: 1200 }, maxKm, true, Infinity);
  };
  const result = run([1, 2]);
  assert.equal(result.status, 'fit');
  if (result.status !== 'fit') return;
  assert.deepEqual(result.value.data.validation.proposed!.stops.map(stop => [stop.kind, stop.start, stop.end]),
    [['visit', 612, 672], ['lunch', 756, 801], ['visit', 940, 960], ['end', 988, 988]]);
  const directRoad = roads.matrix[1][3];
  roads.matrix[1][3] = [20, 11];
  const ordinary = run([1]);
  assert.ok(ordinary.status === 'fit' && !ordinary.value.data.context.day.lunchStop);
  roads.matrix[1][3] = directRoad;
  assert.equal(run([1, 2], 145).status, 'no_fit');
  roads.matrix[1][4] = null;
  assert.equal(run([1, 2]).status, 'no_fit');
  roads.matrix[1][4] = [100, 56.6];
  assert.equal(run([1, 2]).status, 'no_fit');
});

test('an omission reports only the open gap left by driving, visits and lunch', () => {
  const day = { day: 1, routeId: 22, start: 540, target: 700, lunch: { start: 630, end: 660 },
    stops: [{ id: 1, name: 'Existing visit', kind: 'visit', km: 2, departPrevious: 545, arrive: 550, start: 565, end: 595 }] };
  assert.equal(longestOpenGap(day, [{ start: 570, end: 675 }]), 35);
  assert.equal(longestOpenGap(day, [{ start: 598, end: 675, lastEntry: 597 }]), 0);
  assert.equal(longestOpenGap(day, [{ start: 598, end: 675, lastEntry: 598 }]), 32);
});

test('the capacity reason is a bound from known visit durations and the scheduled arrival target', () => {
  const { day } = dayAndRoads();
  const bounds = { earliest: 1000, latest: 1070 };
  const blocker = capacityBlocker(day, bounds, [1, 2]);
  assert.equal(blocker?.code, 'DAY_CAPACITY');
  assert.match(blocker!.reason, /need 60 min.*50 min.*10 min short/);
  assert.equal(capacityBlocker(day, bounds, [1, 99999]), undefined);
});

test('measured schedule needs both early and late changes and keeps the operational margin', () => {
  const { day, roads } = dayAndRoads();
  const context = dailyRoadEligibility(day, roads, undefined, false, true, true);
  const bounds = { earliest: 450, latest: 1140 };
  assert.equal(elasticAtBounds(context, day, [1, 2], [2], [2], bounds, 450, true, Infinity).status, 'no_fit');
  const result = elasticAtBounds(context, day, [1, 2], [2], [2], bounds, 450, false, Infinity);
  assert.equal(result.status, 'fit');
  if (result.status !== 'fit') return;
  assert.ok(result.value.earlyMinutes > 0 && result.value.lateMinutes > 0);
  assert.equal(result.value.data.validation.proposed!.arrival, result.value.data.validation.policy.target);
  assert.deepEqual(result.value.data.validation.proposed!.stops.filter(stop => stop.id).map(stop => stop.id), [1, 2]);
});

test('T05 · measured Whole Stay keeps an automatic early temple and late garden together or on separate days', () => {
  const { day, roads } = dayAndRoads();
  day.candidates[0].name = 'Early temple';
  day.candidates[1].name = 'Late garden';
  day.candidates[1].type = 'garden';
  const days = [day, { ...day, routeId: 23, day: 3, date: '2099-01-03', savedDate: '2099-01-03' }];
  const contexts = new Map(days.map(item => [item.routeId, {
    day: item, roads: dailyRoadEligibility(item, roads, undefined, false, true, true),
  }]));
  for (const split of [false, true]) {
    const result = solveElasticStay({
      ...common(), routeIds: [22, 23], requested: [], saved: [auto(1, 1), auto(2, 2, 22, split ? [23] : [22])],
      evaluate: (sequence, normalOnly) => {
        const ctx = contexts.get(sequence.routeId)!;
        const ids = sequence.stops.map(stop => stop.venueId);
        return elasticAtBounds(ctx.roads, ctx.day, ids, [], ids, { earliest: 450, latest: 1140 }, 450, normalOnly, Infinity);
      },
    });
    const option = result.options[0];
    assert.ok(option);
    assert.deepEqual(option.removed, []);
    const newOrder = option.order.map(item => item.stops.map(stop => stop.venueId));
    assert.deepEqual(newOrder, split ? [[1], [2]] : [[1, 2], []]);
    assert.ok(option.days[0].earlyMinutes > 0);
    assert.ok(option.days[split ? 1 : 0].lateMinutes > 0);
  }
});

test('the explicit detour allowance cannot override hard kilometres or flight hours', () => {
  const { day, roads } = dayAndRoads();
  roads.matrix[0][2] = [80, 40];
  roads.matrix[2][3] = [60, 50];
  const ordinary = dailyRoadEligibility(day, roads, undefined, false, true, true);
  assert.equal(ordinary.eligible.some(item => item.id === 2), false);
  const explicit = dailyRoadEligibility(day, roads, undefined, false, true, true, new Set([2]));
  assert.equal(explicit.eligible.some(item => item.id === 2), true);
  assert.equal(elasticAtBounds(explicit, day, [2], [2], [2], { earliest: 450, latest: 1250 }, 450, false, Infinity).status, 'fit');
  assert.equal(elasticAtBounds(explicit, day, [2], [2], [2], { earliest: 450, latest: 1250 }, 30, false, Infinity).status, 'no_fit');
  assert.deepEqual(permittedElasticBounds({ ...day, departureKind: 'flight', departure: 1110 }, true, true, 900, 500),
    { earliest: day.start, latest: day.deadline });
});

test('live hotel timing uses a 07:00 floor and verified 660-minute rest without inventing a cutoff', t => {
  const keys = ['ELASTIC_HOTEL_EARLIEST_MINUTE', 'ELASTIC_HOTEL_MIN_REST_MINUTES', 'ELASTIC_HOTEL_LATEST_CUTOFF_MINUTE'];
  const previous = keys.map(key => [key, process.env[key]] as const);
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.ELASTIC_HOTEL_EARLIEST_MINUTE = '420';
  process.env.ELASTIC_HOTEL_MIN_REST_MINUTES = '660';
  delete process.env.ELASTIC_HOTEL_LATEST_CUTOFF_MINUTE;
  const { day } = dayAndRoads();
  const hotelDay = { ...day, day: 2, start: 600, arrival: null, departureKind: null, blockers: [] };
  const restedEarly = permittedElasticBounds(hotelDay, true, true, 1140, 540);
  const restedLater = permittedElasticBounds(hotelDay, true, true, 1320, 540);
  assert.equal(restedEarly.earliest, 420);
  assert.equal(restedLater.earliest, 540);
  assert.equal(restedLater.latest, hotelDay.deadline);
  assert.deepEqual(permittedElasticBounds(hotelDay, true, true, null, 540),
    { earliest: hotelDay.start, latest: hotelDay.deadline });
});

test('T11 · conditional full coverage outranks a normal-hours partial option', () => {
  const requested = [manual(40, 1), manual(30, 2), manual(20, 3)];
  const result = solveElasticStay({ ...common(), saved: [], requested, alternatives: true,
    evaluate: (sequence, normalOnly) => {
      const ids = sequence.stops.map(item => item.venueId);
      if (ids.length < 3) return fit(ids);
      return normalOnly ? { status: 'no_fit' } : fit(ids, 25);
    } });
  assert.equal(result.options[0].days[0].extraMinutes, 25);
  assert.equal(result.options[0].omitted.length, 0);
  const standardPartial = result.options.find(option => option.omitted.length && option.days[0].extraMinutes === 0);
  assert.deepEqual(standardPartial?.omitted, [40]);
});

test('T13 · split windows and last admission require the full visit before closing', () => {
  const { day, roads } = dayAndRoads();
  day.candidates[0].duration = 30;
  day.candidates[0].windows = [{ start: 560, end: 590, lastEntry: 560 }, { start: 940, end: 945 }];
  const exact = dailyRoadEligibility(day, roads, undefined, false, true, true, new Set([1]));
  const bounds = { earliest: day.start, latest: day.deadline };
  const result = elasticAtBounds(exact, day, [1], [1], [1], bounds, 450, true, Infinity);
  assert.equal(result.status, 'fit');
  if (result.status === 'fit') {
    assert.equal(result.value.data.validation.proposed!.stops[0].start, 560);
    assert.equal(result.value.data.validation.proposed!.stops[0].end, 590);
  }
  day.candidates[0].windows[0].end = 589;
  const oneMinuteShort = dailyRoadEligibility(day, roads, undefined, false, true, true, new Set([1]));
  assert.equal(elasticAtBounds(oneMinuteShort, day, [1], [1], [1], bounds, 450, true, Infinity).status, 'no_fit');
});

test('T10 · Pamban Bridge manual road evidence overrides only routine detours', () => {
  for (const [minutes,km] of [[276,323.9],[284,331.1]]) {
    const {day,roads} = dayAndRoads();
    day.candidates[1].name='Pamban Bridge';
    day.candidates[1].windows=[{start:360,end:1200}];
    day.start=360;
    day.deadline=1200;
    roads.matrix[0][2]=[minutes,km];
    roads.matrix[2][3]=[20,8];
    const check = () => elasticAtBounds(dailyRoadEligibility(day,roads,undefined,false,true,true,new Set([2])),
      day,[2],[2],[2],{earliest:360,latest:1200},450,true,Infinity);
    assert.equal(check().status,'fit');
    day.candidates[1].windows=[{start:360,end:420}];
    assert.equal(check().status,'no_fit');
  }
});

test('T03 T04 · 07:30 departure preserves temple, A and museum, then only the 18:45 return changes', () => {
  const { day } = dayAndRoads();
  // The 18:00 return is the arrival target. Keep the 20-minute protected margin on both days.
  day.deadline = 1100;
  const windows: [string, number, number, number][] = [
    ['Temple', 300, 720, 60], ['A', 570, 630, 60], ['Museum', 660, 720, 60],
    ['Afternoon commitment', 840, 1020, 180], ['B', 1035, 1080, 45],
  ];
  day.candidates = windows.map(([name, start, end, duration], i) => ({
    ...day.candidates[0], id: i + 1, name, duration, windows: [{start, end}],
  }));
  const refs = ['start', 'h1', 'h2', 'h3', 'h4', 'h5', 'end'];
  day.points = refs.map((ref, i) => ({ref, name:ref, point:{lat:10 + i / 100, lon:77}}));
  // Road minutes are raw. DVi's drive buffers bring the three morning legs to 30 minutes each.
  const matrix = refs.map((_, i) => refs.map((__, j): [number, number] => i === j ? [0,0] : [18,5]));
  matrix[3][4] = [7,2];
  matrix[4][5] = [7,2];
  matrix[4][6] = [33,12];
  matrix[5][6] = [22,8];
  const solve = (ids: number[], manual: number[]) => elasticAtBounds(
    dailyRoadEligibility(day, {refs, matrix}, undefined, false, true, true, new Set(manual)),
    day, ids, manual, manual, { earliest: 420, latest: 1200 }, 450, false, Infinity);
  const first = solve([1,2,3,4], [2]);
  assert.equal(first.status, 'fit');
  if (first.status !== 'fit') return;
  const plan = first.value.data.validation.proposed!;
  assert.deepEqual([first.value.earlyMinutes, first.value.lateMinutes, plan.arrival], [90,0,1080]);
  assert.deepEqual(plan.stops.slice(0,3).map(s => [s.start,s.end]), [[480,540],[570,630],[660,720]]);
  day.start = first.value.data.context.day.start;
  const second = solve([1,2,3,4,5], [2,5]);
  assert.equal(second.status, 'fit');
  if (second.status !== 'fit') return;
  assert.deepEqual([second.value.earlyMinutes, second.value.lateMinutes,
    second.value.data.validation.proposed!.arrival], [0,45,1125]);
});
