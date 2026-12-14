import { BadRequestException, Body, Controller, ForbiddenException, Get, Header, NotFoundException, Param, ParseIntPipe, Post, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { isPreviewDate } from './services/automatic-hotspot-reuse';
import { DailyOptimizationService } from './services/daily-optimization.service';
import { MAX_DRAFT_STOPS, type DraftStop } from './services/daily-optimization.types';

type Request = { hostname: string; user?: { userId?: number | string; roleID?: number | string; role?: number | string; isImpersonating?: boolean } };

@ApiBearerAuth()
@ApiTags('AI Daily Optimization')
@Controller('itineraries/:quoteId/daily-optimization/:day')
export class DailyOptimizationController {
  constructor(private readonly optimizer: DailyOptimizationService) {}

  private authorize(req: Request, quoteId: string, day: number) {
    if (process.env.NODE_ENV === 'production' && req.hostname !== 'staging.dvi.travel') throw new NotFoundException();
    const actor = Number(req.user?.userId);
    if (req.user?.isImpersonating || Number(req.user?.roleID ?? req.user?.role) !== 1 ||
        !Number.isSafeInteger(actor) || actor < 1) throw new ForbiddenException();
    if (!/^[a-z0-9-]{1,60}$/i.test(quoteId) || day < 1 || day > 60) throw new BadRequestException('Invalid quote or day.');
    return actor;
  }

  @Post()
  @Header('Cache-Control', 'no-store')
  generate(@Param('quoteId') quoteId: string, @Param('day', ParseIntPipe) day: number, @Req() req: Request,
    @Body() body?: { previewDate?: unknown; regenerate?: unknown }) {
    const actor = this.authorize(req, quoteId, day);
    const date = body?.previewDate;
    if (date !== undefined && !isPreviewDate(date)) throw new BadRequestException('Enter a valid preview date (YYYY-MM-DD).');
    if (body?.regenerate !== undefined && typeof body.regenerate !== 'boolean') throw new BadRequestException('Invalid regeneration option.');
    return this.optimizer.generate(quoteId.toUpperCase(), day, typeof date === 'string' ? date : undefined, body?.regenerate === true, actor);
  }

  @Post('drafts/:id/revisions')
  @Header('Cache-Control', 'no-store')
  revise(@Param('quoteId') quoteId: string, @Param('day', ParseIntPipe) day: number, @Param('id', ParseIntPipe) id: number,
    @Req() req: Request, @Body() body?: { stops?: unknown }) {
    const actor = this.authorize(req, quoteId, day);
    if (id < 1 || !Array.isArray(body?.stops) || body.stops.length > MAX_DRAFT_STOPS) throw new BadRequestException('Invalid draft or stop list.');
    const seen = new Set<number>();
    const stops = body.stops.map((item: DraftStop) => {
      if (!item || !Number.isSafeInteger(item.id) || item.id < 1 || seen.has(item.id) ||
          ![null, 'morning', 'evening'].includes(item.preference)) throw new BadRequestException('Choose distinct hotspot IDs and valid preferences.');
      seen.add(item.id);
      return { id: item.id, preference: item.preference };
    });
    return this.optimizer.revise(quoteId.toUpperCase(), day, id, stops, actor);
  }

  @Get()
  @Header('Cache-Control', 'no-store')
  saved(@Param('quoteId') quoteId: string, @Param('day', ParseIntPipe) day: number,
    @Req() req: Request, @Query('previewDate') date?: string) {
    this.authorize(req, quoteId, day);
    if (date !== undefined && !isPreviewDate(date)) throw new BadRequestException('Enter a valid preview date (YYYY-MM-DD).');
    return this.optimizer.saved(quoteId.toUpperCase(), day, date);
  }

  @Post('drafts/:id/recalculate')
  @Header('Cache-Control', 'no-store')
  recalculate(@Param('quoteId') quoteId: string, @Param('day', ParseIntPipe) day: number, @Param('id', ParseIntPipe) id: number,
    @Req() req: Request) {
    const actor = this.authorize(req, quoteId, day);
    if (id < 1) throw new BadRequestException('Invalid draft ID.');
    return this.optimizer.recalculate(quoteId.toUpperCase(), day, id, actor);
  }

  @Get('drafts/:id/audit')
  @Header('Cache-Control', 'no-store')
  audit(@Param('quoteId') quoteId: string, @Param('day', ParseIntPipe) day: number, @Param('id', ParseIntPipe) id: number, @Req() req: Request) {
    this.authorize(req, quoteId, day);
    return this.optimizer.audit(quoteId.toUpperCase(), day, id);
  }
}
