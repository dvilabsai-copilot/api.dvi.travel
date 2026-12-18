import assert from 'node:assert/strict';
import test from 'node:test';
import { HotspotEngineService } from '../src/modules/itineraries/engines/hotspot-engine.service';
import type { Prisma } from '@prisma/client';
import { MissingOvernightHotels, RouteValidationService } from '../src/modules/itineraries/validation/route-validation.service';
import {
  finalizeRebuiltHotspotVisits,
  unchangedManualDayMap,
  getHotelAvailabilityResetReason,
  getExploreDestinationEdits,
  hasItineraryHotelCategoryChanged,
  hasItineraryMealPlanChanged,
  hasItineraryOccupancyChanged,
  hasItineraryRoomCountChanged,
  hasItineraryRouteChanged,
  hasItineraryVehicleSelectionChanged,
  ItineraryPlanPersistenceService,
  resolveItineraryMealPlanCode,
  resolveItineraryRoomCount,
  shouldRebuildHotelData,
} from '../src/modules/itineraries/services/itinerary-plan-persistence.service';

function createService() {
  return new ItineraryPlanPersistenceService(
    null as any,
    null as any,
    null as any,
    null as any,
    null as any,
    null as any,
    null as any,
    null as any,
    null as any,
  );
}

test('empty local inventory is identified separately from hotel lookup failures', async () => {
  const prisma = {
    dvi_cities: { findMany: async () => [{ id: 100, name: 'Kanyakumari' }] },
    dvi_hotel: { findMany: async () => [] },
    $queryRaw: async () => [{ count: 0n }],
  };
  const routes = [
    { location_name: 'Trivandrum', next_visiting_location: 'Kanyakumari' },
    { location_name: 'Kanyakumari', next_visiting_location: 'Trivandrum' },
  ];
  const check = () => new RouteValidationService(prisma as any).validateHotelAvailability(routes, 5);
  await assert.rejects(check, MissingOvernightHotels);
  prisma.dvi_hotel.findMany = async () => { throw new Error('Local hotel lookup failed'); };
  await assert.rejects(check, error => error instanceof Error && !(error instanceof MissingOvernightHotels));
});

test('reusable template save preserves required plan validation', async () => {
  await assert.rejects(
    () => createService().saveReusableTemplate({ planId: 0 }, 1),
    /planId is required/,
  );
});

test('reusable template lookup preserves required location and day validation', async () => {
  await assert.rejects(
    () => createService().getReusableTemplateMatch('', 'Chennai', 0),
    /sourceLocation, destinationLocation, and dayCount are required/,
  );
});

