import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ItineraryDropdownsService } from '../src/modules/itinerary-dropdowns/itinerary-dropdowns.service';

function service(distances: (number | string | null)[], exists = true, daily = 450, between = 500) {
  return new ItineraryDropdownsService({
    dvi_global_settings: { findFirst: async () => ({ allowed_km_limit_per_day: daily, itinerary_distance_limit: between }) },
    dvi_stored_locations: {
      findMany: async () => distances.map(distance => ({ destination_location: 'Hyderabad', distance })),
      findFirst: async () => exists ? { location_ID: 1 } : null,
    },
  } as never, {} as never);
}
const check = (svc: ItineraryDropdownsService) => svc.getRouteDestinationStatus('Chennai', 'Hyderabad', true);
test('reports daily limit independently of 500 km between-locations limit', async () => {
  assert.deepEqual(await check(service([470])), { status: 'daily_limit', limit: 450, distance: 470 });
  assert.equal((await check(service([450]))).status, 'restricted');
});
test('uses dynamic settings and distinguishes between-locations restriction', async () => {
  assert.deepEqual(await check(service([470], true, 600, 400)), { status: 'location_limit', limit: 400, distance: 470 });
  assert.deepEqual(await check(service([470], true, 400, 500)), { status: 'daily_limit', limit: 400, distance: 470 });
});
test('does not mislabel missing places, missing route mappings or unknown distances', async () => {
  assert.equal((await check(service([], false))).status, 'not_found');
  assert.equal((await check(service([], true))).status, 'route_unavailable');
  for (const invalid of [null, '', 0, 'unknown']) assert.equal((await check(service([invalid]))).status, 'route_unavailable');
});
test('does not claim all matching destinations are over limit if one is eligible', async () => {
  assert.equal((await check(service([700, 200]))).status, 'restricted');
});
