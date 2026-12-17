import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { proposedRoadShapes, proposedSmartAddRoadShapes, tripAdvisorRoadTable } from '../src/modules/itineraries/services/trip-advisor-road';

const points = [{ lon: 76, lat: 8 }, { lon: 76.01, lat: 8.1 }, { lon: 76.1, lat: 8.2 }];
const step = (coordinates: number[][]) => ({ geometry: { type: 'LineString', coordinates } });
const legs = [{ distance: 1510, duration: 95, steps: [step([[76, 8], [76.02, 8.01]]), step([[76.02, 8.01], [76.01, 8.1]])] },
  { distance: 2410, duration: 240, steps: [step([[76.01, 8.1], [76.12, 8.12], [76.1, 8.2]])] }];
test('requests driving directions in visit order and keeps the road bends for each leg', async () => {
  let requests = 0;
  const shapes = await proposedRoadShapes(points, async url => {
    requests++;
    const path = new URL(String(url));
    assert.match(path.pathname, /\/route\/v1\/driving\/76.000000,8.000000;76.010000,8.100000;76.100000,8.200000$/);
    assert.equal(path.searchParams.get('continue_straight'), 'false');
    return Response.json({ code: 'Ok', routes: [{ legs }] });
  });
  assert.equal(requests, 1);
  assert.deepEqual(shapes?.[0], { km: 1.5, minutes: 2, coordinates: [[76, 8], [76.02, 8.01], [76.01, 8.1]] });
  assert.equal(shapes?.[1].coordinates.length, 3);
});
test('automatic scheduling and Learn use the same configured OSRM graph', async () => {
  const previous = process.env.ROUTE_OPT_OSRM_ROUTE_URL;
  process.env.ROUTE_OPT_OSRM_ROUTE_URL = 'http://dedicated.invalid/route/v1/driving/';
  try {
    const paths: string[] = [];
    const request: typeof fetch = async url => {
      const path = new URL(String(url));
      assert.equal(path.host, 'dedicated.invalid');
      paths.push(path.pathname.split('/')[1]);
      return path.pathname.startsWith('/table')
        ? Response.json({ code: 'Ok', distances: [[0, 906], [906, 0]], durations: [[0, 168], [170, 0]] })
        : Response.json({ code: 'Ok', routes: [{ legs: [{ ...legs[0], distance: 906, duration: 168 }] }] });
    };
    const pair = points.slice(0, 2);
    const matrix = await tripAdvisorRoadTable(pair, request, 2000, true);
    const route = await proposedRoadShapes(pair, request, true);
    assert.deepEqual(paths, ['table', 'route']);
    assert.deepEqual(matrix?.[0][1], [route?.[0].minutes, route?.[0].km]);
    assert.equal(route?.[0].km, 0.9);
  } finally {
    if (previous === undefined) delete process.env.ROUTE_OPT_OSRM_ROUTE_URL;
    else process.env.ROUTE_OPT_OSRM_ROUTE_URL = previous;
  }
});

test('one unsnappable point does not invalidate the dedicated scheduling matrix', async () => {
  const previous = process.env.ROUTE_OPT_OSRM_ROUTE_URL;
  process.env.ROUTE_OPT_OSRM_ROUTE_URL = 'http://dedicated.invalid/route/v1/driving';
  try {
    let calls = 0;
    const matrix = await tripAdvisorRoadTable(points, async url => {
      calls++;
      if (calls === 1) return Response.json({
        code: 'NoSegment', message: 'Could not find a matching segment for coordinate 1',
      }, { status: 400 });
      assert.doesNotMatch(String(url), /76\.010000/);
      return Response.json({ code: 'Ok', distances: [[0, 4100], [3900, 0]], durations: [[0, 300], [305, 0]] });
    }, 2000, true);
    assert.deepEqual(matrix, [[[0, 0], null, [5, 4.1]], [null, null, null], [[6, 3.9], null, [0, 0]]]);
  } finally {
    if (previous === undefined) delete process.env.ROUTE_OPT_OSRM_ROUTE_URL;
    else process.env.ROUTE_OPT_OSRM_ROUTE_URL = previous;
  }
});

test('missing points, incomplete legs and invalid road shapes cannot create invented geometry', async () => {
  let calls = 0;
  assert.equal(await proposedRoadShapes([points[0], null, points[2]], async () => { calls++; throw Error(); }), null);
  assert.equal(calls, 0);
  for (const result of [[], [legs[0]], [legs[0], { distance: 7, steps: [step([[181, 20]])] }]]) {
    assert.equal(await proposedRoadShapes(points, async () => Response.json({ code: 'Ok', routes: [{ legs: result }] })), null);
  }
});

test('Smart Add uses the sightseeing directions graph before general providers', async () => {
  const previous = process.env.ROUTE_OPT_OSRM_ROUTE_URL;
  process.env.ROUTE_OPT_OSRM_ROUTE_URL = 'http://sightseeing.invalid/route/v1/driving/';
  try {
    const hosts: string[] = [];
    const mapped = await proposedSmartAddRoadShapes(points, async url => {
      const path = new URL(String(url));
      hosts.push(path.host);
      assert.equal(path.searchParams.get('radiuses'), '2000;2000;2000');
      return Response.json({ code: 'Ok', routes: [{ legs }] });
    });
    assert.deepEqual(hosts, ['sightseeing.invalid']);
    assert.equal(mapped?.length, points.length - 1);
    assert.deepEqual(mapped?.[1].coordinates.at(-1), [76.1, 8.2]);
  } finally {
    if (previous === undefined) delete process.env.ROUTE_OPT_OSRM_ROUTE_URL;
    else process.env.ROUTE_OPT_OSRM_ROUTE_URL = previous;
  }
});

test('Smart Add falls back after a directions failure without dropping missing legs', async () => {
  const previous = process.env.ROUTE_OPT_OSRM_ROUTE_URL;
  const generic = process.env.ROUTE_OPT_OSRM_TABLE_URL;
  process.env.ROUTE_OPT_OSRM_ROUTE_URL = 'http://sightseeing.invalid/route/v1/driving';
  process.env.ROUTE_OPT_OSRM_TABLE_URL = 'http://secondary.invalid/table/v1/driving';
  try {
    const hosts: string[] = [];
    const request: typeof fetch = async url => {
      const host = new URL(String(url)).host;
      hosts.push(host);
      if (host === 'sightseeing.invalid') return new Response(null, { status: 502 });
      return Response.json({ code: 'Ok', routes: [{ legs }] });
    };
    assert.equal((await proposedSmartAddRoadShapes(points, request))?.length, 2);
    assert.deepEqual(hosts, ['sightseeing.invalid', 'secondary.invalid']);
    assert.equal(await proposedSmartAddRoadShapes(points, async () =>
      Response.json({ code: 'Ok', routes: [{ legs: [legs[0]] }] })), null);
  } finally {
    if (previous === undefined) delete process.env.ROUTE_OPT_OSRM_ROUTE_URL;
    else process.env.ROUTE_OPT_OSRM_ROUTE_URL = previous;
    if (generic === undefined) delete process.env.ROUTE_OPT_OSRM_TABLE_URL;
    else process.env.ROUTE_OPT_OSRM_TABLE_URL = generic;
  }
});
