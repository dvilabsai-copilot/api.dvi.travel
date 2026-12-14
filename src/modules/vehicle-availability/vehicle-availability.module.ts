//src/modules/vehicle-availability/vehicle-availability.module.ts

import { Module } from "@nestjs/common";
// DVI_VENDOR_CONFIRMED_WORKSPACE_V3
import { VendorConfirmedBookingController } from './vendor-confirmed-booking.controller';
import { VendorConfirmedBookingService } from './vendor-confirmed-booking.service';
import { VehicleAvailabilityController } from "./vehicle-availability.controller";
import { VehicleAvailabilityService } from "./vehicle-availability.service";
import { PrismaService } from "../../prisma.service";

@Module({
  controllers: [VehicleAvailabilityController, VendorConfirmedBookingController],
  providers: [VehicleAvailabilityService, PrismaService, VendorConfirmedBookingService],
  exports: [VehicleAvailabilityService],
})
export class VehicleAvailabilityModule {}
