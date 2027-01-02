import assert from 'node:assert/strict';
import test from 'node:test';
import { ItineraryRouteTimingService } from '../src/modules/itineraries/services/itinerary-route-timing.service';

function harness(departureType = 1, singleDay = false, failRebuild = false) {
  const route = { itinerary_route_ID: 30, itinerary_plan_ID: 1, no_of_days: singleDay ? 1 : 3,
    itinerary_route_date: new Date('2026-11-24T00:00:00Z'), location_name: 'Rameswaram',
    next_visiting_location: 'Madurai, Mattuthavani', route_start_time: '07:06:00', route_end_time: '21:00:00' };
  const first = singleDay ? route : { ...route, itinerary_route_ID: 10, no_of_days: 1,
    itinerary_route_date: new Date('2026-11-22T00:00:00Z'), route_start_time: '09:00:00' };
  const plan = { itinerary_preference: 2, departure_type: departureType,
    trip_end_date_and_time: new Date('2026-11-24T12:00:00Z'),
    transport_early_arrival_option: 'AIRPORT_LOUNGE', transport_early_arrival_rest_minutes: 60 };
  const writes: any[] = [];
  const events: string[] = [];
  const rebuildScopes: (number | undefined)[] = [];
  const autoAddRuns: boolean[] = [];
  const tx: any = {
    $queryRaw: async () => { events.push('lock'); return [{ itinerary_plan_ID: 1 }]; },
    dvi_itinerary_route_details: {
      findFirst: async (args: any) => args.where?.itinerary_route_ID ? route
        : args.orderBy?.[0]?.no_of_days === 'asc' ? first : route,
      update: async (args: any) => { writes.push({ kind: 'route', data: args.data }); return route; },
    },
    dvi_itinerary_plan_details: {
      findFirst: async () => plan,
      updateMany: async (args: any) => { writes.push({ kind: 'plan', data: args.data }); return { count: 1 }; },
    },
    dvi_itinerary_plan_hotel_details: { findMany: async () => [], updateMany: async () => {
      throw Error('departure-only edit touched arrival hotel data');
    } },
  };
  const engine: any = {
    rebuildRouteHotspots: async (_tx: unknown, _planId: number, _existing: unknown, options?: {
      scopeToRouteId?: number; preserveExistingHotspots?: boolean; allowScopedSameCityFallback?: boolean;
    }) => {
      rebuildScopes.push(options?.scopeToRouteId);
      autoAddRuns.push(options?.preserveExistingHotspots === false && options.allowScopedSameCityFallback === true);
      events.push('rebuild'); if (failRebuild) throw Error('rebuild failed');
      return { rebuildSummary: {}, warnings: [] };
    },
    rebuildParkingCharges: async () => { events.push('parking'); },
  };
  const prisma: any = { $transaction: async (run: any) => {
    try { return await run(tx); } catch (error) { writes.length = 0; throw error; }
  } };
  const service = new ItineraryRouteTimingService(prisma, engine,
    { assertPersistedPlan: async () => undefined } as any);
  service.setCallbacks({ forceRebuildVehiclePricingAfterHotspotChange: async () => { events.push('pricing'); } });
  const update = (changeType: 'FINAL_DAY_DEPARTURE' | 'ROUTE_END', time = '21:00:00', routeId = 30) =>
    service.updateRouteTimes(1, routeId, '07:06:00', time, undefined, undefined,
      undefined, undefined, undefined, undefined, changeType);
  return { update, writes, events, rebuildScopes, autoAddRuns, service, prisma, plan, route, tx, engine };
}

test('actual departure and buffered cutoff save together before rebuild, parking and pricing', async () => {
  for (const [type, cutoff] of [[1, '19:00:00'], [2, '20:00:00'], [3, '21:00:00']] as const) {
    const h = harness(type);
    const result = await h.update('FINAL_DAY_DEPARTURE');
    assert.equal(result.routeTimes.departureTime, '21:00:00');
    assert.equal(result.routeTimes.endTime, cutoff);
    assert.equal(h.writes.find(x => x.kind === 'plan').data.trip_end_date_and_time.toISOString(), '2026-11-24T21:00:00.000Z');
    assert.equal(h.writes.find(x => x.kind === 'route').data.route_end_time.toISOString().slice(11, 19), cutoff);
    assert.deepEqual(h.events, ['lock', 'rebuild', 'parking', 'pricing']);
    assert.deepEqual(h.rebuildScopes, [30]);
    assert.deepEqual(h.autoAddRuns, [true]);
    assert.equal('transport_early_arrival_option' in h.writes.find(x => x.kind === 'plan').data, false);
  }
});

