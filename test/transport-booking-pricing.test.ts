import assert from 'node:assert/strict';
import { test } from 'node:test';
import { localPackageWriteData, calculateExplicitLocalFare, allocateExplicitLocalFare, calculateExplicitOneWayFare, resolveExplicitLocalRate, resolveExplicitOneWayRate } from '../src/modules/itineraries/transport-booking-pricing';
const scope = { vendorId: 1, branchId: 2, vendorVehicleTypeId: 3, date: '2026-12-17' };
const selected = { hours: 8, km: 80 };
test('Local shares the daily package and rounds cumulative overages across routes', () => {
  const first = allocateExplicitLocalFare(selected, 2000, undefined, 5, 50, 200, 15);
  const second = allocateExplicitLocalFare(selected, 2000, first.usage, 4.1, 40.2, 200, 15);
  assert.equal(first.baseFare + second.baseFare, 2000);
  assert.equal(second.extraHourCharge, 300);
  assert.equal(second.extraKmCharge, 165);
  const third = allocateExplicitLocalFare(selected, 2000, second.usage, 0.1, 0.1, 200, 15);
  assert.equal(third.baseFare, 0);
  assert.equal(third.extraHourCharge, 0);
  assert.equal(third.extraKmCharge, 0);
});
test('package write preserves legacy omissions and clears on mode switch', () => {
  assert.deepEqual(localPackageWriteData(undefined,undefined,undefined), {});
  assert.deepEqual(localPackageWriteData('local',8,80), {transport_local_package_hours:8,transport_local_package_km:80});
  assert.deepEqual(localPackageWriteData('transfer',undefined,undefined), {transport_local_package_hours:null,transport_local_package_km:null});
  assert.throws(()=>localPackageWriteData('local',8,40));
  assert.throws(()=>localPackageWriteData('outstation',8,80));
});
test('Local base price remains unchanged inside selected package',()=>assert.equal(calculateExplicitLocalFare(selected,2000,7,75,200,15).rentalFare,2000));
test('Local keeps selected slab and rounds additional time to half hour',()=>{
  const result=calculateExplicitLocalFare(selected,2000,9.2,95.1,200,15);
  assert.equal(result.extraHours,1.5); assert.equal(result.extraKm,16); assert.equal(result.rentalFare,2540);
});
test('Local rejects missing tariff, missing extra rates and invalid usage',()=>{
  assert.throws(()=>calculateExplicitLocalFare(selected,0,8,80,200,15));
  assert.throws(()=>calculateExplicitLocalFare(selected,2000,9,80,0,15));
  assert.throws(()=>calculateExplicitLocalFare(selected,2000,8,81,200,0));
  assert.throws(()=>calculateExplicitLocalFare(selected,2000,NaN,80,200,15));
});
test('Local rate lookup binds exact package, vendor, branch and service date',async()=>{
  const prisma={dvi_time_limit:{findMany:async(q:any)=>{assert.deepEqual(q.where,{vendor_id:1,vendor_vehicle_type_id:3,hours_limit:8,km_limit:80,status:1,deleted:0});return [{time_limit_id:7}]}},dvi_vehicle_local_pricebook:{findMany:async(q:any)=>{assert.equal(q.where.vendor_branch_id,2);assert.equal(q.where.vehicle_type_id,3);assert.equal(q.where.month,'December');assert.equal(q.where.year,'2026');assert.deepEqual(q.where.time_limit_id,{in:[7]});return [{day_17:2500,time_limit_id:7,vehicle_price_book_id:12}]}}};
  assert.deepEqual(await resolveExplicitLocalRate(prisma,scope,selected),{price:2500,timeLimitId:7,pricebookId:12});
});
test('Local rejects conflicting or missing date-specific prices',async()=>{
  for(const rows of [[],[{day_17:0}],[{day_17:1000},{day_17:1100}]]) await assert.rejects(resolveExplicitLocalRate({dvi_time_limit:{findMany:async()=>[{time_limit_id:7}]},dvi_vehicle_local_pricebook:{findMany:async()=>rows}},scope,selected));
});
test('One Way uses exact directional tariff, no customer return or daily minimum',async()=>{
  const prisma={dvi_vehicle_one_way_tariff:{findMany:async(q:any)=>{assert.equal(q.where.pickup_city_id,10);assert.equal(q.where.drop_city_id,20);assert.equal(q.where.vendor_branch_id,2);assert.equal(q.where.valid_from.lte.toISOString(),'2026-12-17T00:00:00.000Z');return [{one_way_tariff_id:8,fixed_fare:'3500.00'}]}}};
  assert.deepEqual(await resolveExplicitOneWayRate(prisma,scope,10,20),{tariffId:8,fixedFare:3500});
  assert.deepEqual(calculateExplicitOneWayFare(3500,150),{rentalFare:3500,passengerKm:150,customerReturnKm:0,customerDailyMinimumKm:0});
});
test('One Way rejects missing, overlapping, same-city and zero rates',async()=>{
  for(const rows of [[],[{fixed_fare:0}],[{fixed_fare:1000},{fixed_fare:1000}]]) await assert.rejects(resolveExplicitOneWayRate({dvi_vehicle_one_way_tariff:{findMany:async()=>rows}},scope,10,20));
  await assert.rejects(resolveExplicitOneWayRate({},scope,10,10));
  assert.throws(()=>calculateExplicitOneWayFare(3500,0));
});
test('invalid service date and invalid tariff scope rejected before querying',async()=>{
  await assert.rejects(resolveExplicitLocalRate({}, {...scope,date:'2026-02-30'}, selected));
  await assert.rejects(resolveExplicitOneWayRate({}, {...scope,branchId:0},10,20));
});
