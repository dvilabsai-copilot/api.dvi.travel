import assert from 'node:assert/strict';
import test from 'node:test';
import { planElasticVehiclePrices } from '../src/modules/itineraries/services/elastic-vehicle-policy';

const active = { status: 1, deleted: 0 };
const routes = [22, 23].map(date => ({
  ...active, itinerary_route_ID: date, itinerary_route_date: new Date(Date.UTC(2026, 11, date)),
}));

function fixture(assignedId = 1, alternativeSavedRate = 0) {
  const vendors = [1, 2].map(id => ({
    ...active, itinerary_plan_vendor_eligible_ID: id, vendor_id: id, vehicle_id: id,
    vendor_branch_id: id, vendor_vehicle_type_id: id, vehicle_type_id: 1,
    vehicle_grand_total: id === 1 ? 9000 : 300,
    itineary_plan_assigned_status: id === assignedId ? 1 : 0,
    outstation_allowed_km_per_day: '250', vehicle_count: 1,
  }));
  const vehicleDays = vendors.flatMap(vendor => routes.map(route => ({
    ...active, itinerary_plan_vendor_vehicle_details_ID: vendor.vendor_id * 100 + route.itinerary_route_ID,
    itinerary_plan_vendor_eligible_ID: vendor.vendor_id, itinerary_route_id: route.itinerary_route_ID,
    itinerary_route_date: route.itinerary_route_date, vehicle_id: vendor.vehicle_id, vehicle_type_id: 1,
    vendor_vehicle_type_id: vendor.vendor_vehicle_type_id, travel_type: 2, kms_limit_id: vendor.vendor_id,
    vehicle_rental_charges: vendor.vendor_id === 1 ? 4125 : route.itinerary_route_ID === 22 ? 3900 : alternativeSavedRate,
    vehicle_toll_charges: 0, vehicle_permit_charges: 0, total_pickup_km: '0', total_drop_km: '0',
  })));
  const state = {
    plan: { itinerary_plan_ID: 1, transport_trip_type: 'outstation' }, routes, confirmed: null,
    fleet: { vehicles: [{ ...active, vehicle_type_id: 1, vehicle_count: 1 }], vendors, vehicleDays },
  } as unknown as Parameters<typeof planElasticVehiclePrices>[1];
  const db = {
    dvi_global_settings: { findFirst: async () => null },
    dvi_vehicle: { findUnique: async () => ({ ...active }) },
    dvi_vendor_vehicle_types: { findUnique: async ({ where }: { where: { vendor_vehicle_type_ID: number } }) => ({
      ...active, vendor_id: where.vendor_vehicle_type_ID, driver_batta: 0, food_cost: 0, accomodation_cost: 0,
      extra_cost: 0, driver_early_morning_charges: 0, driver_evening_charges: 0,
    }) },
    dvi_itinerary_plan_vendor_vehicle_details: {
      findFirst: async ({ where }: { where: { vendor_id: number } }) => ({ kms_limit_id: where.vendor_id }),
    },
    dvi_kms_limit: {
      findFirst: async ({ where }: { where: { kms_limit_id: number } }) => ({ kms_limit_id: where.kms_limit_id, kms_limit: '250' }),
      findUnique: async () => ({ kms_limit: '250' }),
    },
    dvi_vehicle_outstation_price_book: {
      findFirst: async ({ where }: { where: { vendor_id: number } }) =>
        where.vendor_id === 1 ? { day_22: 4125, day_23: 4125 } : { day_22: 3900, day_23: 0 },
    },
    dvi_time_limit: { findMany: async () => [] },
  } as unknown as Parameters<typeof planElasticVehiclePrices>[0];
  const parts = routes.map(route => ({
    context: { day: { routeId: route.itinerary_route_ID, start: 480 } },
    validation: { proposed: { arrival: 1020, road: { km: 41.4, minutes: 68 },
      stops: [{ km: 12, roadMinutes: 22 }] } },
  })) as unknown as Parameters<typeof planElasticVehiclePrices>[2];
  return () => planElasticVehiclePrices(db, state, parts, { timeline: [], parking: [], entries: [] });
}

test('an already unpriced alternative does not block the assigned tariff or receive partial updates', async () => {
  const result = await fixture()();
  assert.deepEqual(result.days.map(day => day.id), [122, 123]);
  assert.deepEqual(result.vendors.map(vendor => vendor.id), [1]);
  assert.equal(result.days[1].after.vehicle_rental_charges, 4125);
  assert.equal(result.days[1].after.total_travelled_km, '41.40');
  assert.equal(result.selectedBefore, 9000);
  assert.equal(result.selectedAfter, result.vendors[0].after.vehicle_grand_total);
});

test('an assigned offer, the selected fallback, and a formerly priced alternative still require a tariff', async () => {
  for (const run of [fixture(2), fixture(0), fixture(1, 3900)]) {
    await assert.rejects(run, /saved vehicle tariff or mileage record is incomplete/);
  }
});