test('full route rebuild keeps selected visits while removing stale manual visits before validation', async () => {
  const days = [
    { itinerary_route_ID: 30, no_of_days: 1, via_selected_hotspot_ids: [15, 16] },
    { itinerary_route_ID: 32, no_of_days: 2, via_selected_hotspot_ids: [24] },
    { itinerary_route_ID: 34, no_of_days: 3, via_selected_hotspot_ids: null },
  ];
  const visits = [
    { itinerary_route_ID: 30, hotspot_ID: 15, deleted: 0, status: 1 },
    { itinerary_route_ID: 30, hotspot_ID: 16, deleted: 0, status: 1 },
    { itinerary_route_ID: 30, hotspot_ID: 17, deleted: 0, status: 1 },
    { itinerary_route_ID: 32, hotspot_ID: 24, deleted: 0, status: 1 },
    { itinerary_route_ID: 34, hotspot_ID: 15, deleted: 0, status: 1 },
  ];
  type ProtectedVisit = { itinerary_route_ID: number; hotspot_ID: { in: number[] } };
  const tx = {
    dvi_itinerary_route_details: { findMany: async () => days },
    dvi_itinerary_route_hotspot_details: {
      async updateMany({ where, data }: {
        where: { NOT: { OR: ProtectedVisit[] } };
        data: { deleted: number; status: number };
      }) {
        let count = 0;
        for (const visit of visits) {
          const protectedVisit = where.NOT.OR.some(pair =>
            pair.itinerary_route_ID === visit.itinerary_route_ID && pair.hotspot_ID.in.includes(visit.hotspot_ID));
          if (visit.deleted || protectedVisit) continue;
          visit.deleted = data.deleted;
          visit.status = data.status;
          count++;
        }
        return { count };
      },
      findMany: async ({ where }: { where: { itinerary_route_ID: number; deleted: number; status: number } }) =>
        visits.filter(visit => visit.itinerary_route_ID === where.itinerary_route_ID &&
          visit.deleted === where.deleted && visit.status === where.status),
    },
  } as unknown as Prisma.TransactionClient;

  assert.equal(await finalizeRebuiltHotspotVisits(tx, 81, true), 2);
  assert.deepEqual(visits.filter(visit => visit.status === 1).map(visit => [visit.itinerary_route_ID, visit.hotspot_ID]),
    [[30, 15], [30, 16], [32, 24]]);
  assert.equal(await finalizeRebuiltHotspotVisits(tx, 81, true), 0);
  visits[0].status = 0;
  assert.equal(await finalizeRebuiltHotspotVisits(tx, 81, false), undefined);
  assert.deepEqual(visits.filter(visit => visit.status === 1).map(visit => [visit.itinerary_route_ID, visit.hotspot_ID]), [[30, 16], [32, 24]]);
  // Skipping a visit is allowed, but adding an unselected visit is still invalid.
  visits[2].deleted = 0;
  visits[2].status = 1;
  await assert.rejects(() => finalizeRebuiltHotspotVisits(tx, 81, false), /unselected hotspot/);
});

test('manual visits follow regenerated route IDs only on matching active days', () => {
  const day = {
    itinerary_route_ID: 10, no_of_days: 1, itinerary_route_date: new Date('2027-01-15'),
    location_name: 'Trivandrum Airport', next_visiting_location: 'Trivandrum',
    route_start_time: new Date('1970-01-01T08:00:00Z'), route_end_time: new Date('1970-01-01T20:00:00Z'),
    direct_to_next_visiting_place: 0, prefer_houseboats: false, vehicle_usage: 'ACTIVE' as const,
    via_selected_hotspot_ids: null,
  };
  const second = { ...day, itinerary_route_ID: 11, no_of_days: 2, itinerary_route_date: new Date('2027-01-16'),
    location_name: 'Trivandrum', next_visiting_location: 'Kanyakumari' };
  const copy = { ...day, itinerary_route_ID: 20 };
  const copy2 = { ...second, itinerary_route_ID: 21 };
  const via = new Map([[21, [{ itinerary_via_location_ID: 7, itinerary_via_location_name: 'Suchindram' }]]]);
  assert.deepEqual([...unchangedManualDayMap([day, second], [copy, copy2], new Map(), via)], [[10, 20]]);
  for (const edited of [
    { ...copy, vehicle_usage: 'STANDBY' as const }, { ...copy, prefer_houseboats: true },
    { ...copy, via_selected_hotspot_ids: [55] }, { ...copy, route_end_time: copy.route_start_time },
    { ...copy, next_visiting_location: 'Madurai' }, { ...copy, itinerary_route_date: second.itinerary_route_date },
  ]) {
    assert.equal(unchangedManualDayMap([day], [edited], new Map(), new Map()).size, 0);
  }
  assert.equal(unchangedManualDayMap([day], [], new Map(), new Map()).size, 0);
  assert.equal(unchangedManualDayMap([day], [copy, { ...copy, itinerary_route_ID: 22 }], new Map(), new Map()).size, 0);
});

