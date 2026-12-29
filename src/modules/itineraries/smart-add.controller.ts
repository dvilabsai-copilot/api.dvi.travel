import { parseNight } from './services/elastic-night';
import { BadRequestException, Body, Controller, ForbiddenException, Get, Header, NotFoundException, Param, ParseIntPipe, Post, Put, Req } from '@nestjs/common';
import { PrismaService } from '../../prisma.service';
import { WholeTripService } from './services/whole-trip.service';
import { tripSettings } from './services/whole-trip-settings';
import { getRoleId, SystemRole } from '../auth/constants/system-role.constants';
import { ItineraryAccessService, type ItineraryViewer } from './services/itinerary-access.service';
import { approvalSmartAddEnabled, smartAddEnabled, staySmartAddEnabled } from './services/itinerary-approval-state';
import type { StayQuery } from './services/smart-stay';
import { parseStayRequest, type Consent, type StayRequest } from './services/smart-stay-options';
import type { ArrangementRequest } from './services/smart-arrangement';
import { SmartAddService, type Selection } from './services/smart-add.service';
import { ELASTIC_CONTRACT_VERSION } from './services/elastic-contract';
import { elasticSmartAddEnabled, parseElasticDiscard, parseElasticEvents, parseElasticOpen } from './services/elastic-draft';
import { parseElasticPreview, parseElasticQuickPick } from './services/elastic-preview';
import { parseElasticConfirm, parseElasticReview } from './services/elastic-approval';
import { parseElasticRecommendation } from './services/elastic-recommend';

type Request = { user?: ItineraryViewer & { userId?: number; isImpersonating?: boolean } };
const id = (n: number) => Number.isSafeInteger(n) && n > 0 && n <= 2147483647;
const validRetainedDays = (value: unknown) => value === undefined || (Array.isArray(value) && value.length <= 366 && value.every(id) && new Set(value).size === value.length);
const only = (body: object, keys: string[]) => body && typeof body === 'object' && !Array.isArray(body) &&
  Object.keys(body).every(k => keys.includes(k));
const roles: number[] = [SystemRole.ADMIN, SystemRole.STAFF, SystemRole.TRAVEL_EXPERT, SystemRole.ACCOUNTS,
  SystemRole.AGENT, SystemRole.VEHICLE_AGENT];

@Controller('itineraries/:planId')
export class SmartAddController {
  constructor(private readonly service: SmartAddService, private readonly access: ItineraryAccessService,
    private readonly trips?: WholeTripService) {}

  private async scope(req: Request, planId: number, routeId?: number) {
    if (!smartAddEnabled()) throw new NotFoundException();
    if (!id(planId) || (routeId !== undefined && !id(routeId))) throw new BadRequestException('Invalid quotation or day.');
    const actor = Number(req.user?.userId), role = getRoleId(req.user);
    if (!id(actor) || req.user?.isImpersonating || !roles.includes(role)) throw new ForbiddenException();
    await this.access.assertCanEditPlan(planId, req.user);
    return { planId, routeId: routeId!, actor, costs: [1,3,6,8].includes(role) };
  }

  @Get('smart-add')
  @Header('Cache-Control', 'private, no-store')
  async capability(@Req() req: Request, @Param('planId', ParseIntPipe) plan: number) {
    if (!smartAddEnabled()) return { enabled: false };
    const { actor, costs } = await this.scope(req, plan);
    const result = await this.service.capability(plan, actor);
    return { ...result, ...(this.trips && { wholeTrip: await this.trips.enabled() }),
      ...(staySmartAddEnabled() && { staySmartAddV2: true }),
      ...(elasticSmartAddEnabled() && { elasticSmartAddV3: ELASTIC_CONTRACT_VERSION, ...(costs && { elasticUsage: true }) }) };
  }

  @Get('routes/:routeId/smart-add/elastic/usage')
  @Header('Cache-Control', 'private, no-store')
  async elasticUsage(@Req() req: Request, @Param('planId', ParseIntPipe) plan: number, @Param('routeId', ParseIntPipe) route: number) {
    if (!elasticSmartAddEnabled()) throw new NotFoundException();
    const scope = await this.scope(req, plan, route);
    if (!scope.costs) throw new ForbiddenException();
    return this.service.elasticUsage(scope);
  }

