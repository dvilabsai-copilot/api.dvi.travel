import assert from 'node:assert/strict';
import test from 'node:test';
import { loadTransferOnlyAirportFitContext } from '../src/modules/itineraries/utils/departure-fit-here-policy.util';
import { ItineraryManualHotspotPreviewService } from '../src/modules/itineraries/services/itinerary-manual-hotspot-preview.service';
import { ItineraryMatrixSafeInsertionService } from '../src/modules/itineraries/services/itinerary-matrix-safe-insertion.service';

const leisure = { item_type: 3, allow_break_hours: 1, allow_via_route: 0, via_location_name: 'Leisure / Shopping Time', hotspot_end_time: '10:00:00' };
const terminal = { item_type: 7, hotspot_end_time: '12:30:00' };
const existing = [{ item_type: 3, allow_break_hours: 0 }, { item_type: 4, hotspot_ID: 41 }, terminal];
function db(rows: any[], destination = 'Trivandrum Airport', departureType = 1, finalRouteId = 2) {
  return {
    dvi_itinerary_route_details: { findFirst: async (q: any) => q.orderBy ? { itinerary_route_ID: finalRouteId } : {
      location_name: 'Kovalam', next_visiting_location: destination, route_start_time: '08:00:00', route_end_time: '12:30:00',
    } },
    dvi_itinerary_plan_details: { findFirst: async () => ({ departure_type: departureType, departure_location: destination, trip_end_date_and_time: '14:30:00' }) },
    dvi_itinerary_route_hotspot_details: { findMany: async () => rows },
  };
}

test('existing sightseeing bypasses the transfer-only context before any airport lookup', async () => {
  const tx = { dvi_itinerary_route_details: { findFirst: async () => { assert.fail('ordinary path queried special airport context'); } } };
  assert.equal(await loadTransferOnlyAirportFitContext(tx, 1, 2, existing), null);
});

test('transfer-only final airport day keeps the special context; rail and non-final days do not', async () => {
  const rows = [leisure, terminal];
  assert.deepEqual(await loadTransferOnlyAirportFitContext(db(rows), 1, 2, rows), {
    source: 'Kovalam', destination: 'Trivandrum Airport', start: 480, deadline: 750,
  });
  assert.equal(await loadTransferOnlyAirportFitContext(db(rows, 'Trivandrum Railway Station', 2), 1, 2, rows), null);
  assert.equal(await loadTransferOnlyAirportFitContext(db(rows, 'Trivandrum Airport', 1, 3), 1, 2, rows), null);
});

test('actual confirmation wrapper delegates an existing-sightseeing day to the normal implementation', async () => {
  const tx = db(existing);
  let delegated = 0;
  const result = { success: true, inserted: true, routeTimeline: [] };
  const service = new ItineraryManualHotspotPreviewService(null as any) as any;
  service.runManualHotspotBatchWithinTransaction = async (...args: any[]) => {
    delegated++;
    assert.equal(args[0], tx);
    assert.equal(args[1], 1);
    assert.equal(args[2], 2);
    assert.deepEqual(args[3], [42]);
    return result;
  };
  const returned = await service.applyManualFitAttemptWithinTransaction(tx, {
    planId: 1, userId: 1, entry: { routeId: 2, selectedHotspotId: 42, exactSelectedGap: false },
    canForceClosedHotspotConflict: false, forceConflictPreferredTimesByHotspotId: {},
  });
  assert.equal(returned, result);
  assert.equal(delegated, 1);
});

test('actual confirmation wrapper still rejects invalid transfer-only airport preview before delegation', async () => {
  const tx = db([leisure, terminal]);
  const service = new ItineraryManualHotspotPreviewService(null as any) as any;
  let delegated = false;
  service.runManualHotspotBatchWithinTransaction = async () => { delegated = true; };
  await assert.rejects(service.applyManualFitAttemptWithinTransaction(tx, {
    planId: 1, userId: 1, entry: { routeId: 2, selectedHotspotId: 42, proposedTimelineSnapshot: [] },
    canForceClosedHotspotConflict: false, forceConflictPreferredTimesByHotspotId: {},
  }), (error: any) => error?.getResponse?.()?.code === 'AIRPORT_FIT_HERE_INVALID');
  assert.equal(delegated, false);
});

test('matrix safe insertion reaches normal plan-attraction validation for an airport day with sightseeing', async () => {
  const tx = db(existing) as any;
  const reached = new Error('NORMAL_PLAN_ATTRACTION_VALIDATION_REACHED');
  let calls = 0;
  tx.dvi_itinerary_route_hotspot_details.findMany = async () => {
    if (++calls === 1) return [];
    if (calls === 2) return existing;
    throw reached;
  };
  const service = new ItineraryMatrixSafeInsertionService(null as any);
  await assert.rejects(service.applyMatrixSafeManualHotspotInsertionInTx(tx, {
    planId: 1, routeId: 2, userId: 1, selectedHotspotIds: [42],
    manualInsertionFit: { bestSlot: { routeFitType: 'SINGLE_HOTSPOT_AFTER', fromHotspotId: 41 } },
  }), (error: any) => error === reached);
  assert.equal(calls, 3);
});
