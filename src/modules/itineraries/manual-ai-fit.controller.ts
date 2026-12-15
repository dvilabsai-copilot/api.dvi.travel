import { BadRequestException, Body, Controller, ForbiddenException, Get, Header, NotFoundException, Param, ParseIntPipe, Post, Req } from '@nestjs/common';
import { ItineraryAccessService, type ItineraryViewer } from './services/itinerary-access.service';
import { manualAiFitEnabled } from './services/itinerary-approval-state';
import { ManualAiFitService } from './services/manual-ai-fit.service';

type Request = { user?: ItineraryViewer & { userId?: number; isImpersonating?: boolean } };
@Controller('itineraries/:planId/manual-ai-fit')
export class ManualAiFitController {
  constructor(private readonly fit: ManualAiFitService, private readonly access: ItineraryAccessService) {}
  private async actor(req: Request, planId: number) {
    if (!manualAiFitEnabled()) throw new NotFoundException();
    if (!req.user?.userId || req.user.isImpersonating) throw new ForbiddenException();
    await this.access.assertCanEditPlan(planId, req.user);
    return Number(req.user.userId);
  }

  @Post('routes/:routeId/preview')
  @Header('Cache-Control', 'no-store')
  async preview(@Req() req: Request, @Param('planId', ParseIntPipe) plan: number, @Param('routeId', ParseIntPipe) route: number,
    @Body() body: { selectedHotspotId?: number; admission?: unknown }) {
    return this.fit.preview(plan, route, Number(body?.selectedHotspotId), await this.actor(req, plan), body?.admission);
  }

  @Get('reviews/:id/road-map')
  @Header('Cache-Control', 'no-store')
  async roadMap(@Req() req: Request, @Param('planId', ParseIntPipe) plan: number, @Param('id', ParseIntPipe) review: number) {
    return this.fit.roadMap(plan, review, await this.actor(req, plan));
  }

  @Post('reviews/:id/confirm')
  @Header('Cache-Control', 'no-store')
  async confirm(@Req() req: Request, @Param('planId', ParseIntPipe) plan: number, @Param('id', ParseIntPipe) review: number,
    @Body() body: { confirmed?: boolean; acknowledgeReplacement?: boolean; acknowledgeDetour?: boolean }) {
    if (body?.confirmed !== true) throw new BadRequestException('Confirm the reviewed route.');
    return this.fit.confirm(plan, review, await this.actor(req, plan), body.acknowledgeReplacement === true, body.acknowledgeDetour === true);
  }
}
