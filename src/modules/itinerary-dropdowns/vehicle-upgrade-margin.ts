import {
  allocateTransportServiceDays,
  vehicleAmountsWithDviMargin,
} from '../itineraries/engines/helpers/approved-route-parking';
import type { RouteCalculationResult } from '../itineraries/engines/vehicle-calculation.helpers';
import type { ServiceMarginConfig } from '../settings/global-settings/service-margin-config';

type VehicleRates = Parameters<typeof vehicleAmountsWithDviMargin>[1];
type Day = Pick<RouteCalculationResult,
  'vehicle_cost_for_the_day' | 'VEHICLE_TOLL_CHARGE' | 'VEHICLE_PARKING_CHARGE' |
  'TOTAL_DRIVER_CHARGES' | 'DRIVER_MORINING_CHARGES' | 'VENDOR_VEHICLE_MORNING_CHARGES' |
  'DRIVER_EVEINING_CHARGES' | 'VENDOR_VEHICLE_EVENING_CHARGES' |
  'travel_type' | 'TOTAL_LOCAL_EXTRA_KM_CHARGES' | 'TOTAL_PICKUP_KM' |
  'TOTAL_RUNNING_KM' | 'SIGHT_SEEING_TRAVELLING_KM' | 'TOTAL_DROP_KM'>;

/** Adapt read-only preview route results to the saved vehicle engine's daily margin allocator. */
export function priceSavedVehicleUpgrade(
  base: number,
  rates: VehicleRates,
  config: ServiceMarginConfig,
  routes: ReadonlyArray<{ itinerary_route_date: Date | null }>,
  days: readonly Day[],
  permitByRoute: ReadonlyMap<number, number>,
  outstationExtraCharge: number,
  allowedKmPerDay: number,
) {
  if (!days.length || routes.length !== days.length) {
    throw new Error('Vehicle upgrade service dates do not match priced routes.');
  }
  const serviceRows = days.map((day, index) => ({
    itinerary_route_date: routes[index].itinerary_route_date,
    vehicle_rental_charges: day.vehicle_cost_for_the_day,
    vehicle_toll_charges: day.VEHICLE_TOLL_CHARGE,
    vehicle_parking_charges: day.VEHICLE_PARKING_CHARGE,
    vehicle_driver_charges: day.TOTAL_DRIVER_CHARGES,
    vehicle_permit_charges: permitByRoute.get(index) ?? 0,
    before_6_am_charges_for_driver: day.DRIVER_MORINING_CHARGES,
    before_6_am_charges_for_vehicle: day.VENDOR_VEHICLE_MORNING_CHARGES,
    after_8_pm_charges_for_driver: day.DRIVER_EVEINING_CHARGES,
    after_8_pm_charges_for_vehicle: day.VENDOR_VEHICLE_EVENING_CHARGES,
    travel_type: day.travel_type,
    total_extra_km_charges: day.TOTAL_LOCAL_EXTRA_KM_CHARGES,
    total_pickup_km: day.TOTAL_PICKUP_KM,
    total_running_km: day.TOTAL_RUNNING_KM,
    total_siteseeing_km: day.SIGHT_SEEING_TRAVELLING_KM,
    total_drop_km: day.TOTAL_DROP_KM,
  }));
  return vehicleAmountsWithDviMargin(
    base, rates, config,
    allocateTransportServiceDays(base, rates, serviceRows, outstationExtraCharge, allowedKmPerDay),
  );
}
