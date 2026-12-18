import type { Prisma } from '@prisma/client';

import {
  calculateDateWiseServiceMargins,
  DEFAULT_SERVICE_MARGIN_CONFIG,
  validateServiceMarginConfig,
  type ServiceMarginConfig,
  type ServiceDayCost,
} from '../../../settings/global-settings/service-margin-config';

type VehicleRates = {
  vehicle_gst_type: number | null; vehicle_gst_percentage: number | null;
  vendor_margin_percentage: number | null; vendor_margin_gst_type: number | null; vendor_margin_gst_percentage: number | null;
};
const money = (amount: number) => Number(amount.toFixed(2));

type ActiveRow = { status: number; deleted: number };
type Fleet = {
  vehicles: (ActiveRow & { vehicle_type_id: number; vehicle_count: number })[];
  vendors: (ActiveRow & { vehicle_type_id: number; itinerary_plan_vendor_eligible_ID: number;
    itineary_plan_assigned_status: number; vehicle_grand_total: number })[];
  vehicleDays: (ActiveRow & { itinerary_route_id: number; vehicle_type_id: number;
    itinerary_plan_vendor_eligible_ID: number; vehicle_parking_charges: number })[];
};

/** Older quotes can include parking in the vehicle price without itemized hotspot rows. */
export function savedRouteParking(routeId: number, fleet: Fleet,
  charges: { vehicle_type?: number; parking_charges_amt?: number }[]) {
  const active = (row: ActiveRow) => row.status === 1 && row.deleted === 0;
  const totals = new Map<number, number>();
  for (const row of charges) {
    const type = row.vehicle_type ?? 0;
    totals.set(type, (totals.get(type) ?? 0) + (row.parking_charges_amt ?? 0));
  }
  const quantities = new Map<number, number>();
  for (const row of fleet.vehicles.filter(active)) {
    if (row.vehicle_count > 0) quantities.set(row.vehicle_type_id, (quantities.get(row.vehicle_type_id) ?? 0) + row.vehicle_count);
  }
  for (const [type, quantity] of quantities) {
    // Alternative offers are not additional vehicles. Each tariff row is priced per unit.
    const vendor = fleet.vendors.filter(row => active(row) && row.vehicle_type_id === type).sort((a, b) =>
      b.itineary_plan_assigned_status - a.itineary_plan_assigned_status ||
      a.vehicle_grand_total - b.vehicle_grand_total || a.itinerary_plan_vendor_eligible_ID - b.itinerary_plan_vendor_eligible_ID)[0];
    if (!vendor) continue;
    const days = fleet.vehicleDays.filter(row => active(row) && row.itinerary_route_id === routeId &&
      row.vehicle_type_id === type && row.itinerary_plan_vendor_eligible_ID === vendor.itinerary_plan_vendor_eligible_ID);
    if (days.length) totals.set(type, quantity * days.reduce((sum, row) => sum + row.vehicle_parking_charges, 0));
  }
  return money([...totals.values()].reduce((sum, amount) => sum + amount, 0));
}

/** Apply the vehicle engine's existing GST and vendor margin rules to one unit. */
export function vehicleAmounts(base: number, rates: VehicleRates) {
  const gst = (rates.vehicle_gst_type ?? 2) === 2 ? money(base * (rates.vehicle_gst_percentage ?? 5) / 100) : 0;
  const margin = money((base + gst) * (rates.vendor_margin_percentage ?? 10) / 100);
  const marginGst = (rates.vendor_margin_gst_type ?? 2) === 2 ? money(margin * (rates.vendor_margin_gst_percentage ?? 5) / 100) : 0;

  return {
    vehicle_total_amount: base,
    vehicle_gst_amount: gst,
    vendor_margin_amount: margin,
    vendor_margin_gst_amount: marginGst,
    vehicle_grand_total: money(
      base + gst + margin + marginGst
    ),
  };
}

/**
 * Apply date-wise DVI transport margins after the
 * existing vehicle GST and vendor margin calculation.
 */
