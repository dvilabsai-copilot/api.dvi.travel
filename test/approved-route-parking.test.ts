import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Prisma } from '@prisma/client';
import { restoreApprovedRouteParking, syncApprovedRouteParking, vehicleAmounts } from '../src/modules/itineraries/engines/helpers/approved-route-parking';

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
