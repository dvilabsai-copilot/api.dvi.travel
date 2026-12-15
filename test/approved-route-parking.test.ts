import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Prisma } from '@prisma/client';
import { restoreApprovedRouteParking, savedRouteParking, syncApprovedRouteParking, vehicleAmounts } from '../src/modules/itineraries/engines/helpers/approved-route-parking';

const active = { status: 1, deleted: 0, vehicle_type_id: 1 };
const vehicle = { ...active, vehicle_count: 1 };
const vendor = { ...active, itinerary_plan_vendor_eligible_ID: 1, itineary_plan_assigned_status: 1, vehicle_grand_total: 500 };
const day = { ...active, itinerary_route_id: 8, itinerary_plan_vendor_eligible_ID: 1, vehicle_parking_charges: 50 };

test('manual review shows saved parking before confirmation and never adds the itemized amount twice', () => {
  const fleet = { vehicles: [vehicle], vendors: [vendor], vehicleDays: [day] };
  assert.equal(savedRouteParking(8, fleet, []), 50);
  const charges = [50, 60].map(parking_charges_amt => ({ vehicle_type: 1, parking_charges_amt }));
  assert.equal(savedRouteParking(8, { ...fleet, vehicleDays: [{ ...day, vehicle_parking_charges: 110 }] }, charges), 110);
  assert.equal(savedRouteParking(8, { ...fleet, vehicleDays: [{ ...day, vehicle_parking_charges: 0 }] }, charges), 0);
  assert.equal(savedRouteParking(9, fleet, charges), 110);
  assert.equal(savedRouteParking(9, fleet, []), 0);
});

test('parking uses assigned offer, combines tariffs and quantities once, and keeps unpriced types itemized', () => {
  const alternative = { ...vendor, itinerary_plan_vendor_eligible_ID: 2, itineary_plan_assigned_status: 0, vehicle_grand_total: 400 };
  const fleet = { vehicles: [vehicle, vehicle, { ...vehicle, deleted: 1 }, { ...vehicle, vehicle_type_id: 2 }],
    vendors: [alternative, vendor], vehicleDays: [day, { ...day, vehicle_parking_charges: 10 }, { ...day, deleted: 1 },
      { ...day, status: 0 }, { ...day, itinerary_route_id: 9 }, { ...day, itinerary_plan_vendor_eligible_ID: 2, vehicle_parking_charges: 35 }] };
  const charges = [{ vehicle_type: 2, parking_charges_amt: 25 }];
  assert.equal(savedRouteParking(8, fleet, charges), 145);
  assert.equal(savedRouteParking(8, fleet, charges), 145);
  assert.equal(savedRouteParking(8, { ...fleet, vendors: [{ ...vendor, itineary_plan_assigned_status: 0 }, alternative] }, charges), 95);
  assert.equal(savedRouteParking(8, { ...fleet, vendors: [{ ...vendor, deleted: 1 }] }, charges), 25);
});

const rates = { vehicle_gst_type: 2, vehicle_gst_percentage: 5, vendor_margin_percentage: 10,
  vendor_margin_gst_type: 2, vendor_margin_gst_percentage: 5 };
test('includes a single unit parking charge, applies saved GST and margin, and preserves unrelated days', async () => {
  const vendors = [1, 2].map(id => ({ itinerary_plan_vendor_eligible_ID: id, total_parking_charges: 20,
    ...vehicleAmounts(71075, rates), ...rates }));
  const days = vendors.flatMap((v, i) => [0, 20].map((previousParking, d) => ({
    itinerary_plan_vendor_vehicle_details_ID: i * 2 + d + 1, itinerary_plan_vendor_eligible_ID: v.itinerary_plan_vendor_eligible_ID,
    itinerary_route_id: d + 8, vehicle_type_id: 51, total_vehicle_amount: 7200, vehicle_parking_charges: previousParking })));
  const snapshot = structuredClone({ vendors, days });
  const charges = [{ itinerary_route_ID: 8, vehicle_type: 51, vehicle_qty: 2, parking_charges_amt: 200 }];
  const tx = { dvi_itinerary_route_hotspot_parking_charge: { findMany: async () => charges },
    dvi_itinerary_plan_vendor_vehicle_details: { findMany: async () => days, update: ({ where, data }: any) =>
      Object.assign(days.find(row => row.itinerary_plan_vendor_vehicle_details_ID === where.itinerary_plan_vendor_vehicle_details_ID)!, data) },
    dvi_itinerary_plan_vendor_eligible_list: { findMany: async () => vendors, update: ({ where, data }: any) =>
      Object.assign(vendors.find(row => row.itinerary_plan_vendor_eligible_ID === where.itinerary_plan_vendor_eligible_ID)!, data) },
  } as unknown as Prisma.TransactionClient;
  const before = await syncApprovedRouteParking(tx, 3, [8]);
  assert.deepEqual(days.map(day => day.vehicle_parking_charges), [100, 20, 100, 20]);
  assert.deepEqual(days.map(day => day.total_vehicle_amount), [7300, 7200, 7300, 7200]);
  assert.ok(vendors.every(v => v.total_parking_charges === 120 && v.vehicle_grand_total === 82580.80));
  assert.deepEqual(await syncApprovedRouteParking(tx, 3, [8]), { vendors: [], days: [] });
  charges.length = 0;
  await syncApprovedRouteParking(tx, 3, [8]);
  assert.ok(vendors.every(v => v.total_parking_charges === 20));
  await restoreApprovedRouteParking(tx, before);
  assert.deepEqual({ vendors, days }, snapshot);
});
