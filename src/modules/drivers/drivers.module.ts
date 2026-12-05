import { VendorDriverGuard } from './vendor-driver.guard';
// NEW FILE: src/modules/drivers/drivers.module.ts
import { Module } from '@nestjs/common';
import { DriversController } from './drivers.controller';
import { DriversService } from './drivers.service';
import { PrismaService } from '../../prisma.service';

@Module({
  controllers: [DriversController],
  providers: [DriversService, PrismaService, VendorDriverGuard],
  exports: [DriversService],
})
export class DriversModule {}
