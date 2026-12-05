import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { DailyVehicleUsage, getDailyVehicleUsageBookingError } from '../src/modules/itineraries/utils/daily-vehicle-usage.util';

test('legacy routes remain active by default', () => {
  assert.equal(getDailyVehicleUsageBookingError([{}, {}, {}]), undefined);
});
test('explicit active rows and false confirmation are accepted', () => {
  assert.equal(getDailyVehicleUsageBookingError([{ vehicle_usage: DailyVehicleUsage.ACTIVE, own_transport_confirmed: false }]), undefined);
});
test('standby cannot be booked even with own transport confirmation', () => {
  for (const own_transport_confirmed of [undefined, false, true]) {
    assert.match(getDailyVehicleUsageBookingError([{}, { vehicle_usage: DailyVehicleUsage.STANDBY, own_transport_confirmed }]) ?? '', /^Day 2: No Vehicle booking/);
  }
});
test('invalid usage values are rejected rather than defaulting to active', () => {
  for (const vehicle_usage of [null, '', 'NO_VEHICLE', 'standby', 0, true, {}]) {
    assert.match(getDailyVehicleUsageBookingError([{ vehicle_usage }]) ?? '', /Invalid vehicle usage/);
  }
});
test('invalid own transport confirmation is rejected', () => {
  for (const own_transport_confirmed of [null, 0, 'false', 'true', {}]) {
    assert.match(getDailyVehicleUsageBookingError([{ own_transport_confirmed }]) ?? '', /Invalid own transport confirmation/);
  }
});
test('active day cannot claim own transport confirmation', () => {
  assert.match(getDailyVehicleUsageBookingError([{ vehicle_usage: DailyVehicleUsage.ACTIVE, own_transport_confirmed: true }]) ?? '', /requires No Vehicle/);
});
test('empty routes are left to existing required-field validation', () => {
  assert.equal(getDailyVehicleUsageBookingError([]), undefined);
  assert.equal(getDailyVehicleUsageBookingError(undefined), undefined);
});
test('validation does not mutate route data or kilometres', () => {
  const route = Object.freeze({ vehicle_usage: DailyVehicleUsage.ACTIVE, no_of_km: 42.75 });
  assert.equal(getDailyVehicleUsageBookingError([route]), undefined);
  assert.equal(route.no_of_km, 42.75);
});
