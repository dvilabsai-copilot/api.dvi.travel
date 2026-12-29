import { Module } from '@nestjs/common';
import { PaymentsService } from './payments.service';
import { PaymentsController } from './payments.controller';
import { PrismaService } from '../../prisma.service';
import { ItineraryAccessService } from '../itineraries/services/itinerary-access.service';

@Module({
  controllers: [PaymentsController],
  providers: [PaymentsService, PrismaService, ItineraryAccessService],
})
export class PaymentsModule {}
