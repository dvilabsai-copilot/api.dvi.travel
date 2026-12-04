type VendorVehicleMapping = {
  vendor_id: unknown;
  vendor_vehicle_type_ID: unknown;
  vehicle_type_id: unknown;
};

type ActiveVehicleWhere = {
  vendor_id: number;
  vendor_branch_id: { in: number[] };
  vehicle_type_id: { in: number[] };
  vehicle_id: { gt: number };
  status: number;
  deleted: number;
};

/** A geographically preferred branch restricts the pool only if it has matching active stock.
 *  This is the previous scoped-rebuild rule, shared by both rebuild paths.
 *  It does not assert that pricing, availability or allocation will succeed.
 */
export async function hasActiveVehicleInPreferredBranch(
  input: {
    vendorId: number;
    strictBranchIds: readonly number[];
    planVehicleTypeId: number;
    mappings: readonly VendorVehicleMapping[];
  },
  findFirst: (where: ActiveVehicleWhere) => PromiseLike<unknown>,
): Promise<boolean> {
  const { vendorId, strictBranchIds, planVehicleTypeId, mappings } = input;
  if (!strictBranchIds.length) return false;
  const vendorMappings = mappings.filter((mapping) => Number(mapping.vendor_id) === vendorId);
  const acceptedVehicleTypeIds = Array.from(new Set([
    planVehicleTypeId,
    ...vendorMappings.flatMap((mapping) => [
      Number(mapping.vendor_vehicle_type_ID ?? 0),
      Number(mapping.vehicle_type_id ?? 0),
    ]),
  ])).filter((id) => id > 0);
  if (!vendorMappings.length || !acceptedVehicleTypeIds.length) return false;
  return Boolean(await findFirst({
    vendor_id: vendorId,
    vendor_branch_id: { in: [...strictBranchIds] },
    vehicle_type_id: { in: acceptedVehicleTypeIds },
    vehicle_id: { gt: 0 },
    status: 1,
    deleted: 0,
  }));
}

/** Preserve the engine's existing fallback pool when no preferred branch has matching stock. */
export function selectVehicleBranchIds(
  hasAnyStrictBranchForType: boolean,
  strictBranchIds: number[],
  fallbackBranchIds: number[],
): number[] {
  return hasAnyStrictBranchForType ? strictBranchIds : fallbackBranchIds;
}