export function vehicleAmountsWithDviMargin(
  base: number,
  rates: VehicleRates,
  config: ServiceMarginConfig,
  serviceDays: ReadonlyArray<ServiceDayCost>,
) {
  // Preserve the existing vendor pricing calculation.
  const existing = vehicleAmounts(base, rates);

  // Verify that daily costs match the original total.
  const expectedCents = Math.round(
    existing.vehicle_grand_total * 100,
  );

  const actualCents = serviceDays.reduce(
    (sum, day) =>
      sum + Math.round(day.baseAmount * 100),
    0,
  );

  if (expectedCents !== actualCents) {
    throw new Error(
      'Daily transport costs do not match the vehicle grand total.',
    );
  }

  // Apply the Global Settings margin by service date.
  const dvi = calculateDateWiseServiceMargins(
    config,
    'transport',
    serviceDays,
  );

  return {
    ...existing,
    vehicle_grand_total: dvi.sellingPrice,
    dviMarginAmount: dvi.marginAmount,
    dviMarginGstAmount: dvi.marginGstAmount,
    dailyBreakdown: dvi.dailyBreakdown,
  };
}

type TransportDayRow = { itinerary_route_date: Date | string | null;
  vehicle_rental_charges: number | string | null;
  vehicle_toll_charges: number | string | null;
  vehicle_parking_charges: number | string | null;
  vehicle_driver_charges: number | string | null;
  vehicle_permit_charges: number | string | null;
  before_6_am_charges_for_driver: number | string | null;
  before_6_am_charges_for_vehicle: number | string | null;
  after_8_pm_charges_for_driver: number | string | null;
  after_8_pm_charges_for_vehicle: number | string | null;
  travel_type: number | string | null;
  total_extra_km_charges: number | string | null;
  total_pickup_km: number | string | null;
  total_running_km: number | string | null;
  total_siteseeing_km: number | string | null;
  total_drop_km: number | string | null;
};

/** Allocate the existing tariff and vendor total across actual service dates. */
export function allocateTransportServiceDays(
  vehicleBaseTotal: number, rates: VehicleRates,
  vehicleDetailsRecords: ReadonlyArray<TransportDayRow>,
  totalExtraOutstationKmsCharge: number, allowedKmPerDay: number,
): ServiceDayCost[] {
const originalVehicleAmounts = vehicleAmounts(
  vehicleBaseTotal,
  rates,
);

// Collect actual transport costs by service date.
const dailyCosts = new Map<string, number>();
const dailyExcessWeights = new Map<string, number>();

for (const record of vehicleDetailsRecords) {
  const rawDate = record.itinerary_route_date;

  if (!rawDate) {
    throw new Error('Missing transport service date.');
  }

  const date = new Date(rawDate)
    .toISOString()
    .slice(0, 10);

  const dailyBase =
    Number(record.vehicle_rental_charges || 0) +
    Number(record.vehicle_toll_charges || 0) +
    Number(record.vehicle_parking_charges || 0) +
    Number(record.vehicle_driver_charges || 0) +
    Number(record.vehicle_permit_charges || 0) +
    Number(record.before_6_am_charges_for_driver || 0) +
    Number(record.before_6_am_charges_for_vehicle || 0) +
    Number(record.after_8_pm_charges_for_driver || 0) +
    Number(record.after_8_pm_charges_for_vehicle || 0) +
    (
      Number(record.travel_type || 0) === 1
        ? Number(record.total_extra_km_charges || 0)
        : 0
    );

  dailyCosts.set(
    date,
    (dailyCosts.get(date) ?? 0) + dailyBase,
  );

  if (Number(record.travel_type || 0) === 2) {
    const excessKm = Math.max(
      0,
      (Number(record.total_pickup_km || 0) + Number(record.total_running_km || 0) + Number(record.total_siteseeing_km || 0) + Number(record.total_drop_km || 0)) - allowedKmPerDay,
    );

    dailyExcessWeights.set(
      date,
      (dailyExcessWeights.get(date) ?? 0) + excessKm,
    );
  }
}

// Allocate the existing pooled outstation extra charge.
// Do not recalculate or increase the original charge.
const totalExcessWeight = Array.from(
  dailyExcessWeights.values(),
).reduce((sum, value) => sum + value, 0);

if (totalExtraOutstationKmsCharge > 0) {
  if (totalExcessWeight <= 0) {
    throw new Error(
      'Unable to allocate outstation extra kilometre charges.',
    );
  }

  for (const [date, weight] of dailyExcessWeights) {
    const allocatedCharge =
      totalExtraOutstationKmsCharge *
      weight /
      totalExcessWeight;

    dailyCosts.set(
      date,
      (dailyCosts.get(date) ?? 0) + allocatedCharge,
    );
  }
}

const orderedDays = Array.from(
  dailyCosts.entries(),
).sort(([a], [b]) => a.localeCompare(b));

const dailyBaseTotal = orderedDays.reduce(
  (sum, [, amount]) => sum + amount,
  0,
);

if (
  Math.abs(dailyBaseTotal - vehicleBaseTotal) > 0.01
) {
  throw new Error(
    'Daily transport costs do not match the original base total.',
  );
}

// Allocate existing GST and vendor margins proportionally.
// Preserve the original total exactly, including rounding.
const originalTotalCents = Math.round(
  originalVehicleAmounts.vehicle_grand_total * 100,
);

let allocatedCents = 0;
let cumulativeBase = 0;

const serviceDays = orderedDays.map(
  ([date, amount], index) => {
    cumulativeBase += amount;

    const cumulativeCents =
      index === orderedDays.length - 1
        ? originalTotalCents
        : dailyBaseTotal > 0
          ? Math.round(
              originalTotalCents *
              cumulativeBase /
              dailyBaseTotal,
            )
          : 0;

    const dayCents =
      cumulativeCents - allocatedCents;

    allocatedCents = cumulativeCents;

    return {
      date,
      baseAmount: dayCents / 100,
    };
  },
);

return serviceDays;
}

