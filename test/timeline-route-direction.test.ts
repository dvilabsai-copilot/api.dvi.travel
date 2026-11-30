import assert from 'node:assert/strict';
import { test } from 'node:test';
import axios from 'axios';
import { TimelineDay1CandidateGateService } from '../src/modules/itineraries/engines/helpers/timeline-day1-candidate-gate.service';
import { orderPriorityApproach, TimelineRouteDirectionService, RoadRouter } from '../src/modules/itineraries/engines/helpers/timeline-route-direction.service';
import { TimelineOsrmRouteCache } from '../src/modules/itineraries/engines/helpers/timeline-osrm-route-cache';

type Stop = { id: number; x: number; destination?: boolean; close?: number; duration?: number };
const lineRoad: RoadRouter = async points => {
  const legs = points.slice(1).map((p, i) => ({ distanceKm: Math.abs(p.lon - points[i].lon), durationSeconds: Math.abs(p.lon - points[i].lon) * 60 }));
  return { distanceKm: legs.reduce((s, l) => s + l.distanceKm, 0), durationSeconds: legs.reduce((s, l) => s + l.durationSeconds, 0), legs };
};
const park: Stop = { id: 218, x: 60, destination: true, close: 18000, duration: 10800 };
const waterfall: Stop = { id: 228, x: 30, duration: 1200 };
const valara: Stop = { id: 357, x: 31, duration: 1200 };
function prepare(queue: Stop[], candidates = queue, startSeconds = 0, router: RoadRouter = lineRoad) {
  return orderPriorityApproach({ queue, candidates, startSeconds, id: s => s.id,
    coords: s => ({ lat: 10, lon: s.x }), eligible: () => true, target: s => !!s.destination,
    from: { lat: 10, lon: 0 }, roads: new TimelineRouteDirectionService(router),
    project: async (s, _from, start, travel) => {
      const end = start + travel + (s.duration || 0);
      return end <= (s.close ?? Infinity) ? end : null;
    },
  });
}
test('DVI20261115: waterfalls precede priority park when its full visit still fits', async () => {
  const result = await prepare([park, waterfall, valara]);
  assert.deepEqual(result.queue.map(s => s.id), [228, 357, 218]);
  assert.deepEqual([...result.approachIds].sort(), [218, 228, 357]);
});
test('late arrival preserves November priority destination and opening window', async () => {
  const result = await prepare([park, waterfall, valara], undefined, 3000);
  assert.equal(result.queue[0], park);
  assert.equal(result.approachIds.size, 0);
});
test('keeps a feasible subset when both preceding stops cannot fit', async () => {
  assert.deepEqual((await prepare([park, waterfall, valara], undefined, 1800)).queue.map(s => s.id), [228, 218, 357]);
});
test('destination stops encountered en route precede their farther priority target', async () => {
  const echo: Stop = { id: 483, x: 80, destination: true };
  const dam: Stop = { id: 223, x: 70, destination: true };
  assert.deepEqual((await prepare([echo, dam])).queue.map(s => s.id), [223, 483]);
});
test('does not move a far-behind candidate into a later approach', async () => {
  const result = await prepare([{ id: 1, x: 60, destination: true }, { id: 2, x: 80, destination: true }, { id: 3, x: -30 }]);
  assert.deepEqual(result.queue.map(s => s.id), [1, 2, 3]);
});
test('provider outage preserves candidate order and priority target', async () => {
  const queue = [park, waterfall, valara];
  assert.deepEqual((await prepare(queue, undefined, 0, async () => null)).queue, queue);
});
test('empty and single record inputs remain valid', async () => {
  assert.deepEqual((await prepare([])).queue, []);
  assert.deepEqual((await prepare([park])).queue, [park]);
});
test('different bucket records for the same hotspot survive missing road data', async () => {
  const source: Stop = { id: 218, x: 60 };
  assert.deepEqual((await prepare([source, park], undefined, 0, async () => null)).queue, [source, park]);
});
test('minor returns are allowed and heavy or slow returns are rejected', () => {
  assert.equal(TimelineRouteDirectionService.withinBudget({ extraKm: 2, extraSeconds: 240, baselineKm: 20 }), true);
  assert.equal(TimelineRouteDirectionService.withinBudget({ extraKm: 60, extraSeconds: 7200, baselineKm: 20 }), false);
  assert.equal(TimelineRouteDirectionService.withinBudget({ extraKm: 2, extraSeconds: 1200, baselineKm: 20 }), false);
});
test('small returns share a day budget and missing evidence cannot authorize a return', () => {
  const fit = { extraKm: 3, extraSeconds: 600, baselineKm: 20 };
  assert.equal(TimelineRouteDirectionService.withinBudget(fit, 3, 100), false);
  assert.equal(TimelineRouteDirectionService.withinBudget(fit, 0, 400), false);
  assert.equal(TimelineRouteDirectionService.withinBudget(null), false);
});
test('invalid coordinates never reach the provider', async () => {
  const roads = new TimelineRouteDirectionService(async () => { throw new Error('must not call provider'); });
  assert.equal(await roads.journey([{lat: 0, lon: 0}, {lat: 10, lon: 70}]), null);
  assert.equal(await roads.journey([{lat: NaN, lon: 70}, {lat: 10, lon: 70}]), null);
});

