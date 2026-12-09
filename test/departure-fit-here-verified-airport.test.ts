import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveVerifiedAirportTerminalLeg, assertVerifiedAirportTerminalLeg } from '../src/modules/itineraries/utils/departure-fit-here-policy.util';

const ctx = { source: 'Kovalam', destination: 'Trivandrum Airport', start: 480, deadline: 780 };
function db(overrides: any = {}) {
  return {
    dvi_itinerary_route_details: { findFirst: async () => ({ location_id: 1, next_visiting_location: ctx.destination }) },
    dvi_stored_locations: { findFirst: async () => ({ destination_location: ctx.destination, destination_location_lattitude: 8.48, destination_location_longitude: 76.92, ...overrides }) },
    dvi_hotspot_place: { findFirst: async () => ({ hotspot_latitude: 8.40, hotspot_longitude: 76.98, hotspot_location: 'Kovalam' }) },
    dvi_global_settings: { findFirst: async () => ({ itinerary_travel_by_road_buffer_time: new Date('1970-01-01T00:10:00Z') }) },
  };
}
const road = { journey: async () => ({ distanceKm: 14, durationSeconds: 1201, legs: [{ distanceKm: 14, durationSeconds: 1201 }] }) };
const resolve = (tx: any, router: any) => resolveVerifiedAirportTerminalLeg(tx, 1, 2, 3, ctx, router);
test('uses verified road duration rounded up plus configured buffer', async () => {
  assert.deepEqual(await resolve(db(), road), { km: 14, minutes: 31 });
});
test('rejects unavailable OSRM and missing duration rather than a 5-minute fallback', async () => {
  await assert.rejects(resolve(db(), { journey: async () => null }));
  await assert.rejects(resolve(db(), { journey: async () => ({ distanceKm: 14, durationSeconds: null }) }));
  await assert.rejects(resolve(db(), { journey: async () => ({ distanceKm: 14, durationSeconds: 0 }) }));
});
test('rejects wrong terminal and invalid coordinates before routing', async () => {
  const mustNotRoute = { journey: async () => { assert.fail('Invalid endpoint reached OSRM'); } };
  for (const bad of [{ destination_location: 'Trivandrum' }, { destination_location_lattitude: null }, { destination_location_lattitude: 91 }, { destination_location_lattitude: 0, destination_location_longitude: 0 }]) {
    let called = false;
    await assert.rejects(resolve(db(bad), { journey: async () => { called = true; return mustNotRoute.journey(); } }));
    assert.equal(called, false);
  }
});
test('confirmation rejects insufficient airport transfer duration or changed distance', async () => {
  const confirm = (timeRange: string, distance = 14) => assertVerifiedAirportTerminalLeg(db(), 1, 2, 3, [{ item_type: 7, timeRange, matrixDistanceKm: distance }], ctx, road);
  await assert.rejects(confirm('12:55 PM - 01:00 PM'));
  await assert.rejects(confirm('12:29 PM - 01:00 PM', 1));
  await confirm('12:29 PM - 01:00 PM');
});
