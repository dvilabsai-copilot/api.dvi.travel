import assert from 'node:assert/strict';
import test from 'node:test';
import { refreshAirportPickupAfterHotelEdit, retryAirportPickupAfterHotelSelection, type AirportGenerationGuard } from '../src/modules/itineraries/services/airport-pickup-reconciliation';
import { buildDirectAirportTransfer } from '../src/modules/itineraries/engines/helpers/direct-airport-transfer';
import { TimeConverter } from '../src/modules/itineraries/engines/helpers/time-converter';
import { HotspotEngineService } from '../src/modules/itineraries/engines/hotspot-engine.service';
import { ItinerariesService } from '../src/modules/itineraries/itineraries.service';

const reason = 'The hotel pickup to Madurai Airport could not be verified.';
const warning = 'Day 12. ' + reason;
const transfer = { item_type: 7, is_conflict: 1, conflict_reason: reason, hotspot_plan_own_way: 0 };

test('the save and last-night hotel rebuilds persist the corrected Day 5 clock and transfer together', async t => {
  const airport = 'Chennai International Airport';
  const plan = {
    itinerary_plan_ID: 10, itinerary_preference: 3, departure_type: 1, departure_location: airport,
    selected_hotel_group_type: 1, arrival_location: 'Pondicherry',
    trip_start_date_and_time: new Date('2027-01-25T09:00:00Z'),
    trip_end_date_and_time: new Date('2027-01-26T14:00:00Z'),
    no_of_days: 5, no_of_nights: 4,
  };
  const night = { itinerary_route_ID: 110, itinerary_plan_ID: 10, no_of_days: 4,
    itinerary_route_date: new Date('2027-01-25'), location_name: 'Pondicherry', next_visiting_location: 'Pondicherry',
    route_start_time: TimeConverter.toDate('09:00'), route_end_time: TimeConverter.toDate('18:00'),
    vehicle_usage: 'ACTIVE', status: 1, deleted: 0 };
  const last = { ...night, itinerary_route_ID: 120, no_of_days: 5, itinerary_route_date: new Date('2027-01-26'),
    next_visiting_location: airport, route_start_time: TimeConverter.toDate('08:00'),
    route_end_time: TimeConverter.toDate('12:00'), location_id: 40 };
  const stored = { source_location: 'Pondicherry', destination_location: airport, distance: 151, duration: '137 minutes',
    source_location_lattitude: 11.932, source_location_longitude: 79.834,
    destination_location_lattitude: 12.995, destination_location_longitude: 80.176 };
  let roadMinutes = 137;
  let hotelId = 30;
  const hotelsRouted: number[] = [];
  const hotel = { hotel_name: 'Pondicherry hotel', hotel_city: 'Pondicherry', hotel_latitude: 11.932, hotel_longitude: 79.834 };
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (!String(url).includes('/table/v1/')) return new Response(null, { status: 404 });
    return Response.json({ code: 'Ok',
      durations: [[0, roadMinutes * 60], [roadMinutes * 60, 0]], distances: [[0, 151000], [151000, 0]] });
  });

  let rows: any[] = [];
  let pickupWrites = 0;
  const matches = (row: any, where: any) => Object.entries(where ?? {}).every(([key, value]: [string, any]) =>
    value?.in ? value.in.includes(row[key]) : row[key] === value);
  const readRows = async ({ where }: any) => rows.filter(row => matches(row, where));
  const emptyModel = { findMany: async () => [], findFirst: async () => null, findUnique: async () => null, count: async () => 0 };
  const tx = new Proxy({
    $queryRaw: async () => [],
    $queryRawUnsafe: async () => [],
    dvi_global_settings: { findFirst: async () => ({ itinerary_travel_by_road_buffer_time: TimeConverter.toDate('01:00') }) },
    dvi_itinerary_plan_details: { ...emptyModel, findFirst: async () => plan, findUnique: async () => plan },
    dvi_itinerary_plan_hotel_details: { ...emptyModel, findFirst: async () => ({ hotel_id: hotelId }) },
    dvi_hotel: { ...emptyModel, findFirst: async () => hotel, findUnique: async ({ where }: any) => {
      hotelsRouted.push(where.hotel_id); return hotel;
    } },
    dvi_stored_locations: { ...emptyModel, findFirst: async () => stored },
    dvi_itinerary_route_details: {
      findMany: async ({ where, take }: any) => {
        const routes = take === 2 ? [last, night] : [night, last];
        return routes.filter(route => matches(route, where));
      },
      findFirst: async () => last,
      update: async ({ where, data }: any) => {
        assert.equal(where.itinerary_route_ID, 120);
        if (data.route_start_time) pickupWrites++;
        Object.assign(last, data);
        return last;
      },
    },
    dvi_itinerary_route_hotspot_details: {
      findMany: readRows,
      findFirst: async (query: any) => (await readRows(query))[0] ?? null,
      count: async (query: any) => (await readRows(query)).length,
      deleteMany: async ({ where }: any) => {
        const before = rows.length;
        rows = rows.filter(row => !matches(row, where));
        return { count: before - rows.length };
      },
      createMany: async ({ data }: any) => {
        rows.push(...data.map((row: any, index: number) => ({ ...row, route_hotspot_ID: rows.length + index + 1 })));
        return { count: data.length };
      },
    },
  }, { get: (models, name) => name in models ? models[name as keyof typeof models] : emptyModel }) as any;
  const engine = new HotspotEngineService(null as any);
  const assertPickup = (expected: string) => {
    const departureRows = rows.filter(row => row.itinerary_route_ID === 120);
    assert.equal(departureRows.length, 1);
    const [airportRow] = departureRows;
    assert.equal(TimeConverter.toTimeString(last.route_start_time), expected);
    assert.equal(airportRow.item_type, 7);
    assert.equal(TimeConverter.toTimeString(airportRow.hotspot_start_time), expected);
    assert.equal(TimeConverter.toTimeString(airportRow.hotspot_end_time), '11:00:00');
    assert.equal(airportRow.is_conflict, 0);
    assert.equal(airportRow.conflict_reason, null);
    assert.equal(TimeConverter.toTimeString(last.route_end_time), '12:00:00');
    assert.equal(TimeConverter.toTimeString(night.route_start_time), '09:00:00');
  };

  const saved = await engine.rebuildRouteHotspots(tx, 10, [], {
    allowAirportPickupWarnings: true, adjustLateAirportPickup: true,
  });
  assert.equal(saved.adjustedAirportPickupRouteId, 120);
  assert.ok(!saved.warnings.some(warning => warning.code === 'AIRPORT_PICKUP_WARNING'));
  assertPickup('07:40:00');
  assert.equal(pickupWrites, 1);

  // Start the hotel flow from an itinerary saved under the previous warning policy.
  last.route_start_time = TimeConverter.toDate('08:00');
  Object.assign(rows.find(row => row.itinerary_route_ID === 120), {
    hotspot_start_time: TimeConverter.toDate('08:00'), hotspot_end_time: TimeConverter.toDate('11:20'),
    is_conflict: 1, conflict_reason: 'The 08:00 pickup reaches the airport after the reporting cutoff.',
  });
  hotelId = 31;
  const changeHotel = () => refreshAirportPickupAfterHotelEdit(tx, engine, 10, plan, [{ routeId: 110, groupType: 1 }]);
  assert.equal(await changeHotel(), 120);
  assertPickup('07:40:00');
  assert.equal(hotelsRouted.at(-1), 31);
  assert.equal(pickupWrites, 2);

  hotelId = 32;
  roadMinutes = 142;
  assert.equal(await changeHotel(), 120);
  assertPickup('07:33:00');
  assert.equal(hotelsRouted.at(-1), 32);
  assert.equal(await changeHotel(), 120);
  assertPickup('07:33:00');
  assert.equal(pickupWrites, 3);

  // The provisional hotel has a different road time. Availability chooses
  // another property before the create flow responds to the browser.
  last.route_start_time = TimeConverter.toDate('08:00');
  roadMinutes = 130;
  const provisional = await engine.rebuildRouteHotspots(tx, 10, [], { allowAirportPickupWarnings: true });
  const response = { planId: 10, airportPickupWarnings: provisional.warnings
    .filter(warning => warning.code === 'AIRPORT_PICKUP_WARNING').map(warning => warning.message) };
  assert.equal(response.airportPickupWarnings.length, 1);
  assert.equal(TimeConverter.toTimeString(last.route_start_time), '08:00:00');

  hotelId = 33;
  roadMinutes = 137;
  let repricedRoute: number | undefined;
  await (ItinerariesService.prototype as any).reconcileAirportPickupAfterSave.call({
    prisma: { $transaction: async (run: (client: any) => Promise<unknown>) => run(tx) },
    hotspotEngine: engine,
    forceRebuildVehiclePricingAfterHotspotChange: async (_planId: number, routeId: number) => { repricedRoute = routeId; },
  }, response);
  assertPickup('07:40:00');
  assert.equal(response.airportPickupWarnings, undefined);
  assert.equal(hotelsRouted.at(-1), 33);
  assert.equal(repricedRoute, 120);
  assert.equal(pickupWrites, 4);
});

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
    assert.deepEqual(options, { scopeToRouteId: 120, preserveExistingHotspots: false,
      requireVerifiedAirportPickup: true, adjustLateAirportPickup: true });
    if (++calls === 4) throw new Error('Unverified hotel');
  }};
  const run = (routeId = 110, groupType = 1) =>
    refreshAirportPickupAfterHotelEdit(tx, engine, 10, plan, [{ routeId, groupType }]);
  assert.equal(await run(100), undefined);
  assert.equal(await run(110, 2), undefined);
  via = 1;
  assert.equal(await run(), undefined);
  via = 0;
  assert.equal(await run(), 120);
  for (rows of [[], [direct], [{ item_type: 4 }, direct], [leisure, { ...direct, hotspot_plan_own_way: 1 }], [leisure, direct, direct]]) {
    assert.equal(await run(), undefined);
  }
  rows = [{ ...direct, hotspot_traveling_time: '02:17:00', itinerary_travel_type_buffer_time: '01:03:00' }];
  assert.equal(await run(), 120);
  rows = [transfer];
  assert.equal(await run(), 120);
  await assert.rejects(run(), /Unverified hotel/);
  assert.equal(calls, 4);
});

test('only the conflicted final airport leg is rebuilt with strict pickup verification', async () => {
  const { state, run } = fixture();
  assert.equal(await run(), 120);
  assert.deepEqual(state.calls, [[10, undefined, {
    scopeToRouteId: 120, preserveExistingHotspots: false, requireVerifiedAirportPickup: true,
    adjustLateAirportPickup: true,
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