test('a Day 3 Explore Destination edit preserves the stay and targets the saved route', () => {
  const plan = {
    trip_start_date: '2026-08-02T08:00:00+05:30',
    trip_end_date: '2026-08-05T11:00:00+05:30',
    arrival_point: 'Chennai Airport', departure_point: 'Pondicherry Airport',
    no_of_days: 4, no_of_nights: 3,
  };
  const cities = ['Chennai Airport', 'Chennai', 'Mahabalipuram', 'Pondicherry', 'Pondicherry Airport'];
  const saved = cities.slice(0, -1).map((city, index) => ({
    itinerary_route_ID: 40 + index, no_of_days: index + 1,
    itinerary_route_date: new Date(Date.UTC(2026, 7, 2 + index)),
    location_name: city, next_visiting_location: cities[index + 1],
    direct_to_next_visiting_place: index === 2 ? 1 : 0,
    route_start_time: new Date('1970-01-01T08:00:00Z'),
    vehicle_usage: 'ACTIVE',
  }));
  const requested = saved.map((row, index) => ({
    ...row,
    itinerary_route_date: row.itinerary_route_date.toISOString(),
    vehicle_usage: undefined,
    route_start_time: undefined,
    direct_to_next_visiting_place: 0,
    via_routes: [],
  }));
  const check = (routes: typeof requested, nextPlan = plan) =>
    getExploreDestinationEdits(saved, routes, plan, nextPlan as any);

  assert.deepEqual(check(requested), [{ routeId: 42, directVisit: 0 }]);
  const multiple = requested.map((r,i) => i === 1 ? {...r,direct_to_next_visiting_place:1} : r);
  const edits = [{routeId:41,directVisit:1},{routeId:42,directVisit:0}];
  assert.deepEqual(check(multiple),edits);
  const clocks = { ...plan, trip_start_date:'2026-08-02T09:00:00+05:30',trip_end_date:'2026-08-05T12:00:00+05:30' };
  const retimed = multiple.map((r,i) => i === 0 ? {...r,route_start_time:'09:00:00'} :
    i === 3 ? {...r,route_end_time:'10:00:00'} : r) as typeof requested;
  assert.deepEqual(check(retimed,clocks),edits);
  assert.equal(check(retimed),undefined);
  assert.equal(check(multiple.map((r,i) => i === 3 ? {...r,via_route:'Chengalpattu'} : r),clocks),undefined);
  assert.equal(check(multiple.map((r,i) => i === 0 ? {...r,route_start_time:'12:00:00'} as typeof r : r),clocks),undefined);
  assert.equal(check(requested.map((route, index) =>
    index === 2 ? { ...route, direct_to_next_visiting_place: 1 } : route)), undefined);
  assert.equal(check([]), undefined);
  assert.equal(check(requested, { ...plan, no_of_nights: 4 }), undefined);
  for (const change of [
    { next_visiting_location: 'Cuddalore' }, { no_of_days: 5 },
    { route_start_time: '09:00:00' }, { prefer_houseboats: true }, { vehicle_usage: 'STANDBY' },
    { direct_to_next_visiting_place: 7 }, { via_route: 'Kalpakkam' },
  ]) {
    assert.equal(check(requested.map((route, index) =>
      index === 1 ? { ...route, ...change } as typeof route : route)), undefined);
  }
});

test('route reset detection ignores regenerated route IDs when the stay shape is unchanged', () => {
  const previous = [{
    itinerary_route_ID: 10,
    itinerary_route_date: '2026-08-02T00:00:00.000Z',
    location_name: 'Cochin Airport',
    next_visiting_location: 'Munnar',
    no_of_km: 120,
    direct_to_next_visiting_place: 1,
    via_route: '',
  }];
  const next = [{
    itinerary_route_ID: 99,
    itinerary_route_date: '2026-08-02T00:00:00.000Z',
    location_name: 'Cochin Airport',
    next_visiting_location: 'Munnar',
    no_of_km: '120',
    direct_to_next_visiting_place: 1,
    via_route: '',
  }];

  assert.equal(hasItineraryRouteChanged(previous, next), false);
});

