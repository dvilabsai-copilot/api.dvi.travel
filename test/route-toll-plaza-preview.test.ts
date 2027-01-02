import assert from 'node:assert/strict';
import test from 'node:test';
import { previewStoredRoutePlazas, estimateStoredRoute } from '../src/modules/locations/services/route-toll-estimator';

test('display preview exposes uncertain names, resolves only safe duplicates and retains strict pricing', async (t) => {
  const old = { ROUTE_OPT_OSRM_ROUTE_URL: process.env.ROUTE_OPT_OSRM_ROUTE_URL, DVI_TOLL_VEHICLE_CLASS_MAP: process.env.DVI_TOLL_VEHICLE_CLASS_MAP };
  process.env.ROUTE_OPT_OSRM_ROUTE_URL = 'https://osrm.example.test/route/v1/driving';
  process.env.DVI_TOLL_VEHICLE_CLASS_MAP = '{"1":"car"}';
  t.after(() => { for (const [k,v] of Object.entries(old)) { if(v === undefined) delete process.env[k]; else process.env[k] = v; } });
  const start = [80, 13], end = [80.1, 13];
  const row = { location_ID: 21n, source_location: 'A', destination_location: 'B', source_location_lattitude: 13, source_location_longitude: 80, destination_location_lattitude: 13, destination_location_longitude: 80.1, distance: '10.84' };
  let rows = [row];
  const prisma = { dvi_stored_locations: {
    findFirst: async ({ where }: any) => rows.find(r => r.location_ID === where.location_ID && (!where.source_location || (r.source_location === where.source_location && r.destination_location === where.destination_location))) || null,
    findMany: async () => rows,
  }};
  t.mock.method(globalThis, 'fetch', async (url: any) => String(url).includes('githubusercontent')
    ? new Response(JSON.stringify([
      { tollplaza_id: 1, tollplaza_name: 'Verified plaza', active: true, data_source: 'nhai', data_confidence: 'complete', latitude: 13, longitude: 80.035, car_single: '75', rate_effective_date: '2026-01-01', rate_revision_date: '2030-01-01', last_updated: '2026-01-01' },
      { tollplaza_id: 2, tollplaza_name: 'Potential plaza', active: true, data_source: 'netc', latitude: 13.0005, longitude: 80.075, car_single: '48' },
    ]))
    : new Response(JSON.stringify({ code: 'Ok', routes: [{ distance: 10840, geometry: { type: 'LineString', coordinates: [start,end] } }], waypoints: [{ location: start, distance: 0 }, { location: end, distance: 0 }] })));
  const preview = await previewStoredRoutePlazas(prisma, 'A', 'B', '2027-01-02', 1);
  assert.deepEqual(preview.plazas.map(p=>p.name), ['Verified plaza','Potential plaza']);
  assert.equal(preview.estimatedTotal, null);
  assert.ok(preview.plazas.every(p=>p.charge === null));
  rows = [row, {...row, location_ID: 22n}];
  assert.equal((await previewStoredRoutePlazas(prisma,'A','B','2027-01-02',1)).plazas.length, 2);
  assert.equal((await estimateStoredRoute(prisma,21,'2027-01-02')).eligible, false);
  rows = [row, {...row, location_ID: 22n, distance:'12'}];
  assert.match((await previewStoredRoutePlazas(prisma,'A','B','2027-01-02',1)).reason, /Multiple different/);
  assert.equal((await previewStoredRoutePlazas(prisma,'A','B','2027-01-02',1,21)).plazas.length, 2);
  assert.equal((await previewStoredRoutePlazas(prisma,'A','B','2027-01-02',999,21)).plazas.length, 2);
  assert.equal((await previewStoredRoutePlazas(prisma,'A','B','2027-01-02',1,999)).plazas.length, 0);
});
