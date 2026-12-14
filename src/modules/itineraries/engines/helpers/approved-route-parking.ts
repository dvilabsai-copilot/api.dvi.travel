import type { Prisma } from '@prisma/client';

type VehicleRates = {
  vehicle_gst_type: number | null; vehicle_gst_percentage: number | null;
  vendor_margin_percentage: number | null; vendor_margin_gst_type: number | null; vendor_margin_gst_percentage: number | null;
};
const money = (amount: number) => Number(amount.toFixed(2));

/** Apply the vehicle engine's existing GST and vendor margin rules to one unit. */
export function vehicleAmounts(base: number, rates: VehicleRates) {
  const gst = (rates.vehicle_gst_type ?? 2) === 2 ? money(base * (rates.vehicle_gst_percentage ?? 5) / 100) : 0;
  const margin = money((base + gst) * (rates.vendor_margin_percentage ?? 10) / 100);
  const marginGst = (rates.vendor_margin_gst_type ?? 2) === 2 ? money(margin * (rates.vendor_margin_gst_percentage ?? 5) / 100) : 0;
  return { vehicle_total_amount: base, vehicle_gst_amount: gst, vendor_margin_amount: margin,
    vendor_margin_gst_amount: marginGst, vehicle_grand_total: money(base + gst + margin + marginGst) };
}

type VendorPrice = ReturnType<typeof vehicleAmounts> & { total_parking_charges: number };
type DayPrice = { total_vehicle_amount: number; vehicle_parking_charges: number };
export type ParkingPriceSnapshot = { days: { id: number; price: DayPrice }[]; vendors: { id: number; price: VendorPrice }[] };

export async function syncApprovedRouteParking(tx: Prisma.TransactionClient, planId: number, routeIds: number[]): Promise<ParkingPriceSnapshot> {
  const before: ParkingPriceSnapshot = { days: [], vendors: [] };
  const active = { status: 1, deleted: 0 };
  const charges = await tx.dvi_itinerary_route_hotspot_parking_charge.findMany({ where: { ...active,
    itinerary_plan_ID: planId, itinerary_route_ID: { in: routeIds } },
    select: { itinerary_route_ID: true, vehicle_type: true, vehicle_qty: true, parking_charges_amt: true } });
  const unitByRouteType = new Map<string, number>();
  for (const charge of charges) {
    const key = charge.itinerary_route_ID + ':' + charge.vehicle_type;
    const perVehicle = charge.parking_charges_amt / Math.max(1, charge.vehicle_qty);
    unitByRouteType.set(key, (unitByRouteType.get(key) ?? 0) + perVehicle);
  }
  const vendors = await tx.dvi_itinerary_plan_vendor_eligible_list.findMany({ where: { ...active, itinerary_plan_id: planId } });
  const details = await tx.dvi_itinerary_plan_vendor_vehicle_details.findMany({ where: { ...active, itinerary_plan_id: planId },
    orderBy: { itinerary_plan_vendor_vehicle_details_ID: 'asc' }, select: { itinerary_plan_vendor_vehicle_details_ID: true,
      itinerary_plan_vendor_eligible_ID: true, itinerary_route_id: true, vehicle_type_id: true, total_vehicle_amount: true, vehicle_parking_charges: true } });
  for (const vendor of vendors) {
    const vendorId = vendor.itinerary_plan_vendor_eligible_ID;
    const days = details.filter(day => day.itinerary_plan_vendor_eligible_ID === vendorId);
    if (!days.some(day => routeIds.includes(day.itinerary_route_id))) continue;
    let totalParking = 0;
    const priced = new Set<string>();
    for (const day of days) {
      const key = day.itinerary_route_id + ':' + day.vehicle_type_id;
      let parking = day.vehicle_parking_charges;
      if (routeIds.includes(day.itinerary_route_id)) {
        // Multiple tariff rows for one vehicle option still describe a single visit to each lot.
        parking = priced.has(key) ? 0 : money(unitByRouteType.get(key) ?? 0);
        priced.add(key);
      }
      totalParking += parking;
      const delta = money(parking - day.vehicle_parking_charges);
      if (!delta) continue;
      const id = day.itinerary_plan_vendor_vehicle_details_ID;
      before.days.push({ id, price: { vehicle_parking_charges: day.vehicle_parking_charges, total_vehicle_amount: day.total_vehicle_amount } });
      await tx.dvi_itinerary_plan_vendor_vehicle_details.update({ where: { itinerary_plan_vendor_vehicle_details_ID: id },
        data: { vehicle_parking_charges: parking, total_vehicle_amount: money(day.total_vehicle_amount + delta) } });
    }
    totalParking = money(totalParking);
    const delta = money(totalParking - vendor.total_parking_charges);
    if (!delta) continue;
    const { total_parking_charges, vehicle_total_amount, vehicle_gst_amount, vendor_margin_amount, vendor_margin_gst_amount, vehicle_grand_total } = vendor;
    before.vendors.push({ id: vendorId, price: { total_parking_charges, vehicle_total_amount, vehicle_gst_amount,
      vendor_margin_amount, vendor_margin_gst_amount, vehicle_grand_total } });
    await tx.dvi_itinerary_plan_vendor_eligible_list.update({ where: { itinerary_plan_vendor_eligible_ID: vendorId },
      data: { total_parking_charges: totalParking, ...vehicleAmounts(money(vehicle_total_amount + delta), vendor) } });
  }
  return before;
}

export async function restoreApprovedRouteParking(tx: Prisma.TransactionClient, before: ParkingPriceSnapshot) {
  for (const { id, price } of before.days) await tx.dvi_itinerary_plan_vendor_vehicle_details.update({
    where: { itinerary_plan_vendor_vehicle_details_ID: id }, data: price });
  for (const { id, price } of before.vendors) await tx.dvi_itinerary_plan_vendor_eligible_list.update({
    where: { itinerary_plan_vendor_eligible_ID: id }, data: price });
}
