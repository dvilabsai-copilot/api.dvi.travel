import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Prisma } from '@prisma/client';
import { buildDirectAirportTransfer } from '../src/modules/itineraries/engines/helpers/direct-airport-transfer';
import { TimeConverter } from '../src/modules/itineraries/engines/helpers/time-converter';
import type { RoadLeg } from '../src/modules/itineraries/services/trip-advisor-road';

const destination = 'Cochin International Airport';
const db = (storedDestination = destination) => ({
  dvi_hotel: { findUnique: async () => ({ hotel_latitude: 9.606293, hotel_longitude: 77.167325 }) },
  dvi_stored_locations: { findFirst: async () => ({
    destination_location: storedDestination,
    destination_location_lattitude: 10.169122,
    destination_location_longitude: 76.393187,
  }) },
}) as unknown as Prisma.TransactionClient;
const base = {
  planId: 10, routeId: 20, hotelId: 30, locationId: 40, order: 2, userId: 1,
  source: 'Thekkady', destination, reportDeadlineSeconds: 12 * 3600,
};
const road = async (): Promise<(RoadLeg | null)[][]> => [[null, [144, 142.7]], [null, null]];

test('airport transfer leaves at the saved pickup and records the buffered directional leg', async () => {
  const row = await buildDirectAirportTransfer(db(), { ...base, pickupSeconds: 7.5 * 3600 }, road);
  assert.equal(row.item_type, 7);
  assert.equal(TimeConverter.toTimeString(row.hotspot_start_time), '07:30:00');
  assert.equal(TimeConverter.toTimeString(row.hotspot_end_time), '11:00:00');
  assert.equal(TimeConverter.toTimeString(row.hotspot_traveling_time), '02:24:00');
  assert.equal(TimeConverter.toTimeString(row.itinerary_travel_type_buffer_time), '01:06:00');
  assert.equal(row.hotspot_travelling_distance, '142.7');
});

test('supplier hotel transfer preserves the larger reporting margin and uses the scheduling graph', async () => {
  const pickup = { lat: 11.92981, lon: 79.82548 };
  const transfer = await buildDirectAirportTransfer(db(), {
    ...base, hotelId: null, verifiedSupplierPickup: pickup, pickupSeconds: 8 * 3600,
    reserveLeisure: true, minimumReportingMarginSeconds: 3600,
  }, async (points, _, radius, scheduling) => {
    assert.deepEqual(points[0], pickup);
    assert.equal(radius, 2000);
    assert.equal(scheduling, true);
    return [[null, [13, 5.3]], [null, null]];
  });
  assert.equal(transfer.hotspot_travelling_distance, '5.3');
  assert.equal(TimeConverter.toTimeString(transfer.hotspot_start_time), '10:27:00');
  assert.equal(TimeConverter.toTimeString(transfer.hotspot_end_time), '11:00:00');
});

test('a pickup that would miss the operational margin is rejected with the latest feasible pickup', async () => {
  await assert.rejects(buildDirectAirportTransfer(db(), { ...base, pickupSeconds: 8 * 3600 }, road),
    /saved pickup at 08:00 reaches Cochin International Airport at 11:30.*Pick up by 07:45/);
});

test('an unverified endpoint or missing road leg cannot produce a confirmed transfer', async () => {
  await assert.rejects(buildDirectAirportTransfer(db('Kochi'), { ...base, pickupSeconds: 7.5 * 3600 }, async () => {
    throw new Error('A mismatched airport should not be routed');
  }), /Cannot verify the road transfer/);
  await assert.rejects(buildDirectAirportTransfer(db(), { ...base, pickupSeconds: 7.5 * 3600 }, async () => null),
    /Cannot verify the road transfer/);
});
