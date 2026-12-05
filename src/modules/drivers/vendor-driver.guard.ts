import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma.service';
import { getRoleId, SystemRole } from '../auth/constants/system-role.constants';

/** All driver routes, including document/review/detail/update/delete, verify ownership. */
@Injectable()
export class VendorDriverGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<any>();
    if (!req?.user) return false;
    if (getRoleId(req.user) !== SystemRole.VENDOR) return true;
    let userId: bigint;
    try { userId = BigInt(String(req.user.userId ?? '')); }
    catch { throw new ForbiddenException('Invalid Vendor identity.'); }
    if (userId <= 0n) throw new ForbiddenException('Invalid Vendor identity.');
    const user = await this.prisma.dvi_users.findFirst({
      where: { userID: userId, roleID: SystemRole.VENDOR, status: 1,
        deleted: 0, userapproved: 1, userbanned: 0 },
      select: { vendor_id: true },
    });
    const ownId = Number(user?.vendor_id ?? 0);
    if (!Number.isSafeInteger(ownId) || ownId <= 0) throw new ForbiddenException('Vendor account is unlinked.');
    const vendor = await this.prisma.dvi_vendor_details.findFirst({
      where: { vendor_id: ownId, status: 1, deleted: 0 },
      select: { vendor_id: true },
    });
    if (!vendor) throw new ForbiddenException('Vendor association is inactive.');
    req.vendorScopeId = ownId;
    // The list route already scopes by req.user.vendorId; keep it synchronized
    // with the active database relationship, not a stale token claim.
    req.user.vendorId = ownId;
    req.user.vendor_id = ownId;
    const params = req.params ?? {};
    const num = (value: unknown) => {
      const n = Number(value);
      return Number.isSafeInteger(n) && n > 0 ? n : 0;
    };
    let driverId = 0;
    if (Object.prototype.hasOwnProperty.call(params,'reviewId')) {
      const review = await this.prisma.dvi_driver_review_details.findFirst({
        where: { driver_review_id: num(params.reviewId), deleted: 0 },
        select: { driver_id: true },
      });
      driverId = Number(review?.driver_id ?? 0);
      if (!driverId) throw new ForbiddenException('Review not owned by this Vendor.');
    } else if (Object.prototype.hasOwnProperty.call(params,'id')) {
      driverId = num(params.id);
      if (!driverId) throw new ForbiddenException('Invalid Driver ID.');
    }
    if (driverId > 0) {
      const driver = await this.prisma.dvi_driver_details.findFirst({
        where: { driver_id: driverId, vendor_id: ownId, deleted: 0 },
        select: { driver_id: true },
      });
      if (!driver) throw new ForbiddenException('Different Vendor driver.');
    }
    const basic = req.body?.basic && typeof req.body.basic === 'object'
      ? req.body.basic : req.body;
    if (basic && typeof basic === 'object') {
      for (const value of [basic.vendorId,basic.vendor_id]) {
        if (value !== undefined && value !== null && Number(value) > 0 && Number(value) !== ownId) {
          throw new ForbiddenException('Driver Vendor cannot be changed.');
        }
      }
      // For create/update forms, normalise the owner so an omitted field
      // cannot create a global/other-Vendor driver.
      const handler = context.getHandler().name;
      if (['create','updateBasic','update'].includes(handler)) {
        basic.vendorId = ownId;
        basic.vendor_id = ownId;
      }
    } else if (context.getHandler().name === 'create') {
      throw new ForbiddenException('Driver owner is required.');
    }
    return true;
  }
}
