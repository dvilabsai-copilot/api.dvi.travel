import assert from 'node:assert/strict';
import { test } from 'node:test';
import { priceSavedVehicleUpgrade } from '../src/modules/itinerary-dropdowns/vehicle-upgrade-margin';
import {
  DEFAULT_SERVICE_MARGIN_CONFIG,
  type ServiceMarginConfig,
} from '../src/modules/settings/global-settings/service-margin-config';

const rates = {
  vehicle_gst_type: 1,
  vehicle_gst_percentage: 5,
  vendor_margin_percentage: 10,
  vendor_margin_gst_type: 2,
  vendor_margin_gst_percentage: 5,
};
const route = (date: string) => ({ itinerary_route_date: new Date(date + 'T00:00:00Z') });
const day = (rental: number, toll = 0, parking = 0) => ({
  vehicle_cost_for_the_day: rental,
  VEHICLE_TOLL_CHARGE: toll,
  VEHICLE_PARKING_CHARGE: parking,
  TOTAL_DRIVER_CHARGES: 0,
  DRIVER_MORINING_CHARGES: 0,
  VENDOR_VEHICLE_MORNING_CHARGES: 0,
  DRIVER_EVEINING_CHARGES: 0,
  VENDOR_VEHICLE_EVENING_CHARGES: 0,
  travel_type: 2,
  TOTAL_LOCAL_EXTRA_KM_CHARGES: 0,
  TOTAL_PICKUP_KM: '0.00',
  TOTAL_RUNNING_KM: '0.00',
  SIGHT_SEEING_TRAVELLING_KM: '0.00',
  TOTAL_DROP_KM: '0.00',
});
const routes = ['2026-12-30', '2026-12-31', '2027-01-01'].map(route);
const days = [day(3750, 48, 240), day(3750), day(3750, 80)];
const empty = new Map<number, number>();

test('preserves the original per-vehicle total when the DVI margin is zero', () => {
  const result = priceSavedVehicleUpgrade(11618, rates, DEFAULT_SERVICE_MARGIN_CONFIG, routes, days, empty, 0, 250);
  assert.equal(result.vehicle_grand_total, 12837.89);
  assert.equal(result.dviMarginAmount, 0);
  assert.equal(Math.round(result.vehicle_grand_total * 3 * 100), 3851367);
});

test('applies the existing default and date-specific transport margins per service day before quantity multiplication', () => {
  const config: ServiceMarginConfig = {
    transportDefault: { percentage: 5, gstIncluded: true, gstPercentage: 0 },
    hotelRules: [],
    transportRules: [{ fromDate: '2027-01-01', toDate: '2027-01-01', percentage: 10, gstIncluded: false, gstPercentage: 5 }],
  };
  const result = priceSavedVehicleUpgrade(11618, rates, config, routes, days, empty, 0, 250);
  assert.deepEqual(result.dailyBreakdown.map(entry => entry.percentage), [5, 5, 10]);
  assert.equal(result.vehicle_grand_total, 13712.56);
  assert.equal(result.dviMarginGstAmount, 21.16);
  assert.equal(Math.round(result.vehicle_grand_total * 3 * 100), 4113768);
});

test('allocates permits on their actual route date and pooled extra kilometres to excess usage', () => {
  const config: ServiceMarginConfig = {
    ...DEFAULT_SERVICE_MARGIN_CONFIG,
    transportRules: [{ fromDate: '2026-12-31', toDate: '2026-12-31', percentage: 10, gstIncluded: true, gstPercentage: 0 }],
  };
  const twoDays = [{ ...day(1000), TOTAL_RUNNING_KM: '250' }, { ...day(1000), TOTAL_RUNNING_KM: '350' }];
  const noVendorMargin = { ...rates, vendor_margin_percentage: 0 };
  const result = priceSavedVehicleUpgrade(2500, noVendorMargin, config, routes.slice(0,2), twoDays, new Map([[1, 200]]), 300, 250);
  assert.deepEqual(result.dailyBreakdown.map(entry => entry.baseAmount), [1000, 1500]);
  assert.equal(result.vehicle_grand_total, 2650);
});

test('combines routes on the same service date and includes local extra kilometre charges', () => {
  const localDay = { ...day(1000), travel_type: 1, TOTAL_LOCAL_EXTRA_KM_CHARGES: 50 };
  const result = priceSavedVehicleUpgrade(2100, { ...rates, vendor_margin_percentage: 0 },
    DEFAULT_SERVICE_MARGIN_CONFIG, [routes[0], routes[0]], [localDay, localDay], empty, 0, 0);
  assert.equal(result.dailyBreakdown.length, 1);
  assert.equal(result.vehicle_grand_total, 2100);
});

test('rejects incomplete service-day data and unmatched totals instead of inventing a margin', () => {
  assert.throws(() => priceSavedVehicleUpgrade(11618, rates, DEFAULT_SERVICE_MARGIN_CONFIG, routes.slice(0,2), days, empty, 0, 250), /service dates/);
  assert.throws(() => priceSavedVehicleUpgrade(12000, rates, DEFAULT_SERVICE_MARGIN_CONFIG, routes, days, empty, 0, 250), /base total/);
});