test('ordinary day-end edit preserves the actual departure', async () => {
  const h = harness();
  const result = await h.update('ROUTE_END', '20:00:00');
  assert.equal(result.routeTimes.endTime, '20:00:00');
  assert.equal('trip_end_date_and_time' in h.writes.find(x => x.kind === 'plan').data, false);
  assert.deepEqual(h.rebuildScopes, [30]);
  assert.deepEqual(h.autoAddRuns, [false]);
});

test('an earlier departure reruns Auto Add, while repeating the saved time just retimes the last route', async () => {
  const h = harness();
  const result = await h.update('FINAL_DAY_DEPARTURE', '11:00:00');
  assert.equal(result.routeTimes.endTime, '09:00:00');
  h.plan.trip_end_date_and_time = h.writes.find(x => x.kind === 'plan').data.trip_end_date_and_time;
  await h.update('FINAL_DAY_DEPARTURE', '11:00:00');
  assert.deepEqual(h.autoAddRuns, [true, false]);
  assert.deepEqual(h.rebuildScopes, [30, 30]);
});

test('single-day departure edit leaves arrival and early-arrival preferences untouched', async () => {
  const h = harness(1, true);
  const result = await h.update('FINAL_DAY_DEPARTURE');
  const data = h.writes.find(x => x.kind === 'plan').data;
  assert.equal('trip_start_date_and_time' in data, false);
  assert.equal('transport_early_arrival_option' in data, false);
  assert.equal(result.itineraryBoundaries.day1RouteUpdated, false);
  assert.deepEqual(h.autoAddRuns, [true]);
});

test('non-final departure, malformed time and unsupported negative cutoff fail before saving', async () => {
  for (const [time, id, error] of [['21:00:00', 10, /last route/],
    ['bad', 30, /HH:MM:SS/], ['01:00:00', 30, /too early/]] as const) {
    const h = harness();
    await assert.rejects(() => h.update('FINAL_DAY_DEPARTURE', time, id), error);
    assert.equal(h.writes.length, 0);
  }
});

test('rebuild failure rolls back departure writes and skips external pricing work', async () => {
  const h = harness(1, false, true);
  await assert.rejects(() => h.update('FINAL_DAY_DEPARTURE'), /rebuild failed/);
  assert.equal(h.writes.length, 0);
  assert.deepEqual(h.events, ['lock', 'rebuild']);
});

test('airport departure Auto Add commits only with a rebuilt transfer inside the reporting window', async () => {
  for (const end of ['18:45:00', '19:01:00']) {
    const h = harness();
    h.route.next_visiting_location = 'Madurai Airport';
    h.tx.dvi_itinerary_route_hotspot_details = {
      findMany: async ({ where }: any) => {
        assert.equal(where.itinerary_route_ID, 30);
        assert.equal(where.item_type, 7);
        assert.deepEqual(h.events, ['lock', 'rebuild']);
        return [{ hotspot_start_time: '17:00:00', hotspot_end_time: end, hotspot_traveling_time: '01:30:00',
          itinerary_travel_type_buffer_time: '00:10:00' }];
      },
    };
    if (end === '18:45:00') {
      assert.equal((await h.update('FINAL_DAY_DEPARTURE')).routeTimes.endTime, '19:00:00');
      assert.deepEqual(h.events, ['lock', 'rebuild', 'parking', 'pricing']);
    } else {
      await assert.rejects(() => h.update('FINAL_DAY_DEPARTURE'), /reporting deadline/);
      assert.equal(h.writes.length, 0);
      assert.deepEqual(h.events, ['lock', 'rebuild']);
    }
    assert.deepEqual(h.autoAddRuns, [true]);
  }
});

test('conflict after rebuilding rolls back and replays DB work with parking and pricing once', async () => {
  const h = harness();
  const transaction = h.prisma.$transaction;
  let attempts = 0;
  h.prisma.$transaction = (run: any) => transaction(async (tx: any) => {
    const result = await run(tx);
    if (++attempts === 1) throw Object.assign(new Error('write conflict'), { code: 'P2034' });
    return result;
  });
  const result = await h.update('FINAL_DAY_DEPARTURE');
  assert.equal(attempts, 2);
  assert.equal(result.routeTimes.endTime, '19:00:00');
  assert.equal(h.writes.filter(x => x.kind === 'plan').length, 1);
  assert.deepEqual(h.events, ['lock', 'rebuild', 'lock', 'rebuild', 'parking', 'pricing']);
});


