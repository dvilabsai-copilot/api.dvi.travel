import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { DailyVehicleUsage, hasDailyVehicleUsageChanged, resolveDailyVehicleUsage, getDailyVehicleUsageBookingError } from '../src/modules/itineraries/utils/daily-vehicle-usage.util';

test('missing and explicit ACTIVE have identical service state', () => {
  assert.equal(hasDailyVehicleUsageChanged({}, { vehicle_usage: 'ACTIVE', own_transport_confirmed: false }), false);
});
test('standby and reactivation are service changes', () => {
  const active = { vehicle_usage: DailyVehicleUsage.ACTIVE };
  const standby = { vehicle_usage: DailyVehicleUsage.STANDBY, own_transport_confirmed: true };
  assert.equal(hasDailyVehicleUsageChanged(active, standby), true);
  assert.equal(hasDailyVehicleUsageChanged(standby, active), true);
});
test('own transport confirmation change is detected independently', () => {
  assert.equal(hasDailyVehicleUsageChanged({ vehicle_usage: 'STANDBY' }, { vehicle_usage: 'STANDBY', own_transport_confirmed: true }), true);
});
test('normalized service fields do not mutate the route or KM', () => {
  const route = Object.freeze({ vehicle_usage: DailyVehicleUsage.STANDBY, own_transport_confirmed: true, no_of_km: 71 });
  assert.deepEqual(resolveDailyVehicleUsage(route), { vehicle_usage: 'STANDBY', own_transport_confirmed: true });
  assert.equal(route.no_of_km, 71);
});
test('unsupported standby release remains blocked', () => {
  assert.match(getDailyVehicleUsageBookingError([{ vehicle_usage: DailyVehicleUsage.STANDBY, own_transport_confirmed: true }]) || '', /not enabled yet/);
});