test('route reset detection ignores derived distance changes', () => {
  const previous = [{
    itinerary_route_date: '2026-08-02',
    location_name: 'Cochin Airport',
    next_visiting_location: 'Munnar',
    no_of_km: 109.5,
  }];
  const next = [{
    itinerary_route_date: '2026-08-02',
    location_name: 'Cochin Airport',
    next_visiting_location: 'Munnar',
    no_of_km: 112.75,
  }];

  assert.equal(hasItineraryRouteChanged(previous, next), false);
});

test('route reset detection preserves the calendar day across timezone formats', () => {
  const previous = [{
    itinerary_route_date: '2026-08-19T00:00:00.000Z',
    location_name: 'Cochin Airport',
    next_visiting_location: 'Munnar',
  }];
  const next = [{
    itinerary_route_date: '2026-08-19T00:00:00+05:30',
    location_name: 'Cochin Airport',
    next_visiting_location: 'Munnar',
  }];

  assert.equal(hasItineraryRouteChanged(previous, next), false);
});

test('route reset detection ignores non-route plan edits', () => {
  const routes = [{
    itinerary_route_date: '2026-08-02',
    location_name: 'Cochin Airport',
    next_visiting_location: 'Munnar',
    no_of_km: 109.5,
  }];
  const plan = {
    trip_start_date: '2026-08-02T12:00:00+05:30',
    trip_end_date: '2026-08-04T12:00:00+05:30',
    no_of_nights: 2,
    no_of_days: 3,
    arrival_point: 'Cochin Airport',
    departure_point: 'Cochin Airport',
    budget: 20000,
    guide_for_itinerary: 0,
    meal_plan_code: 'CP',
  };

  assert.equal(hasItineraryRouteChanged(
    routes,
    routes,
    plan,
    { ...plan, budget: 30000, guide_for_itinerary: 1, meal_plan_code: 'MAP' },
  ), false);
});

test('vehicle price rebuild detection ignores reordered unchanged vehicle rows', () => {
  assert.equal(hasItineraryVehicleSelectionChanged(
    [
      { vehicle_type_id: 20, vehicle_count: 1 },
      { vehicle_type_id: 10, vehicle_count: 2 },
    ],
    [
      { type: '10', count: 2 },
      { vehicle_type_id: 20, vehicle_count: 1 },
    ],
  ), false);
});

test('vehicle price rebuild detection fires when type or count changes', () => {
  assert.equal(hasItineraryVehicleSelectionChanged(
    [{ vehicle_type_id: 10, vehicle_count: 1 }],
    [{ vehicle_type_id: 10, vehicle_count: 2 }],
  ), true);
  assert.equal(hasItineraryVehicleSelectionChanged(
    [{ vehicle_type_id: 10, vehicle_count: 1 }],
    [{ vehicle_type_id: 20, vehicle_count: 1 }],
  ), true);
});

test('meal-plan reset detection fires for a canonical CP to MAP change', () => {
  assert.equal(hasItineraryMealPlanChanged(
    {
      meal_plan_code: 'CP',
      meal_plan_breakfast: 1,
      meal_plan_lunch: 0,
      meal_plan_dinner: 0,
    },
    {
      meal_plan_code: 'MAP',
      meal_plan_breakfast: 1,
      meal_plan_lunch: 0,
      meal_plan_dinner: 1,
    },
  ), true);
});

test('meal-plan reset detection does not fire when only legacy flags disagree with an explicit code', () => {
  const previous = {
    meal_plan_code: 'MAP',
    meal_plan_breakfast: 1,
    meal_plan_lunch: 1,
    meal_plan_dinner: 1,
  };
  const next = {
    meal_plan_code: 'Modified American Plan',
    meal_plan_breakfast: 1,
    meal_plan_lunch: 0,
    meal_plan_dinner: 1,
  };

  assert.equal(resolveItineraryMealPlanCode(previous), 'MAP');
  assert.equal(resolveItineraryMealPlanCode(next), 'MAP');
  assert.equal(hasItineraryMealPlanChanged(previous, next), false);
});

