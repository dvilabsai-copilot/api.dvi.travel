import { BadRequestException, Body, Controller, ForbiddenException, Get, Header, Logger, NotFoundException, Param, ParseIntPipe, Post, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Public } from '../../auth/public.decorator';
import { ItineraryScenarioSourceService } from './itinerary-scenario-source.service';
import { AutomaticHotspotPreviewService } from './services/automatic-hotspot-preview.service';
import type { VisitPreference } from './services/automatic-hotspot-preview.optimizer';
import { isPreviewDate } from './services/automatic-hotspot-reuse';

type PreviewRequest = { hostname: string; user?: { role?: number | string; roleID?: number | string; isImpersonating?: boolean; userId?: number | string }; headers: Record<string, string | undefined> };

@ApiTags('Itinerary Scenario Source')
@ApiBearerAuth()
@Controller('itineraries')
export class ItineraryScenarioSourceController {
  private readonly logger = new Logger(ItineraryScenarioSourceController.name);

  constructor(private readonly sourceService: ItineraryScenarioSourceService, private readonly autoPreview: AutomaticHotspotPreviewService) {}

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

  @Get('hotspot-scenario-md/:quoteId')
  @Public()
  @ApiOperation({
    summary: 'Return live-generated markdown for a quote/day hotspot scenario',
    description:
      'Generates the hotspot scenario text from the current database state on every request.',
  })
  @ApiParam({ name: 'quoteId', example: 'DVI20260798' })
  @ApiQuery({ name: 'day', required: false, example: 2, description: 'Optional day number' })
  async getScenarioMarkdown(
    @Param('quoteId') quoteId: string,
    @Query('day') day?: string,
  ) {
    const dayNo = day == null || String(day).trim() === '' ? undefined : Number(day);
    const normalizedDayNo = dayNo != null && Number.isFinite(dayNo) ? dayNo : undefined;
    this.logger.log(`Loading hotspot scenario markdown for quote=${quoteId} day=${normalizedDayNo ?? 'all'}`);

    return this.sourceService.getScenarioMarkdown(quoteId, normalizedDayNo);
  }
}
