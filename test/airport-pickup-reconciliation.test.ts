import assert from 'node:assert/strict';
import test from 'node:test';
import { refreshAirportPickupAfterHotelEdit, retryAirportPickupAfterHotelSelection, type AirportGenerationGuard } from '../src/modules/itineraries/services/airport-pickup-reconciliation';
import { buildDirectAirportTransfer } from '../src/modules/itineraries/engines/helpers/direct-airport-transfer';
import { TimeConverter } from '../src/modules/itineraries/engines/helpers/time-converter';

const reason = 'The hotel pickup to Madurai Airport could not be verified.';
const warning = 'Day 12. ' + reason;
const transfer = { item_type: 7, is_conflict: 1, conflict_reason: reason, hotspot_plan_own_way: 0 };

function fixture() {
  const state = {
    rows: [transfer], via: 0, distance: '17.9', rollback: false, failed: false,
    calls: [] as any[], route: { itinerary_route_ID: 120, no_of_days: 12, vehicle_usage: 'ACTIVE', prefer_houseboats: false },
  };
  const tx = {
    $queryRaw: async () => [],
    dvi_itinerary_route_details: { findFirst: async () => state.route },
    dvi_itinerary_route_hotspot_details: {
      findMany: async () => state.rows,
      findFirst: async () => ({ hotspot_travelling_distance: state.distance }),
    },
    dvi_itinerary_via_route_details: { count: async () => state.via },
  };
  const db = { $transaction: async (fn: any) => {
    try { return await fn(tx); } catch (e) { state.rollback = true; throw e; }
  }};
  const engine = { rebuildRouteHotspots: async (...args: any[]) => {
    state.calls.push(args.slice(1));
    if (state.failed) throw new Error('Unverified pickup');
  }};
  return { state, run: (message = warning, guard?: AirportGenerationGuard) =>
    retryAirportPickupAfterHotelSelection(db as any, engine as any, 10, message,guard) };
}

test('only a verified pickup may advance a pending generation key, never a stale or failed retry', async () => {
  const { state,run } = fixture();
  const events:string[]=[];
  let stale=true;
  const guard: AirportGenerationGuard = {
    assertCurrent: async () => { events.push('verify'); if (stale) throw new Error('edited'); },
    capture: async () => { events.push('capture'); return () => { events.push('advance'); }; },
  };
  assert.equal(await run(warning,guard),null);
  assert.equal(state.calls.length,0);
  stale=false;
  state.failed=true;
  assert.equal(await run(warning,guard),null);
  assert.deepEqual(events,['verify','verify']);
  state.failed=false;
  assert.equal(await run(warning,guard),120);
  assert.deepEqual(events,['verify','verify','verify','capture','advance']);
});

test('a confirmed last-night edit rebuilds only the active direct airport pickup in the write transaction', async () => {
  const plan = { itinerary_preference: 3, departure_type: 1, departure_location: 'Madurai Airport' };
  const last = { itinerary_route_ID: 120, vehicle_usage: 'ACTIVE', route_start_time: '08:00:00',
    next_visiting_location: plan.departure_location };
  const night = { itinerary_route_ID: 110 };
  const leisure = { item_type: 3, allow_break_hours: 1, via_location_name: 'Leisure / Shopping Time' };
  const direct = { ...transfer, is_conflict: 0, conflict_reason: null };
  let rows: any[] = [leisure, direct];
  let via = 0;
  const tx: any = {
    dvi_itinerary_route_details: { findMany: async () => [last, night] },
    dvi_itinerary_route_hotspot_details: { findMany: async () => rows },
    dvi_itinerary_via_route_details: { count: async () => via },
  };
  let calls = 0;
  const engine: any = { rebuildRouteHotspots: async (client, id, _, options) => {
    assert.equal(client, tx);
    assert.equal(id, 10);
    assert.deepEqual(options, { scopeToRouteId: 120, preserveExistingHotspots: false, requireVerifiedAirportPickup: true });
    if (++calls === 3) throw new Error('Unverified hotel');
  }};
  const run = (routeId = 110, groupType = 1) =>
    refreshAirportPickupAfterHotelEdit(tx, engine, 10, plan, [{ routeId, groupType }]);
  assert.equal(await run(100), undefined);
  assert.equal(await run(110, 2), undefined);
  via = 1;
  assert.equal(await run(), undefined);
  via = 0;
  assert.equal(await run(), 120);
  for (rows of [[], [{ item_type: 4 }, direct], [leisure, { ...direct, hotspot_plan_own_way: 1 }], [leisure, direct, direct]]) {
    assert.equal(await run(), undefined);
  }
  rows = [transfer];
  assert.equal(await run(), 120);
  await assert.rejects(run(), /Unverified hotel/);
  assert.equal(calls, 3);
});

