import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Prisma } from '@prisma/client';
import { previewApprovedRouteParking, restoreApprovedRouteParking, savedRouteParking, syncApprovedRouteParking, vehicleAmounts } from '../src/modules/itineraries/engines/helpers/approved-route-parking';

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
  const tx = { dvi_confirmed_itinerary_plan_details: { findFirst: async () => null },
    dvi_global_settings: { findFirst: async () => null },
    dvi_itinerary_route_hotspot_parking_charge: { findMany: async () => charges },
    dvi_itinerary_plan_vendor_vehicle_details: { findMany: async () => days, update: ({ where, data }: any) =>
      Object.assign(days.find(row => row.itinerary_plan_vendor_vehicle_details_ID === where.itinerary_plan_vendor_vehicle_details_ID)!, data) },
    dvi_itinerary_plan_vendor_eligible_list: { findMany: async () => vendors, update: ({ where, data }: any) =>
      Object.assign(vendors.find(row => row.itinerary_plan_vendor_eligible_ID === where.itinerary_plan_vendor_eligible_ID)!, data) },
  } as unknown as Prisma.TransactionClient;
  const preview = await previewApprovedRouteParking(tx,3,[8],charges);
  assert.deepEqual({vendors,days},snapshot);
  assert.deepEqual(preview.map(v=>v.after),[82580.80,82580.80]);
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

test('parking recalculates dated margins from original charges and restores snapshots', async () => {
  const zero = { vehicle_gst_type: 2, vehicle_gst_percentage: 0, vendor_margin_percentage: 0, vendor_margin_gst_type: 2, vendor_margin_gst_percentage: 0 };
  const vendor = { itinerary_plan_vendor_eligible_ID: 1, total_parking_charges: 0, total_extra_kms_charge: 0, outstation_allowed_km_per_day: '0', ...zero, ...vehicleAmounts(2000, zero), vehicle_grand_total: 2300 };
  const days = [1,2].map(i => ({ itinerary_plan_vendor_vehicle_details_ID: i, itinerary_plan_vendor_eligible_ID: 1, itinerary_route_id: i, vehicle_type_id: 51, itinerary_route_date: new Date(`2027-01-0${i}T00:00:00Z`), vehicle_rental_charges: 1000, total_vehicle_amount: 1000, vehicle_parking_charges: 0, travel_type: 1 }));
  const original = structuredClone({ vendor, days });
  let confirmed = false;
  const config = { transportDefault: { percentage: 10, gstIncluded: false, gstPercentage: 0 }, hotelRules: [], transportRules: [{ fromDate: '2027-01-02', toDate: '2027-01-02', percentage: 20, gstIncluded: false, gstPercentage: 0 }] };
  const tx = { dvi_confirmed_itinerary_plan_details: { findFirst: async () => confirmed ? {} : null }, dvi_global_settings: { findFirst: async () => ({ dvi_service_margin_config: config }) }, dvi_itinerary_route_hotspot_parking_charge: { findMany: async () => [{ itinerary_route_ID: 2, vehicle_type: 51, vehicle_qty: 1, parking_charges_amt: 100 }] }, dvi_itinerary_plan_vendor_vehicle_details: { findMany: async () => days, update: ({where,data}: any) => Object.assign(days.find(d => d.itinerary_plan_vendor_vehicle_details_ID === where.itinerary_plan_vendor_vehicle_details_ID)!, data) }, dvi_itinerary_plan_vendor_eligible_list: { findMany: async () => [vendor], update: ({data}: any) => Object.assign(vendor,data) } } as unknown as Prisma.TransactionClient;
  const before = await syncApprovedRouteParking(tx, 1, [2]);
  assert.equal(vendor.vehicle_grand_total, 2420);
  assert.deepEqual(await syncApprovedRouteParking(tx, 1, [2]), { days: [], vendors: [] });
  await restoreApprovedRouteParking(tx, before);
  assert.deepEqual({ vendor, days }, original);
  confirmed = true;
  await assert.rejects(syncApprovedRouteParking(tx, 1, [2]), /Confirmed/);
  assert.deepEqual({ vendor, days }, original);
});