  @Post('routes/:routeId/smart-add/elastic/night')
  @Header('Cache-Control', 'private, no-store')
  async night(@Req() req: Request, @Param('planId', ParseIntPipe) plan: number,
    @Param('routeId', ParseIntPipe) route: number, @Body() body: unknown) {
    const scope = await this.scope(req,plan,route);
    if (!scope.costs) throw new ForbiddenException();
    this.access.assertVehicleAgentHotelMutation(req.user);
    return this.service.night(scope,parseNight(body));
  }

  @Post('routes/:routeId/smart-add/elastic/night/:child/:operation/undo')
  @Header('Cache-Control', 'private, no-store')
  async reverseNight(@Req() req: Request, @Param('planId', ParseIntPipe) plan: number,
    @Param('routeId', ParseIntPipe) route: number, @Param('child', ParseIntPipe) child: number,
    @Param('operation') operation: string, @Body() body: {confirmed:boolean}) {
    if (!only(body,['confirmed']) || body.confirmed !== true) throw new BadRequestException('Confirm undo.');
    const childScope = await this.scope(req,child,route);
    this.access.assertVehicleAgentHotelMutation(req.user);
    await this.access.assertCanViewPlan(plan, req.user);
    return this.service.reverseNight({...childScope,planId:plan},operation,child);
  }

  @Get('routes/:routeId/smart-add/elastic/saved-map')
  @Header('Cache-Control', 'private, no-store')
  async elasticSavedMap(@Req() req: Request, @Param('planId', ParseIntPipe) plan: number, @Param('routeId', ParseIntPipe) route: number) {
    if (!elasticSmartAddEnabled()) throw new NotFoundException();
    return this.service.elasticSavedMap(await this.scope(req, plan, route));
  }

  @Get('routes/:routeId/smart-add/elastic/previews/:previewId/detours/:dayRouteId/:venueId')
  @Header('Cache-Control', 'private, no-store')
  async elasticDetour(@Req() req: Request, @Param('planId', ParseIntPipe) plan: number, @Param('routeId', ParseIntPipe) route: number,
    @Param('previewId') previewId: string, @Param('dayRouteId', ParseIntPipe) dayRoute: number,
    @Param('venueId', ParseIntPipe) venueId: number) {
    if (!elasticSmartAddEnabled()) throw new NotFoundException();
    if (!id(dayRoute) || !id(venueId)) throw new BadRequestException('Invalid day or hotspot.');
    return this.service.elasticDetour(await this.scope(req, plan, route), previewId, dayRoute, venueId);
  }

  @Post('routes/:routeId/smart-add/elastic/open')
  @Header('Cache-Control', 'private, no-store')
  async elasticOpen(@Req() req: Request, @Param('planId', ParseIntPipe) plan: number,
    @Param('routeId', ParseIntPipe) route: number, @Body() body: unknown) {
    if (!elasticSmartAddEnabled()) throw new NotFoundException();
    return this.service.elasticOpen(await this.scope(req, plan, route), parseElasticOpen(body));
  }

  @Post('routes/:routeId/smart-add/elastic/drafts/:id/events')
  @Header('Cache-Control', 'private, no-store')
  async elasticEvents(@Req() req: Request, @Param('planId', ParseIntPipe) plan: number,
    @Param('routeId', ParseIntPipe) route: number, @Param('id') id: string, @Body() body: unknown) {
    if (!elasticSmartAddEnabled()) throw new NotFoundException();
    return this.service.elasticMutate(await this.scope(req, plan, route), id, parseElasticEvents(body));
  }

  @Post('routes/:routeId/smart-add/elastic/drafts/:id/discard')
  @Header('Cache-Control', 'private, no-store')
  async elasticDiscard(@Req() req: Request, @Param('planId', ParseIntPipe) plan: number,
    @Param('routeId', ParseIntPipe) route: number, @Param('id') id: string, @Body() body: unknown) {
    if (!elasticSmartAddEnabled()) throw new NotFoundException();
    return this.service.elasticMutate(await this.scope(req, plan, route), id, parseElasticDiscard(body));
  }

  @Post('routes/:routeId/smart-add/elastic/drafts/:id/preview')
  @Header('Cache-Control', 'private, no-store')
  async elasticPreview(@Req() req: Request, @Param('planId', ParseIntPipe) plan: number,
    @Param('routeId', ParseIntPipe) route: number, @Param('id') id: string, @Body() body: unknown) {
    if (!elasticSmartAddEnabled()) throw new NotFoundException();
    return this.service.elasticPreview(await this.scope(req, plan, route), id, parseElasticPreview(body));
  }