test('only the conflicted final airport leg is rebuilt with strict pickup verification', async () => {
  const { state, run } = fixture();
  assert.equal(await run(), 120);
  assert.deepEqual(state.calls, [[10, undefined, {
    scopeToRouteId: 120, preserveExistingHotspots: false, requireVerifiedAirportPickup: true,
  }]]);
  state.rows = [{ ...transfer, is_conflict: 0 }];
  assert.equal(await run(), null);
  assert.equal(state.calls.length, 1);
});

test('empty, multiple, manual, via, standby, houseboat or mismatched days remain untouched', async () => {
  const { state, run } = fixture();
  assert.equal(await run('Day 8. ' + reason), null);
  for (const rows of [[], [transfer, { ...transfer, item_type: 4 }], [{ ...transfer, hotspot_plan_own_way: 1 }]]) {
    state.rows = rows;
    assert.equal(await run(), null);
  }
  state.rows = [transfer];
  state.via = 1;
  assert.equal(await run(), null);
  state.via = 0;
  state.route.vehicle_usage = 'STANDBY';
  assert.equal(await run(), null);
  state.route.vehicle_usage = 'ACTIVE';
  state.route.prefer_houseboats = true;
  assert.equal(await run(), null);
  assert.equal(state.calls.length, 0);
});

test('unresolved pickup or missing transfer rolls back and retains the warning', async () => {
  for (const failed of [true, false]) {
    const { state, run } = fixture();
    state.failed = failed;
    state.distance = '';
    assert.equal(await run(), null);
    assert.equal(state.rollback, true);
  }
});

test('Madurai uses the selected supplier hotel and full reporting margin instead of the city estimate', async () => {
  const hotel = { lat: 9.94503, lon: 78.16507 };
  const airport = { lat: 9.838228, lon: 78.089478 };
  const db = { dvi_stored_locations: { findFirst: async () => ({
    source_location: 'Madurai', destination_location: 'Madurai Airport',
    destination_location_lattitude: airport.lat, destination_location_longitude: airport.lon,
    distance: 12.395, duration: '17 mins',
  }) }};
  const row = await buildDirectAirportTransfer(db as any, {
    planId: 10, routeId: 120, locationId: 12520, hotelId: null, verifiedSupplierPickup: hotel,
    source: 'Madurai', destination: 'Madurai Airport', pickupSeconds: 28800, reportDeadlineSeconds: 43200,
    order: 2, userId: 1, reserveLeisure: true, minimumReportingMarginSeconds: 3600,
  }, async points => {
    assert.deepEqual(points, [hotel, airport]);
    return [[null, [19, 17.9]], [null, null]];
  });
  assert.equal(row.hotspot_travelling_distance, '17.9');
  assert.equal(TimeConverter.toTimeString(row.hotspot_start_time), '10:19:00');
  assert.equal(TimeConverter.toTimeString(row.hotspot_end_time), '11:00:00');
  assert.equal(row.airportPickupWarning, undefined);
});