type VendorPrice = ReturnType<typeof vehicleAmounts> & {
  total_parking_charges: number;
};

type DayPrice = { total_vehicle_amount: number; vehicle_parking_charges: number };
export type ParkingPriceSnapshot = { days: { id: number; price: DayPrice }[]; vendors: { id: number; price: VendorPrice }[] };

type ParkingPreview = {
  charges: { itinerary_route_ID?:number; vehicle_type?:number; vehicle_qty?:number; parking_charges_amt?:number }[];
  costs: {before:number;after:number}[];
};

export async function previewApprovedRouteParking(tx:Prisma.TransactionClient, planId:number, routeIds:number[],
  charges:ParkingPreview['charges']) {
  const preview: ParkingPreview = {charges,costs:[]};
  await calculateApprovedParking(tx,planId,routeIds,preview);
  return preview.costs;
}

export async function syncApprovedRouteParking(tx: Prisma.TransactionClient, planId:number, routeIds:number[]) {
  return calculateApprovedParking(tx,planId,routeIds);
}

async function calculateApprovedParking(tx: Prisma.TransactionClient, planId: number, routeIds: number[], preview?:ParkingPreview): Promise<ParkingPriceSnapshot> {
const before: ParkingPriceSnapshot = {
  days: [],
  vendors: [],
};

const confirmedPlan =
  await tx.dvi_confirmed_itinerary_plan_details.findFirst({
    where: {
      itinerary_plan_ID: planId,
      deleted: 0,
      status: 1,
    },
    select: {
      itinerary_plan_ID: true,
    },
  });

if (confirmedPlan) {
  throw new Error(
    'Confirmed itinerary pricing cannot be recalculated.',
  );
}

const settings = await tx.dvi_global_settings.findFirst({
  where: { deleted: 0 }, orderBy: { global_settings_ID: 'asc' },
  select: { dvi_service_margin_config: true },
});
const config = settings?.dvi_service_margin_config == null
  ? DEFAULT_SERVICE_MARGIN_CONFIG
  : validateServiceMarginConfig(settings.dvi_service_margin_config);
const active = { status: 1, deleted: 0 };
  const charges = preview ? preview.charges : await tx.dvi_itinerary_route_hotspot_parking_charge.findMany({ where: { ...active,
    itinerary_plan_ID: planId, itinerary_route_ID: { in: routeIds } },
    select: { itinerary_route_ID: true, vehicle_type: true, vehicle_qty: true, parking_charges_amt: true } });
  const unitByRouteType = new Map<string, number>();
  for (const charge of charges) {
    const key = charge.itinerary_route_ID + ':' + charge.vehicle_type;
    const perVehicle = charge.parking_charges_amt / Math.max(1, charge.vehicle_qty);
    unitByRouteType.set(key, (unitByRouteType.get(key) ?? 0) + perVehicle);
  }
  const vendors = await tx.dvi_itinerary_plan_vendor_eligible_list.findMany({ where: { ...active, itinerary_plan_id: planId }, orderBy:{itinerary_plan_vendor_eligible_ID:"asc"} });
  const details = await tx.dvi_itinerary_plan_vendor_vehicle_details.findMany({ where: { ...active, itinerary_plan_id: planId },
    orderBy: { itinerary_plan_vendor_vehicle_details_ID: 'asc' } });
  for (const vendor of vendors) {
    const vendorId = vendor.itinerary_plan_vendor_eligible_ID;
    const days = details.filter(day => day.itinerary_plan_vendor_eligible_ID === vendorId);
    if (!days.some(day => routeIds.includes(day.itinerary_route_id))) continue;
    let totalParking = 0;
    const priced = new Set<string>();
    const repricedDays: TransportDayRow[] = [];
    for (const day of days) {
      const key = day.itinerary_route_id + ':' + day.vehicle_type_id;
      let parking = day.vehicle_parking_charges;
      if (routeIds.includes(day.itinerary_route_id)) {
        // Multiple tariff rows for one vehicle option still describe a single visit to each lot.
        parking = priced.has(key) ? 0 : money(unitByRouteType.get(key) ?? 0);
        priced.add(key);
      }
      totalParking += parking;
      repricedDays.push({ ...day, vehicle_parking_charges: parking });
      const delta = money(parking - day.vehicle_parking_charges);
      if (!delta) continue;
      const id = day.itinerary_plan_vendor_vehicle_details_ID;
      before.days.push({ id, price: { vehicle_parking_charges: day.vehicle_parking_charges, total_vehicle_amount: day.total_vehicle_amount } });
      if (!preview) await tx.dvi_itinerary_plan_vendor_vehicle_details.update({ where: { itinerary_plan_vendor_vehicle_details_ID: id },
        data: { vehicle_parking_charges: parking, total_vehicle_amount: money(day.total_vehicle_amount + delta) } });
    }
    totalParking = money(totalParking);
    const delta = money(totalParking - vendor.total_parking_charges);
    if (!delta) {
      preview?.costs.push({before:vendor.vehicle_grand_total,after:vendor.vehicle_grand_total});
      continue;
    }
    const { total_parking_charges, vehicle_total_amount, vehicle_gst_amount, vendor_margin_amount, vendor_margin_gst_amount, vehicle_grand_total } = vendor;
    before.vendors.push({ id: vendorId, price: { total_parking_charges, vehicle_total_amount, vehicle_gst_amount,
      vendor_margin_amount, vendor_margin_gst_amount, vehicle_grand_total } });
    const base = money(vehicle_total_amount + delta);
    const hasMargin = config.transportDefault.percentage !== 0 || config.transportRules.length > 0;
    const price = hasMargin
      ? vehicleAmountsWithDviMargin(base, vendor, config,
          allocateTransportServiceDays(base, vendor, repricedDays,
            vendor.total_extra_kms_charge, Number(vendor.outstation_allowed_km_per_day || 0)))
      : vehicleAmounts(base, vendor);
    if (preview) {
      preview.costs.push({before:vehicle_grand_total,after:price.vehicle_grand_total});
      continue;
    }
    // Persist only existing database columns, not the transient DVI breakdown.
    await tx.dvi_itinerary_plan_vendor_eligible_list.update({
      where: { itinerary_plan_vendor_eligible_ID: vendorId },
      data: {
        total_parking_charges: totalParking,
        vehicle_total_amount: price.vehicle_total_amount,
        vehicle_gst_amount: price.vehicle_gst_amount,
        vendor_margin_amount: price.vendor_margin_amount,
        vendor_margin_gst_amount: price.vendor_margin_gst_amount,
        vehicle_grand_total: price.vehicle_grand_total,
      },
    });
  }
  return before;
}

export async function restoreApprovedRouteParking(tx: Prisma.TransactionClient, before: ParkingPriceSnapshot) {
  for (const { id, price } of before.days) await tx.dvi_itinerary_plan_vendor_vehicle_details.update({
    where: { itinerary_plan_vendor_vehicle_details_ID: id }, data: price });
  for (const { id, price } of before.vendors) await tx.dvi_itinerary_plan_vendor_eligible_list.update({
    where: { itinerary_plan_vendor_eligible_ID: id }, data: price });
}