test('successful routes survive a new save and preserve waypoint order and leg metrics', async () => {
  const rows = new Map<string, unknown>();
  const reader = {
    async findUnique({ where }: { where: { route_key: string } }) {
      const journey = rows.get(where.route_key);
      return journey ? { journey } : null;
    },
  } as ConstructorParameters<typeof TimelineOsrmRouteCache>[0];
  const writer = {
    async createMany({ data, skipDuplicates }: {
      data: Array<{ route_key: string; journey: unknown }>;
      skipDuplicates: boolean;
    }) {
      assert.equal(skipDuplicates, true);
      let count = 0;
      for (const row of data) {
        if (rows.has(row.route_key)) continue;
        rows.set(row.route_key, structuredClone(row.journey));
        count++;
      }
      return { count };
    },
  } as Parameters<TimelineOsrmRouteCache['persist']>[0];
  const points = [{ lat: 10, lon: 76 }, { lat: 11, lon: 77 }, { lat: 12, lon: 78 }];
  const original = axios.get;
  let calls = 0;
  axios.get = (async () => {
    calls++;
    return { data: { code: 'Ok', routes: [{
      distance: 9000, duration: 600,
      legs: [{ distance: 2000, duration: 100 }, { distance: 7000, duration: 500 }],
    }] } };
  }) as typeof axios.get;

  try {
    const cold = new TimelineOsrmRouteCache(reader);
    const fresh = new TimelineRouteDirectionService(undefined, cold);
    const journey = await fresh.journey(points);
    assert.deepEqual(journey?.legs, [
      { distanceKm: 2, durationSeconds: 100 },
      { distanceKm: 7, durationSeconds: 500 },
    ]);
    assert.deepEqual(await fresh.journey(points), journey);
    await cold.persist(writer);
    assert.equal(cold.metrics.savedRoutes, 1);
    assert.equal(cold.metrics.memoryHits, 1);

    const warm = new TimelineOsrmRouteCache(reader);
    const repeat = new TimelineRouteDirectionService(undefined, warm);
    assert.deepEqual(await repeat.journey(points), journey);
    assert.equal(warm.metrics.databaseHits, 1);
    assert.equal(calls, 1);
    await repeat.journey([...points].reverse());
    assert.equal(calls, 2);
    await warm.persist(writer);
    assert.equal(rows.size, 2);
  } finally {
    axios.get = original;
  }
});

test('a database cache failure falls back and provider failures are never stored', async () => {
  const reader = {
    async findUnique() { throw new Error('cache unavailable'); },
  } as ConstructorParameters<typeof TimelineOsrmRouteCache>[0];
  const original = axios.get;
  axios.get = (async () => { throw new Error('router unavailable'); }) as typeof axios.get;

  try {
    const cache = new TimelineOsrmRouteCache(reader);
    const roads = new TimelineRouteDirectionService(undefined, cache);
    assert.equal(await roads.journey([{ lat: 10, lon: 76 }, { lat: 11, lon: 77 }]), null);
    assert.equal(cache.metrics.readFailed, true);
    assert.equal(cache.metrics.providerRequests, 1);
    await cache.persist({
      async createMany() { assert.fail('failed OSRM response must not be stored'); },
    });
    assert.equal(cache.metrics.savedRoutes, 0);
  } finally {
    axios.get = original;
  }
});
test('repeat planning is deterministic and does not mutate inputs', async () => {
  const queue = [park, waterfall, valara];
  const before = JSON.stringify(queue);
  assert.deepEqual((await prepare(queue)).queue, (await prepare(queue)).queue);
  assert.equal(JSON.stringify(queue), before);
});
test('road provider failure stops subsequent uncached requests on that route', async () => {
  const original = axios.get;
  let calls = 0;
  axios.get = (async () => { calls++; throw new Error('provider unavailable'); }) as any;
  try {
    const roads = new TimelineRouteDirectionService();
    assert.equal(await roads.journey([{ lat: 11, lon: 71 }, { lat: 12, lon: 72 }]), null);
    assert.equal(await roads.journey([{ lat: 11, lon: 71 }, { lat: 13, lon: 73 }]), null);
    assert.equal(calls, 1);
  } finally { axios.get = original; }
});
test('directional provider results are cached and reversed journeys are fetched separately', async () => {
  const original = axios.get;
  let calls = 0;
  axios.get = (async () => { calls++; return { data: { code: 'Ok', routes: [
    { distance: 1000, duration: 120, legs: [{ distance: 1000, duration: 120 }] },
  ] } }; }) as any;
  try {
    const a = { lat: 14, lon: 74 }, b = { lat: 15, lon: 75 };
    const roads = new TimelineRouteDirectionService();
    assert.equal((await roads.journey([a, b]))?.distanceKm, 1);
    await roads.journey([a, b]);
    await roads.journey([b, a]);
    assert.equal(calls, 2);
  } finally { axios.get = original; }
});