test('meal-plan reset detection falls back to legacy flags when the canonical code is absent', () => {
  assert.equal(hasItineraryMealPlanChanged(
    { meal_plan_breakfast: 1, meal_plan_lunch: 0, meal_plan_dinner: 0 },
    { meal_plan_breakfast: 0, meal_plan_lunch: 0, meal_plan_dinner: 0 },
  ), true);
  assert.equal(
    resolveItineraryMealPlanCode({ meal_plan_breakfast: 0, meal_plan_lunch: 0, meal_plan_dinner: 0 }),
    'EP',
  );
});

test('hotel reset reason triggers for meal-plan-only edits and preserves route precedence', () => {
  assert.equal(getHotelAvailabilityResetReason({ routeChanged: false, mealPlanChanged: true }), 'MEAL_PLAN_CHANGED');
  assert.equal(getHotelAvailabilityResetReason({ routeChanged: true, mealPlanChanged: true }), 'ROUTE_CHANGED');
  assert.equal(getHotelAvailabilityResetReason({ routeChanged: false, roomCountChanged: true }), 'ROOM_COUNT_CHANGED');
  assert.equal(getHotelAvailabilityResetReason({ routeChanged: true, roomCountChanged: true }), 'ROUTE_CHANGED');
  assert.equal(getHotelAvailabilityResetReason({ routeChanged: false, mealPlanChanged: false }), null);
  assert.equal(getHotelAvailabilityResetReason({ routeChanged: false, hotelCategoryChanged: true }), 'HOTEL_CATEGORY_CHANGED');
  assert.equal(getHotelAvailabilityResetReason({ routeChanged: false, earlyArrivalChanged: true }), 'EARLY_ARRIVAL_CONFIRMED');
});

test('hotel rows rebuild when category changes without a route change', () => {
  assert.equal(shouldRebuildHotelData({ routeChanged: false, hotelCategoryChanged: true }), true);
  assert.equal(shouldRebuildHotelData({ routeChanged: false, mealPlanChanged: true }), true);
  assert.equal(shouldRebuildHotelData({ routeChanged: false, roomCountChanged: true }), true);
  assert.equal(shouldRebuildHotelData({ routeChanged: false, earlyArrivalChanged: true }), true);
  assert.equal(shouldRebuildHotelData({ routeChanged: false }), false);
});

test('hotel category reset detection handles JSON and legacy comma-separated storage', () => {
  assert.equal(hasItineraryHotelCategoryChanged(
    { preferred_hotel_category: '[2,3,4]' },
    { preferred_hotel_category: [5] },
  ), true);
  assert.equal(hasItineraryHotelCategoryChanged(
    { preferred_hotel_category: '[5]' },
    { preferred_hotel_category: '5' },
  ), false);
});

test('room-count reset detection follows traveller room ids', () => {
  const twoRooms = [{ room_id: 1 }, { room_id: 2 }, { room_id: 1 }];
  const oneRoom = [{ room_id: 1 }, { room_id: 1 }];

  assert.equal(resolveItineraryRoomCount(twoRooms), 2);
  assert.equal(resolveItineraryRoomCount(oneRoom), 1);
  assert.equal(hasItineraryRoomCountChanged({ preferred_room_count: 2 }, oneRoom), true);
  assert.equal(hasItineraryRoomCountChanged({ preferred_room_count: 1 }, oneRoom), false);
});

test('occupancy reset detection covers paid traveller and bed changes but ignores infants', () => {
  const previousPlan = { total_extra_bed: 0 };
  const previousTravellers = [
    { room_id: 1, traveller_type: 1 },
    { room_id: 1, traveller_type: 2, traveller_age: '7', child_bed_type: 1 },
    { room_id: 1, traveller_type: 3 },
  ];

  assert.equal(hasItineraryOccupancyChanged(
    previousPlan,
    { total_extra_bed: 0 },
    previousTravellers,
    [...previousTravellers, { room_id: 1, traveller_type: 3 }],
  ), false);

  assert.equal(hasItineraryOccupancyChanged(
    previousPlan,
    { total_extra_bed: 0 },
    previousTravellers,
    [
      ...previousTravellers,
      { room_id: 1, traveller_type: 1 },
    ],
  ), true);

  assert.equal(hasItineraryOccupancyChanged(
    previousPlan,
    { total_extra_bed: 0 },
    previousTravellers,
    [
      { room_id: 1, traveller_type: 1 },
      { room_id: 1, traveller_type: 2, traveller_age: '7', child_bed_type: 2 },
      { room_id: 1, traveller_type: 3 },
    ],
  ), true);
});

