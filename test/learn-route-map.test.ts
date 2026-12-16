import test from 'node:test';
import assert from 'node:assert/strict';
import { matchSavedRoadLegs, readLearnRouteMap, savedRouteStops } from '../src/modules/itineraries/services/learn-route-map';
import { approvedTimelineHash } from '../src/modules/itineraries/services/itinerary-approval-state';

test('matches drives by scheduled time even with repeated order numbers and lunch before a manual visit', () => {
  const day = { routeId: 1, route: { from: 'Airport', to: 'Hotel' }, points: [{ ref: 'h3', name: 'Beach', point: null }], vias: [] } as any;
  const row = (item_type: number, start: string, end: string, extra = {}) => ({
    item_type, hotspot_start_time: '1970-01-01T' + start + ':00Z', hotspot_end_time: '1970-01-01T' + end + ':00Z',
    itinerary_route_ID: 1, status: 1, deleted: 0, hotspot_ID: 3, ...extra,
  });
  const rows = [row(4, '13:45', '14:45', { hotspot_plan_own_way: 1 }), row(1, '08:00', '09:00'),
    row(3, '13:00', '13:45', { allow_break_hours: 1 }), row(3, '12:20', '12:40', { hotspot_travelling_distance: '0.90' }),
    row(5, '14:45', '15:00'), row(6, '15:00', '15:00')];
  const stops = savedRouteStops(day, rows as any);
  assert.deepEqual(stops.map(s => s.name), ['Airport', 'Beach', 'Hotel']);
  assert.equal(stops[1].manual, true);
  assert.deepEqual(stops[1].incoming, { start: 740, end: 760, km: 0.9 });
  assert.equal(stops[1].point, null);
  const verified = { km: 0.9, minutes: 3, coordinates: [] };
  const wrongGraph = { ...verified, km: 0 };
  assert.deepEqual(matchSavedRoadLegs(stops, [verified, verified]), [verified, null]);
  assert.deepEqual(matchSavedRoadLegs(stops, [wrongGraph, verified]), [null, null]);
  assert.deepEqual(savedRouteStops(day, []), []);
});

test('current route uses the applied manual geometry only while dates, timeline and coordinates still match', async t => {
  const prior = process.env.BASE_URL;
  process.env.BASE_URL = 'https://staging.dvi.travel';
  t.after(() => { if (prior === undefined) delete process.env.BASE_URL; else process.env.BASE_URL = prior; });
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('No fresh directions'); });
  const date = '2026-12-24';
  const day = { routeId: 5, date, route: { from: 'Start', to: 'End' }, vias: [],
    points: ['start', 'h3', 'end'].map((ref, i) => ({ ref, name: ref, point: { lat: 17 + i, lon: 78 } })) };
  const original = structuredClone(day);
  const rows = [3, 4, 5].map((item_type, i) => ({
    item_type, itinerary_route_ID: 5, status: 1, deleted: 0, hotspot_ID: 3, hotspot_order: i + 1, route_hotspot_ID: i + 1,
    hotspot_start_time: '1970-01-01T1' + i + ':00:00Z', hotspot_end_time: '1970-01-01T1' + (i + 1) + ':00:00Z',
    hotspot_travelling_distance: ['8.70', '0', '31.30'][i], allow_break_hours: 0, allow_via_route: 0, via_location_name: null,
  }));
  const mappedLegs = [8.7, 31.3].map(km => ({ km, minutes: 20, coordinates: [[78,17], [78,18]] }));
  const applied = { id: 499, kind: 'apply', request: { planId: 2, draft: { kind: 'manual-fit', id: 493 }, reviewId: 498 },
    result: { days: [{ date, routeId: 5, timelineHash: approvedTimelineHash(rows), roadKm: 40 }] } };
  let rolledBack = false;
  const db = { dvi_itinerary_route_hotspot_details: { findMany: async () => rows }, dvi_destination_planning_runs: {
    findMany: async () => rolledBack ? [{ kind: 'apply-rollback', request: { planId: 2, applicationId: 499 } }, applied] : [applied],
    findFirst: async ({ where }: any) => {
      assert.equal(where.scope, 'quote');
      if (where.kind === 'manual-ai-fit' && where.id === 493) return { snapshot: { context: { day: original } } };
      if (where.kind === 'apply-review' && where.id === 498) return { snapshot: { mappedLegs } };
      return null;
    },
  } };
  const current = () => readLearnRouteMap(db as any, { load: async () => ({ planId: 2, day }) } as any, 'quote', 2);
  assert.deepEqual((await current()).legs, mappedLegs);
  assert.deepEqual((await current()).legs, mappedLegs);
  assert.equal(fetch.mock.callCount(), 0);
  day.date = '2026-12-25';
  assert.equal((await current()).legs, null);
  day.date = date;
  day.points[1].point.lat += 1;
  assert.equal((await current()).legs, null);
  day.points[1].point.lat -= 1;
  rows[0].hotspot_travelling_distance = '8.80';
  assert.equal((await current()).legs, null);
  rows[0].hotspot_travelling_distance = '8.70';
  mappedLegs[0].km = 8.8;
  assert.equal((await current()).legs, null);
  mappedLegs[0].km = 8.7;
  rolledBack = true;
  assert.equal((await current()).legs, null);
});
