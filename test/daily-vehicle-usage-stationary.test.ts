import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { getDailyVehicleUsageBookingError, localStationaryNoVehicleEnabled } from '../src/modules/itineraries/utils/daily-vehicle-usage.util';
const rows = () => [{location_name:'Chennai Airport', next_visiting_location:'Mahabalipuram'}, {location_name:'Mahabalipuram',next_visiting_location:'Mahabalipuram',vehicle_usage:'STANDBY',own_transport_confirmed:false}, {location_name:'Mahabalipuram',next_visiting_location:'Chennai Airport'}];
test('exact three-day stationary draft is supported with explicit opt-in',()=>assert.equal(getDailyVehicleUsageBookingError(rows(),true),undefined));
test('default and production are still blocked',()=>{assert.match(getDailyVehicleUsageBookingError(rows())||'',/not enabled yet/);assert.equal(localStationaryNoVehicleEnabled({DVI_LOCAL_STATIONARY_NO_VEHICLE:'yes',NODE_ENV:'production',DATABASE_URL:'mysql://localhost/dvi_main'}),false)});
test('local flag requires exact local database',()=>{assert.equal(localStationaryNoVehicleEnabled({DVI_LOCAL_STATIONARY_NO_VEHICLE:'yes',DATABASE_URL:'mysql://localhost/dvi_main'}),true);for(const url of ['mysql://remote/dvi_main','mysql://localhost/other',''])assert.equal(localStationaryNoVehicleEnabled({DVI_LOCAL_STATIONARY_NO_VEHICLE:'yes',DATABASE_URL:url}),false)});
test('airport edge days require own transport confirmation',()=>{for(const n of [0,2]) {const input=rows();Object.assign(input[n],{vehicle_usage:'STANDBY',own_transport_confirmed:false});assert.match(getDailyVehicleUsageBookingError(input,true)||'',/Confirm own transport/);Object.assign(input[n],{own_transport_confirmed:true});assert.equal(getDailyVehicleUsageBookingError(input,true),undefined);}});
test('intercity transfer, route discontinuity and via are blocked',()=>{for(const changes of [{next_visiting_location:'Pondicherry'},{location_name:'Other',next_visiting_location:'Other'},{via_route:'Pondicherry'},{via_routes:[1]},{direct_to_next_visiting_place:1},{own_transport_confirmed:true}]){const input=rows();Object.assign(input[1],changes);assert.ok(getDailyVehicleUsageBookingError(input,true));}});
test('active route legacy behavior remains unchanged',()=>assert.equal(getDailyVehicleUsageBookingError([{},{}],true),undefined));


test('staging draft opt-in is isolated from local and shared database targets', () => {
  const env = { DVI_STAGING_NO_VEHICLE_DRAFTS: 'yes', NODE_ENV: 'production' };
  assert.equal(localStationaryNoVehicleEnabled({ ...env, DATABASE_URL: 'mysql://db/dvi_staging_preview' }), true);
  for (const db of ['dvi_main', 'dvi_staging', 'dvi_production']) assert.equal(localStationaryNoVehicleEnabled({ ...env, DATABASE_URL: 'mysql://db/' + db }), false);
  assert.equal(localStationaryNoVehicleEnabled({ NODE_ENV: 'production', DATABASE_URL: 'mysql://db/dvi_staging_preview' }), false);
});
