import test from 'node:test';
import assert from 'node:assert/strict';
import { VendorOwnershipGuard } from '../src/modules/vendors/vendor-ownership.guard';
import { VendorDriverGuard } from '../src/modules/drivers/vendor-driver.guard';

function setup() {
  const db: any = {
    dvi_users: { findFirst: async () => ({ vendor_id: BigInt(66) }) },
    dvi_vendor_details: { findFirst: async () => ({ vendor_id: 66 }) },
    dvi_vehicle: { findFirst: async ({where}: any) => where.vendor_id===66 && where.vehicle_id===7 ? {vehicle_id:7}:null },
    dvi_vendor_branches: { findFirst: async ({where}: any) => where.vendor_id===66 && where.vendor_branch_id===8?{vendor_branch_id:8}:null },
    dvi_driver_details: { findFirst: async ({where}: any) => where.vendor_id===66 && where.driver_id===9 ? {driver_id:9}:null },
    dvi_driver_review_details: { findFirst: async ({where}: any) => where.driver_review_id===15?{driver_id:9}:{driver_id:10} },
  };
  return db;
}
function ctx(name: string, user: any, params: any={}, body: any=undefined): any {
  return { getHandler:()=>({name}), switchToHttp:()=>({getRequest:()=>({user,params,body})}) };
}
const vendor = { userId:'487', roleID:2, vendorId:66 };

test('public Vendor details without auth are rejected', async () => {
  assert.equal(await new VendorOwnershipGuard(setup()).canActivate(ctx('getOne',null,{id:'66'})),false);
});
test('Vendor may read own record but not a different Vendor', async () => {
  const guard=new VendorOwnershipGuard(setup());
  assert.equal(await guard.canActivate(ctx('getOne',vendor,{id:'66'})),true);
  await assert.rejects(guard.canActivate(ctx('getOne',vendor,{id:'67'})),/Different Vendor/);
});
test('Vendor cannot list all Vendors or forge vehicle owner', async () => {
  const guard=new VendorOwnershipGuard(setup());
  await assert.rejects(guard.canActivate(ctx('list',vendor)),/Vendor-only record/);
  await assert.rejects(guard.canActivate(ctx('updateVehicle',vendor,{vehicleId:'12'})),/Different Vendor vehicle/);
  assert.equal(await guard.canActivate(ctx('updateVehicle',vendor,{vehicleId:'7'})),true);
});
test('Vendor driver ID and review ID must belong to the same Vendor', async () => {
  const guard=new VendorDriverGuard(setup());
  assert.equal(await guard.canActivate(ctx('findOne',vendor,{id:'9'})),true);
  await assert.rejects(guard.canActivate(ctx('update',vendor,{id:'10'})),/Different Vendor driver/);
  assert.equal(await guard.canActivate(ctx('updateReview',vendor,{reviewId:'15'})),true);
  await assert.rejects(guard.canActivate(ctx('deleteReview',vendor,{reviewId:'16'})),/Different Vendor driver/);
});
test('Vendor cannot forge ownership on create', async () => {
  const guard=new VendorDriverGuard(setup());
  await assert.rejects(guard.canActivate(ctx('create',vendor,{}, {basic:{vendorId:67}})),/Driver Vendor cannot be changed/);
  const request: any={user:{...vendor},params:{},body:{basic:{driverName:'Sample'}}};
  const context={getHandler:()=>({name:'create'}),switchToHttp:()=>({getRequest:()=>request})} as any;
  assert.equal(await guard.canActivate(context),true);
  assert.equal(request.body.basic.vendorId,66);
});
