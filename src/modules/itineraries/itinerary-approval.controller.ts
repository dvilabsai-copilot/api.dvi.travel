import { BadRequestException, Body, Controller, ForbiddenException, Get, Header, NotFoundException, Param, ParseIntPipe, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { itineraryApprovalEnabled } from './services/itinerary-approval-state';
import { ItineraryApprovalService, type ApprovalDraft } from './services/itinerary-approval.service';

type Request = { hostname: string; user?: { userId?: number | string; roleID?: number | string; role?: number | string; isImpersonating?: boolean } };
const idValue = (id: unknown): id is number => typeof id === 'number' && Number.isInteger(id) && id > 0 && id <= 2147483647;

function authorize(req: Request, quote: string) {
  if (req.hostname !== 'staging.dvi.travel' || !itineraryApprovalEnabled()) throw new NotFoundException();
  const actor = Number(req.user?.userId);
  if (req.user?.isImpersonating || Number(req.user?.roleID ?? req.user?.role) !== 1 || !idValue(actor)) throw new ForbiddenException();
  if (!/^[a-z0-9-]{1,60}$/i.test(quote)) throw new BadRequestException('Invalid quotation.');
  return actor;
}

@ApiBearerAuth()
@ApiTags('Validated Itinerary Approval')
@Controller('itineraries/:quote/optimization-approval')
export class ItineraryApprovalController {
  constructor(private readonly approval: ItineraryApprovalService) {}

  @Post('review')
  @Header('Cache-Control', 'no-store')
  review(@Req() req: Request, @Param('quote') quote: string, @Body() body?: Partial<ApprovalDraft>) {
    const actor = authorize(req, quote);
    if (!idValue(body?.id) || (body.kind !== 'stay' && (body.kind !== 'daily' || !idValue(body.day) || body.day > 60))) {
      throw new BadRequestException('Select a saved daily or stay draft.');
    }
    const draft: ApprovalDraft = body.kind === 'daily' ? { kind: 'daily', id: body.id, day: body.day! } : { kind: 'stay', id: body.id };
    return this.approval.review(quote.toUpperCase(), draft, actor);
  }

  @Post('reviews/:id/apply')
  @Header('Cache-Control', 'no-store')
  apply(@Req() req: Request, @Param('quote') quote: string, @Param('id', ParseIntPipe) id: number, @Body() body?: { confirmed?: unknown }) {
    const actor = authorize(req, quote);
    if (!idValue(id) || body?.confirmed !== true) throw new BadRequestException('Confirm the reviewed quotation update.');
    return this.approval.apply(quote.toUpperCase(), id, actor);
  }

  @Get('history')
  @Header('Cache-Control', 'no-store')
  history(@Req() req: Request, @Param('quote') quote: string) {
    authorize(req, quote);
    return this.approval.history(quote.toUpperCase());
  }

  @Post('applications/:id/rollback')
  @Header('Cache-Control', 'no-store')
  rollback(@Req() req: Request, @Param('quote') quote: string, @Param('id', ParseIntPipe) id: number, @Body() body?: { confirmed?: unknown }) {
    const actor = authorize(req, quote);
    if (!idValue(id) || body?.confirmed !== true) throw new BadRequestException('Confirm restoring the previous quotation.');
    return this.approval.rollback(quote.toUpperCase(), id, actor);
  }
}
