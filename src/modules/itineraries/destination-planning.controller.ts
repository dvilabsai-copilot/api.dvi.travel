import { BadRequestException, Body, Controller, ForbiddenException, Get, Header, NotFoundException, Param, ParseIntPipe, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { MAX_DRAFT_STOPS, type DraftStop } from './services/daily-optimization.types';
import { DestinationIntelligenceService } from './services/destination-intelligence.service';
import { DestinationStayService, type StayInput } from './services/destination-stay.service';

type Request = { hostname: string; user?: { userId?: number | string; roleID?: number | string; role?: number | string; isImpersonating?: boolean } };
function admin(req: Request) {
  if (process.env.NODE_ENV === 'production' && req.hostname !== 'staging.dvi.travel') throw new NotFoundException();
  const id = Number(req.user?.userId);
  if (req.user?.isImpersonating || Number(req.user?.roleID ?? req.user?.role) !== 1 || !Number.isSafeInteger(id) || id < 1) throw new ForbiddenException();
  return id;
}
const idValue = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 2147483647;
function city(value: string) {
  if (!value || value.length > 120 || !/^[\p{L}\p{N} .,'()-]+$/u.test(value)) throw new BadRequestException('Choose a valid destination.');
  return value;
}
function quote(value: string) {
  if (!/^[a-z\d-]{1,60}$/i.test(value)) throw new BadRequestException('Choose a valid itinerary quotation.');
  return value.toUpperCase();
}

@ApiBearerAuth()
@ApiTags('Destination Intelligence')
@Controller('destination-planning')
export class DestinationPlanningController {
  constructor(private readonly intelligence: DestinationIntelligenceService, private readonly stays: DestinationStayService) {}

  @Get('intelligence/:destination')
  @Header('Cache-Control', 'no-store')
  get(@Req() req: Request, @Param('destination') destination: string) {
    admin(req);
    return this.intelligence.current(city(destination));
  }

  @Post('intelligence/:destination/propose')
  propose(@Req() req: Request, @Param('destination') destination: string) {
    return this.intelligence.propose(city(destination), admin(req));
  }

  @Post('intelligence/:destination/versions')
  async version(@Req() req: Request, @Param('destination') destination: string,
    @Body() body?: { entries?: unknown; evidence?: unknown; sourceRunId?: unknown }) {
    const actor = admin(req);
    const evidence = body?.evidence ?? [];
    const source = body?.sourceRunId ?? null;
    if (!Array.isArray(evidence) || evidence.length > 180 || evidence.some(item => !item || !idValue(item.id) || !Array.isArray(item.rules)) ||
        new Set(evidence.map(item => item.id)).size !== evidence.length || (source !== null && !idValue(source))) {
      throw new BadRequestException('Choose valid hotspot evidence.');
    }
    return { id: await this.intelligence.saveDraft(city(destination), body?.entries, evidence, source as number | null, actor) };
  }

  @Post('intelligence/versions/:id/approve')
  approve(@Req() req: Request, @Param('id', ParseIntPipe) id: number) {
    return this.intelligence.approve(id, admin(req));
  }

  @Post('quotes/:quote/preview')
  preview(@Req() req: Request, @Param('quote') quoteId: string, @Body() body?: Partial<StayInput>) {
    const actor = admin(req);
    const { day, singleDay = false, preference = 'general', required = [], ai = 'auto' } = body ?? {};
    if (!idValue(day) || day > 60 || typeof singleDay !== 'boolean' || !['general', 'family', 'pilgrimage', 'heritage', 'adventure'].includes(preference) ||
        !['auto', 'rules', 'refresh'].includes(ai) || !Array.isArray(required) || required.length > 20 || required.some(id => !idValue(id)) ||
        new Set(required).size !== required.length) throw new BadRequestException('Choose a travel day, preference and distinct required hotspots.');
    return this.stays.preview(quote(quoteId), { day, singleDay, preference, required, ai }, actor);
  }

  @Post('quotes/:quote/drafts/:id/revise')
  revise(@Req() req: Request, @Param('quote') quoteId: string, @Param('id', ParseIntPipe) id: number,
    @Body() body?: { orders?: { day: number; stops: DraftStop[] }[] }) {
    const actor = admin(req);
    const orders = body?.orders;
    if (!Array.isArray(orders) || !orders.length || orders.length > 12 || orders.some(order => !order || !idValue(order.day) || order.day > 60 ||
        !Array.isArray(order.stops) || order.stops.length > MAX_DRAFT_STOPS || order.stops.some(stop => !stop || !idValue(stop.id) ||
          ![null, 'morning', 'evening'].includes(stop.preference))) || new Set(orders.map(item => item.day)).size !== orders.length) {
      throw new BadRequestException('Choose distinct travel days and valid hotspot orders.');
    }
    return this.stays.revise(quote(quoteId), id, orders, actor);
  }

  @Get('audits/:id')
  @Header('Cache-Control', 'no-store')
  audit(@Req() req: Request, @Param('id', ParseIntPipe) id: number) {
    admin(req);
    return this.intelligence.audit(id);
  }
}
