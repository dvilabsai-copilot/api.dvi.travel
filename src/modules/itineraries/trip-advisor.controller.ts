import { BadRequestException, Body, Controller, ForbiddenException, Get, Header, NotFoundException, Param, ParseIntPipe, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { TripAdvisorService } from './services/trip-advisor.service';

type AdvisorRequest = { hostname: string; user?: { userId?: number; roleID?: number | string; role?: number | string; isImpersonating?: boolean } };

@ApiBearerAuth()
@ApiTags('Trip Advisor')
@Controller('itineraries/:quoteId/trip-advisor')
export class TripAdvisorController {
  constructor(private readonly advisor: TripAdvisorService) {}

  private authorize(req: AdvisorRequest, quoteId: string) {
    if (req.hostname !== 'staging.dvi.travel' && process.env.NODE_ENV === 'production') throw new NotFoundException();
    const actorId = Number(req.user?.userId);
    if (req.user?.isImpersonating || Number(req.user?.roleID ?? req.user?.role) !== 1 ||
        !Number.isSafeInteger(actorId) || actorId < 1) throw new ForbiddenException();
    if (!/^[a-z0-9-]{1,60}$/i.test(quoteId)) throw new BadRequestException('Invalid quote ID.');
    return actorId;
  }

  @Get('commitments')
  @Header('Cache-Control', 'no-store')
  commitments(@Param('quoteId') quoteId: string, @Req() req: AdvisorRequest) {
    this.authorize(req, quoteId);
    return this.advisor.commitments(quoteId.toUpperCase());
  }

  @Post()
  @Header('Cache-Control', 'no-store')
  recommend(@Param('quoteId') quoteId: string, @Body() body: { regenerate?: unknown } | undefined, @Req() req: AdvisorRequest) {
    const actorId = this.authorize(req, quoteId);
    if (body?.regenerate !== undefined && typeof body.regenerate !== 'boolean') throw new BadRequestException('Invalid regeneration option.');
    return this.advisor.recommend(quoteId.toUpperCase(), body?.regenerate === true, actorId);
  }

  @Get('runs/:runId')
  @Header('Cache-Control', 'no-store')
  audit(@Param('quoteId') quoteId: string, @Param('runId', ParseIntPipe) runId: number, @Req() req: AdvisorRequest) {
    this.authorize(req, quoteId);
    return this.advisor.audit(quoteId.toUpperCase(), runId);
  }
}
