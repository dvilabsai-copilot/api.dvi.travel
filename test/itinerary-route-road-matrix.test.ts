import assert from 'node:assert/strict';
import test from 'node:test';
import { ItineraryRouteRoadMatrix } from '../src/modules/itineraries/services/itinerary-route-road-matrix.service';
import { ItineraryRouteOptimizationService } from '../src/modules/itineraries/services/itinerary-route-optimization.service';
import { ItineraryRouteNormalizationService } from '../src/modules/itineraries/services/itinerary-route-normalization.service';

// Synthetic coordinates and distances are test fixtures, never production defaults.
const labels = ['A', 'B', 'C', 'D'];
const points = labels.map((_, i) => ({ lat: 10 + i, lon: 75 + i }));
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
const prisma = (data = rows) => ({ dvi_stored_locations: { findMany: async () => data } }) as any;
const routeRows = (chain: string[]) => chain.slice(1).map((destination, index) => ({
  itinerary_route_id: index + 1, location_name: chain[index], next_visiting_location: destination,
  itinerary_route_date: `2026-12-${10 + index}T00:00:00+05:30`, no_of_days: index + 1,
  no_of_km: '999', direct_to_next_visiting_place: 0, via_route: '', via_routes: [],
}));

function fakeProvider(options: { matrix?: Array<Array<number | null>>; mismatch?: boolean; fail?: boolean; firstLegOffsetMetres?: number } = {}) {
  const calls: string[] = [];
  const matrix = options.matrix ?? distances;
  const fetcher: typeof fetch = async input => {
    const url = String(input);
    calls.push(url);
    if (options.fail) return new Response('', { status: 503 });
    const indices = url.split('?')[0].split('/').at(-1)!.split(';').map(raw => Number(raw.split(',')[0]) - 75);
    if (url.includes('/table/')) {
      return Response.json({ code: 'Ok', distances: indices.map(i => indices.map(j => matrix[i][j])),
        durations: indices.map(i => indices.map(j => durations[i][j])) });
    }
    const legs = indices.slice(1).map((j, i) => ({
      distance: (matrix[indices[i]][j] ?? 0) + (i === 0 ? options.firstLegOffsetMetres ?? 0 : 0),
      duration: durations[indices[i]][j],
    }));
    return Response.json({ code: 'Ok', routes: [{ legs,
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
    return Response.json({ code: 'Ok', distances: [[0, 400], [500, 0]], durations: [[0, 60], [90, 0]] });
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
    return Response.json({ code: 'Ok', distances: [[0, 90000], [91000, 0]], durations: [[0, 7200], [7300, 0]] });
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
