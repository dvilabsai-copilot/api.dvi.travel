import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ItineraryDetailsVehicleKmService, withApprovedRouteKm } from '../src/modules/itineraries/services/itinerary-details-vehicle-km.service';

test('manual route replaces stale sightseeing distance once and preserves tariff and garage costs', () => {
  const approved = { date: '2026-12-24', roadKm: 84 };
  const row = Object.freeze({ itinerary_route_id: 5, itinerary_route_date: new Date('2026-12-24T00:00:00Z'),
    total_running_km: '0.00', total_siteseeing_km: '34.66', total_drop_km: '0', total_pickup_km: '0',
    total_travelled_km: '34.66', vehicle_parking_charges: 310, total_vehicle_amount: 3160 });
  const result = withApprovedRouteKm(row, approved);
  assert.deepEqual(result, { ...row, total_siteseeing_km: '84.00', total_travelled_km: '84.00' });
  assert.equal(withApprovedRouteKm(result, approved), result);
  assert.equal(withApprovedRouteKm(row, undefined), row);
  assert.equal(withApprovedRouteKm(row, { ...approved, date: '2026-12-25' }), row);
  assert.equal(withApprovedRouteKm(row, { ...approved, roadKm: NaN }), row);
  const transfer = { ...row, total_running_km: '40.00', total_pickup_km: '4.5', total_drop_km: '2.25' };
  assert.deepEqual(withApprovedRouteKm(transfer, approved), { ...transfer, total_siteseeing_km: '44.00', total_travelled_km: '90.75' });
  assert.deepEqual(withApprovedRouteKm(transfer, { ...approved, roadKm: 38 }), {
    ...transfer, total_running_km: '38.00', total_siteseeing_km: '0.00', total_travelled_km: '44.75',
  });
});

test('aggregates route vehicle kilometres using the maximum persisted values', async () => {
  const prisma = {
    $queryRawUnsafe: async () => [
      { itinerary_route_id: 1, total_running_km: '10.5', total_siteseeing_km: '2', total_travelled_km: '12.5' },
      { itinerary_route_id: 1, total_running_km: '8', total_siteseeing_km: '4', total_travelled_km: '13' },
      { itinerary_route_id: 0, total_running_km: '99', total_siteseeing_km: '99', total_travelled_km: '99' },
    ],
  };
  const result = await new ItineraryDetailsVehicleKmService().load(prisma, 42);
  assert.deepEqual(result.get(1), { runningKm: 10.5, sightseeingKm: 4, totalKm: 13 });
  assert.equal(result.has(0), false);
});

test('returns an empty map when the persisted vehicle read is empty', async () => {
  const result = await new ItineraryDetailsVehicleKmService().load({ $queryRawUnsafe: async () => [] }, 1);
  assert.equal(result.size, 0);
});

test('preserves numeric fallback for malformed kilometre values', async () => {
  const result = await new ItineraryDetailsVehicleKmService().load({
    $queryRawUnsafe: async () => [{ itinerary_route_id: 2, total_running_km: 'bad', total_siteseeing_km: null, total_travelled_km: undefined }],
  }, 1);
  assert.deepEqual(result.get(2), { runningKm: 0, sightseeingKm: 0, totalKm: 0 });
});
