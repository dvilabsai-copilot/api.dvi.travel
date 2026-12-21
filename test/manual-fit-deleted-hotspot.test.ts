import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildCandidateMap } from '../scripts/analyze-itinerary-hotspot-scenarios';
import { DailyOptimizationContextService } from '../src/modules/itineraries/services/daily-optimization-context';

const date = '2026-12-18';
const at = (hour: number) => new Date(Date.UTC(1970, 0, 1, hour));
const route: Parameters<typeof buildCandidateMap>[0] = {
  itinerary_route_ID: 15, itinerary_plan_ID: 23, location_id: 1,
  location_name: 'Tirupathi', next_visiting_location: 'Tirupathi',
  itinerary_route_date: new Date(date), no_of_days: 2, no_of_km: '10',
  direct_to_next_visiting_place: 0, route_start_time: at(8), route_end_time: at(20),
  excluded_hotspot_ids: [10001, 10002],
};
const catalogue = [10001, 10002, 10003].map(id => ({
  hotspot_ID: id, hotspot_name: `Test temple ${id}`, hotspot_priority: 1,
  hotspot_location: 'Tirupathi', hotspot_to_location: 'Tirupathi',
  hotspot_duration: at(1), hotspot_latitude: '13.63', hotspot_longitude: '79.42',
  city_boundaries: null, hotspot_address: 'Tirupathi', hotspot_type: 'temple', hotspot_rating: 4,
}));
const stored = { source_location_lattitude: '13.6287557', source_location_longitude: '79.4191795' };
const pool = (selected?: number, others = new Set<number>(), input = route) =>
  buildCandidateMap(input, [], [], catalogue, stored, others, selected).candidateMap;

test('automatic selection still excludes deleted hotspots', () => {
  assert.deepEqual([...pool().keys()], [10003]);
});

test('manual fit reconsiders exactly one excluded hotspot without changing persisted exclusions', () => {
  const selected = pool(10001);
  assert.deepEqual([...selected.keys()], [10001, 10003]);
  assert.ok(selected.get(10001)?.membership.includes('source'));
  assert.equal(selected.get(10001)?.manual, false);
  assert.deepEqual(route.excluded_hotspot_ids, [10001, 10002]);
  assert.deepEqual([...pool().keys()], [10003]);
});

test('string-encoded exclusions preserve the same one-hotspot exception', () => {
  assert.deepEqual([...pool(10002, new Set(), { ...route, excluded_hotspot_ids: '[10001,10002]' }).keys()], [10002, 10003]);
});

test('explicit selection cannot override an existing visit on another day', () => {
  assert.deepEqual([...pool(10001, new Set([10001])).keys()], [10003]);
});

test('new or unknown manual ID cannot restore unrelated exclusions', () => {
  assert.deepEqual([...pool(10003).keys()], [10003]);
  assert.deepEqual([...pool(99999).keys()], [10003]);
});

function contextFixture(hotelMissing = false, alreadyElsewhere = false) {
  const point = { lat: 13.6287557, lon: 79.4191795 };
  const empty = { findMany: async () => [] };
  const db = {
    dvi_itinerary_route_details: { findFirst: async () => ({ ...route, prefer_houseboats: 0, vehicle_usage: null, own_transport_confirmed: false }) },
    dvi_itinerary_route_hotspot_details: empty,
    dvi_itinerary_via_route_details: empty,
    dvi_hotspot_place: { findMany: async () => catalogue },
    dvi_stored_locations: { findUnique: async () => stored },
    dvi_itinerary_plan_vehicle_details: { count: async () => 1 },
    dvi_approved_hotspot_day_plans: { findUnique: async () => null },
    dvi_stored_location_via_routes: empty,
    dvi_hotspot_timing: empty,
    dvi_hotspot_verified_hours: empty,
    dvi_destination_intelligence_versions: empty,
  };
  const facts = { day: 2, date, from: 'Tirupathi', to: 'Tirupathi',
    start: { name: 'Tirupathi', point }, end: { name: 'Tirupathi', point },
    pickupHotel: hotelMissing ? 'Unresolved hotel' : null, selectedHotel: null,
    departureDay: false, waypoints: [], savedActivities: [], timeline: [], lunch: false };
  const advisor = { load: async () => ({ planId: 23,
    context: { arrival: { mode: 'road' }, departure: { mode: 'road' },
      travelDays: [{ day: 1, timeline: alreadyElsewhere ? [{ kind: 'hotspot visit', hotspotId: 10001 }] : [] }, facts] },
    endpointSources: [{}, { routeId: 15, pickupHotelId: null, pickupHotelPoint: null, overnightHotelId: null, overnightHotelPoint: null }],
  }) };
  return new DailyOptimizationContextService(db as any, advisor as any);
}

test('daily context admits the deleted candidate only in explicit manual-fit mode', async () => {
  const service = contextFixture();
  const normal = await service.load('TEST', 2, undefined, [10001]);
  const manual = await service.load('TEST', 2, undefined, [10001], undefined, 10001);
  assert.ok(!normal.day.candidates.some(item => item.id === 10001));
  assert.ok(manual.day.candidates.some(item => item.id === 10001));
  assert.ok(!manual.day.candidates.some(item => item.id === 10002));
  assert.ok(manual.day.points.some(point => point.ref === 'h10001' && point.point));
  assert.equal(manual.day.candidates.find(item => item.id === 10001)?.hours, 'unknown');
});

test('manual candidate exception does not bypass missing hotel endpoints or other-day visits', async () => {
  const missing = await contextFixture(true).load('TEST', 2, undefined, [10001], undefined, 10001);
  assert.ok(missing.day.blockers.includes('Coordinates for the selected pickup hotel are unavailable.'));
  assert.ok(missing.day.blockers.includes('The start or end coordinates are missing.'));
  const duplicate = await contextFixture(false, true).load('TEST', 2, undefined, [10001], undefined, 10001);
  assert.ok(!duplicate.day.candidates.some(item => item.id === 10001));
});