test('occupancy reset reason has lower precedence than route and room-count resets', () => {
  assert.equal(getHotelAvailabilityResetReason({ occupancyChanged: true }), 'OCCUPANCY_CHANGED');
  assert.equal(getHotelAvailabilityResetReason({ occupancyChanged: true, roomCountChanged: true }), 'ROOM_COUNT_CHANGED');
  assert.equal(shouldRebuildHotelData({ occupancyChanged: true }), true);
});

test('occupancy comparison uses the backend derived extra-bed count when the form omits it', () => {
  const threeAdults = [
    { room_id: 1, traveller_type: 1 },
    { room_id: 1, traveller_type: 1 },
    { room_id: 1, traveller_type: 1 },
  ];

  assert.equal(hasItineraryOccupancyChanged(
    { total_extra_bed: 1 },
    {},
    threeAdults,
    threeAdults,
  ), false);
});

test('route reset detection fires when a destination or stay date changes', () => {
  const previous = [{
    itinerary_route_ID: 10,
    itinerary_route_date: '2026-08-02',
    location_name: 'Cochin Airport',
    next_visiting_location: 'Munnar',
  }];
  const next = [{
    itinerary_route_ID: 99,
    itinerary_route_date: '2026-08-03',
    location_name: 'Cochin Airport',
    next_visiting_location: 'Alleppey',
  }];

  assert.equal(hasItineraryRouteChanged(previous, next), true);
});

test('route reset detection includes plan-level trip date and night changes', () => {
  const routes = [{
    itinerary_route_date: '2026-08-02',
    location_name: 'Cochin Airport',
    next_visiting_location: 'Munnar',
    no_of_km: 120,
    direct_to_next_visiting_place: 1,
  }];
  const plan = {
    trip_start_date: '2026-08-02T12:00:00+05:30',
    trip_end_date: '2026-08-04T12:00:00+05:30',
    no_of_nights: 2,
    no_of_days: 3,
    arrival_point: 'Cochin Airport',
    departure_point: 'Cochin Airport',
  };

  assert.equal(hasItineraryRouteChanged(routes, routes, plan, { ...plan, no_of_nights: 3 }), true);
});

test('route reset detection fires when via-route stops change', () => {
  const previous = [{
    itinerary_route_date: '2026-08-02',
    location_name: 'Cochin Airport',
    next_visiting_location: 'Munnar',
    via_routes: [{ itinerary_via_location_ID: 11, itinerary_via_location_name: 'Adimali' }],
  }];
  const next = [{
    itinerary_route_date: '2026-08-02',
    location_name: 'Cochin Airport',
    next_visiting_location: 'Munnar',
    via_routes: [{ itinerary_via_location_ID: 12, itinerary_via_location_name: 'Neriamangalam' }],
  }];

  assert.equal(hasItineraryRouteChanged(previous, next), true);
});