test('earlier 10 AM flight moves an 8 AM pickup before the reporting deadline and returns the saved start', async () => {
  const h = harness();
  h.route.route_start_time = '08:00:00';
  h.route.route_end_time = '14:00:00';
  h.route.next_visiting_location = 'Chennai International Airport';
  h.plan.trip_end_date_and_time = new Date('2026-11-24T16:00:00Z');
  const rebuild = h.engine.rebuildRouteHotspots;
  h.engine.rebuildRouteHotspots = async (...args: any[]) => {
    assert.equal(args[3].adjustLateAirportPickup, true);
    const result = await rebuild(...args);
    h.route.route_start_time = '06:39:00';
    return { ...result, adjustedAirportPickupRouteId: 30 };
  };
  h.tx.dvi_itinerary_route_hotspot_details = { findMany: async () => [{
    hotspot_start_time: '06:39:00', hotspot_end_time: '07:15:00',
    hotspot_traveling_time: '00:15:00', itinerary_travel_type_buffer_time: '00:21:00',
  }] };
  const result = await h.service.updateRouteTimes(1, 30, '08:00:00', '10:00:00',
    undefined, undefined, undefined, undefined, undefined, undefined, 'FINAL_DAY_DEPARTURE');
  assert.deepEqual(result.routeTimes, { startTime: '06:39:00', endTime: '08:00:00', departureTime: '10:00:00' });
  assert.equal(result.finalDayDeparture.pickupAdjusted, true);
  assert.equal(result.finalDayDeparture.pickupTime, '06:39:00');
  assert.equal(h.writes.find(x => x.kind === 'plan').data.trip_end_date_and_time.toISOString(), '2026-11-24T10:00:00.000Z');
  assert.deepEqual(h.rebuildScopes, [30]);
  assert.deepEqual(h.events, ['lock', 'rebuild', 'parking', 'pricing']);
});

test('earlier flight does not commit an unverified or out-of-window adjusted transfer', async () => {
  const h = harness();
  h.route.next_visiting_location = 'Chennai International Airport';
  h.plan.trip_end_date_and_time = new Date('2026-11-24T16:00:00Z');
  const rebuild = h.engine.rebuildRouteHotspots;
  h.engine.rebuildRouteHotspots = async (...args: any[]) => {
    const result = await rebuild(...args);
    h.route.route_start_time = '06:00:00';
    return { ...result, adjustedAirportPickupRouteId: 30 };
  };
  h.tx.dvi_itinerary_route_hotspot_details = { findMany: async () => [{
    hotspot_start_time: '06:00:00', hotspot_end_time: '08:01:00',
    hotspot_traveling_time: '01:30:00', itinerary_travel_type_buffer_time: '00:30:00',
  }] };
  await assert.rejects(() => h.service.updateRouteTimes(1, 30, '08:00:00', '10:00:00',
    undefined, undefined, undefined, undefined, undefined, undefined, 'FINAL_DAY_DEPARTURE'), /reporting deadline/);
  assert.equal(h.writes.length, 0);
  assert.deepEqual(h.events, ['lock', 'rebuild']);
});

test('later flight and explicit pickup edits do not automatically move the pickup', async () => {
  for (const changeType of ['FINAL_DAY_DEPARTURE', 'ROUTE_START'] as const) {
    const h = harness();
    h.plan.trip_end_date_and_time = new Date('2026-11-24T16:00:00Z');
    const rebuild = h.engine.rebuildRouteHotspots;
    h.engine.rebuildRouteHotspots = async (...args: any[]) => {
      assert.equal(args[3].adjustLateAirportPickup, undefined);
      return rebuild(...args);
    };
    const result = await h.service.updateRouteTimes(1, 30, '07:00:00', '21:00:00',
      undefined, undefined, undefined, undefined, undefined, undefined, changeType);
    assert.equal(result.routeTimes.startTime, '07:00:00');
    assert.equal(result.finalDayDeparture.pickupAdjusted, false);
    if (changeType === 'ROUTE_START') assert.equal(result.routeTimes.departureTime, null);
  }
});