  @Post('routes/:routeId/smart-add/elastic/drafts/:id/quick-pick')
  @Header('Cache-Control', 'private, no-store')
  async elasticQuickPick(@Req() req: Request, @Param('planId', ParseIntPipe) plan: number,
    @Param('routeId', ParseIntPipe) route: number, @Param('id') id: string, @Body() body: unknown) {
    if (!elasticSmartAddEnabled()) throw new NotFoundException();
    return this.service.elasticQuickPick(await this.scope(req, plan, route), id, parseElasticQuickPick(body));
  }

  @Post('routes/:routeId/smart-add/elastic/options/:id/review')
  @Header('Cache-Control', 'private, no-store')
  async elasticReview(@Req() req: Request, @Param('planId', ParseIntPipe) plan: number,
    @Param('routeId', ParseIntPipe) route: number, @Param('id') id: string, @Body() body: unknown) {
    if (!elasticSmartAddEnabled()) throw new NotFoundException();
    return this.service.elasticReview(await this.scope(req, plan, route), id, parseElasticReview(body));
  }

  @Post('routes/:routeId/smart-add/elastic/drafts/:id/recommend')
  @Header('Cache-Control', 'private, no-store')
  async elasticRecommend(@Req() req: Request, @Param('planId', ParseIntPipe) plan: number,
    @Param('routeId', ParseIntPipe) route: number, @Param('id') id: string, @Body() body: unknown) {
    if (!elasticSmartAddEnabled()) throw new NotFoundException();
    return this.service.elasticRecommend(await this.scope(req, plan, route), id, parseElasticRecommendation(body));
  }

  @Post('routes/:routeId/smart-add/elastic/reviews/:id/confirm')
  @Header('Cache-Control', 'private, no-store')
  async elasticConfirm(@Req() req: Request, @Param('planId', ParseIntPipe) plan: number,
    @Param('routeId', ParseIntPipe) route: number, @Param('id') id: string, @Body() body: unknown) {
    if (!elasticSmartAddEnabled()) throw new NotFoundException();
    return this.service.elasticConfirm(await this.scope(req, plan, route), id, parseElasticConfirm(body));
  }

  @Post('routes/:routeId/smart-add/stay/suggestions')
  @Header('Cache-Control', 'private, no-store')
  async staySuggestions(@Req() req: Request, @Param('planId', ParseIntPipe) plan: number,
    @Param('routeId', ParseIntPipe) route: number, @Body() body: StayQuery) {
    if (!staySmartAddEnabled()) throw new NotFoundException();
    const scope = await this.scope(req, plan, route);
    if (!only(body, ['mode', 'sessionId', 'offset', 'limit', 'search']) ||
      (body.mode !== undefined && body.mode !== 'day' && body.mode !== 'stay') ||
      (body.sessionId !== undefined && !id(body.sessionId)) ||
      (body.offset !== undefined && body.offset !== 0 && (!id(body.offset) || !body.sessionId)) ||
      (body.limit !== undefined && (!id(body.limit) || body.limit > 50)) ||
      (body.search !== undefined && (typeof body.search !== 'string' || body.search.length > 80))) {
      throw new BadRequestException('Invalid stay or page selection.');
    }
    return this.service.staySuggestions(scope, body);
  }

  @Post('routes/:routeId/smart-add/stay/options')
  @Header('Cache-Control', 'private, no-store')
  async stayOptions(@Req() req: Request, @Param('planId', ParseIntPipe) plan: number,
    @Param('routeId', ParseIntPipe) route: number, @Body() body: StayRequest) {
    if (!staySmartAddEnabled()) throw new NotFoundException();
    return this.service.stayOptions(await this.scope(req,plan,route),parseStayRequest(body));
  }

  @Post('routes/:routeId/smart-add/stay/options/:optionId/review')
  @Header('Cache-Control', 'private, no-store')
  async stayReview(@Req() req: Request, @Param('planId', ParseIntPipe) plan: number,
    @Param('routeId', ParseIntPipe) route: number, @Param('optionId') option: string,
    @Body() body: { sessionId: number; requestVersion: number }) {
    if (!staySmartAddEnabled()) throw new NotFoundException();
    const scope = await this.scope(req,plan,route);
    if (!only(body,['sessionId','requestVersion']) || !id(body.sessionId) || !id(body.requestVersion)) {
      throw new BadRequestException('Review one of the displayed options.');
    }
    return this.service.stayReview(scope,option,body.sessionId,body.requestVersion);
  }