test('switching to No Vehicle clears only service fields without resetting the hotel stay', () => {
  const previous = [{ itinerary_route_date: '2026-12-15', location_name: 'Coonor', next_visiting_location: 'Cochin', vehicle_usage: 'ACTIVE', direct_to_next_visiting_place: 1, via_routes: [{ itinerary_via_location_ID: 20, itinerary_via_location_name: 'Via stop' }] }];
  const next = [{ ...previous[0], vehicle_usage: 'STANDBY', direct_to_next_visiting_place: 0, via_routes: [] }];
  const changed = hasItineraryRouteChanged(previous, next);
  assert.equal(changed, false);
  assert.equal(shouldRebuildHotelData({ routeChanged: changed }), false);
  assert.equal(hasItineraryRouteChanged(previous, [{ ...next[0], next_visiting_location: 'Munnar' }]), true);
  assert.equal(hasItineraryRouteChanged(previous, [{ ...next[0], itinerary_route_date: '2026-12-16' }]), true);
  assert.equal(hasItineraryRouteChanged(previous, [{ ...next[0], vehicle_usage: 'ACTIVE' }]), true);
  assert.equal(hasItineraryRouteChanged(previous, [{ ...next[0], via_routes: previous[0].via_routes }]), true);
  assert.equal(shouldRebuildHotelData({ routeChanged: changed, roomCountChanged: true }), true);
});


test('scoped parking deletes and regenerates only the requested routes, with full rebuild still supported',async () => {
  for (const ids of [[41,42], undefined]) {
    const calls: unknown[] = [];
    const tx = {
      $queryRaw: async () => [],
      dvi_itinerary_route_hotspot_parking_charge: {
        findMany: async ({where}:any) => { calls.push(where); return [{itinerary_hotspot_parking_charge_ID:721}]; },
        deleteMany: async ({where}:any) => { calls.push(where); return {count:1}; },
      },
      dvi_itinerary_route_hotspot_details: {findMany:async ({where}:any) => { calls.push(where); return []; }},
      dvi_itinerary_route_details: {findMany:async () => []},
    };
    const engine = new HotspotEngineService({$transaction:(fn:any) => fn(tx)} as any);
    await engine.rebuildParkingCharges(123,1,ids);
    const scope = {itinerary_plan_ID:123,...(ids ? {itinerary_route_ID:{in:ids}} : {})};
    assert.deepEqual(calls,[scope,{itinerary_hotspot_parking_charge_ID:{in:[721]}},
      {...scope,item_type:4,deleted:0,status:1}]);
  }
});

test('parking recomputes vehicle counts and rates for every save on the same service', async () => {
  let qty = 0, rate = 50, vehicle = 1;
  const charged: number[][] = [];
  let loads = 0;
  const tx = {
    $queryRaw:async () => [],
    dvi_itinerary_route_hotspot_parking_charge: {
      findMany:async () => [],
      createMany:async ({data}:any) => charged.push(...data.map((r:any) =>
        [r.itinerary_plan_ID,r.vehicle_type,r.vehicle_qty,r.parking_charges_amt])),
    },
    dvi_itinerary_route_hotspot_details:{findMany:async () => [
      {itinerary_route_ID:41,hotspot_ID:51},{itinerary_route_ID:41,hotspot_ID:52},
    ]},
    dvi_itinerary_route_details:{findMany:async () => []},
    dvi_itinerary_plan_vehicle_details:{groupBy:async () => {
      loads++;
      return qty ? [{vehicle_type_id:vehicle,_sum:{vehicle_count:qty}}] : [];
    }},
    dvi_hotspot_vehicle_parking_charges:{findFirst:async () => ({parking_charge:rate})},
  };
  const engine = new HotspotEngineService({$transaction:(fn:any)=>fn(tx)} as any);
  await engine.rebuildParkingCharges(10,1); // Initial save, before the vehicles exist.
  assert.deepEqual(charged,[]);
  qty = 2;
  await engine.rebuildParkingCharges(10,1,[41]);
  qty = 1;
  rate = 75;
  await engine.rebuildParkingCharges(10,1,[41]);
  vehicle = 7;
  rate = 40;
  await engine.rebuildParkingCharges(11,1);
  assert.deepEqual(charged,[
    [10,1,2,100],[10,1,2,100],[10,1,1,75],[10,1,1,75],[11,7,1,40],[11,7,1,40],
  ]);
  assert.equal(loads,4); // Keep one vehicle query per rebuild.
});
