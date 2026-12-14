// FILE: src/modules/hotspots/hotspots.module.ts

import { Module } from '@nestjs/common';
import { PrismaService } from '../../prisma.service';
import { HotspotsController } from './hotspots.controller';
import { HotspotsService } from './hotspots.service';
import { HotspotAiEnrichmentService } from './hotspot-ai-enrichment.service';
import { HotspotAiProvider } from './hotspot-ai-provider';

@Module({
  controllers: [HotspotsController],
  providers: [PrismaService, HotspotsService, HotspotAiProvider, HotspotAiEnrichmentService],
  exports: [HotspotsService],
})
export class HotspotsModule {}
