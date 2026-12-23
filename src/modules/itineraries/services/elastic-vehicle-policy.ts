import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import {
  allocateTransportServiceDays, vehicleAmountsWithDviMargin,
} from '../engines/helpers/approved-route-parking';
import type { PlannedRebuild } from '../engines/helpers/approved-hotspot-rebuild';
import { TimeConverter } from '../engines/helpers/time-converter';
import { getEffectiveTimeLimitKm, priceRouteVehicleUsage, type VehicleTariffContext } from '../engines/vehicle-calculation.helpers';
import { readTransportTripType } from '../transport-trip-type';
import { DEFAULT_SERVICE_MARGIN_CONFIG, validateServiceMarginConfig } from '../../settings/global-settings/service-margin-config';
import type { ElasticPart } from './elastic-policy';
import type { protectedItineraryState } from './itinerary-approval-state';

type State = Awaited<ReturnType<typeof protectedItineraryState>>;
type Vendor = State['fleet']['vendors'][number];
type Day = State['fleet']['vehicleDays'][number];
const active = (row: { status: number; deleted: number }) => row.status === 1 && row.deleted === 0;
const round = (n: number) => Number(n.toFixed(2));
const invalid = () => new ConflictException('A saved vehicle tariff or mileage record is incomplete. Refresh vehicle pricing before reviewing.');
const number = (value: string | number | null) => {
  const result = Number(value ?? 0);
  if (!Number.isFinite(result)) throw invalid();
  return result;
};
const seconds = (value: Date | string | null) => {
  if (value instanceof Date) return value.getUTCHours() * 3600 + value.getUTCMinutes() * 60 + value.getUTCSeconds();
  if (value?.includes(':')) {
    const [h, m, s] = value.split(':').map(Number);
    const amount = h * 3600 + (m ?? 0) * 60 + (s ?? 0);
    if (!Number.isFinite(amount) || amount < 0) throw invalid();
    return amount;
  }
  return number(value) * 3600;
};
const hms = (value: number) => {
  const total = Math.round(value);
  return [Math.floor(total / 3600), Math.floor(total / 60) % 60, total % 60]
    .map(part => String(part).padStart(2, '0')).join(':');
};
const dateKey = (value: Date | null) => {
  if (!value) throw invalid();
  return value.toISOString().slice(0, 10);
};
const km = (day: Day) => number(day.total_running_km) + number(day.total_siteseeing_km) +
  number(day.total_pickup_km) + number(day.total_drop_km);

function beforeValues<Row, Update extends Partial<Row>>(row: Row, update: Update): Update {
  return Object.fromEntries(Object.keys(update).map(key => [key, row[key as keyof Row]])) as Update;
}

type DayPrice = Partial<Omit<Day, 'itinerary_plan_vendor_vehicle_details_ID'>>;
type VendorPrice = Partial<Omit<Vendor, 'itinerary_plan_vendor_eligible_ID'>>;
type PriceChange<T> = { id: number; before: T; after: T };
export type ElasticVehiclePrices = {
  days: PriceChange<DayPrice>[];
  vendors: PriceChange<VendorPrice>[];
  selectedBefore: number;
  selectedAfter: number;
};

function selectedVehicleOffers(fleet: State['fleet']) {
  return [...new Set(fleet.vehicles.filter(active).map(vehicle => vehicle.vehicle_type_id))].flatMap(vehicleType => {
    const offers = fleet.vendors.filter(row => active(row) && row.vehicle_type_id === vehicleType && row.vehicle_grand_total > 0);
    const assigned = offers.filter(row => row.itineary_plan_assigned_status === 1);
    const cheapest = offers.sort((a,b) => a.vehicle_grand_total - b.vehicle_grand_total ||
      a.itinerary_plan_vendor_eligible_ID - b.itinerary_plan_vendor_eligible_ID)[0];
    const selected = assigned.length ? assigned : cheapest ? [cheapest] : [];
    const required = fleet.vehicles.filter(row => active(row) && row.vehicle_type_id === vehicleType)
      .reduce((sum, row) => sum + row.vehicle_count, 0);
    return selected.map(offer => ({ offer, quantity: selected.length === 1 ? required : offer.total_vehicle_qty || offer.vehicle_count }));
  });
}