test('rebuilding after a waterfall does not project a suppressed Cochin visit before the park', async () => {
  const source = { id: 244, x: -30, duration: 18000, bucket: 'source', priority: 1 };
  const first = { ...waterfall, bucket: 'en_route', priority: 15 };
  const next = { ...valara, bucket: 'en_route', priority: 16 };
  const target = { ...park, bucket: 'destination', priority: 1 };
  const queue = [first, source, target, next];
  const gate = new TimelineDay1CandidateGateService();
  const result = await orderPriorityApproach({
    queue, candidates: queue, id: s => s.id,
    coords: s => ({lat: 10, lon: s.x}), eligible: s => s.bucket !== 'source',
    target: s => s.bucket === 'destination', from: {lat: 10, lon: 0}, startSeconds: 0,
    roads: new TimelineRouteDirectionService(lineRoad),
    shouldSkip: s => gate.shouldSkip({
      route: {itinerary_route_ID: 26395},
      hotspot: {hotspot_ID: s.id, hotspot_priority: s.priority, matched_bucket: s.bucket},
      currentTime: '08:00:00', isRouteSourceTerminal: true, hasLaterOvernightInSourceCity: true,
      isHotspotAlreadyPlanned: () => false, resolveTimelineBucket: h => h.matched_bucket,
      isSourceBucket: b => b === 'source', isRouteMovementBucket: b => b === 'en_route',
      logHotspotCandidateEvaluation: () => undefined,
    }),
    project: async (s, _from, start, travel) => {
      assert.notEqual(s.id, source.id, 'an excluded source visit must not consume projected time');
      const end = start + travel + s.duration;
      return end <= (s.id === target.id ? target.close : Infinity) ? end : null;
    },
  });
  assert.deepEqual(result.queue.map(s => s.id), [228, 357, 218, 244]);
  assert.ok(result.queue.includes(source), 'normal scheduling still owns rejection logging');
  assert.deepEqual([...result.approachIds].sort(), [218, 228, 357]);
});

test('a saved waterfall-first order is reconsidered for early and later arrivals', async () => {
  const saved = [waterfall, park, valara];
  assert.deepEqual((await prepare(saved)).queue.map(s => s.id), [228, 357, 218]);
  assert.deepEqual((await prepare(saved, undefined, 3000)).queue.map(s => s.id), [218, 228, 357]);
});

test('priority lookahead preserves a legitimate source prefix', async () => {
  const source: Stop = {id: 99, x: 1, duration: 60};
  const queue = [source, park, waterfall];
  const result = await orderPriorityApproach({queue, candidates: queue, id: s => s.id,
    coords: s => ({lat: 10, lon: s.x}), eligible: s => s.id !== source.id,
    target: s => s.id === park.id, from: {lat: 10, lon: 0}, startSeconds: 0,
    roads: new TimelineRouteDirectionService(lineRoad),
    project: async (s, _from, start, travel) => start + travel + (s.duration || 0),
  });
  assert.equal(result.queue[0], source);
});

test('a source-city stop interleaved after a waterfall cannot take precedence over the priority window', async () => {
  const source: Stop = {id: 245, x: -30, duration: 18000};
  const dam: Stop = {id: 223, x: 70, destination: true, duration: 3600};
  const queue = [waterfall, source, dam, park, valara];
  const result = await orderPriorityApproach({queue, candidates: queue, id: s => s.id,
    coords: s => ({lat: 10, lon: s.x}), eligible: s => s.id !== source.id,
    target: s => !!s.destination, targetPriority: s => s.id === park.id ? 1 : 3,
    from: {lat: 10, lon: 0}, startSeconds: 0, roads: new TimelineRouteDirectionService(lineRoad),
    project: async (s, _from, start, travel) => {
      if (s.id === source.id) {
        assert.ok(start >= 16800, 'the source detour must not steal time before the priority park');
        return null;
      }
      const end = start + travel + (s.duration || 0);
      return end <= (s.id === park.id ? park.close : Infinity) ? end : null;
    },
  });
  assert.deepEqual(result.queue.map(s => s.id), [228, 357, 218, 245, 223]);
});