  @Post('whole-trip/preview')
  @Header('Cache-Control', 'private, no-store')
  async wholeTrip(@Req() req: Request, @Param('planId', ParseIntPipe) plan: number,
    @Body() body: { requestedId?: number; flexible?: boolean; retainedDays?: number[] }) {
    if (!approvalSmartAddEnabled()) throw new NotFoundException();
    const scope = await this.scope(req, plan);
    if (!this.trips || !await this.trips.enabled()) throw new NotFoundException();
    if (!only(body, ['requestedId', 'flexible', 'retainedDays']) || (body.requestedId !== undefined && !id(body.requestedId)) ||
        (body.flexible !== undefined && typeof body.flexible !== 'boolean') || !validRetainedDays(body.retainedDays)) throw new BadRequestException('Invalid preview options.');
    return this.trips.preview(plan, { ...body, costs: scope.costs, admin: getRoleId(req.user) === SystemRole.ADMIN }, scope.actor);
  }

  @Post('whole-trip/apply')
  @Header('Cache-Control', 'private, no-store')
  async applyWholeTrip(@Req() req: Request, @Param('planId', ParseIntPipe) plan: number,
    @Body() body: { fingerprint: string; proposalHash: string; day: number;
      requestedId?: number; approvedRemovals: number[]; flexible?: boolean; confirmedFlexible?: boolean; retainedDays?: number[] }) {
    if (!approvalSmartAddEnabled()) throw new NotFoundException();
    const scope = await this.scope(req, plan);
    if (!this.trips || !await this.trips.enabled()) throw new NotFoundException();
    const hash = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
    if (!only(body, ['fingerprint','proposalHash','day','requestedId','approvedRemovals','flexible','confirmedFlexible','retainedDays']) ||
        !hash(body.fingerprint) || !hash(body.proposalHash) || !id(body.day) || !validRetainedDays(body.retainedDays) ||
        (body.flexible !== undefined && typeof body.flexible !== 'boolean') ||
        (body.confirmedFlexible !== undefined && typeof body.confirmedFlexible !== 'boolean') ||
        (!!body.flexible !== !!body.confirmedFlexible) ||
        (body.requestedId !== undefined && !id(body.requestedId)) ||
        !Array.isArray(body.approvedRemovals) || body.approvedRemovals.length > 100 ||
        body.approvedRemovals.some(value => !id(value)) ||
        new Set(body.approvedRemovals).size !== body.approvedRemovals.length)
      throw new BadRequestException('Review the latest proposed route and removals before saving.');
    return this.trips.apply(plan, { ...body, costs: scope.costs,
      admin: getRoleId(req.user) === SystemRole.ADMIN }, scope.actor);
  }

  @Post('routes/:routeId/smart-add/suggestions')
  @Header('Cache-Control', 'private, no-store')
  async suggestions(@Req() req: Request, @Param('planId', ParseIntPipe) plan: number, @Param('routeId', ParseIntPipe) route: number,
    @Body() body: { targetCount?: number; maxCandidates?: number }) {
    const scope = await this.scope(req, plan, route);
    const { targetCount = 4, maxCandidates = 8 } = body ?? {};
    if (!only(body, ['targetCount','maxCandidates']) || ![4,5].includes(targetCount) || !id(maxCandidates) || maxCandidates > 8)
      throw new BadRequestException('Pick four or five from up to eight suggestions.');
    return this.service.suggestions(scope, targetCount, maxCandidates);
  }

  @Post('routes/:routeId/smart-add/alternatives')
  @Header('Cache-Control', 'private, no-store')
  async alternatives(@Req() req: Request, @Param('planId', ParseIntPipe) plan: number, @Param('routeId', ParseIntPipe) route: number,
    @Body() body: { sessionId: number }) {
    const scope = await this.scope(req,plan,route);
    if (!only(body,['sessionId']) || !id(body.sessionId)) throw new BadRequestException('Refresh suggestions.');
    return this.service.alternatives(scope,body.sessionId);
  }

  @Post('routes/:routeId/smart-add/arrange')
  @Header('Cache-Control', 'private, no-store')
  async arrange(@Req() req: Request, @Param('planId', ParseIntPipe) plan: number, @Param('routeId', ParseIntPipe) route: number,
    @Body() body: ArrangementRequest) {
    const scope = await this.scope(req,plan,route);
    const ids = body?.selectedHotspotIds;
    if (!only(body,['sessionId','requestVersion','selectedHotspotIds','release','across']) ||
      !id(body.sessionId) || !id(body.requestVersion) || typeof body.across!=='boolean' ||
      !Array.isArray(ids) || !ids.length || ids.length>8 || !ids.every(id) || new Set(ids).size!==ids.length ||
      !Array.isArray(body.release) || body.release.length>14 || !body.release.every(id) ||
      new Set(body.release).size!==body.release.length) throw new BadRequestException('Select up to eight distinct stops.');
    return this.service.arrange(scope,body);
  }

