import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ItineraryDropdownsService } from '../src/modules/itinerary-dropdowns/itinerary-dropdowns.service';
import { VehicleUpgradePricingService } from '../src/modules/itinerary-dropdowns/vehicle-upgrade-pricing.service';

const routes = [
  { date: '2026-12-16', source: 'Chennai', destination: 'Mahabalipuram' },
  { date: '2026-12-17', source: 'Mahabalipuram', destination: 'Chennai' },
];

function candidate(typeId: number, vendorId: number) {
  return {
    vehicle_type_id: typeId,
    vehicle_type_title: typeId === 52 ? 'Tempo Traveller 17 Seat' : 'Sedan',
    occupancy: typeId === 52 ? 15 : 4,
    vendor_id: vendorId,
    vendor_branch_id: vendorId + 30,
    vendor_vehicle_type_id: String(vendorId + 100),
    vehicle_location_id: 0,
    branch_city: 'Chennai',
    branch_location: null,
  };
}

function dropdown(
  candidates: ReturnType<typeof candidate>[],
  outstationRates: Record<number, { day_16: number; day_17: number }>,
  localRates: Record<number, { day_16: number; day_17: number }> = {},
) {
  const service = new ItineraryDropdownsService({
    $queryRawUnsafe: async () => candidates,
    dvi_cities: { findMany: async () => [
      { id: 3659, name: 'Chennai' }, { id: 3915, name: 'Mahabalipuram' },
    ] },
    dvi_stored_locations: { findFirst: async () => null },
    dvi_kms_limit: { findFirst: async () => ({ kms_limit_id: 24 }) },
    dvi_time_limit: { findMany: async () => [
      { time_limit_id: 16, hours_limit: 8, km_limit: 80, time_limit_title: '8 hours' },
    ] },
    dvi_vehicle_outstation_price_book: {
      findFirst: async ({ where }) =>
        typeof where.vehicle_type_id === 'number' ? outstationRates[where.vendor_id] ?? null : null,
    },
    dvi_vehicle_local_pricebook: {
      findFirst: async ({ where }) =>
        typeof where.vehicle_type_id === 'number' ? localRates[where.vendor_id] ?? null : null,
    },
  } as never);
  return Object.assign(service, {
    convertLocationsToEligibleCities: async () => ['chennai', 'mahabalipuram'],
    resolveEligibleCityIds: async () => [{ id: 3659 }, { id: 3915 }],
  }) as ItineraryDropdownsService;
}

const request = {
  sourceLocation: ['Chennai', 'Mahabalipuram'],
  nextVisitingLocation: ['Mahabalipuram', 'Chennai'],
  routes,
};

test('vehicle upgrade accepts exactly one paisa of difference and rejects two paise', async () => {
  const assigned = { vehicle_type_id: 23, vehicle_grand_total: 9069.67, total_vehicle_qty: 1 };
  const empty = { findFirst: async () => null, findMany: async () => [] };
  const present = { findFirst: async () => ({}) };
  const db = new Proxy({
    dvi_itinerary_plan_details: { findUnique: async () => ({ itinerary_plan_ID: 1 }) },
    dvi_itinerary_plan_vendor_eligible_list: { findFirst: async () => assigned, findMany: async () => [assigned] },
    dvi_itinerary_route_details: { findMany: async () => [{ location_name: 'Chennai', next_visiting_location: 'Chennai' }] },
    dvi_vendor_vehicle_types: present, dvi_vehicle: present, dvi_vendor_details: present, dvi_vendor_branches: present,
  }, { get: (tables, key) => Reflect.get(tables, key) ?? empty });
  const service = new VehicleUpgradePricingService(db as never);
  let recalculated = 9069.68;
  Object.assign(service, { quoteVehicle: async () => ({ price: recalculated }) });
  assert.equal((await service.preview(1, 23)).parityValidated, true);
  recalculated = 9069.69;
  assert.equal((await service.preview(1, 23)).parityValidated, false);
});

test('requires the same candidate to cover both outstation dates', async () => {
  const service = dropdown([candidate(52, 41), candidate(52, 42), candidate(1, 12)], {
    41: { day_16: 4000, day_17: 0 },
    42: { day_16: 0, day_17: 4200 },
    12: { day_16: 3200, day_17: 3500 },
  });
  const result = await service.getEligibleVehicleTypes(request);
  assert.deepEqual(result.vehicleTypes.map(({ id }) => id), ['1']);
});

test('keeps a vehicle type when a different candidate covers the route', async () => {
  const service = dropdown([candidate(52, 41), candidate(52, 42)], {
    42: { day_16: 4200, day_17: 4600 },
  });
  assert.deepEqual((await service.getEligibleVehicleTypes(request)).vehicleTypes.map(({ id }) => id), ['52']);
});

test('uses local slabs for a same-city day at the garage', async () => {
  const service = dropdown([candidate(1, 12)], {}, {
    12: { day_16: 3100, day_17: 3200 },
  });
  const result = await service.getEligibleVehicleTypes({
    ...request,
    routes: [{ date: routes[0].date, source: 'Chennai', destination: 'Chennai' }],
  });
  assert.deepEqual(result.vehicleTypes.map(({ id }) => id), ['1']);
});

test('leaves an explicitly empty dated search empty', async () => {
  const service = dropdown([candidate(52, 41)], {});
  const result = await service.getEligibleVehicleTypes({ ...request, routes: [] });
  assert.deepEqual(result.vehicleTypes, []);
});
