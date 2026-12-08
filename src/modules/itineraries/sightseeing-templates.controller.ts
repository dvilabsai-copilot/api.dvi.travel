import { BadRequestException, Body, Controller, ForbiddenException, Get, Header, NotFoundException, Param, ParseIntPipe, Post, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { approvedStops, isPreviewDate } from './services/automatic-hotspot-reuse';
import { DailyOptimizationService } from './services/daily-optimization.service';
import { SightseeingTemplatesService, type TemplateDefinition } from './services/sightseeing-templates.service';

type Request = { hostname: string; user?: { userId?: number | string; roleID?: number | string; role?: number | string; isImpersonating?: boolean } };

function admin(request: Request) {
  if (process.env.NODE_ENV === 'production' && request.hostname !== 'staging.dvi.travel') throw new NotFoundException();
  const actor = Number(request.user?.userId);
  if (request.user?.isImpersonating || Number(request.user?.roleID ?? request.user?.role) !== 1 || !Number.isSafeInteger(actor) || actor < 1) {
    throw new ForbiddenException();
  }
  return actor;
}

function quoteDay(quote: unknown, day: unknown) {
  if (typeof quote !== 'string' || !/^[a-z0-9-]{1,60}$/i.test(quote) || typeof day !== 'number' || !Number.isInteger(day) || day < 1 || day > 60) {
    throw new BadRequestException('Enter a valid quote and day number.');
  }
  return { quote: quote.toUpperCase(), day };
}

@ApiBearerAuth()
@ApiTags('Reusable Sightseeing Plans')
@Controller('sightseeing-templates')
export class SightseeingTemplatesController {
  constructor(private readonly templates: SightseeingTemplatesService, private readonly daily: DailyOptimizationService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  list(@Req() req: Request, @Query('search') query?: string, @Query('before') before?: string,
    @Query('from') from?: string, @Query('to') to?: string, @Query('via') via?: string, @Query('exact') exact?: string) {
    admin(req);
    if ((query !== undefined && (typeof query !== 'string' || query.length > 100)) ||
      [from, to, via].some(value => value !== undefined && (typeof value !== 'string' || value.length > 500)) ||
      (exact !== undefined && exact !== '1') ||
      (before !== undefined && (typeof before !== 'string' || !/^\d{1,10}$/.test(before)))) {
      throw new BadRequestException('Invalid search input.');
    }
    return this.templates.list(query ?? '', before === undefined ? undefined : Number(before), { from, to, via, exact: exact === '1' });
  }

  @Get('cities')
  @Header('Cache-Control', 'no-store')
  cities(@Req() req: Request) {
    admin(req);
    return this.templates.cities();
  }

  @Get(':id/versions')
  @Header('Cache-Control', 'no-store')
  history(@Req() req: Request, @Param('id', ParseIntPipe) id: number) {
    admin(req);
    return this.templates.history(id);
  }

  @Post('from-draft')
  fromDraft(@Req() req: Request, @Body() body?: { quote?: unknown; day?: unknown; draftId?: unknown; start?: unknown; end?: unknown; date?: unknown }) {
    const actor = admin(req);
    const { quote, day } = quoteDay(body?.quote, body?.day);
    const draftId = body?.draftId;
    if (typeof draftId !== 'number' || !Number.isSafeInteger(draftId) || draftId < 1) throw new BadRequestException('Choose a valid saved draft.');
    const { start, end } = body ?? {};
    const setWindow = start !== undefined || end !== undefined;
    if (setWindow && (typeof start !== 'number' || typeof end !== 'number' || !Number.isInteger(start) || !Number.isInteger(end) ||
      start < 0 || end > 1440 || start >= end)) throw new BadRequestException('Choose an ordered same-day time window.');
    if (body?.date !== undefined && !isPreviewDate(body.date)) throw new BadRequestException('Choose a valid reference date.');
    return this.templates.fromDraft(quote, day, draftId, setWindow ? { start: start as number, end: end as number } : undefined, actor, body?.date as string | undefined);
  }

  @Post(':id/versions')
  edit(@Req() req: Request, @Param('id', ParseIntPipe) id: number, @Body() body?: { stops?: unknown }) {
    const actor = admin(req);
    const stops = approvedStops(body?.stops);
    if (!stops) throw new BadRequestException('Use distinct primary and substitute hotspots and valid preferences.');
    return this.templates.edit(id, stops, actor);
  }

  @Post(':id/check')
  check(@Req() req: Request, @Param('id', ParseIntPipe) id: number, @Body() body?: { quote?: unknown; day?: unknown; date?: unknown }) {
    admin(req);
    if (body?.quote === undefined && body?.day === undefined && body?.date === undefined) return this.templates.check(id);
    const ref = quoteDay(body?.quote, body?.day);
    if (!isPreviewDate(body?.date)) throw new BadRequestException('Enter a valid validation date.');
    return this.templates.check(id, { ...ref, date: body!.date as string });
  }

  @Post(':id/approve')
  approve(@Req() req: Request, @Param('id', ParseIntPipe) id: number) {
    return this.templates.approve(id, admin(req));
  }

  @Post(':id/disable')
  disable(@Req() req: Request, @Param('id', ParseIntPipe) id: number) {
    admin(req);
    return this.templates.disable(id);
  }

  @Post(':id/regenerate')
  async regenerate(@Req() req: Request, @Param('id', ParseIntPipe) id: number) {
    const actor = admin(req);
    const history = await this.templates.history(id);
    const [latest] = history;
    if (!latest || latest.id !== id) throw new BadRequestException('Open the newest version before regenerating.');
    const { quote, day, date } = latest.reference;
    const { start, end }: TemplateDefinition = latest.definition;
    const draft = await this.daily.generate(quote, day, date, true, actor);
    return this.templates.fromDraft(quote, day, draft.id, { start, end }, actor);
  }
}