function vehicleDayPrice(rate: number, price: Awaited<ReturnType<typeof priceRouteVehicleUsage>>): DayPrice {
  return {
    time_limit_id: price.time_limit_id,
    kms_limit_id: price.kms_limit_id,
    total_running_km: price.TOTAL_RUNNING_KM,
    total_running_time: TimeConverter.secondsToDate(Math.max(0,
      seconds(price.TOTAL_TRAVELLING_TIME) - seconds(price.SIGHT_SEEING_TRAVELLING_TIME))),
    total_siteseeing_km: price.SIGHT_SEEING_TRAVELLING_KM,
    total_siteseeing_time: TimeConverter.secondsToDate(seconds(price.SIGHT_SEEING_TRAVELLING_TIME)),
    total_travelled_km: price.TOTAL_KM,
    total_travelled_time: price.TOTAL_TIME,
    total_extra_km: price.TOTAL_LOCAL_EXTRA_KM.toFixed(2),
    total_extra_km_charges: round(price.TOTAL_LOCAL_EXTRA_KM_CHARGES),
    vehicle_rental_charges: round(price.vehicle_cost_for_the_day),
    vehicle_parking_charges: round(price.VEHICLE_PARKING_CHARGE),
    vehicle_driver_charges: round(price.TOTAL_DRIVER_CHARGES),
    before_6_am_extra_time: String(price.morning_extra_time),
    after_8_pm_extra_time: String(price.evening_extra_time),
    before_6_am_charges_for_driver: round(price.DRIVER_MORINING_CHARGES),
    before_6_am_charges_for_vehicle: round(price.VENDOR_VEHICLE_MORNING_CHARGES),
    after_8_pm_charges_for_driver: round(price.DRIVER_EVEINING_CHARGES),
    after_8_pm_charges_for_vehicle: round(price.VENDOR_VEHICLE_EVENING_CHARGES),
    total_vehicle_amount: round(price.TOTAL_VEHICLE_AMOUNT),
    extra_km_rate: rate,
  };
}

async function vendorTotals(tx: Prisma.TransactionClient, vendor: Vendor, days: Day[], explicitLocal: boolean, extraKmRate: number,
  config: ReturnType<typeof validateServiceMarginConfig>): Promise<VendorPrice> {
  const outstation = days.filter(day => day.travel_type === 2);
  const local = days.filter(day => day.travel_type === 1);
  const allowanceId = outstation.find(day => day.kms_limit_id > 0)?.kms_limit_id;
  const allowanceRow = allowanceId ? await tx.dvi_kms_limit.findUnique({ where: { kms_limit_id: allowanceId } }) : null;
  const allowedPerDay = Number(allowanceRow?.kms_limit) || number(vendor.outstation_allowed_km_per_day) || (allowanceId ? 250 : 0);
  const allowedKm = round(allowedPerDay * outstation.length);
  const outstationKm = round(outstation.reduce((sum, day) => sum + km(day), 0));
  const extraKm = allowedKm > 0 ? Math.max(0, Math.ceil(outstationKm - allowedKm)) : 0;
  const extraCharge = round(extraKm * extraKmRate);
  const slabs = await tx.dvi_time_limit.findMany({ where: { time_limit_id: { in: local.map(day => day.time_limit_id) } } });
  const localSeen = new Set<string>();
  const allowedLocal = local.reduce((sum, day) => {
    const date = dateKey(day.itinerary_route_date);
    if (explicitLocal && localSeen.has(date)) return sum;
    localSeen.add(date);
    return sum + getEffectiveTimeLimitKm(slabs.find(slab => slab.time_limit_id === day.time_limit_id));
  }, 0);
  const sum = (key: keyof Day) => round(days.reduce((total, day) => total + number(day[key] as number | string | null), 0));
  const base = round(sum('vehicle_rental_charges') + sum('vehicle_toll_charges') + sum('vehicle_parking_charges') +
    sum('vehicle_driver_charges') + sum('vehicle_permit_charges') + sum('total_extra_km_charges') + extraCharge +
    sum('before_6_am_charges_for_driver') + sum('before_6_am_charges_for_vehicle') +
    sum('after_8_pm_charges_for_driver') + sum('after_8_pm_charges_for_vehicle'));
  const { dviMarginAmount, dviMarginGstAmount, dailyBreakdown, ...amounts } = vehicleAmountsWithDviMargin(
    base, vendor, config, allocateTransportServiceDays(base, vendor, days, extraCharge, allowedPerDay),
  );
  return {
    ...amounts,
    total_kms: String(round(days.reduce((total, day) => total + km(day), 0))),
    total_outstation_km: String(outstationKm),
    total_time: String(days.reduce((total, day) => total + seconds(day.total_travelled_time), 0) / 3600),
    outstation_allowed_km_per_day: String(allowedPerDay),
    total_allowed_kms: String(allowedKm),
    total_extra_kms: String(extraKm),
    total_extra_kms_charge: extraCharge,
    extra_km_rate: String(extraKmRate),
    total_allowed_local_kms: String(allowedLocal),
    total_extra_local_kms: String(sum('total_extra_km')),
    total_extra_local_kms_charge: sum('total_extra_km_charges'),
    total_rental_charges: sum('vehicle_rental_charges'),
    total_toll_charges: sum('vehicle_toll_charges'),
    total_parking_charges: sum('vehicle_parking_charges'),
    total_driver_charges: sum('vehicle_driver_charges'),
    total_permit_charges: sum('vehicle_permit_charges'),
    total_before_6_am_extra_time: String(sum('before_6_am_extra_time')),
    total_after_8_pm_extra_time: String(sum('after_8_pm_extra_time')),
    total_before_6_am_charges_for_driver: sum('before_6_am_charges_for_driver'),
    total_before_6_am_charges_for_vehicle: sum('before_6_am_charges_for_vehicle'),
    total_after_8_pm_charges_for_driver: sum('after_8_pm_charges_for_driver'),
    total_after_8_pm_charges_for_vehicle: sum('after_8_pm_charges_for_vehicle'),
  };
}

