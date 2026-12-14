import assert from 'node:assert/strict';
import test from 'node:test';
import { ItineraryRouteRoadMatrix } from '../src/modules/itineraries/services/itinerary-route-road-matrix.service';
import { ItineraryRouteOptimizationService, refineManualRoadCandidates } from '../src/modules/itineraries/services/itinerary-route-optimization.service';
import { ItineraryRouteNormalizationService } from '../src/modules/itineraries/services/itinerary-route-normalization.service';

// Synthetic coordinates and distances are test fixtures, never production defaults.
const labels = ['A', 'B', 'C', 'D'];
const points = labels.map((_, i) => ({ lat: 10, lon: 75 + i }));
const distances = [
  [0, 200000, 150000, 300000],
  [210000, 0, 150000, 200000],
  [160000, 100000, 0, 150000],
  [310000, 220000, 170000, 0],
];
const durations = distances.map(row => row.map(n => n ? 3600 : 0));
const rows = labels.flatMap((name, i) => labels.map((destination, j) => ({
  source_location: name, source_location_lattitude: String(points[i].lat),
  source_location_longitude: String(points[i].lon), destination_location: destination,
  destination_location_lattitude: String(points[j].lat), destination_location_longitude: String(points[j].lon),
})));
const routeBase = 'https://routing.invalid/route/v1/driving';
const env = { OSRM_BASE_URL: routeBase };
const prisma = (data = rows) => ({ dvi_stored_locations: { findMany: async () => data.map(row => ({distance:'100',...row})) }, dvi_global_settings:{findFirst:async()=>({itinerary_distance_limit:450})} }) as any;
const routeRows = (chain: string[]) => chain.slice(1).map((destination, index) => ({
  itinerary_route_id: index + 1, location_name: chain[index], next_visiting_location: destination,
  itinerary_route_date: `2026-12-${10 + index}T00:00:00+05:30`, no_of_days: index + 1,
  no_of_km: '999', direct_to_next_visiting_place: 0, via_route: '', via_routes: [],
}));

function snapFixture(input: unknown) {
  return String(input).split('?')[0].split('/').at(-1)!.split(';').map(raw => ({
    location: raw.split(',').map(Number), distance: 0,
  }));
}

function fakeProvider(options: { matrix?: Array<Array<number | null>>; mismatch?: boolean; fail?: boolean; firstLegOffsetMetres?: number } = {}) {
  const calls: string[] = [];
  const matrix = options.matrix ?? distances;
  const fetcher: typeof fetch = async input => {
    const url = String(input);
    calls.push(url);
    if (options.fail) return new Response('', { status: 503 });
    const indices = url.split('?')[0].split('/').at(-1)!.split(';').map(raw => Number(raw.split(',')[0]) - 75);
    if (url.includes('/table/')) {
      return Response.json({ code: 'Ok', sources: snapFixture(input), destinations: snapFixture(input), distances: indices.map(i => indices.map(j => matrix[i][j])),
        durations: indices.map(i => indices.map(j => durations[i][j])) });
    }
    const legs = indices.slice(1).map((j, i) => ({
      distance: (matrix[indices[i]][j] ?? 0) + (i === 0 ? options.firstLegOffsetMetres ?? 0 : 0),
      duration: durations[indices[i]][j],
    }));
    return Response.json({ code: 'Ok', waypoints: snapFixture(input), routes: [{ legs,
      distance: legs.reduce((sum, leg) => sum + leg.distance, 0) + (options.mismatch ? 1000 : 0),
      duration: legs.reduce((sum, leg) => sum + leg.duration, 0),
    }] });
  };
  return { calls, fetcher };
}

