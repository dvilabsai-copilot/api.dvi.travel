import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { hasActiveVehicleInPreferredBranch, selectVehicleBranchIds } from '../src/modules/itineraries/utils/vehicle-branch-preference.util';

type Vehicle = { vehicle_id: number; vendor_id: number; vendor_branch_id: number; vehicle_type_id: number; status: number; deleted: number };
const mappings = [
  { vendor_id: 36, vendor_vehicle_type_ID: 101, vehicle_type_id: 1 },
  { vendor_id: 24, vendor_vehicle_type_ID: 102, vehicle_type_id: 1 },
];
const pondicherry = { vendorId: 36, strictBranchIds: [75], planVehicleTypeId: 1, mappings };
const chennaiVehicle: Vehicle = { vehicle_id: 500, vendor_id: 24, vendor_branch_id: 70, vehicle_type_id: 102, status: 1, deleted: 0 };
const preferredVehicle: Vehicle = { vehicle_id: 501, vendor_id: 36, vendor_branch_id: 75, vehicle_type_id: 101, status: 1, deleted: 0 };
function lookup(vehicles: Vehicle[]) {
  return async (where: Parameters<Parameters<typeof hasActiveVehicleInPreferredBranch>[1]>[0]) =>
    vehicles.find(v => v.vendor_id === where.vendor_id &&
      where.vendor_branch_id.in.includes(v.vendor_branch_id) &&
      where.vehicle_type_id.in.includes(v.vehicle_type_id) &&
      v.vehicle_id > where.vehicle_id.gt && v.status === where.status && v.deleted === where.deleted) ?? null;
}

test('empty preferred Pondicherry fleet does not exclude an existing fallback branch', async () => {
  // Synthetic fleet fixture based on the reported branch-selection failure.
  const strict = await hasActiveVehicleInPreferredBranch(pondicherry, lookup([chennaiVehicle]));
  assert.equal(strict, false);
  assert.deepEqual(selectVehicleBranchIds(strict, [], [70]), [70]);
});
test('matching preferred fleet keeps strict city preference', async () => {
  const strict = await hasActiveVehicleInPreferredBranch(pondicherry, lookup([preferredVehicle, chennaiVehicle]));
  assert.equal(strict, true);
  assert.deepEqual(selectVehicleBranchIds(strict, [75], [75, 76]), [75]);
  assert.deepEqual(selectVehicleBranchIds(strict, [], [70]), []);
});
test('inactive, deleted, wrong-type, wrong-branch and invalid vehicle IDs do not activate preference', async () => {
  const fleet = [
    { ...preferredVehicle, status: 0 },
    { ...preferredVehicle, deleted: 1 },
    { ...preferredVehicle, vehicle_type_id: 102 },
    { ...preferredVehicle, vendor_branch_id: 76 },
    { ...preferredVehicle, vehicle_id: 0 },
    { ...preferredVehicle, vendor_id: 24 },
  ];
  assert.equal(await hasActiveVehicleInPreferredBranch(pondicherry, lookup(fleet)), false);
});
test('master vehicle type and mapped vendor vehicle type are both accepted', async () => {
  assert.equal(await hasActiveVehicleInPreferredBranch(pondicherry, lookup([preferredVehicle])), true);
  assert.equal(await hasActiveVehicleInPreferredBranch(pondicherry, lookup([{...preferredVehicle, vehicle_type_id: 1}])), true);
});
test('no matching branch or vendor mapping skips the database lookup', async () => {
  const unexpected = async () => { throw new Error('unexpected lookup'); };
  assert.equal(await hasActiveVehicleInPreferredBranch({...pondicherry, strictBranchIds: []}, unexpected), false);
  assert.equal(await hasActiveVehicleInPreferredBranch({...pondicherry, mappings: []}, unexpected), false);
});
test('missing fallback branches remain unavailable; lookup failure is not swallowed', async () => {
  assert.deepEqual(selectVehicleBranchIds(false, [], []), []);
  await assert.rejects(hasActiveVehicleInPreferredBranch(pondicherry, async () => { throw new Error('database offline'); }), /database offline/);
});
