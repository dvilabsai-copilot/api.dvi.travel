import { BadRequestException, Body, Controller, ForbiddenException, Get, Header, NotFoundException, Param, ParseIntPipe, Post, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiQuery, ApiTags } from '@nestjs/swagger';
import { ItineraryScenarioSourceService } from './itinerary-scenario-source.service';
import { ItineraryAccessService, type ItineraryViewer } from './services/itinerary-access.service';
import { AutomaticHotspotPreviewService } from './services/automatic-hotspot-preview.service';
import { PrismaService } from '../../prisma.service';
import { DailyOptimizationContextService } from './services/daily-optimization-context';
import { itineraryApprovalEnabled } from './services/itinerary-approval-state';
import { readLearnRouteMap } from './services/learn-route-map';
import type { VisitPreference } from './services/automatic-hotspot-preview.optimizer';
import { isPreviewDate } from './services/automatic-hotspot-reuse';

type PreviewRequest = { hostname: string; user?: ItineraryViewer & { isImpersonating?: boolean; userId?: number | string }; headers: Record<string, string | undefined> };

@ApiTags('Itinerary Scenario Source')
@ApiBearerAuth()
@Controller('itineraries')
export class ItineraryScenarioSourceController {
  constructor(private readonly sourceService: ItineraryScenarioSourceService, private readonly autoPreview: AutomaticHotspotPreviewService,
    private readonly access: ItineraryAccessService, private readonly db: PrismaService, private readonly dayContext: DailyOptimizationContextService) {}

  private checkPreviewAccess(req: PreviewRequest, quoteId: string, day: number) {
    const stagingHosts = ['staging.dvi.travel', 'sb.dvi.travel'];
    if (!stagingHosts.includes(req.hostname) && process.env.AUTOMATIC_HOTSPOT_PREVIEW_ENABLED !== 'true') throw new NotFoundException();
    if (req.user?.isImpersonating || Number(req.user?.roleID ?? req.user?.role) !== 1) throw new ForbiddenException();
    if (day < 1 || day > 60 || !/^[a-z0-9-]{1,60}$/i.test(quoteId)) throw new BadRequestException('Invalid quote or day.');
  }

  @Post(':quoteId/automatic-hotspot-day-plan/:day')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Approve a reusable hotspot order for this route' })
  approveAutomaticHotspotDayPlan(@Param('quoteId') quoteId: string, @Param('day', ParseIntPipe) day: number,
    @Body() body: { stops?: unknown } | undefined, @Req() req: PreviewRequest) {
    this.checkPreviewAccess(req, quoteId, day);
    const reviewer = Number(req.user?.userId);
    if (!Number.isSafeInteger(reviewer) || reviewer < 1) throw new ForbiddenException();
    return this.autoPreview.approveDayPlan(quoteId, day, body?.stops, reviewer);
  }

  @Post(':quoteId/automatic-hotspot-preview/:day')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Preview an optimized automatic hotspot day without saving it' })
  previewAutomaticHotspots(
    @Param('quoteId') quoteId: string,
    @Param('day', ParseIntPipe) day: number,
    @Body() body: { preferences?: Record<string, VisitPreference>; testKey?: string; previewDate?: string } | undefined,
    @Req() req: PreviewRequest,
  ) {
    this.checkPreviewAccess(req, quoteId, day);
    if (body?.previewDate !== undefined && !isPreviewDate(body.previewDate)) throw new BadRequestException('Enter a valid preview date (YYYY-MM-DD).');
    const preferences = new Map<number, VisitPreference>();
    for (const [id, preference] of Object.entries(body?.preferences ?? {})) {
      if (!/^[1-9]\d{0,8}$/.test(id) || !['morning', 'evening'].includes(preference) || preferences.size >= 25) {
        throw new BadRequestException('Invalid hotspot preference.');
      }
      preferences.set(Number(id), preference);
    }
    const testKey = body?.testKey;
    if (testKey && (typeof testKey !== 'string' || !/^sk-[\w-]{20,250}$/.test(testKey) ||
        (req.headers.origin !== `https://${req.hostname}` && process.env.NODE_ENV === 'production'))) {
      throw new BadRequestException('Invalid one-time preview credential.');
    }
    return this.autoPreview.preview(quoteId, day, preferences, testKey, body?.previewDate);
  }

  private async assertLearnAccess(quoteId: string, req: PreviewRequest) {
    if (!/^[a-z0-9-]{1,60}$/i.test(quoteId)) throw new BadRequestException('Invalid quotation.');
    if (!req.user) throw new ForbiddenException();
    const access = await this.access.getQuoteAccessDecision(quoteId, req.user);
    if (!access.exists || !access.allowed) throw new NotFoundException();
  }

  @Get('hotspot-scenario-md/:quoteId/map/:day')
  @Header('Cache-Control', 'no-store')
  async getLearnMap(@Param('quoteId') quoteId: string, @Param('day', ParseIntPipe) day: number,
    @Query('version') version: string | undefined, @Req() req: PreviewRequest) {
    await this.assertLearnAccess(quoteId, req);
    if (day < 1 || day > 60) throw new BadRequestException('Invalid itinerary day.');
    const match = version?.match(/^([1-9]\d{0,9})-(before|after)$/);
    if (version !== undefined && !match) throw new BadRequestException('Invalid route version.');
    return readLearnRouteMap(this.db, this.dayContext, quoteId, day, match ? { id: Number(match[1]), side: match[2] as 'before' | 'after' } : undefined);
  }

  @Post('hotspot-scenario-md/:quoteId/check-skips/:day')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Check and archive missing skip explanations for a saved day' })
  async checkSkipped(@Param('quoteId') quoteId: string, @Param('day', ParseIntPipe) day: number,
    @Req() req: PreviewRequest) {
    if (!itineraryApprovalEnabled()) throw new NotFoundException();
    await this.assertLearnAccess(quoteId, req);
    const actor = Number(req.user?.userId);
    if (!Number.isSafeInteger(actor) || actor < 1 || req.user?.isImpersonating) throw new ForbiddenException();
    if (day < 1 || day > 60) throw new BadRequestException('Invalid itinerary day.');
    return this.sourceService.getLearnDay(quoteId,day,actor);
  }

  @Get('hotspot-scenario-md/:quoteId')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Read saved sightseeing decisions or the legacy quote scenario',
  })
  @ApiParam({ name: 'quoteId', example: 'DVI20260798' })
  @ApiQuery({ name: 'day', required: false, example: 2, description: 'Optional day number' })
  async getScenarioMarkdown(
    @Param('quoteId') quoteId: string,
    @Req() req: PreviewRequest,
    @Query('day') day?: string,
  ) {
    await this.assertLearnAccess(quoteId, req);
    const dayNo = day == null || String(day).trim() === '' ? undefined : Number(day);
    if (dayNo !== undefined && (!Number.isInteger(dayNo) || dayNo < 1 || dayNo > 60)) throw new BadRequestException('Invalid itinerary day.');
    return this.sourceService.getScenarioMarkdown(quoteId, dayNo, true);
  }
}