test('one directional table returns independent A→B and B→A values', async () => {
  const provider = fakeProvider();
  const matrix = await ItineraryRouteRoadMatrix.load(prisma(), labels, provider.fetcher, env);
  assert.equal(provider.calls.length, 1);
  assert.match(provider.calls[0], /\/table\/v1\/driving\//);
  assert.match(provider.calls[0], /annotations=distance,duration/);
  assert.equal(matrix.get('A', 'B')?.distanceKm, 200);
  assert.equal(matrix.get('B', 'A')?.distanceKm, 210);
  assert.equal(matrix.get('B', 'B')?.distanceKm, 0);
  assert.equal(matrix.get('unknown', 'unknown'), null);
  assert.equal((await matrix.verifyJourney(['A', 'C', 'B', 'D']))?.distanceKm, 450);
});

test('missing metric is not zero, no reverse fallback', async () => {
  const modified = distances.map(row => [...row] as Array<number | null>);
  modified[0][1] = null;
  const provider = fakeProvider({ matrix: modified });
  const matrix = await ItineraryRouteRoadMatrix.load(prisma(), labels, provider.fetcher, env);
  assert.equal(matrix.get('A', 'B'), null);
  assert.equal(matrix.get('B', 'A')?.distanceKm, 210);
});

test('ambiguous coordinates, blank coordinates, and provider errors fail closed', async () => {
  const provider = fakeProvider();
  await assert.rejects(() => ItineraryRouteRoadMatrix.load(prisma([...rows, { ...rows[0], source_location_lattitude: '30' }]), labels, provider.fetcher, env), /ambiguous/);
  const noA = rows.filter(row => row.source_location !== 'A' && row.destination_location !== 'A');
  await assert.rejects(() => ItineraryRouteRoadMatrix.load(prisma(noA), labels, provider.fetcher, env), /Missing/);
  assert.equal(provider.calls.length, 0);
  await assert.rejects(() => ItineraryRouteRoadMatrix.load(prisma(), labels, fakeProvider({ fail: true }).fetcher, env), /503/);
});

test('geometry-route distance disagreement fails verification', async () => {
  const matrix = await ItineraryRouteRoadMatrix.load(prisma(), labels, fakeProvider({ mismatch: true }).fetcher, env);
  assert.equal(await matrix.verifyJourney(['A', 'B', 'C', 'D']), null);
});

test('dedicated OSRM verifies a small distance drift and publishes Route distances', async () => {
  const sharedProvider = fakeProvider({ firstLegOffsetMetres: 6.1 });
  const shared = await ItineraryRouteRoadMatrix.load(prisma(), labels, sharedProvider.fetcher, env);
  assert.equal(await shared.verifyJourney(labels), null);

  const dedicatedEnv = {
    ...env,
    ROUTE_OPT_OSRM_ROUTE_URL: 'https://dedicated.invalid/route/v1/driving',
    ROUTE_OPT_OSRM_TABLE_URL: 'https://different.invalid/table/v1/driving',
  };
  const rejectedProvider = fakeProvider({ firstLegOffsetMetres: 11 });
  const rejected = await ItineraryRouteRoadMatrix.load(prisma(), labels, rejectedProvider.fetcher, dedicatedEnv);
  assert.equal(await rejected.verifyJourney(labels), null);

  const previousEnv = process.env;
  const previousFetch = globalThis.fetch;
  const provider = fakeProvider({ firstLegOffsetMetres: 6.1 });
  process.env = { ...previousEnv, ...dedicatedEnv, DVI_ROUTE_OPT_ROAD_MATRIX_ENABLED: 'true' };
  globalThis.fetch = provider.fetcher;
  try {
    const service = new ItineraryRouteOptimizationService(prisma(), new ItineraryRouteNormalizationService());
    const preview = await service.previewRouteOptions(routeRows(labels), { no_of_days: 3 });
    assert.equal(preview.distanceSource, 'osrm');
    assert.equal(preview.originalDistanceKm, 500.01);
    assert.equal(preview.candidates[0].metrics.totalDistanceKm, 450.01);
    assert.deepEqual(preview.candidates[0].segmentDistancesKm, [150.0061, 100, 200]);
    assert.deepEqual(preview.candidates[0].routes.map(row => row.no_of_km), ['150.0061', '100', '200']);
    assert.match(provider.calls[0], /^https:\/\/dedicated\.invalid\/table\/v1\/driving\//);
    assert.ok(provider.calls.slice(1).every(url => url.startsWith('https://dedicated.invalid/route/v1/driving/')));
  } finally {
    process.env = previousEnv;
    globalThis.fetch = previousFetch;
  }
});

test('enabled optimizer uses verified directional kilometres, preserves endpoints, dates and original data', async () => {
  const oldFlag = process.env.DVI_ROUTE_OPT_ROAD_MATRIX_ENABLED;
  const oldUrl = process.env.OSRM_BASE_URL;
  const oldFetch = globalThis.fetch;
  const oldTable = process.env.ROUTE_OPT_OSRM_TABLE_URL;
  process.env.DVI_ROUTE_OPT_ROAD_MATRIX_ENABLED = 'true';
  process.env.OSRM_BASE_URL = routeBase;
  delete process.env.ROUTE_OPT_OSRM_TABLE_URL;
  const provider = fakeProvider();
  globalThis.fetch = provider.fetcher;
  try {
    const input = routeRows(labels);
    const snapshot = structuredClone(input);
    const plan = { no_of_days: 3, arrival_point: 'A', departure_point: 'D' };
    const service = new ItineraryRouteOptimizationService(prisma(), new ItineraryRouteNormalizationService());
    const preview = await service.previewRouteOptions(input, plan);
    assert.equal(preview.optimized, true);
    assert.equal(preview.distanceSource, 'osrm');
    assert.equal(preview.originalDistanceKm, 500);
    assert.equal(preview.candidates[0].metrics.totalDistanceKm, 450);
    assert.deepEqual(preview.candidates[0].routeLocations, ['A', 'C', 'B', 'D']);
    assert.deepEqual(preview.candidates[0].segmentDistancesKm, [150, 100, 200]);
    assert.deepEqual(preview.candidates[0].routes.map(row => row.no_of_km), ['150', '100', '200']);
    assert.deepEqual(preview.candidates[0].routes.map(row => row.itinerary_route_date), input.map(row => row.itinerary_route_date));
    assert.deepEqual(input, snapshot);
    assert.equal(provider.calls.filter(url => url.includes('/table/')).length, 1);
    const shorter = routeRows(['A', 'C', 'B', 'D']);
    assert.equal(await service.optimizeRouteOrder(shorter, plan), shorter);
    const protectedRoutes = routeRows(labels);
    protectedRoutes[0].via_route = 'Required stop';
    assert.equal(await service.optimizeRouteOrder(protectedRoutes, plan), protectedRoutes);
    const noNewPair = rows.filter(row => !(row.source_location === 'A' && row.destination_location === 'C'));
    const limited = new ItineraryRouteOptimizationService(prisma(noNewPair), new ItineraryRouteNormalizationService());
    assert.equal(await limited.optimizeRouteOrder(input, plan), input);
    const missing = distances.map(row => [...row] as Array<number | null>);
    missing[0][1] = null;
    globalThis.fetch = fakeProvider({ matrix: missing }).fetcher;
    assert.equal(await service.optimizeRouteOrder(input, plan), input);
    globalThis.fetch = fakeProvider({ mismatch: true }).fetcher;
    assert.equal(await service.optimizeRouteOrder(input, plan), input);
    globalThis.fetch = fakeProvider({ fail: true }).fetcher;
    assert.equal(await service.optimizeRouteOrder(input, plan), input);
  } finally {
    globalThis.fetch = oldFetch;
    if (oldFlag === undefined) delete process.env.DVI_ROUTE_OPT_ROAD_MATRIX_ENABLED; else process.env.DVI_ROUTE_OPT_ROAD_MATRIX_ENABLED = oldFlag;
    if (oldUrl === undefined) delete process.env.OSRM_BASE_URL; else process.env.OSRM_BASE_URL = oldUrl;
    if (oldTable === undefined) delete process.env.ROUTE_OPT_OSRM_TABLE_URL; else process.env.ROUTE_OPT_OSRM_TABLE_URL = oldTable;
  }
});

test('nearby coordinate variants resolve deterministically and keep compatible master pairs', async () => {
  const nearbyRows = rows.map(row => row.source_location === 'A' && row.destination_location === 'B'
    ? { ...row, source_location_lattitude: String(points[0].lat + 0.002) }
    : row);
  for (const data of [nearbyRows, [...nearbyRows].reverse()]) {
    const provider = fakeProvider();
    const matrix = await ItineraryRouteRoadMatrix.load(prisma(data), labels, provider.fetcher, env);
    assert.match(provider.calls[0], /75\.000000,10\.000000;/);
    assert.equal(matrix.get('A', 'B')?.distanceKm, 200);
    assert.equal(matrix.get('B', 'A')?.distanceKm, 210);
    assert.equal(matrix.canSavePair('A', 'B'), true);
    assert.equal((await matrix.verifyJourney(['A', 'C', 'B', 'D']))?.distanceKm, 450);
  }
  const missingPair = nearbyRows.filter(row => !(row.source_location === 'A' && row.destination_location === 'B'));
  const matrix = await ItineraryRouteRoadMatrix.load(prisma(missingPair), labels, fakeProvider().fetcher, env);
  assert.equal(matrix.canSavePair('A', 'B'), false);
});

test('coordinate reconciliation honors its configured radius and rejects conflicting points', async () => {
  const nearbyRows = rows.map(row => row.source_location === 'A' && row.destination_location === 'B'
    ? { ...row, source_location_lattitude: String(points[0].lat + 0.002) }
    : row);
  const provider = fakeProvider();
  await assert.rejects(() => ItineraryRouteRoadMatrix.load(prisma(nearbyRows), labels, provider.fetcher, {
    ...env, ROUTE_OPT_COORDINATE_TOLERANCE_METRES: '100',
  }), /ambiguous coordinates for A/);
  assert.equal(provider.calls.length, 0);
});

test('nearby variants do not merge separately named terminals and cities', async () => {
  const separate = [
    { source_location: 'City', source_location_lattitude: '10', source_location_longitude: '75',
      destination_location: 'City Airport', destination_location_lattitude: '10.002', destination_location_longitude: '75' },
  ];
  const provider: typeof fetch = async input => {
    assert.match(String(input), /75\.000000,10\.000000;75\.000000,10\.002000/);
    return Response.json({ code: 'Ok', sources: snapFixture(input), destinations: snapFixture(input), distances: [[0, 400], [500, 0]], durations: [[0, 60], [90, 0]] });
  };
  const matrix = await ItineraryRouteRoadMatrix.load(prisma(separate), ['City', 'City Airport'], provider, env);
  assert.equal(matrix.get('City', 'City Airport')?.distanceKm, 0.4);
  assert.equal(matrix.get('City Airport', 'City')?.distanceKm, 0.5);
  assert.equal(matrix.canSavePair('City Airport', 'City'), false);
});

// Regression fixtures model the observed 903:1:1 city-coordinate conflict.
// A fake routing provider keeps tests independent of live OSRM availability.
const consensusEnv = { ...env, ROUTE_OPT_ALLOW_COORDINATE_CONSENSUS: 'true' };
function consensusRows(name = 'Trivandrum', count = 903, distantLat = '8.533155753214823') {
  const canonical = {
    source_location: name, source_location_lattitude: '8.5241391',
    source_location_longitude: '76.9366376', destination_location: 'Kanyakumari',
    destination_location_lattitude: '8.0843512', destination_location_longitude: '77.549501',
  };
  return [
    ...Array.from({ length: count }, () => ({ ...canonical })),
    { ...canonical, source_location_lattitude: '8.529722220842487', source_location_longitude: '76.93566301755574', destination_location: 'Other city' },
    { ...canonical, source_location_lattitude: distantLat, source_location_longitude: '76.92662440785436', destination_location: 'Other city' },
  ];
}
function consensusProvider() {
  const calls: string[] = [];
  const fetcher: typeof fetch = async input => {
    calls.push(String(input));
    return Response.json({ code: 'Ok', sources: snapFixture(input), destinations: snapFixture(input), distances: [[0, 90000], [91000, 0]], durations: [[0, 7200], [7300, 0]] });
  };
  return { calls, fetcher };
}

test('strict default still rejects the observed Trivandrum conflict', async () => {
  const provider = consensusProvider();
  await assert.rejects(() => ItineraryRouteRoadMatrix.load(prisma(consensusRows()), ['Trivandrum', 'Kanyakumari'], provider.fetcher, env), /ambiguous coordinates for Trivandrum/);
  assert.equal(provider.calls.length, 0);
});

test('opt-in city consensus resolves 903:1:1 variants without changing stored rows', async () => {
  const data = consensusRows();
  const snapshot = structuredClone(data);
  const provider = consensusProvider();
  const matrix = await ItineraryRouteRoadMatrix.load(prisma(data), ['Trivandrum', 'Kanyakumari'], provider.fetcher, consensusEnv);
  assert.match(provider.calls[0], /76\.936638,8\.524139;/);
  assert.equal(matrix.get('Trivandrum', 'Kanyakumari')?.distanceKm, 90);
  assert.equal(matrix.get('Kanyakumari', 'Trivandrum')?.distanceKm, 91);
  assert.equal(matrix.canSavePair('Trivandrum', 'Kanyakumari'), true);
  assert.deepEqual(data, snapshot);
});

test('consensus does not relax endpoint validation for a conflicting master pair', async () => {
  const data = consensusRows().map((row, i) => i < 903 ? { ...row, destination_location: 'Other city' } : { ...row, destination_location: 'Kanyakumari' });
  const matrix = await ItineraryRouteRoadMatrix.load(prisma(data), ['Trivandrum', 'Kanyakumari'], consensusProvider().fetcher, consensusEnv);
  assert.equal(matrix.canSavePair('Trivandrum', 'Kanyakumari'), false);
});

test('consensus rejects weak majorities, distant outliers, excess outliers and terminal conflicts', async () => {
  const scenarios = [
    { name: 'Trivandrum', data: consensusRows('Trivandrum', 100) },
    { name: 'Trivandrum', data: consensusRows('Trivandrum', 903, '8.60') },
    { name: 'Trivandrum', data: [...consensusRows(), consensusRows().at(-1)!] },
    { name: 'Trivandrum Airport', data: consensusRows('Trivandrum Airport') },
  ];
  for (const scenario of scenarios) {
    const provider = consensusProvider();
    await assert.rejects(() => ItineraryRouteRoadMatrix.load(prisma(scenario.data), [scenario.name, 'Kanyakumari'], provider.fetcher, consensusEnv), /ambiguous coordinates/);
    assert.equal(provider.calls.length, 0);
  }
});

test('explains an impossible departure-day window and preserves the input', async () => {
  const previousEnv = process.env;
  const previousFetch = globalThis.fetch;
  process.env = { ...previousEnv, DVI_ROUTE_OPT_ROAD_MATRIX_ENABLED: 'true', ITINERARY_AUTO_OPTIMIZATION_ENABLED: 'false', ROUTE_OPT_OSRM_ROUTE_URL: routeBase };
  globalThis.fetch = fakeProvider().fetcher;
  try {
    const input = routeRows(labels).map((row, index) => index === 2 ? { ...row, route_start_time: '08:00', route_end_time: '08:30' } : row);
    const snapshot = structuredClone(input);
    const service = new ItineraryRouteOptimizationService(prisma(), new ItineraryRouteNormalizationService());
    const result = await service.previewRouteOptions(input, { no_of_days: 3 });
    assert.equal(result.optimized, false);
    assert.match(result.fallbackReason ?? '', /Departure-day travel time exceeded: Day 3 has 30 minutes available, but the shortest road-matrix drive to D takes 60 minutes/);
    assert.deepEqual(input, snapshot);
  } finally {
    process.env = previousEnv;
    globalThis.fetch = previousFetch;
  }
});

test('names the conflicting selected location without relaxing coordinate verification', async () => {
  const previousEnv = process.env;
  const previousFetch = globalThis.fetch;
  const provider = fakeProvider();
  process.env = { ...previousEnv, DVI_ROUTE_OPT_ROAD_MATRIX_ENABLED: 'true', ITINERARY_AUTO_OPTIMIZATION_ENABLED: 'false', ROUTE_OPT_OSRM_ROUTE_URL: routeBase, ROUTE_OPT_ALLOW_COORDINATE_CONSENSUS: 'false', ROUTE_OPT_COORDINATE_TOLERANCE_METRES: '300' };
  globalThis.fetch = provider.fetcher;
  try {
    const data = [...rows, { ...rows[0], source_location_lattitude: '30' }];
    const service = new ItineraryRouteOptimizationService(prisma(data), new ItineraryRouteNormalizationService());
    const result = await service.previewRouteOptions(routeRows(labels), { no_of_days: 3 });
    assert.equal(result.optimized, false);
    assert.match(result.fallbackReason ?? '', /Missing or inconsistent road coordinates for A\./);
    assert.equal(provider.calls.length, 0);
  } finally {
    process.env = previousEnv;
    globalThis.fetch = previousFetch;
  }
});

test('manual minimum-km preview preserves split repeat stays as literal occurrences', async () => {
  const previousEnv = process.env;
  const previousFetch = globalThis.fetch;
  process.env = { ...previousEnv, DVI_ROUTE_OPT_ROAD_MATRIX_ENABLED: 'true', ITINERARY_AUTO_OPTIMIZATION_ENABLED: 'false', ROUTE_OPT_OSRM_ROUTE_URL: routeBase, ROUTE_OPT_OSRM_TABLE_URL: 'https://routing.invalid/table/v1/driving' };
  globalThis.fetch = fakeProvider().fetcher;
  try {
    const chain = ['A', 'B', 'B', 'C', 'B', 'B', 'D'];
    const input = routeRows(chain).map(row => ({ ...row, itinerary_route_id: 0 }));
    const snapshot = structuredClone(input);
    const service = new ItineraryRouteOptimizationService(prisma(), new ItineraryRouteNormalizationService());
    const plan = { itinerary_plan_id: 0, no_of_days: 6, arrival_point: 'A', departure_point: 'D' };
    const preview = await service.previewRouteOptions(input, plan);
    assert.equal(preview.optimized, true);
    assert.equal(preview.originalDistanceKm, 650);
    const best = preview.candidates[0];
    assert.equal(best.metrics.totalDistanceKm, 450);
    assert.deepEqual(best.routeLocations, ['A', 'C', 'B', 'B', 'B', 'B', 'D']);
    assert.equal(best.routes.length, input.length);
    assert.deepEqual(best.routes.map(row => row.itinerary_route_date), input.map(row => row.itinerary_route_date));
    assert.deepEqual(input, snapshot);
    // Do not move an explicit protected day in a new draft.
    const protectedInput = input.map((row, index) => index === 0 ? { ...row, via_route: 'Required stop' } : row);
    assert.equal((await service.previewRouteOptions(protectedInput, plan)).optimized, false);
    // The change must not unlock stay dates in existing saved itineraries.
    const saved = await service.previewRouteOptions(input, { ...plan, itinerary_plan_id: 123 });
    if (saved.optimized) {
      for (const [index, row] of input.entries()) {
        if (row.location_name === row.next_visiting_location) {
          assert.equal(saved.candidates[0].routes[index].location_name, row.location_name);
          assert.equal(saved.candidates[0].routes[index].next_visiting_location, row.next_visiting_location);
        }
      }
    }
    const longChain = ['A', 'B', 'B', 'C', 'C', 'B', 'B', 'B', 'C', 'C', 'B', 'B', 'C', 'B', 'B', 'B', 'C', 'D'];
    const longInput = routeRows(longChain).map(row => ({ ...row, itinerary_route_id: 0 }));
    const longSnapshot = structuredClone(longInput);
    const longResult = await service.previewRouteOptions(longInput, { ...plan, no_of_days: 17 });
    assert.equal(longResult.optimized, true);
    const longBest = longResult.candidates[0];
    assert.equal(longBest.metrics.totalDistanceKm, 450);
    assert.equal(longBest.routes.length, 17);
    assert.deepEqual([...longBest.routeLocations].sort(), [...longChain].sort());
    assert.equal(longBest.routeLocations[0], 'A');
    assert.equal(longBest.routeLocations.at(-1), 'D');
    assert.deepEqual(longBest.routes.map(row => row.itinerary_route_date), longInput.map(row => row.itinerary_route_date));
    assert.deepEqual(longInput, longSnapshot);
    const automatic = await service.optimizeRouteOrder(input, plan);
    for (const [index, row] of input.entries()) {
      if (row.location_name === row.next_visiting_location) {
        assert.equal(automatic[index].location_name, row.location_name);
        assert.equal(automatic[index].next_visiting_location, row.next_visiting_location);
      }
    }
  } finally {
    process.env = previousEnv;
    globalThis.fetch = previousFetch;
  }
});

test('new draft with missing original road leg returns only a verified alternative', async () => {
  const previousEnv = process.env;
  const previousFetch = globalThis.fetch;
  process.env = { ...previousEnv, DVI_ROUTE_OPT_ROAD_MATRIX_ENABLED: 'true', ITINERARY_AUTO_OPTIMIZATION_ENABLED: 'false', ROUTE_OPT_OSRM_ROUTE_URL: routeBase, ROUTE_OPT_OSRM_TABLE_URL: 'https://routing.invalid/table/v1/driving' };
  const missing = distances.map(row => [...row] as Array<number | null>);
  missing[0][1] = null; // A -> B unavailable; A -> C -> B -> D still valid.
  const provider = fakeProvider({ matrix: missing });
  globalThis.fetch = provider.fetcher;
  try {
    const input = routeRows(['A', 'B', 'C', 'D']).map(row => ({ ...row, itinerary_route_id: 0 }));
    const snapshot = structuredClone(input);
    const plan = { itinerary_plan_id: 0, no_of_days: 3, arrival_point: 'A', departure_point: 'D' };
    const service = new ItineraryRouteOptimizationService(prisma(), new ItineraryRouteNormalizationService());
    const result = await service.previewRouteOptions(input, plan);
    assert.equal(result.optimized, true);
    assert.equal(result.distanceSource, 'osrm');
    assert.equal(result.originalDistanceKm, undefined);
    assert.equal(result.originalDistanceUnavailable, true);
    assert.deepEqual(result.candidates[0].routeLocations, ['A', 'C', 'B', 'D']);
    assert.equal(result.candidates[0].metrics.totalDistanceKm, 450);
    assert.deepEqual(result.candidates[0].segmentDistancesKm, [150, 100, 200]);
    assert.deepEqual(result.candidates[0].routes.map(row => row.itinerary_route_date), input.map(row => row.itinerary_route_date));
    assert.deepEqual(input, snapshot);
    assert.equal(provider.calls.filter(url => url.includes('/route/')).length, 1);
    // Saved records and automatic-save entry point remain fail-closed.
    assert.equal((await service.previewRouteOptions(input, { ...plan, itinerary_plan_id: 123 })).optimized, false);
    assert.equal(await service.optimizeRouteOrder(input, plan), input);
    const protectedInput = input.map((row, i) => i === 0 ? { ...row, via_route: 'Required stop' } : row);
    assert.equal((await service.previewRouteOptions(protectedInput, plan)).optimized, false);
    const noNewPair = rows.filter(row => !(row.source_location === 'A' && row.destination_location === 'C'));
    const restricted = new ItineraryRouteOptimizationService(prisma(noNewPair), new ItineraryRouteNormalizationService());
    assert.equal((await restricted.previewRouteOptions(input, plan)).optimized, false);
    globalThis.fetch = fakeProvider({ matrix: missing, mismatch: true }).fetcher;
    assert.equal((await service.previewRouteOptions(input, plan)).optimized, false);
    missing[0][2] = null;
    globalThis.fetch = fakeProvider({ matrix: missing }).fetcher;
    const impossible = await service.previewRouteOptions(input, plan);
    assert.equal(impossible.optimized, false);
    assert.equal(impossible.originalDistanceUnavailable, undefined);
    assert.deepEqual(input, snapshot);
    // With a known baseline, never claim it is missing or accept a longer route.
    globalThis.fetch = fakeProvider().fetcher;
    const known = await service.previewRouteOptions(input, plan);
    assert.equal(known.originalDistanceKm, 500);
    assert.equal(known.originalDistanceUnavailable, undefined);
    assert.equal(known.candidates[0].metrics.totalDistanceKm, 450);
  } finally {
    process.env = previousEnv;
    globalThis.fetch = previousFetch;
  }
});


test('rejects remote road snapping even when OSRM returns Ok', async () => {
  const provider = fakeProvider();
  for (const key of ['sources', 'destinations'] as const) {
    for (const mode of ['remote', 'missing'] as const) {
      const fetcher: typeof fetch = async (input, init) => {
        assert.match(String(input), /radiuses=1000;1000;1000;1000/);
        const body = await (await provider.fetcher(input, init)).json() as any;
        if (mode === 'missing') delete body[key];
        else body[key][0] = { location: [75, 11.2], distance: 1 }; // Do not trust an incorrect reported distance.
        return Response.json(body);
      };
      await assert.rejects(() => ItineraryRouteRoadMatrix.load(prisma(), labels, fetcher, env), /Unsafe OSRM|waypoint metadata unavailable/);
    }
  }
});

test('rejects remote or missing final route waypoints', async () => {
  const provider = fakeProvider();
  for (const mode of ['remote', 'missing'] as const) {
    const fetcher: typeof fetch = async (input, init) => {
      assert.match(String(input), /radiuses=1000;1000;1000;1000/);
      const body = await (await provider.fetcher(input, init)).json() as any;
      if (String(input).includes('/route/')) {
        if (mode === 'missing') delete body.waypoints;
        else body.waypoints[0] = { location: [75, 11.2], distance: 1 };
      }
      return Response.json(body);
    };
    const matrix = await ItineraryRouteRoadMatrix.load(prisma(), labels, fetcher, env);
    assert.equal(await matrix.verifyJourney(labels), null);
  }
});


test('bounded matrix handles 4, 15, 20, 30 and 40 locations and verifies independent directional legs', async () => {
  for (const count of [4,15,20,30,40]) {
    const names = Array.from({length:count},(_,i)=>'Batch city '+i);
    const step = count >= 20 ? 0.3 : 0.01;
    const scale = count >= 20 ? 50000 : 2000;
    const lat = (i:number)=>String(10+i*step);
    const data = names.slice(1).map((name,i)=>({source_location:names[0],source_location_lattitude:lat(0),source_location_longitude:'75',destination_location:name,destination_location_lattitude:lat(i+1),destination_location_longitude:'75'}));
    let tableCalls=0, routeCalls=0;
    const provider: typeof fetch = async input => {
      const u=String(input), wp=snapFixture(input);
      const ids=wp.map(w=>Math.round((w.location[1]-10)/step));
      const dist=(a:number,b:number)=>a===b?0:Math.abs(a-b)*scale+100+(b>a?1:2);
      assert.match(u,/radiuses=1000/);
      if(u.includes('/table/')) {
        tableCalls++;
        if(ids.length>8)return Response.json({code:'NoSegment'},{status:400});
        return Response.json({code:'Ok',sources:wp,destinations:wp,distances:ids.map(a=>ids.map(b=>dist(a,b))),durations:ids.map(a=>ids.map(b=>dist(a,b)/10))});
      }
      routeCalls++;
      const legs=ids.slice(1).map((b,i)=>({distance:dist(ids[i],b),duration:dist(ids[i],b)/10}));
      return Response.json({code:'Ok',waypoints:wp,routes:[{legs,distance:legs.reduce((a,b)=>a+b.distance,0),duration:legs.reduce((a,b)=>a+b.duration,0)}]});
    };
    const matrix=await ItineraryRouteRoadMatrix.load(prisma(data),names,provider,env);
    for(let i=0;i<count;i++)for(let j=0;j<count;j++)if(i!==j)assert.equal(matrix.get(names[i],names[j])?.distanceKm,(Math.abs(i-j)*scale+100+(j>i?1:2))/1000);
    const journey=[...names.slice(0,2),names[1],...names.slice(2)];
    const result=await matrix.verifyJourney(journey);
    assert.ok(result);
    assert.equal(result.segmentDistancesKm[1],0);
    assert.equal(result.segmentDistancesKm.length,journey.length-1);
    assert.ok(Math.abs(result.distanceKm-(count-1)*(scale+101)/1000)<0.000001);
    if(count>8){assert.ok(tableCalls>1&&tableCalls<=96);assert.equal(routeCalls,Math.ceil(count/3));await matrix.verifyJourney(journey);assert.equal(routeCalls,Math.ceil(count/3));}
    else assert.equal(tableCalls,1);
  }
});

test('bounded matrix does not retry service outage or invent a disconnected road pair', async () => {
  let calls=0;
  const outage:typeof fetch=async()=>{calls++;return Response.json({code:'Error'},{status:503});};
  await assert.rejects(()=>ItineraryRouteRoadMatrix.load(prisma(),labels,outage,env),/HTTP 503/);
  assert.equal(calls,1);
  const names=['One','Two','Three','Four'];
  const data=names.slice(1).map((name,i)=>({source_location:names[0],source_location_lattitude:'10',source_location_longitude:'75',destination_location:name,destination_location_lattitude:String(10+(i+1)*0.01),destination_location_longitude:'75'}));
  const partial:typeof fetch=async input=>{
    const wp=snapFixture(input), ids=wp.map(w=>Math.round((w.location[1]-10)*100));
    if(ids.length>2||(ids.includes(0)&&ids.includes(1)))return Response.json({code:'NoSegment'},{status:400});
    const dist=ids.map(a=>ids.map(b=>a===b?0:Math.abs(a-b)*2000+100));
    return Response.json({code:'Ok',sources:wp,destinations:wp,distances:dist,durations:dist.map(r=>r.map(m=>m/10))});
  };
  const matrix=await ItineraryRouteRoadMatrix.load(prisma(data),names,partial,env);
  assert.equal(matrix.get('One','Two'),null);
  assert.equal(matrix.get('Two','One'),null);
  assert.equal(matrix.get('One','Four')?.distanceKm,6.1);
  assert.equal(await matrix.verifyJourney(['One','Two']),null);
});

test('bounded recovery retains safe partial results and does not exhaust the budget on the first failing group', async () => {
  const names = Array.from({length:14},(_,i)=>'Budget city '+i);
  const data=names.slice(1).map((name,i)=>({source_location:names[0],source_location_lattitude:'10',source_location_longitude:'75',destination_location:name,destination_location_lattitude:String(10+(i+1)*0.01),destination_location_longitude:'75'}));
  let calls=0;
  const seen=new Set<string>();
  const provider:typeof fetch=async input=>{
    const url=String(input), wp=snapFixture(input), ids=wp.map(w=>Math.round((w.location[1]-10)*100));
    assert.ok(!seen.has(url)); seen.add(url); calls++;
    if(ids.length>8 || (ids.includes(0)&&ids.includes(4)))return Response.json({code:'NoSegment'},{status:400});
    const d=ids.map(a=>ids.map(b=>a===b?0:Math.abs(a-b)*2000+100+(a<b?1:2)));
    return Response.json({code:'Ok',sources:wp,destinations:wp,distances:d,durations:d.map(r=>r.map(m=>m/10))});
  };
  const matrix=await ItineraryRouteRoadMatrix.load(prisma(data),names,provider,{...env,ROUTE_OPT_MATRIX_MAX_REQUESTS:'7'});
  assert.equal(calls,7);
  assert.equal(matrix.get(names[0],names[4]),null);
  assert.equal(matrix.get(names[0],names[8])?.distanceKm,16.101);
  assert.equal(matrix.get(names[12],names[13])?.distanceKm,2.101);
  assert.equal(matrix.get(names[13],names[12])?.distanceKm,2.102);
  assert.equal(matrix.get(names[0],names[0])?.distanceKm,0);
});

test('bounded recovery still fails closed when budget leaves a city without any safe road connection', async () => {
  let calls=0;
  const provider:typeof fetch=async()=>{calls++;return Response.json({code:'NoSegment'},{status:400});};
  await assert.rejects(()=>ItineraryRouteRoadMatrix.load(prisma(),labels,provider,{...env,ROUTE_OPT_MATRIX_MAX_REQUESTS:'2'}),/budget reached.*No safe road connection/);
  assert.equal(calls,2);
});

test('split matrix verifies chunks and falls back to independent pairs when chunk routing fails', async () => {
  const names = ['One','Two','Three','Four','Five'];
  const data = names.slice(1).map((name,i)=>({source_location:names[0],source_location_lattitude:'10',source_location_longitude:'75',destination_location:name,destination_location_lattitude:String(10+(i+1)*0.01),destination_location_longitude:'75'}));
  const seen:number[]=[];
  const provider:typeof fetch=async input=>{
    const url=String(input), wp=snapFixture(input), ids=wp.map(w=>Math.round((w.location[1]-10)*100));
    const d=(a:number,b:number)=>a===b?0:Math.abs(a-b)*2000+100;
    if(url.includes('/table/')) {
      if(ids.length>4)return Response.json({code:'NoSegment'},{status:400});
      return Response.json({code:'Ok',sources:wp,destinations:wp,distances:ids.map(a=>ids.map(b=>d(a,b))),durations:ids.map(a=>ids.map(b=>d(a,b)/10))});
    }
    seen.push(ids.length);
    if(ids.length>2)return Response.json({code:'NoSegment'},{status:400});
    const legs=ids.slice(1).map((b,i)=>({distance:d(ids[i],b),duration:d(ids[i],b)/10}));
    return Response.json({code:'Ok',waypoints:wp,routes:[{legs,distance:legs.reduce((a,b)=>a+b.distance,0),duration:legs.reduce((a,b)=>a+b.duration,0)}]});
  };
  const matrix=await ItineraryRouteRoadMatrix.load(prisma(data),names,provider,env);
  const result=await matrix.verifyJourney(names);
  assert.ok(result);
  assert.deepEqual(result.segmentDistancesKm,[2.1,2.1,2.1,2.1]);
  assert.ok(seen.some(n=>n>2));
  assert.equal(seen.filter(n=>n===2).length,4);
});

test('multi-pass manual search keeps the best valid candidate and explores improvements automatically', async () => {
  const candidate = (middle: string[], km: number) => ({ routeLocations: ['START', ...middle, 'END'], metrics: { totalDistanceKm: km, totalTravelMinutes: 100 } } as any);
  const first = candidate(['A','B','C','D'], 3430.91);
  const second = candidate(['B','A','C','D'], 2600);
  const third = candidate(['B','C','A','D'], 2112.29);
  const worse = candidate(['B','C','D','A'], 2877.25);
  const key = (chain: string[]) => JSON.stringify(chain);
  const byOrder = new Map([second,third,worse].map(c => [key(c.routeLocations.slice(1,-1)),c]));
  const moves = new Map([[key(first.routeLocations.slice(1,-1)),[second.routeLocations.slice(1,-1)]],[key(second.routeLocations.slice(1,-1)),[third.routeLocations.slice(1,-1)]],[key(third.routeLocations.slice(1,-1)),[worse.routeLocations.slice(1,-1)]]]);
  let evaluations = 0;
  const result = await refineManualRoadCandidates([first], [first.routeLocations.slice(1,-1)], key,
    seed => moves.get(key(seed)) ?? [], async orders => { evaluations++; return orders.map(order => byOrder.get(key(order))).filter(Boolean); }, 100);
  assert.equal(evaluations, 3);
  assert.equal(result[0].metrics.totalDistanceKm, 2112.29);
  assert.deepEqual(result[0].routeLocations, third.routeLocations);
  assert.ok(result.some(c => c.metrics.totalDistanceKm === 2877.25));
  assert.deepEqual(first.routeLocations, ['START','A','B','C','D','END']);
});

test('split-table verification rejects dedicated provider failure and permits only labelled local demo estimates', async () => {
  const names = ['A','B','C','D','E'];
  const data = names.flatMap((source,i) => names.map((destination,j) => ({
    source_location: source, source_location_lattitude: String(10+i*0.01), source_location_longitude:'75',
    destination_location: destination, destination_location_lattitude: String(10+j*0.01), destination_location_longitude:'75',
  })));
  const previousEnv = process.env;
  const previousFetch = globalThis.fetch;
  let routeCalls = 0;
  const provider: typeof fetch = async input => {
    const url = String(input), wp = snapFixture(input);
    const ids = wp.map(w => Math.round((w.location[1]-10)*100));
    if (!url.includes('/table/')) { routeCalls++; return Response.json({code:'NoSegment'},{status:400}); }
    if (ids.length > 4) return Response.json({code:'NoSegment'},{status:400});
    const d = (a:number,b:number) => a===b?0:Math.abs(a-b)*2000+100;
    const matrix = ids.map(a => ids.map(b => d(a,b)));
    return Response.json({code:'Ok',sources:wp,destinations:wp,distances:matrix,durations:matrix.map(r=>r.map(m=>m/10))});
  };
  process.env = {...previousEnv,NODE_ENV:'test',DVI_ROUTE_OPT_ROAD_MATRIX_ENABLED:'true',DVI_ROUTE_OPT_SHARED_MANDATORY_ROAD_ENABLED:'false',ITINERARY_AUTO_OPTIMIZATION_ENABLED:'false',ROUTE_OPT_OSRM_ROUTE_URL:routeBase,ROUTE_OPT_OSRM_TABLE_URL:routeBase.replace('/route/','/table/'),OSRM_BASE_URL:routeBase,ROUTE_OPT_ALLOW_BATCHED_DEMO_TEST:'true'};
  globalThis.fetch = provider;
  try {
    const input = routeRows(['A','C','B','D','E']).map(row=>({...row,itinerary_route_id:0}));
    const before = structuredClone(input);
    const plan = {itinerary_plan_id:0,no_of_days:4,arrival_point:'A',departure_point:'E'};
    const service = new ItineraryRouteOptimizationService(prisma(data),new ItineraryRouteNormalizationService());
    // A dedicated provider returning NoSegment for independent Route verification
    // must not publish a table-only result, even if the demo test flag is present.
    const rejected = await service.previewRouteOptions(input,plan);
    assert.equal(rejected.optimized,false);
    assert.notEqual(rejected.distanceBasis,'table');
    assert.ok(routeCalls>0);
    assert.deepEqual(input,before);
    // Controlled local demo path: all HTTP calls are mocked by the fixture above.
    // Use the real policy and normal request cap; this may take a few seconds.
    const demoBase='https://router.project-osrm.org/route/v1/driving';
    process.env.OSRM_BASE_URL=demoBase;
    process.env.ROUTE_OPT_OSRM_ROUTE_URL=demoBase;
    process.env.ROUTE_OPT_OSRM_TABLE_URL=demoBase.replace('/route/','/table/');
    routeCalls=0;
    const demoService = new ItineraryRouteOptimizationService(prisma(data),new ItineraryRouteNormalizationService());
    const preview = await demoService.previewRouteOptions(input,plan);
    assert.equal(preview.optimized,true);
    assert.equal(preview.distanceBasis,'table');
    assert.equal(preview.originalDistanceKm,12.4);
    assert.equal(preview.candidates[0].metrics.totalDistanceKm,8.4);
    assert.deepEqual(preview.candidates[0].routeLocations,names);
    assert.deepEqual(preview.candidates[0].segmentDistancesKm,[2.1,2.1,2.1,2.1]);
    assert.ok(routeCalls>0,'local table estimate must first attempt independent verification');
    assert.deepEqual(input,before);
    // Saved itineraries remain fail closed, using a dedicated mock without delay.
    process.env.OSRM_BASE_URL=routeBase;
    process.env.ROUTE_OPT_OSRM_ROUTE_URL=routeBase;
    process.env.ROUTE_OPT_OSRM_TABLE_URL=routeBase.replace('/route/','/table/');
    routeCalls=0;
    const saved = await service.previewRouteOptions(input,{...plan,itinerary_plan_id:123});
    assert.equal(saved.optimized,false);
    assert.ok(routeCalls>0);
  } finally { process.env=previousEnv; globalThis.fetch=previousFetch; }
});

test('original-leg priority recovers repeated draft transfers before optional matrix pairs', async () => {
  const names = Array.from({length:16},(_,i)=>'Priority city '+i);
  const chain = [names[0],names[1],names[2],names[3],names[4],names[5],names[6],names[7],names[8],names[9],names[10],names[11],names[12],names[1],names[13],names[2],names[14],names[15]];
  const data = names.slice(1).map((name,i)=>({source_location:names[0],source_location_lattitude:'10',source_location_longitude:'75',destination_location:name,destination_location_lattitude:String(10+(i+1)*0.01),destination_location_longitude:'75'}));
  let calls=0;
  const seen = new Set<string>();
  const provider:typeof fetch=async input=>{
    const url=String(input), wp=snapFixture(input), ids=wp.map(w=>Math.round((w.location[1]-10)*100));
    assert.ok(!seen.has(url)); seen.add(url); calls++;
    if(ids.length>4 || (ids.length>2 && ids.includes(1) && ids.includes(13)))return Response.json({code:'NoSegment'},{status:400});
    const d=ids.map(a=>ids.map(b=>a===b?0:Math.abs(a-b)*2000+100+(a<b?1:2)));
    return Response.json({code:'Ok',sources:wp,destinations:wp,distances:d,durations:d.map(r=>r.map(m=>m/10))});
  };
  const matrix=await ItineraryRouteRoadMatrix.load(prisma(data),chain,provider,{...env,ROUTE_OPT_MATRIX_MAX_REQUESTS:'24'},true);
  assert.ok(calls<=24);
  const journey=matrix.summarizeSplitMatrixJourney(chain);
  assert.ok(journey);
  assert.equal(journey.segmentDistancesKm.length,17);
  assert.equal(matrix.get(names[1],names[13])?.distanceKm,24.101);
  assert.equal(matrix.get(names[13],names[1])?.distanceKm,24.102);
  assert.ok(journey.segmentDistancesKm.every(km=>km>0));
});

test('manual road optimization rejects shorter candidates over the configured road or stored daily KM limit', async () => {
  const oldEnv = process.env, oldFetch = globalThis.fetch;
  process.env = {...oldEnv, DVI_ROUTE_OPT_ROAD_MATRIX_ENABLED:'true', ITINERARY_AUTO_OPTIMIZATION_ENABLED:'false', ROUTE_OPT_OSRM_ROUTE_URL:routeBase};
  globalThis.fetch = fakeProvider().fetcher;
  try {
    const input = routeRows(labels).map(row => ({...row,itinerary_route_id:0}));
    const plan = {itinerary_plan_id:0,no_of_days:3,arrival_point:'A',departure_point:'D'};
    const make = (limit:number, blocked:boolean) => {
      const db = prisma(rows.map(row => ({...row,distance:blocked && row.source_location==='C' && row.destination_location==='B' ? '458' : '100'})));
      db.dvi_global_settings.findFirst = async () => ({itinerary_distance_limit:limit});
      return new ItineraryRouteOptimizationService(db,new ItineraryRouteNormalizationService());
    };
    const valid = await make(450,false).previewRouteOptions(input,plan);
    assert.equal(valid.optimized,true);
    assert.deepEqual(valid.candidates[0].routeLocations,['A','C','B','D']);
    assert.equal((await make(450,true).previewRouteOptions(input,plan)).optimized,false);
    assert.equal((await make(180,false).previewRouteOptions(input,plan)).optimized,false);
  } finally {process.env=oldEnv;globalThis.fetch=oldFetch;}
});

test('draft optimization rejects a shorter road candidate that exceeds legacy coordinate daily distance', async () => {
  const oldEnv=process.env, oldFetch=globalThis.fetch;
  process.env={...oldEnv,DVI_ROUTE_OPT_ROAD_MATRIX_ENABLED:'true',ITINERARY_AUTO_OPTIMIZATION_ENABLED:'false',ROUTE_OPT_OSRM_ROUTE_URL:routeBase};
  globalThis.fetch=fakeProvider().fetcher;
  try {
    // The fake road provider favours A-C-B-D (450 km) over A-B-C-D (500 km).
    // C's coordinates make A-C exceed the existing engine's corrected 450 km
    // daily estimate, while A-B-C-D remains within that limit per transfer.
    const data=rows.map(row=>({...row, distance:'100',
      source_location_lattitude:row.source_location==='C'?'12':row.source_location_lattitude,
      destination_location_lattitude:row.destination_location==='C'?'12':row.destination_location_lattitude}));
    const db=prisma(data);
    db.dvi_global_settings.findFirst=async()=>({itinerary_distance_limit:450});
    const service=new ItineraryRouteOptimizationService(db,new ItineraryRouteNormalizationService());
    const input=routeRows(labels).map(row=>({...row,itinerary_route_id:0}));
    const snapshot=structuredClone(input);
    const result=await service.previewRouteOptions(input,{itinerary_plan_id:0,no_of_days:3,arrival_point:'A',departure_point:'D'});
    assert.equal(result.optimized,false);
    assert.deepEqual(input,snapshot);
  } finally {process.env=oldEnv;globalThis.fetch=oldFetch;}
});


test('shared mandatory road policy admits an interior road-compliant leg rejected by the legacy estimate', async () => {
  const oldEnv=process.env, oldFetch=globalThis.fetch;
  const matrix=[[0,320000,310000,350000],[320000,0,445000,310000],[310000,400000,0,320000],[350000,310000,320000,0]];
  globalThis.fetch=fakeProvider({matrix}).fetcher;
  try {
    const data=rows.map(row=>({...row,distance:'320',
      source_location_lattitude:row.source_location==='B'?'8.4':row.source_location==='C'?'11.6':row.source_location_lattitude,
      destination_location_lattitude:row.destination_location==='B'?'8.4':row.destination_location==='C'?'11.6':row.destination_location_lattitude}));
    const input=routeRows(labels).map(row=>({...row,itinerary_route_id:0}));
    const snapshot=structuredClone(input);
    const plan={itinerary_plan_id:0,no_of_days:3,arrival_point:'A',departure_point:'D'};
    const service=()=>new ItineraryRouteOptimizationService(prisma(data),new ItineraryRouteNormalizationService());
    process.env={...oldEnv,DVI_ROUTE_OPT_ROAD_MATRIX_ENABLED:'true',DVI_ROUTE_OPT_SHARED_MANDATORY_ROAD_ENABLED:'false',ITINERARY_AUTO_OPTIMIZATION_ENABLED:'false',ROUTE_OPT_OSRM_ROUTE_URL:routeBase};
    assert.equal((await service().previewRouteOptions(input,plan)).optimized,false);
    process.env.DVI_ROUTE_OPT_SHARED_MANDATORY_ROAD_ENABLED='true';
    const result=await service().previewRouteOptions(input,plan);
    assert.equal(result.optimized,true);
    assert.deepEqual(result.candidates[0].routeLocations,['A','C','B','D']);
    assert.equal(result.candidates[0].metrics.totalDistanceKm,1020);
    assert.deepEqual(input,snapshot);
  } finally {process.env=oldEnv;globalThis.fetch=oldFetch;}
});

test('manual draft recovers missing alternative directions from a partial Ok table', async () => {
  const names=Array.from({length:13},(_,i)=>'Coverage city '+i);
  const chain=[...names.slice(0,12),names[1],names[3],names[5],names[7],names[9],names[2],names[4],names[6],names[12]];
  const data=names.slice(1).map((name,i)=>({source_location:names[0],source_location_lattitude:'10',source_location_longitude:'75',destination_location:name,destination_location_lattitude:String(10+(i+1)*0.01),destination_location_longitude:'75'}));
  const seen=new Set<string>();
  const unavailable=new Set(['0:3','3:0','0:5','5:0','0:7','7:0','0:9','9:0','1:4','4:1','1:6','6:1','1:8','8:1','1:10','10:1']);
  const provider:typeof fetch=async input=>{
    const url=String(input), wp=snapFixture(input), ids=wp.map(w=>Math.round((w.location[1]-10)*100));
    assert.ok(!seen.has(url));seen.add(url);
    const d=ids.map(a=>ids.map(b=>a===b?0:ids.length===13&&unavailable.has(a+':'+b)?null:Math.abs(a-b)*2000+100+(a<b?1:2)));
    return Response.json({code:'Ok',sources:wp,destinations:wp,distances:d,durations:d.map(r=>r.map(m=>m===null?null:m/10))});
  };
  const matrix=await ItineraryRouteRoadMatrix.load(prisma(data),chain,provider,{...env,ROUTE_OPT_MATRIX_MAX_REQUESTS:'24'},true);
  assert.ok(seen.size<=24);
  for(const from of names)for(const to of names)assert.notEqual(matrix.get(from,to),null,from+' -> '+to);
  assert.equal(matrix.get(names[0],names[3])?.distanceKm,6.101);
  assert.equal(matrix.get(names[3],names[0])?.distanceKm,6.102);
});

test('geographically infeasible original gives alternative recovery a bounded budget', async()=>{

  const names=Array.from({length:17},(_,i)=>'Graph city '+String(i).padStart(2,'0'));
  const points=new Map(names.map((n,i)=>[n.toLowerCase(),{lat:8+i*0.35,lon:76+(i%2)*0.12}]));
  const original=[names[0],names[1],names[14],names[2],names[13],names[3],names[12],names[4],names[11],names[5],names[10],names[6],names[9],names[7],names[8],names[15],names[1],names[4],names[10],names[16],names[16]];
  const seen=new Set<string>();
  const fetcher:typeof fetch=async input=>{
    const url=String(input);assert.ok(!seen.has(url),'duplicate request');seen.add(url);
    const wp=url.split('?')[0].split('/').at(-1)!.split(';').map(x=>({location:x.split(',').map(Number),distance:0}));
    const ids=wp.map(w=>Math.round((w.location[1]-8)/0.35));
    // Large and geographically mixed groups rejected; independent pairs remain valid.
    if(ids.length>4||(ids.length>2&&Math.max(...ids)-Math.min(...ids)>8))return Response.json({code:'NoSegment'},{status:400});
    const d=ids.map(a=>ids.map(b=>a===b?0:Math.abs(a-b)*45000+100+(a<b?1:2)));
    return Response.json({code:'Ok',sources:wp,destinations:wp,distances:d,durations:d.map(r=>r.map(m=>m/1000))});
  };

  const data=names.flatMap((source,i)=>names.map((destination,j)=>({source_location:source,source_location_lattitude:String(points.get(source.toLowerCase())!.lat),source_location_longitude:String(points.get(source.toLowerCase())!.lon),destination_location:destination,destination_location_lattitude:String(points.get(destination.toLowerCase())!.lat),destination_location_longitude:String(points.get(destination.toLowerCase())!.lon)})));
  const matrix=await ItineraryRouteRoadMatrix.load(prisma(data),original,fetcher,{...env,ROUTE_OPT_MATRIX_MAX_REQUESTS:'24'},true);
  assert.ok(seen.size<=24);
  const {findBoundedDraftRoadOrders}=await import('../src/modules/itineraries/services/itinerary-route-optimization.service');
  const orders=findBoundedDraftRoadOrders(names[0],names[16],original.slice(1,-1),(a,b)=>{const m=matrix.get(a,b);return m&&m.distanceKm<=450?m.distanceKm:null;});
  assert.ok(orders.length);
  assert.deepEqual([...orders[0]].sort(),original.slice(1,-1).sort());
});

test('only measured distance over the configured limit proves the baseline infeasible',async()=>{
  const {hasMeasuredOverLimitDraftLeg}=await import('../src/modules/itineraries/services/itinerary-route-optimization.service');
  const chain=['A','B','C'];
  assert.equal(hasMeasuredOverLimitDraftLeg(chain,450,()=>null),false);
  assert.equal(hasMeasuredOverLimitDraftLeg(chain,450,()=>450),false);
  assert.equal(hasMeasuredOverLimitDraftLeg(chain,450,(a,b)=>a==='A'?null:450.01),true);
  assert.equal(hasMeasuredOverLimitDraftLeg(chain,350,()=>351),true);
});