/** Reprice existing offers in place using approved passenger legs and the saved garage movements. */
export async function planElasticVehiclePrices(tx: Prisma.TransactionClient, state: State,
  parts: ElasticPart[], planned: PlannedRebuild): Promise<ElasticVehiclePrices> {
  const result: ElasticVehiclePrices = { days: [], vendors: [], selectedBefore: 0, selectedAfter: 0 };
  const plan = state.plan;
  if (!plan || state.confirmed) throw invalid();
  if (!parts.length) {
    const total = round(selectedVehicleOffers(state.fleet)
      .reduce((sum, { offer, quantity }) => sum + round(offer.vehicle_grand_total * quantity), 0));
    return { ...result, selectedBefore: total, selectedAfter: total };
  }
  const changed = new Map(parts.map(part => [part.context.day.routeId, part]));
  const affected = state.fleet.vehicleDays.filter(day => active(day) && changed.has(day.itinerary_route_id));
  if (!affected.length) return result;
  const selected = selectedVehicleOffers(state.fleet);
  const selectedIds = new Set(selected.map(({ offer }) => offer.itinerary_plan_vendor_eligible_ID));
  const tripType = readTransportTripType(plan.transport_trip_type);
  if (tripType === 'transfer') throw invalid();
  const settings = await tx.dvi_global_settings.findFirst({ where: { deleted: 0 }, orderBy: { global_settings_ID: 'asc' },
    select: { dvi_service_margin_config: true } });
  const config = settings?.dvi_service_margin_config == null ? DEFAULT_SERVICE_MARGIN_CONFIG :
    validateServiceMarginConfig(settings.dvi_service_margin_config);
  const routes = state.routes.filter(active).sort((a,b) =>
    dateKey(a.itinerary_route_date).localeCompare(dateKey(b.itinerary_route_date)) || a.itinerary_route_ID - b.itinerary_route_ID);
  const parking = new Map<string, number>();
  for (const row of planned.parking) if (row.status === 1 && row.deleted === 0) {
    const key = row.itinerary_route_ID + ':' + row.vehicle_type;
    parking.set(key, (parking.get(key) ?? 0) + number(row.parking_charges_amt ?? 0) / Math.max(1, row.vehicle_qty ?? 1));
  }
  repriceVendor: for (const vendorId of new Set(affected.map(day => day.itinerary_plan_vendor_eligible_ID))) {
    const vendor = state.fleet.vendors.find(item => active(item) && item.itinerary_plan_vendor_eligible_ID === vendorId);
    if (!vendor) throw invalid();
    const rows = state.fleet.vehicleDays.filter(day => active(day) && day.itinerary_plan_vendor_eligible_ID === vendorId);
    const [vehicle, type] = await Promise.all([
      tx.dvi_vehicle.findUnique({ where: { vehicle_id: vendor.vehicle_id } }),
      tx.dvi_vendor_vehicle_types.findUnique({ where: { vendor_vehicle_type_ID: vendor.vendor_vehicle_type_id } }),
    ]);
    if (!vehicle || !type || !active(vehicle) || !active(type) || type.vendor_id !== vendor.vendor_id) throw invalid();
    const ctx: VehicleTariffContext = {
      prisma: tx, itinerary_plan_ID: plan.itinerary_plan_ID, vehicle_type_id: vendor.vehicle_type_id,
      vendor_id: vendor.vendor_id, vendor_vehicle_type_ID: vendor.vendor_vehicle_type_id, vendor_branch_id: vendor.vendor_branch_id,
      get_kms_limit: number(vendor.outstation_allowed_km_per_day) || 250,
      extra_km_charge: number(vehicle.extra_km_charge), extra_hour_charge: number(vehicle.extra_hour_charge),
      transport_trip_type: tripType, transport_local_package_hours: plan.transport_local_package_hours,
      transport_local_package_km: plan.transport_local_package_km, explicitLocalDailyUsage: new Map(),
      driver_batta: type.driver_batta, food_cost: type.food_cost, accomodation_cost: type.accomodation_cost, extra_cost: type.extra_cost,
      driver_early_morning_charges: type.driver_early_morning_charges, driver_evening_charges: type.driver_evening_charges,
      early_morning_charges: number(vehicle.early_morning_charges), evening_charges: number(vehicle.evening_charges),
    };
    const dates = new Set(rows.filter(day => changed.has(day.itinerary_route_id)).map(day => dateKey(day.itinerary_route_date)));
    const pricedDays: Day[] = [];
    const dayChanges: ElasticVehiclePrices['days'] = [];
    const repricedRoutes = new Set<number>();
    for (const day of [...rows].sort((a,b) => routes.findIndex(r => r.itinerary_route_ID === a.itinerary_route_id) -
      routes.findIndex(r => r.itinerary_route_ID === b.itinerary_route_id))) {
      const part = changed.get(day.itinerary_route_id);
      if (!part && (tripType !== 'local' || !dates.has(dateKey(day.itinerary_route_date)))) {
        pricedDays.push(day);
        continue;
      }
      const index = routes.findIndex(route => route.itinerary_route_ID === day.itinerary_route_id);
      const route = routes[index];
      if (!route || repricedRoutes.has(day.itinerary_route_id) || ![1,2].includes(day.travel_type) ||
        day.vendor_vehicle_type_id !== vendor.vendor_vehicle_type_id || day.vehicle_id !== vendor.vehicle_id) throw invalid();
      repricedRoutes.add(day.itinerary_route_id);
      const proposal = part?.validation.proposed;
      const road = proposal?.road;
      const last = proposal?.stops.at(-1);
      if (part && (!road || !last || !Number.isFinite(road.km) || !Number.isFinite(road.minutes))) throw invalid();
      const keepRunning = day.travel_type === 2 || index === 0 || index === routes.length - 1;
      const runningKm = road ? (keepRunning ? last!.km : 0) : number(day.total_running_km);
      const runningSeconds = road ? (keepRunning ? last!.roadMinutes * 60 : 0) : seconds(day.total_running_time);
      const sightseeingKm = road ? round(road.km - runningKm) : number(day.total_siteseeing_km);
      const sightseeingSeconds = road ? road.minutes * 60 - runningSeconds : seconds(day.total_siteseeing_time);
      const movement = runningSeconds + sightseeingSeconds + seconds(day.total_pickup_duration) + seconds(day.total_drop_duration);
      const start = part ? part.context.day.start * 60 : seconds(route.route_start_time);
      const end = proposal ? proposal.arrival * 60 : seconds(route.route_end_time);
      const serviceSeconds = day.travel_type === 1 && tripType !== 'local' ? movement : Math.max(movement, end - start);
      const tariff = await priceRouteVehicleUsage({ ...ctx, selected_time_limit_id: day.time_limit_id || undefined },
        { itinerary_route_ID: route.itinerary_route_ID, itinerary_route_date: day.itinerary_route_date!,
          location_name: route.location_name ?? '', next_visiting_location: route.next_visiting_location ?? '',
          no_of_km: route.no_of_km, route_start_time: hms(start), route_end_time: hms(end) },
        index + 1, routes.length, {
          travel_type: day.travel_type, routeServiceHours: serviceSeconds / 3600,
          TOTAL_RUNNING_KM: runningKm.toFixed(2), TOTAL_TRAVELLING_TIME: hms(runningSeconds + sightseeingSeconds),
          SIGHT_SEEING_TRAVELLING_KM: sightseeingKm.toFixed(2), SIGHT_SEEING_TRAVELLING_TIME: hms(sightseeingSeconds),
          TOTAL_PICKUP_KM: day.total_pickup_km, TOTAL_PICKUP_DURATION: hms(seconds(day.total_pickup_duration)),
          TOTAL_DROP_KM: day.total_drop_km ?? '0', TOTAL_DROP_DURATION: hms(seconds(day.total_drop_duration)),
          TOTAL_KM: round(runningKm + sightseeingKm + number(day.total_pickup_km) + number(day.total_drop_km)).toFixed(2),
          TOTAL_TIME: hms(movement), VEHICLE_TOLL_CHARGE: day.vehicle_toll_charges,
          VEHICLE_PARKING_CHARGE: part ? round(parking.get(day.itinerary_route_id + ':' + day.vehicle_type_id) ?? 0) : day.vehicle_parking_charges,
          permit_charges: day.vehicle_permit_charges, tollBreakup: [],
        });
      if (!Number.isFinite(tariff.TOTAL_VEHICLE_AMOUNT)) throw invalid();
      if (tariff.vehicle_cost_for_the_day <= 0 && tripType !== 'local') {
        // An already unpriced alternative cannot contribute to the selected charge.
        // Leave its entire saved offer intact if any affected day still lacks a tariff.
        if (vendor.itineary_plan_assigned_status !== 1 && !selectedIds.has(vendorId) && day.vehicle_rental_charges === 0) {
          continue repriceVendor;
        }
        throw invalid();
      }
      const after = vehicleDayPrice(ctx.extra_km_charge, tariff);
      pricedDays.push({ ...day, ...after });
      dayChanges.push({ id: day.itinerary_plan_vendor_vehicle_details_ID, before: beforeValues(day, after), after });
    }
    const after = await vendorTotals(tx, vendor, pricedDays, tripType === 'local', ctx.extra_km_charge, config);
    result.days.push(...dayChanges);
    result.vendors.push({ id: vendorId, before: beforeValues(vendor, after), after });
  }
  // Use the same per-type choice as the existing vehicle summary. Alternatives
  // remain in the fingerprint, but should not be added to the customer's total.
  for (const { offer, quantity } of selected) {
    const update = result.vendors.find(vendor => vendor.id === offer.itinerary_plan_vendor_eligible_ID);
    result.selectedBefore += round(offer.vehicle_grand_total * quantity);
    result.selectedAfter += round((update?.after.vehicle_grand_total ?? offer.vehicle_grand_total) * quantity);
  }
  result.selectedBefore = round(result.selectedBefore);
  result.selectedAfter = round(result.selectedAfter);
  return result;
}
export async function writeElasticVehiclePrices(tx: Prisma.TransactionClient, prices: ElasticVehiclePrices, direction: 'before' | 'after') {
  for (const day of prices.days) await tx.dvi_itinerary_plan_vendor_vehicle_details.update({
    where: { itinerary_plan_vendor_vehicle_details_ID: day.id }, data: day[direction],
  });
  for (const vendor of prices.vendors) await tx.dvi_itinerary_plan_vendor_eligible_list.update({
    where: { itinerary_plan_vendor_eligible_ID: vendor.id }, data: vendor[direction],
  });
}
