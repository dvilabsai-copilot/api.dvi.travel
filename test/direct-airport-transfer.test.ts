import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Prisma } from '@prisma/client';
import { buildDirectAirportTransfer } from '../src/modules/itineraries/engines/helpers/direct-airport-transfer';
import { TimeConverter } from '../src/modules/itineraries/engines/helpers/time-converter';
import type { RoadLeg } from '../src/modules/itineraries/services/trip-advisor-road';

const destination = 'Cochin International Airport';
const db = (storedDestination = destination, storedEstimate: { source_location?: string; distance?: number; duration?: string } = {}) => ({
  dvi_hotel: { findUnique: async () => ({ hotel_latitude: 9.606293, hotel_longitude: 77.167325 }) },
  dvi_stored_locations: { findFirst: async () => ({
    ...storedEstimate,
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

test('itinerary save keeps the booked pickup and the full late airport transfer as a conflict', async () => {
  const transfer = await buildDirectAirportTransfer(db('Madurai Airport'), {
    ...base, destination: 'Madurai Airport', pickupSeconds: 8 * 3600,
    reserveLeisure: true, minimumReportingMarginSeconds: 3600, allowAirportPickupWarnings: true,
  }, async () => [[null, [168, 160]], [null, null]]);
  assert.equal(TimeConverter.toTimeString(transfer.hotspot_start_time), '08:00:00');
  assert.equal(TimeConverter.toTimeString(transfer.hotspot_end_time), '12:02:00');
  assert.equal(TimeConverter.toTimeString(transfer.hotspot_traveling_time), '02:48:00');
  assert.equal(transfer.hotspot_travelling_distance, '160');
  assert.equal(transfer.isConflict, true);
  assert.equal(transfer.conflictReason, transfer.airportPickupWarning);
  assert.match(transfer.airportPickupWarning ?? '', /08:00.*Madurai Airport.*12:02.*11:00.*06:58/);
});

test('save and strict hotel rebuild bring a verified late Chennai airport pickup forward to 07:40', async () => {
  const airport = 'Chennai International Airport';
  const input = { ...base, source: 'Pondicherry', destination: airport,
    reserveLeisure: true, minimumReportingMarginSeconds: 3600, earliestAdjustedPickupSeconds: 0 };
  const chennaiRoad = async (): Promise<(RoadLeg | null)[][]> => [[null, [137, 151]], [null, null]];
  for (const allowAirportPickupWarnings of [true, false]) {
    const transfer = await buildDirectAirportTransfer(db(airport), {
      ...input, pickupSeconds: 8 * 3600, allowAirportPickupWarnings,
    }, chennaiRoad);
    assert.equal(TimeConverter.toTimeString(transfer.adjustedAirportPickupTime), '07:40:00');
    assert.equal(TimeConverter.toTimeString(transfer.hotspot_start_time), '07:40:00');
    assert.equal(TimeConverter.toTimeString(transfer.hotspot_end_time), '11:00:00');
    assert.equal(transfer.airportPickupWarning, undefined);
    assert.equal(transfer.isConflict, undefined);

    const repeated = await buildDirectAirportTransfer(db(airport), {
      ...input, pickupSeconds: 7 * 3600 + 40 * 60, allowAirportPickupWarnings,
    }, chennaiRoad);
    assert.equal(repeated.adjustedAirportPickupTime, undefined);
    assert.deepEqual(repeated.hotspot_start_time, transfer.hotspot_start_time);
  }

  const onTime = await buildDirectAirportTransfer(db(airport), {
    ...input, pickupSeconds: 7 * 3600,
  }, chennaiRoad);
  assert.equal(onTime.adjustedAirportPickupTime, undefined);
  assert.equal(TimeConverter.toTimeString(onTime.hotspot_start_time), '07:40:00');
});

test('late pickup stays subject to existing warnings if it cannot be moved earlier that day', async () => {
  const input = { ...base, pickupSeconds: 8 * 3600, earliestAdjustedPickupSeconds: 8 * 3600 };
  await assert.rejects(buildDirectAirportTransfer(db(), input, road), /misses the required/);
  const conflict = await buildDirectAirportTransfer(db(), { ...input, allowAirportPickupWarnings: true }, road);
  assert.equal(conflict.adjustedAirportPickupTime, undefined);
  assert.match(conflict.airportPickupWarning ?? '', /after the .* reporting cutoff/);

  const missingRoad = await buildDirectAirportTransfer(db(), {
    ...input, earliestAdjustedPickupSeconds: 0, allowAirportPickupWarnings: true,
  }, async () => null);
  assert.equal(missingRoad.adjustedAirportPickupTime, undefined);
  assert.match(missingRoad.airportPickupWarning ?? '', /could not be verified/);
});

test('an unverified endpoint or missing road leg cannot produce a confirmed transfer', async () => {
  await assert.rejects(buildDirectAirportTransfer(db('Kochi'), { ...base, pickupSeconds: 7.5 * 3600 }, async () => {
    throw new Error('A mismatched airport should not be routed');
  }), /Cannot verify the road transfer/);
  await assert.rejects(buildDirectAirportTransfer(db(), { ...base, pickupSeconds: 7.5 * 3600 }, async () => null),
    /Cannot verify the road transfer/);
});

test('quote save can keep an exact city-to-airport estimate when the selected hotel road is unavailable', async () => {
  const transfer = await buildDirectAirportTransfer(db('Madurai Airport', {
    source_location: 'Madurai', distance: 14, duration: '20 mins',
  }), {
    ...base, source: 'Madurai', destination: 'Madurai Airport',
    pickupSeconds: 8 * 3600, allowAirportPickupWarnings: true, reserveLeisure: true,
  }, async () => null);
  assert.equal(transfer.hotspot_travelling_distance, '14');
  assert.equal(TimeConverter.toTimeString(transfer.hotspot_start_time), '08:00:00');
  assert.equal(TimeConverter.toTimeString(transfer.hotspot_end_time), '08:42:00');
  assert.match(transfer.airportPickupWarning ?? '', /could not be verified.*saved city-to-airport estimate/);
  assert.equal(transfer.isConflict, true);
});

test('quote save keeps the transfer unscheduled when the stored route does not match the airport', async () => {
  const transfer = await buildDirectAirportTransfer(db('Kochi', {
    source_location: 'Thekkady', distance: 120, duration: '3 hours',
  }), {
    ...base, pickupSeconds: 8 * 3600, allowAirportPickupWarnings: true,
  }, async () => { throw new Error('A mismatched airport must not be routed'); });
  assert.equal(transfer.hotspot_travelling_distance, null);
  assert.equal(TimeConverter.toTimeString(transfer.hotspot_traveling_time), '00:00:00');
  assert.equal(TimeConverter.toTimeString(transfer.hotspot_start_time), TimeConverter.toTimeString(transfer.hotspot_end_time));
  assert.match(transfer.airportPickupWarning ?? '', /airport transfer is unscheduled/);
  assert.equal(transfer.isConflict, true);
});


test('shortened flight window moves pickup earlier even when the old pickup equals or exceeds the deadline', async () => {
  const input = { ...base, reportDeadlineSeconds: 8 * 3600,
    reserveLeisure: true, earliestAdjustedPickupSeconds: 0 };
  const shortRoad = async (): Promise<(RoadLeg | null)[][]> => [[null, [15, 10]], [null, null]];
  for (const pickupSeconds of [8 * 3600, 9 * 3600]) {
    const row = await buildDirectAirportTransfer(db(), { ...input, pickupSeconds }, shortRoad);
    assert.equal(TimeConverter.toTimeString(row.adjustedAirportPickupTime), '06:39:00');
    assert.equal(TimeConverter.toTimeString(row.hotspot_start_time), '06:39:00');
    assert.equal(TimeConverter.toTimeString(row.hotspot_end_time), '07:15:00');
    assert.equal(row.isConflict, undefined);
  }
  // Explicit pickup edits and already-scheduled earlier blocks remain strict.
  await assert.rejects(buildDirectAirportTransfer(db(), {
    ...input, pickupSeconds: 8 * 3600, earliestAdjustedPickupSeconds: undefined,
  }, shortRoad), /misses the required/);
  await assert.rejects(buildDirectAirportTransfer(db(), {
    ...input, pickupSeconds: 8 * 3600, earliestAdjustedPickupSeconds: 7 * 3600,
  }, shortRoad), /misses the required/);
});
