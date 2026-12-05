import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma.service';
import { getRoleId, SystemRole } from '../auth/constants/system-role.constants';

const publicDropdownMethods = new Set([
  'getRoleOptions', 'getCountryOptions', 'getStateOptions',
  'getCityOptions', 'getGstTypeOptions', 'getGstPercentOptions',
]);

/** Vendor scope is read from the ACTIVE database user, never a query parameter. */
@Injectable()
export class VendorOwnershipGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<any>();
    const handler = context.getHandler().name;
    if (publicDropdownMethods.has(handler)) return true;
    if (!req?.user) return false;
    if (getRoleId(req.user) !== SystemRole.VENDOR) return true;

    let userId: bigint;
    try { userId = BigInt(String(req.user.userId ?? '')); }
    catch { throw new ForbiddenException('Vendor login required.'); }
    if (userId <= 0n) throw new ForbiddenException('Invalid Vendor identity.');
    const user = await this.prisma.dvi_users.findFirst({
      where: { userID: userId, roleID: SystemRole.VENDOR, deleted: 0,
        status: 1, userapproved: 1, userbanned: 0 },
      select: { vendor_id: true },
    });
    const ownId = Number(user?.vendor_id ?? 0);
    if (!Number.isSafeInteger(ownId) || ownId <= 0) throw new ForbiddenException('Vendor account is not linked.');
    const vendor = await this.prisma.dvi_vendor_details.findFirst({
      where: { vendor_id: ownId, deleted: 0, status: 1 },
      select: { vendor_id: true },
    });
    if (!vendor) throw new ForbiddenException('Vendor association is inactive.');
    req.vendorScopeId = ownId;

    // Do not allow the Vendor role to list/create all Vendors.
    const params = req.params ?? {};
    const has = (key: string) => Object.prototype.hasOwnProperty.call(params,key);
    const id = (value: unknown) => {
      const n = Number(value);
      return Number.isSafeInteger(n) && n > 0 ? n : 0;
    };
    if (has('id')) {
      if (id(params.id) !== ownId) throw new ForbiddenException('Different Vendor record.');
    } else if (has('vehicleId')) {
      const vehicle = await this.prisma.dvi_vehicle.findFirst({
        where: { vehicle_id: id(params.vehicleId), vendor_id: ownId, deleted: 0 },
        select: { vehicle_id: true },
      });
      if (!vehicle) throw new ForbiddenException('Different Vendor vehicle.');
    } else if (has('branchId')) {
      const branch = await this.prisma.dvi_vendor_branches.findFirst({
        where: { vendor_branch_id: id(params.branchId), vendor_id: ownId, deleted: 0 },
        select: { vendor_branch_id: true },
      });
      if (!branch) throw new ForbiddenException('Different Vendor branch.');
    } else {
      throw new ForbiddenException('Vendor-only record access required.');
    }

    // Services already check child-row owner for rowId, timeLimitId and kmsLimitId.
    // Reject any supplied owner override instead of allowing reassignment.
    const supplied = (req.body && typeof req.body === 'object') ? req.body : {};
    for (const candidate of [supplied.vendorId, supplied.vendor_id,
      supplied.basic?.vendorId, supplied.basic?.vendor_id]) {
      if (candidate !== undefined && candidate !== null && String(candidate).trim() !== '' && Number(candidate) !== ownId) {
        throw new ForbiddenException('Vendor ID cannot be changed.');
      }
    }
    return true;
  }
}
