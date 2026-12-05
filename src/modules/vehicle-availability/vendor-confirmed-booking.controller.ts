// DVI_VENDOR_CONFIRMED_WORKSPACE_V3
// Dedicated Vendor endpoint: does not depend on the legacy allocation controller.
import { Body, Controller, ForbiddenException, Get, Param, Post, Req, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { getRoleId, SystemRole } from '../auth/constants/system-role.constants';
import { VendorConfirmedBookingService } from './vendor-confirmed-booking.service';

@Controller('vendor-booking')
@UseGuards(AuthGuard('jwt'))
export class VendorConfirmedBookingController {
  constructor(private readonly bookings: VendorConfirmedBookingService) {}

  private vendor(req: any): string {
    if (getRoleId(req?.user) !== SystemRole.VENDOR) {
      throw new ForbiddenException('Vendor login required.');
    }
    return String(req?.user?.userId ?? '');
  }

  // DVI_VENDOR_CONFIRMED_DETAIL_V4: same confirmed plan ID as the existing route.
  @Get('confirmed/:confirmedId/itinerary')
  getConfirmedItinerary(@Req() req: any, @Param('confirmedId') confirmedId: string) {
    return this.bookings.getConfirmedItinerary(this.vendor(req), Number(confirmedId));
  }

  @Get(':itineraryPlanId')
  get(@Req() req: any, @Param('itineraryPlanId') planId: string) {
    return this.bookings.get(this.vendor(req), Number(planId));
  }

  @Post(':itineraryPlanId/vehicle')
  saveVehicle(@Req() req: any, @Param('itineraryPlanId') planId: string,
    @Body() body: { vehicleId: number; vendorVehicleTypeId: number }) {
    return this.bookings.saveVehicle(this.vendor(req), Number(planId), body);
  }

  @Post(':itineraryPlanId/driver')
  saveDriver(@Req() req: any, @Param('itineraryPlanId') planId: string,
    @Body() body: { driverId: number; vehicleId: number }) {
    return this.bookings.saveDriver(this.vendor(req), Number(planId), body);
  }

  @Post(':itineraryPlanId/status')
  saveStatus(@Req() req: any, @Param('itineraryPlanId') planId: string,
    // DVI_VENDOR_CONFIRM_WAITLIST_SEPARATE_V7
    @Body() body: { eligibleId: number; status: 'confirmed' | 'waitlist'; reason?: string }) {
    return this.bookings.saveStatus(this.vendor(req), Number(planId), body);
  }
}