  @Post('routes/:routeId/smart-add/preview')
  @Header('Cache-Control', 'private, no-store')
  async preview(@Req() req: Request, @Param('planId', ParseIntPipe) plan: number, @Param('routeId', ParseIntPipe) route: number,
    @Body() body: Selection) {
    const scope = await this.scope(req, plan, route);
    const ids = body?.selectedHotspotIds;
    if (!only(body, ['sessionId','selectedHotspotIds','requestVersion']) || !id(body.sessionId) || !id(body.requestVersion) ||
      !Array.isArray(ids) || !ids.length || ids.length > 8 || !ids.every(id) || new Set(ids).size !== ids.length)
      throw new BadRequestException('Select one to eight different suggestions.');
    return this.service.preview(scope, body);
  }

  @Post('routes/:routeId/smart-add/reviews/:reviewId/confirm')
  @Header('Cache-Control', 'private, no-store')
  async confirm(@Req() req: Request, @Param('planId', ParseIntPipe) plan: number, @Param('routeId', ParseIntPipe) route: number,
    @Param('reviewId', ParseIntPipe) review: number, @Body() body: { confirmed: boolean; approvedRemovals?: number[]; consent?: Consent }) {
    const scope = await this.scope(req, plan, route);
    if (!id(review) || !only(body, ['confirmed','approvedRemovals','consent']) || body.confirmed !== true ||
      (body.consent !== undefined && (!only(body.consent,['optionId','included','moves']) ||
        typeof body.consent.optionId !== 'string' || !/^\d{1,10}-\d{1,3}$/.test(body.consent.optionId) ||
        !Array.isArray(body.consent.included) || !body.consent.included.every(id) || body.consent.included.length > 5 ||
        !Array.isArray(body.consent.moves) || body.consent.moves.length > 168 ||
        !body.consent.moves.every(m => only(m,['rowId','to']) && id(m.rowId) && id(m.to)))) ||
      (body.approvedRemovals!==undefined && (!Array.isArray(body.approvedRemovals) || !body.approvedRemovals.every(id)))) throw new BadRequestException('Confirm this review.');
    return this.service.commit(scope, review, false, body.approvedRemovals, body.consent);
  }

  @Post('routes/:routeId/smart-add/applications/:applicationId/undo')
  @Header('Cache-Control', 'private, no-store')
  async undo(@Req() req: Request, @Param('planId', ParseIntPipe) plan: number, @Param('routeId', ParseIntPipe) route: number,
    @Param('applicationId', ParseIntPipe) application: number, @Body() body: { confirmed: boolean }) {
    const scope = await this.scope(req, plan, route);
    if (!id(application) || !only(body, ['confirmed']) || body.confirmed !== true) throw new BadRequestException('Confirm undo.');
    return this.service.commit(scope, application, true);
  }
}

@Controller('itineraries/whole-trip/settings')
export class WholeTripSettingsController {
  constructor(private readonly db: PrismaService) {}

  private admin(req: Request) {
    if (!approvalSmartAddEnabled()) throw new NotFoundException();
    const actor = Number(req.user?.userId);
    if (!id(actor) || req.user?.isImpersonating || getRoleId(req.user) !== SystemRole.ADMIN) throw new ForbiddenException();
    return actor;
  }

  @Get('global')
  @Header('Cache-Control', 'private, no-store')
  global(@Req() req: Request) {
    this.admin(req);
    return tripSettings(this.db);
  }

  @Put('global')
  updateGlobal(@Req() req: Request, @Body() body: unknown) {
    return tripSettings(this.db, this.admin(req), undefined, body);
  }

  @Get('hotspot/:id')
  @Header('Cache-Control', 'private, no-store')
  hotspot(@Req() req: Request, @Param('id', ParseIntPipe) hotspotId: number) {
    this.admin(req);
    return tripSettings(this.db, undefined, hotspotId);
  }

  @Put('hotspot/:id')
  updateHotspot(@Req() req: Request, @Param('id', ParseIntPipe) hotspotId: number, @Body() body: unknown) {
    return tripSettings(this.db, this.admin(req), hotspotId, body);
  }
}
