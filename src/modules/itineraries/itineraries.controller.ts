import { OnlineHotelCheckoutService } from './services/online-hotel-checkout.service';
import { authorizeWalletActor } from '../auth/booking-wallet.policy';
// FILE: src/itineraries/itineraries.controller.ts
// Fixes Prisma error by:
// 1) Moving @Get(':id') to the VERY END (so it wont swallow /customer-info, /confirmed, etc.)
// 2) Enforcing numeric :id with ParseIntPipe (so "confirmed" never becomes NaN)
// 3) Importing Request type correctly (your file used Request without import)

import {
  Body,
  Controller,
  Param,
  Post,
  Get,
  Patch,
  Query,
  Req,
  Delete,
  Res,
  ParseIntPipe,
Logger,
  BadRequestException,
  Header,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import {
  ApiBody,
  ApiExtraModels,
  ApiOperation,
  ApiQuery,
  ApiTags,
  ApiBearerAuth,
  ApiParam,
  ApiOkResponse,
} from '@nestjs/swagger';
import {
  CreateItineraryDto,
  CreatePlanDto,
  CreateRouteDto,
  CreateTravellerDto,
  CreateVehicleDto,
} from './dto/create-itinerary.dto';
import { TransportEarlyArrivalOption } from './transport-early-arrival';
import { LatestItineraryQueryDto } from './dto/latest-itinerary-query.dto';
import { ConfirmQuotationDto } from './dto/confirm-quotation.dto';
import { CancelItineraryDto } from './dto/cancel-itinerary.dto';
import { CancelHotelVouchersDto } from './dto/cancel-hotel-vouchers.dto';
import {
  GetHotelRoomCategoriesDto,
  UpdateRoomCategoryDto,
  UpdateRoomCategoriesDto,
  HotelRoomCategoriesListResponseDto,
} from './dto/hotel-room-selection.dto';
import { ItinerariesService } from './itineraries.service';
import { isTboBatchBooking } from '../hotels/utils/tbo-complete-batch-validation.util';
import { ItineraryDetailsService } from './itinerary-details.service';
import {
  ItineraryHotelDetailsResponseDto,
  ItineraryHotelRoomDetailsResponseDto,
} from './itinerary-hotel-details.service';
import {
  HotelArrivalPolicyRequestDto,
  HotelArrivalPolicyResponseDto,
} from './dto/hotel-arrival-policy.dto';
import { StayExtensionPreviewDto } from './dto/stay-extension-preview.dto';
import { ItineraryHotelDetailsService } from './itinerary-hotel-details.service';
import { ItineraryHotelDetailsTboService } from './itinerary-hotel-details-tbo.service';
import { HotelAvailabilitySnapshotService } from './services/hotel-availability-snapshot.service';
import { ItineraryExportService } from './itinerary-export.service';
import { HotelVoucherService, AddCancellationPolicyDto, CreateVoucherDto } from './hotel-voucher.service';
import {
  VehicleVoucherService,
  AddVehicleCancellationPolicyDto,
  CreateVehicleVoucherDto,
  UpdateVehicleVoucherConfirmationDto,
} from './vehicle-voucher.service';
import { ArrivalHotelPolicyService } from './services/arrival-hotel-policy.service';
import { Public } from '../../auth/public.decorator';
import { Response, Request } from 'express';
import { RouteSuggestionsService } from './route-suggestions.service';
import { RouteSuggestionsV2Service } from './route-suggestions-v2.service';
import { ItineraryClipboardService } from './itinerary-clipboard.service';
import { ItineraryPdfService } from './itinerary-pdf.service';
import { ItineraryBookingConfirmationEmailNotifierService } from './services/itinerary-booking-confirmation-email-notifier.service';
import { HotelStayBlockValidationService } from './services/hotel-stay-block-validation.service';
import { SameCityCrossDayOptimizerService } from './services/same-city-cross-day-optimizer.service';
import { SupplierVoucherService } from './services/supplier-voucher.service';
import { ItineraryAccessService } from './services/itinerary-access.service';
import { ItineraryAutomaticOptimizationService } from './services/itinerary-automatic-optimization.service';
import { itineraryAutomaticOptimizationEnabled, smartAddEnabled } from './services/itinerary-approval-state';
import { SystemRole as SavedLegRole, getRoleId as getSavedLegRole, isLegacyTravelExpertUser as isSavedLegLegacyTE } from '../auth/constants/system-role.constants';
import { isAgentRole } from './utils/itinerary-cost-visibility.util';
import { isHotelDropdownBookable } from './utils/hotel-dropdown-bookability.util';
import { canDownloadHotelProfitInvoice } from './services/confirmed-hotel-profit-invoice-data';
import { HotelBlockingService } from './services/hotel-blocking.service';
import { parseNightEdit } from './services/elastic-night';
import { SmartAddService } from './services/smart-add.service';

@ApiTags('Itineraries')
@ApiBearerAuth()
@ApiExtraModels(
  CreateItineraryDto,
  CreatePlanDto,
  CreateRouteDto,
  CreateVehicleDto,
  CreateTravellerDto,
)
@Controller('itineraries')
export class ItinerariesController {
  private logger = new Logger('ItinerariesController');

  private memorySnapshot() {
    if (!['1', 'true', 'yes', 'on'].includes(String(process.env.PERF_MEMORY_LOG || '').trim().toLowerCase())) {
      return undefined;
    }

    const memory = process.memoryUsage();
    return {
      rssMb: Math.round((memory.rss / 1024 / 1024) * 100) / 100,
      heapUsedMb: Math.round((memory.heapUsed / 1024 / 1024) * 100) / 100,
      heapTotalMb: Math.round((memory.heapTotal / 1024 / 1024) * 100) / 100,
      externalMb: Math.round((memory.external / 1024 / 1024) * 100) / 100,
    };
  }

  constructor(
    private readonly svc: ItinerariesService,
    private readonly onlineHotelCheckout: OnlineHotelCheckoutService,
    private readonly detailsService: ItineraryDetailsService,
    private readonly hotelDetailsService: ItineraryHotelDetailsService,
    private readonly hotelDetailsTboService: ItineraryHotelDetailsTboService,
    private readonly hotelAvailabilitySnapshotService: HotelAvailabilitySnapshotService,
    private readonly exportService: ItineraryExportService,
    private readonly routeSuggestionsService: RouteSuggestionsService,
    private readonly routeSuggestionsV2Service: RouteSuggestionsV2Service,
    private readonly hotelVoucherService: HotelVoucherService,
    private readonly vehicleVoucherService: VehicleVoucherService,
   private readonly clipboardService: ItineraryClipboardService,
private readonly arrivalHotelPolicyService: ArrivalHotelPolicyService,
private readonly itineraryPdfService: ItineraryPdfService,
private readonly bookingConfirmationEmailNotifier: ItineraryBookingConfirmationEmailNotifierService,
private readonly hotelStayBlockValidationService: HotelStayBlockValidationService,
private readonly sameCityCrossDayOptimizerService: SameCityCrossDayOptimizerService,
private readonly itineraryAccessService: ItineraryAccessService,
    private readonly supplierVoucherService: SupplierVoucherService,
private readonly hotelBlockingService: HotelBlockingService,
private readonly automaticOptimization: ItineraryAutomaticOptimizationService,
private readonly smartAddService: SmartAddService,
  ) {}

  private parseClipboardGroupTypes(query: Record<string, any>): number[] {
    const collect = (value: unknown): number[] => {
      if (Array.isArray(value)) {
        return value.map((v) => Number(v)).filter((v) => Number.isInteger(v));
      }
      if (value === undefined || value === null || value === '') {
        return [];
      }
      return [Number(value)].filter((v) => Number.isInteger(v));
    };

    const groupTypeValues = collect(query.groupType);
    const recommendedValues = [
      ...collect(query.recommended1),
      ...collect(query.recommended2),
      ...collect(query.recommended3),
      ...collect(query.recommended4),
    ];

    const combined = [...groupTypeValues, ...recommendedValues];
    const unique = Array.from(new Set(combined));

    return unique.filter((v) => v >= 1 && v <= 4);
  }

  private denyItineraryAccess(redirectTo: string): never {
    throw new ForbiddenException({
      message: 'You are not authorized to access this itinerary.',
      redirectTo,
    });
  }

  @Get('clipboard/:quoteId')
  @ApiOperation({
    summary: 'Generate clipboard HTML for recommended mode',
    description: 'PHP-parity clipboard output for recommended itinerary content',
  })
  async getClipboardRecommended(
    @Param('quoteId') quoteId: string,
    @Query() query: Record<string, any>,
    @Req() req: Request,
  ) {
const access = await this.itineraryAccessService.getQuoteAccessDecision(
  quoteId,
  (req as any).user,
  true, // Allow shared draft viewing for Staff and Travel Experts
);
if (!access.exists || !access.allowed) return this.denyItineraryAccess(access.redirectTo || '/latest-itinerary');

    const groupTypes = this.parseClipboardGroupTypes(query);
    return this.clipboardService.generateClipboardByQuoteId(
      quoteId,
      'recommended',
      groupTypes,
    );
  }

  @Get('clipboard-highlights/:quoteId')
  @ApiOperation({
    summary: 'Generate clipboard HTML for highlights mode',
    description: 'PHP-parity clipboard output for highlights itinerary content',
  })
  async getClipboardHighlights(
    @Param('quoteId') quoteId: string,
    @Query() query: Record<string, any>,
    @Req() req: Request,
  ) {
  const access = await this.itineraryAccessService.getQuoteAccessDecision(
  quoteId,
  (req as any).user,
  true, // Allow shared draft viewing for Travel Experts
);
    if (!access.exists || !access.allowed) {
      return this.denyItineraryAccess(access.redirectTo || '/latest-itinerary');
    }

    const groupTypes = this.parseClipboardGroupTypes(query);
    return this.clipboardService.generateClipboardByQuoteId(
      quoteId,
      'highlights',
      groupTypes,
    );
  }

  @Get('clipboard-para/:quoteId')
  @ApiOperation({
    summary: 'Generate clipboard HTML for paragraph mode',
    description: 'PHP-parity clipboard output for paragraph itinerary content',
  })
  async getClipboardPara(
    @Param('quoteId') quoteId: string,
    @Query() query: Record<string, any>,
    @Req() req: Request,
  ) {
    const access = await this.itineraryAccessService.getQuoteAccessDecision(
      quoteId,
      (req as any).user,
    );
    if (!access.exists || !access.allowed) {
      return this.denyItineraryAccess(access.redirectTo || '/latest-itinerary');
    }

    const groupTypes = this.parseClipboardGroupTypes(query);
    return this.clipboardService.generateClipboardByQuoteId(
      quoteId,
      'para',
      groupTypes,
    );
  }

  @Post('route-optimization/preview')
  @ApiOperation({
    summary:
      'Preview the best route alternatives without saving the itinerary',

    description:
      'Keeps arrival and departure fixed, preserves every itinerary day, and returns up to three scored route alternatives.',
  })
  @ApiBody({
    type: CreateItineraryDto,
  })
  async previewRouteOptimization(
    @Body()
    dto: CreateItineraryDto,
  ) {
    return this.svc
      .previewRouteOptimization(
        dto,
      );
  }

  @Post()
  @ApiOperation({
    summary:
      'Create OR Update plan + routes + vehicles + travellers (NO hotspots yet). Use plan.itinerary_plan_id for update.',
  })
  @ApiQuery({
    name: 'type',
    required: false,
    description: 'Optional: "itineary_basic_info_with_optimized_route" to optimize route order before saving',
    example: 'itineary_basic_info_with_optimized_route',
    type: String,
  })
  @ApiBody({
    type: CreateItineraryDto,
    examples: {
      create: {
        summary: 'Create (no ids)',
        value: {
          plan: {
            agent_id: 126,
            staff_id: 0,
            location_id: 0,
            arrival_point: 'Chennai International Airport',
            departure_point: 'Pondicherry',
            itinerary_preference: 3,
            itinerary_type: 2,
            preferred_hotel_category: [13],
            hotel_facilities: ['24hr-business-center', '24hr-checkin'],
            trip_start_date: '2025-11-29T12:00:00+05:30',
            trip_end_date: '2025-12-01T12:00:00+05:30',
            pick_up_date_and_time: '2025-11-29T12:00:00+05:30',
            arrival_type: 1,
            departure_type: 1,
            no_of_nights: 2,
            no_of_days: 3,
            budget: 15000,
            entry_ticket_required: 0,
            guide_for_itinerary: 0,
            nationality: 101,
            food_type: 1,
            adult_count: 2,
            child_count: 0,
            infant_count: 0,
            special_instructions: '',
          },
          routes: [
            {
              location_name: 'Chennai International Airport',
              next_visiting_location: 'Chennai',
              itinerary_route_date: '2025-11-29T00:00:00+05:30',
              no_of_days: 1,
              no_of_km: '',
              direct_to_next_visiting_place: 1,
              via_route: '',
              via_routes: [
                {
                  itinerary_via_location_ID: 101,
                  itinerary_via_location_name: 'Mahabalipuram',
                },
              ],
            },
            {
              location_name: 'Chennai',
              next_visiting_location: 'Pondicherry',
              itinerary_route_date: '2025-11-30T00:00:00+05:30',
              no_of_days: 2,
              no_of_km: '',
              direct_to_next_visiting_place: 1,
              via_route: '',
            },
            {
              location_name: 'Pondicherry',
              next_visiting_location: 'Pondicherry',
              itinerary_route_date: '2025-12-01T00:00:00+05:30',
              no_of_days: 3,
              no_of_km: '',
              direct_to_next_visiting_place: 1,
              via_route: '',
            },
          ],
          vehicles: [{ vehicle_type_id: 20, vehicle_count: 1 }],
          travellers: [
            { room_id: 1, traveller_type: 1 },
            { room_id: 1, traveller_type: 1 },
          ],
        },
      },

      update: {
        summary:
          'Update (PHP-like hidden IDs): plan.itinerary_plan_id + routes[].itinerary_route_id + vehicles[].vehicle_details_id',
        value: {
          plan: {
 itinerary_plan_id: 28230, // <-- UPDATE EXISTING PLAN
            agent_id: 126,
            staff_id: 0,
            location_id: 0,
            arrival_point: 'Chennai International Airport',
            departure_point: 'Pondicherry',
            itinerary_preference: 3,
            itinerary_type: 2,
            preferred_hotel_category: [13],
            hotel_facilities: ['24hr-business-center', '24hr-checkin'],
            trip_start_date: '2025-11-29T12:00:00+05:30',
            trip_end_date: '2025-12-01T12:00:00+05:30',
            pick_up_date_and_time: '2025-11-29T12:00:00+05:30',
            arrival_type: 1,
            departure_type: 1,
            no_of_nights: 2,
            no_of_days: 3,
            budget: 15000,
            entry_ticket_required: 0,
            guide_for_itinerary: 0,
            nationality: 101,
            food_type: 1,
            adult_count: 2,
            child_count: 0,
            infant_count: 0,
            special_instructions: '',
          },
          routes: [
            {
 itinerary_route_id: 19, // <-- UPDATE EXISTING ROUTE
              location_name: 'Chennai International Airport',
              next_visiting_location: 'Chennai',
              itinerary_route_date: '2025-11-29T00:00:00+05:30',
              no_of_days: 1,
              no_of_km: '',
              direct_to_next_visiting_place: 1,
              via_route: '',
              via_routes: [
                {
                  itinerary_via_location_ID: 101,
                  itinerary_via_location_name: 'Mahabalipuram',
                },
              ],
            },
            {
 itinerary_route_id: 20, // <-- UPDATE EXISTING ROUTE
              location_name: 'Chennai',
              next_visiting_location: 'Pondicherry',
              itinerary_route_date: '2025-11-30T00:00:00+05:30',
              no_of_days: 2,
              no_of_km: '',
              direct_to_next_visiting_place: 1,
              via_route: '',
            },
            {
 itinerary_route_id: 21, // <-- UPDATE EXISTING ROUTE
              location_name: 'Pondicherry',
              next_visiting_location: 'Pondicherry',
              itinerary_route_date: '2025-12-01T00:00:00+05:30',
              no_of_days: 3,
              no_of_km: '',
              direct_to_next_visiting_place: 1,
              via_route: '',
            },
          ],
          vehicles: [
            {
 vehicle_details_id: 19879, // <-- UPDATE EXISTING VEHICLE ROW
              vehicle_type_id: 1,
              vehicle_count: 1,
            },
          ],
          travellers: [
            { room_id: 1, traveller_type: 1 },
            { room_id: 1, traveller_type: 1 },
          ],
        },
      },
    },
  })
  async createPlan(
    @Body() dto: CreateItineraryDto,
    @Query('type') type?: string,
    @Req() req?: Request,
  ) {
    if (dto.smartAddExtraNight !== undefined) {
      if (!smartAddEnabled()) throw new NotFoundException();
      const input = parseNightEdit(dto.smartAddExtraNight);
      const user = req?.user as (Parameters<ItineraryAccessService['assertCanEditPlan']>[1] &
        { userId?: number; isImpersonating?: boolean }) | undefined;
      const actor = Number(user?.userId);
      const costs = [1, 3, 6, 8].includes(Number(getSavedLegRole(user)));
      if (!Number.isSafeInteger(actor) || actor < 1 || user?.isImpersonating || !costs) throw new ForbiddenException();
      await this.itineraryAccessService.assertCanEditPlan(input.planId, user);
      this.itineraryAccessService.assertVehicleAgentHotelMutation(user);
      return this.smartAddService.editExtraNight({ planId: input.planId, routeId: input.routeId, actor, costs },
        input, this.svc.extraNightEditRebuild(actor));
    }
    const startedAt = Date.now();
    // Check if route optimization is requested
    const shouldOptimizeRoute = type === 'itineary_basic_info_with_optimized_route';
    const routeCount = Array.isArray((dto as any)?.routes) ? (dto as any).routes.length : 0;
    this.logger.log(`[ITINERARY_CREATE_TIMING] start ${JSON.stringify({
      routeCount,
      type: type || null,
      memory: this.memorySnapshot(),
    })}`);
  try {
  const continueFromPlanId = Number(
    dto?.plan?.continue_from_plan_id || 0,
  );

  if (continueFromPlanId > 0) {
    const access =
      await this.itineraryAccessService.getPlanAccessDecision(
        continueFromPlanId,
        (req as any)?.user,
      );

    if (!access.exists || !access.allowed) {
      return this.denyItineraryAccess(
        access.redirectTo || "/latest-itinerary",
      );
    }
  }

const editingPlanId = Number(
  dto?.plan?.itinerary_plan_id || 0
);

const editor = (req as any)?.user;

if (
  editingPlanId > 0 &&
  (
    getSavedLegRole(editor) === SavedLegRole.TRAVEL_EXPERT ||
    isSavedLegLegacyTE(editor)
  )
) {
  await this.itineraryAccessService.assertCanEditPlan(
    editingPlanId,
    editor,
  );
}

const hasSelectedViaHotspots = (dto?.routes || []).some((route: any) =>
  route.via_selected_hotspot_ids !== undefined || route.via_hotspot_selections !== undefined);
if (hasSelectedViaHotspots) {
  const role = getSavedLegRole(editor);
  if (role !== SavedLegRole.ADMIN && role !== SavedLegRole.OPERATION && role !== SavedLegRole.TRAVEL_EXPERT && !isSavedLegLegacyTE(editor)) {
    throw new ForbiddenException('Selected Via Route hotspots are available only to Super Admin and Travel Expert.');
  }
}

const result = await this.svc.createPlan(
  dto,
  req,
  shouldOptimizeRoute,
  type,
);
  if (!result?.generationStrategy) {
    await this.automaticOptimization.afterSave(Number(result?.planId), editor, 'save');
  }

  this.logger.log(`[ITINERARY_CREATE_TIMING] response ${JSON.stringify({
        planId: (result as any)?.planId || null,
        quoteId: (result as any)?.quoteId || null,
        durationMs: Date.now() - startedAt,
        memory: this.memorySnapshot(),
      })}`);
      return result;
    } catch (error) {
      this.logger.error(`[ITINERARY_CREATE_TIMING] failed ${JSON.stringify({
        durationMs: Date.now() - startedAt,
        message: String((error as any)?.message || error),
        memory: this.memorySnapshot(),
      })}`);
      throw error;
    }
  }

  @Post('route-family/sync-selection')
  @ApiOperation({
    summary: 'Synchronize active Smart Booking route-family slots',
  })
  async syncRouteFamilySelection(
    @Body() body: { planId?: number; desiredCount?: number },
    @Req() req: Request,
  ) {
    const planId = Number(body?.planId || 0);
    const desiredCount = Math.trunc(
      Number(body?.desiredCount || 0),
    );

    if (!Number.isInteger(planId) || planId <= 0) {
      throw new BadRequestException(
        'A valid itinerary planId is required.',
      );
    }

    if (
      !Number.isInteger(desiredCount) ||
      desiredCount < 1 ||
      desiredCount > 5
    ) {
      throw new BadRequestException(
        'Smart Booking supports between 1 and 5 selected routes.',
      );
    }

    const access =
      await this.itineraryAccessService.getPlanAccessDecision(
        planId,
        (req as any).user,
      );

    if (!access.exists || !access.allowed) {
      return this.denyItineraryAccess(
        access.redirectTo || '/latest-itinerary',
      );
    }

    return this.svc.syncRouteFamilySelection(
      planId,
      desiredCount,
    );
  }

  @Get('details/:quoteId')
  @ApiOperation({
    summary: 'Get full itinerary details by Quote ID',
    description:
      'Returns PHP-like consolidated itinerary details (plan, routes, vehicles, hotspots, hotels, costs, etc.) for a given Quote ID.',
  })
  @ApiParam({
    name: 'quoteId',
    required: true,
    description: 'Quote ID generated for the itinerary',
    example: 'DVI202512032',
    schema: { type: 'string', default: 'DVI202512032' },
  })
  @ApiQuery({
    name: 'groupType',
    required: false,
    description: 'Optional filter for hotel recommendation category (1-4)',
    example: 4,
    type: Number,
  })
  @ApiOkResponse({ description: 'Full itinerary details for the given quoteId' })
  async getItineraryDetails(
    @Param('quoteId') quoteId: string,
    @Req() req: Request,
    @Query('groupType') groupType?: string,
  ) {
   const access = await this.itineraryAccessService.getQuoteAccessDecision(
  quoteId,
  (req as any).user,
  true, // Allow Travel Experts to view shared draft itineraries
);
if (!access.exists || !access.allowed) return this.denyItineraryAccess(access.redirectTo || '/latest-itinerary');

    // Pair the timeline with the job state observed before reading its rows. If a write
    // commits during this read, the pending state tells Details to fetch the saved result.
    const automaticOptimization = await this.automaticOptimization.detailsStatus(quoteId);
    const groupTypeNum = groupType !== undefined ? Number(groupType) : undefined;
    const details = await this.detailsService.getItineraryDetails(
      quoteId,
      groupTypeNum,
      (req as any)?.user?.role,
    );
    const onlineHotelCheckout = await this.onlineHotelCheckout.capabilities(Number(details.planId));
    if (details.quoteRevision) {
      const entries = await Promise.all(details.quoteRevision.entries.map(async (entry) => {
        const visible = entry.quoteId === quoteId || (await this.itineraryAccessService.getQuoteAccessDecision(
          entry.quoteId, (req as any)?.user, true,
        )).allowed;
        return visible ? entry : null;
      }));
      details.quoteRevision.entries = entries.filter((entry): entry is NonNullable<typeof entry> => entry !== null);
      const user = req?.user as (Parameters<ItineraryAccessService['assertCanEditPlan']>[1] &
        { userId?: number; isImpersonating?: boolean }) | undefined;
      if (smartAddEnabled() && !details.quoteRevision.historical && details.planId &&
        !user?.isImpersonating && [1, 3, 6, 8].includes(Number(getSavedLegRole(user)))) {
        const undo = await this.smartAddService.nightUndoReceipt(details.planId, Number(user?.userId));
        if (undo && details.quoteRevision.entries.some(entry => entry.quoteId === undo.quote)) {
          return { ...details, quoteRevision: { ...details.quoteRevision, extraNightUndo: undo }, automaticOptimization, onlineHotelCheckout };
        }
      }
    }
    return { ...details, automaticOptimization, onlineHotelCheckout };
  }

  @Patch(':id/hotel-recommendation')
  @ApiOperation({ summary: 'Save the active hotel recommendation on a draft quote' })
  async saveHotelRecommendation(
    @Param('id', ParseIntPipe) planId: number,
    @Body() body: { groupType: number },
    @Req() req: Request,
  ) {
    const user = (req as any).user;
    this.itineraryAccessService.assertVehicleAgentHotelMutation(user);
    await this.itineraryAccessService.assertCanEditPlan(planId, user);
    const quoteId = await this.svc.saveHotelRecommendation(planId, body?.groupType);
    await this.automaticOptimization.afterSave(planId, user, 'hotel');
    return this.getItineraryDetails(quoteId, req);
  }

   @Get(':id/guides/availability')
  @ApiOperation({ summary: 'Check whether guide prices are available for itinerary days' })
  async getGuideAvailability(
    @Param('id', ParseIntPipe) planId: number,
  ) {
    return this.svc.getGuideAvailability(planId);
  }

  @Get(':id/guides')
  @ApiOperation({ summary: 'List itinerary guide assignments for a draft itinerary' })
  async listGuideAssignments(
    @Param('id', ParseIntPipe) planId: number,
  ) {
    return this.svc.listGuideAssignments(planId);
  }

  @Get(':id/guides/options')
  @ApiOperation({ summary: 'Get guide modal options and existing assignment data' })
  async getGuideAssignmentOptions(
    @Param('id', ParseIntPipe) planId: number,
    @Query('routeGuideId') routeGuideId?: string,
  ) {
    return this.svc.getGuideAssignmentOptions(
      planId,
      routeGuideId ? Number(routeGuideId) : undefined,
    );
  }

  @Post(':id/guides')
  @ApiOperation({ summary: 'Create or update a draft itinerary guide assignment' })
  async saveGuideAssignment(
    @Param('id', ParseIntPipe) planId: number,
    @Body()
    body: {
      routeGuideId?: number;
      routeId?: number;
      routeDate?: string;
      guideType?: number;
      guideLanguage: number;
      guideSlots?: number[];
    },
    @Req() req: any,
  ) {
    const userId = Number(req.user?.userId ?? 1);
    return this.svc.saveGuideAssignment(planId, body, userId);
  }

  @Delete(':id/guides/:routeGuideId')
  @ApiOperation({ summary: 'Delete a draft itinerary guide assignment' })
  async deleteGuideAssignment(
    @Param('id', ParseIntPipe) planId: number,
    @Param('routeGuideId', ParseIntPipe) routeGuideId: number,
    @Query('routeId') routeId?: string,
  ) {
    return this.svc.deleteGuideAssignment(
      planId,
      routeGuideId,
      routeId ? Number(routeId) : undefined,
    );
  }

  @Get('hotel_details/:quoteId')
  @ApiOperation({
    summary: 'Get persisted hotel availability snapshot',
    description:
      'Database-only read of the latest persisted hotel availability snapshot. Live suppliers are called by automatic availability validation.',
  })
  @ApiParam({
    name: 'quoteId',
    required: true,
    description: 'Quote ID generated for the itinerary',
    example: 'DVI202512032',
  })
  @ApiOkResponse({ description: 'Persisted hotel availability snapshot' })
  async getItineraryHotelDetails(
    @Param('quoteId') quoteId: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
    @Query('groupType') groupType?: string,
    @Query('itineraryRouteId') itineraryRouteId?: string,
  ): Promise<ItineraryHotelDetailsResponseDto> {
    const startTime = Date.now();
 this.logger.log('\n');
 this.logger.log(' INCOMING ITINERARY HOTEL DETAILS REQUEST (PERSISTED)');
 this.logger.log(` Request Timestamp: ${new Date().toISOString()}`);
 this.logger.log(` Quote ID: ${quoteId}`);
 this.logger.log('');

    try {
 // Read the persisted snapshot; the fallback is also database-only and
 // exposes legacy selected rows for itineraries created before snapshots.
      const pageNum = page ? Math.max(1, parseInt(page, 10) || 1) : 1;
      // An unfiltered page load is the edit/reload contract: return selected
      // hotel rows and lightweight inventory metadata only. Pagination is
      // used for explicit group/stay requests and load-more calls.
      const isCompleteSnapshotRead = !page && !groupType && !itineraryRouteId;
      const pageSizeNum = isCompleteSnapshotRead
        ? 0
        : pageSize ? Math.min(100, Math.max(1, parseInt(pageSize, 10) || 20)) : 100;
      const groupTypeNum = groupType ? parseInt(groupType, 10) : undefined;
      const itineraryRouteIdNum = itineraryRouteId
        ? Math.max(0, parseInt(itineraryRouteId, 10) || 0)
        : undefined;
      const result = await this.hotelAvailabilitySnapshotService.readPersisted(
        quoteId,
        { page: pageNum, pageSize: pageSizeNum, groupType: groupTypeNum, itineraryRouteId: itineraryRouteIdNum },
        () => this.hotelDetailsService.getHotelDetailsByQuoteId(quoteId),
      );
      const duration = Date.now() - startTime;

 this.logger.log('\n PERSISTED HOTEL SNAPSHOT READ');
 this.logger.log(` Hotel Tabs: ${result.hotelTabs?.length || 0} packages`);
 this.logger.log(` Hotel Rows: ${result.hotels?.length || 0} total hotels`);
 this.logger.log(` Total Duration: ${duration}ms`);
 this.logger.log('\n');

      return isCompleteSnapshotRead
        ? this.buildCompactHotelAvailabilityResponse(
            { response: result, changeSummary: null },
            null,
            false,
          ).hotelDetails
        : result;
    } catch (error) {
      const duration = Date.now() - startTime;
      const errorMessage = error instanceof Error ? error.message : String(error);
 this.logger.error('\n HOTEL PACKAGES GENERATION FAILED');
 this.logger.error(` Error Message: ${errorMessage}`);
 this.logger.error(` Duration: ${duration}ms`);
 this.logger.log('\n');
      throw error;
    }
  }

  @Get('hotel_details/:quoteId/persisted')
  @ApiOperation({
    summary: 'Get persisted hotel availability snapshot',
    description: 'Database-only alias for clients that need an explicit persisted-read contract.',
  })
  async getPersistedItineraryHotelDetails(
    @Param('quoteId') quoteId: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
    @Query('groupType') groupType?: string,
    @Query('itineraryRouteId') itineraryRouteId?: string,
    @Query('includeInventory') includeInventory?: string,
  ): Promise<ItineraryHotelDetailsResponseDto> {
    const persisted = await this.hotelAvailabilitySnapshotService.readPersisted(
      quoteId,
      {
        page: page ? Math.max(1, parseInt(page, 10) || 1) : 1,
        pageSize: !page && !groupType && !itineraryRouteId
          ? 0
          : page
            ? Math.min(100, Math.max(1, parseInt(pageSize || '20', 10) || 20))
            : 100,
        groupType: groupType ? parseInt(groupType, 10) : undefined,
        itineraryRouteId: itineraryRouteId ? Math.max(0, parseInt(itineraryRouteId, 10) || 0) : undefined,
      },
      () => this.hotelDetailsService.getHotelDetailsByQuoteId(quoteId),
    );

    if (page || groupType || itineraryRouteId || String(includeInventory || '').toLowerCase() === 'true') {
      return persisted;
    }

    return this.buildCompactHotelAvailabilityResponse(
      { response: persisted, changeSummary: null },
      null,
      false,
    ).hotelDetails;
  }

  @Post('hotel_details/:quoteId/check-availability')
  @ApiOperation({
    summary: 'Explicitly check hotel availability',
    description: 'Calls enabled live suppliers and offline inventory for comparison, then atomically replaces the persisted snapshot. Live rates are preferred; offline inventory is auto-selected only for stays with no live selectable rate.',
  })
  async checkItineraryHotelAvailability(
    @Param('quoteId') quoteId: string,
    @Body() body: { reconciliation?: boolean; reset?: boolean },
    @Req() req: any,
  ) {
    await this.itineraryAccessService.assertQuoteRevisionEditable(quoteId);
    const startedAt = Date.now();
    const reconciliationEnabled = ['1', 'true', 'yes'].includes(
      String(process.env.HOTEL_RECONCILE || '').trim().toLowerCase(),
    );
    const reset = body?.reset === true;
    this.logger.log(`[HOTEL_CHECK_REQUEST] ${JSON.stringify({
      quoteId,
      reset,
      reconciliation: body?.reconciliation === true,
      reconciliationEnabled,
    })}`);
    const result = await this.hotelAvailabilitySnapshotService.searchAndPersist(
      quoteId,
      'CHECK_AVAILABILITY',
      Number(req.user?.userId || 0),
      reset,
      reconciliationEnabled && !reset && body?.reconciliation === true,
    );
    this.logger.log(`[HOTEL_CHECK_TIMING] search-and-persist ${JSON.stringify({
      quoteId,
      durationMs: Date.now() - startedAt,
    })}`);
    const detailsStartedAt = Date.now();
    const itinerary = await this.detailsService.getItineraryDetails(
      quoteId,
      undefined,
      req.user?.role,
    );
    this.logger.log(`[HOTEL_CHECK_TIMING] details ${JSON.stringify({
      quoteId,
      durationMs: Date.now() - detailsStartedAt,
      totalElapsedMs: Date.now() - startedAt,
    })}`);
    // Keep the complete snapshot server-side, but return the same client-safe
    // projection used by persisted reads. Returning result.response directly
    // serializes duplicated supplier inventory and raw rate internals into the
    // initial page response, even though the UI only needs the client rows,
    // selected state, tabs, and compact rate options.
    const compactResponse = this.buildCompactHotelAvailabilityResponse(result, itinerary, false);
    const response = {
      ...compactResponse,
      previewId: result.previewId,
      reconciliationEnabled: reconciliationEnabled || Boolean(result.previewId),
    };
    this.logger.log(`[HOTEL_CHECK_TIMING] response-ready ${JSON.stringify({
      quoteId,
      durationMs: Date.now() - startedAt,
      responseBytesEstimate: Buffer.byteLength(JSON.stringify(response), 'utf8'),
    })}`);
    return response;
  }

  @Post('hotel_details/:quoteId/acknowledge-changes')
  @ApiOperation({ summary: 'Accept staged hotel availability changes' })
  async acknowledgeItineraryHotelAvailabilityChanges(
    @Param('quoteId') quoteId: string,
    @Body() body: { selectionIds?: number[]; previewId?: string },
    @Req() req: any,
  ) {
    await this.itineraryAccessService.assertQuoteRevisionEditable(quoteId);
    this.itineraryAccessService.assertVehicleAgentHotelMutation(req.user);
    const access = await this.itineraryAccessService.getQuoteAccessDecision(quoteId, req.user);
    if (!access.exists) throw new NotFoundException('Itinerary not found');
    if (!access.allowed) throw new ForbiddenException('You are not allowed to update this itinerary');
    const applied = await this.hotelAvailabilitySnapshotService.applyAcceptedSelectionChanges(
      quoteId,
      Array.isArray(body?.selectionIds) ? body.selectionIds : [],
      Number(req.user?.userId || 0),
      String(body?.previewId || '').trim() || undefined,
    );
    const [persistedHotelDetails, itinerary] = await Promise.all([
      this.hotelAvailabilitySnapshotService.readPersisted(
        quoteId,
        { page: 1, pageSize: 0 },
        () => this.hotelDetailsService.getHotelDetailsByQuoteId(quoteId),
      ),
      this.detailsService.getItineraryDetails(quoteId, undefined, req.user?.role),
    ]);
    const hotelDetails = this.buildCompactHotelAvailabilityResponse(
      { response: persistedHotelDetails, changeSummary: null },
      itinerary,
      false,
    ).hotelDetails;
    return {
      ...applied,
      hotelDetails,
      financialSummary: {
        overallCost: itinerary?.overallCost ?? null,
        costBreakdown: itinerary?.costBreakdown ?? null,
      },
    };
  }

  @Post('hotel_details/:quoteId/selected-hotel-refresh')
  @ApiOperation({ summary: 'Refresh the latest rates for one selected supplier hotel' })
  async refreshSelectedHotelRates(
    @Param('quoteId') quoteId: string,
    @Body() body: { routeId?: number; provider?: string; hotelCode?: string; groupType?: number },
  ) {
    await this.itineraryAccessService.assertQuoteRevisionEditable(quoteId);
    const result = await this.hotelDetailsTboService.getSelectedHotelRates(
      quoteId,
      Number(body?.routeId || 0),
      String(body?.provider || ''),
      String(body?.hotelCode || ''),
      Number(body?.groupType || 0),
    );
    await this.hotelAvailabilitySnapshotService.mergeSelectedHotelRates(
      quoteId,
      Number(body?.routeId || 0),
      String(body?.provider || ''),
      String(body?.hotelCode || ''),
      Array.isArray(result?.hotels) ? result.hotels : [],
    );
    return result;
  }

  @Get('hotel_details/:quoteId/vsr-room-options/:routeId')
  @ApiOperation({ summary: 'Load live room options for the VSR hotel cards in one itinerary stay' })
  async readVsrRoomOptions(
    @Param('quoteId') quoteId: string,
    @Param('routeId', ParseIntPipe) routeId: number,
    @Query('hotelCodes') hotelCodes: string,
    @Query('groupType') groupType: string,
    @Req() req: any,
  ) {
    const access = await this.itineraryAccessService.getQuoteAccessDecision(quoteId, req.user);
    if (!access.exists) throw new NotFoundException('Itinerary not found');
    if (!access.allowed) throw new ForbiddenException('You are not allowed to access this itinerary');
    const codes = typeof hotelCodes === 'string' ? hotelCodes.split(',') : [];
    const group = Number(groupType);
    if (routeId <= 0 || !Number.isInteger(group) || group < 1 || group > 4 ||
      codes.length === 0 || codes.length > 20 || codes.some(code => !/^\d{1,15}$/.test(code))) {
      throw new BadRequestException('A valid hotel stay, recommendation group, and up to 20 VSR hotel codes are required');
    }
    return this.hotelDetailsTboService.getSelectedHotelRates(quoteId, routeId, 'tbo', codes, group);
  }

  @Post('hotel_details/:quoteId/reset')
  @ApiOperation({
    summary: 'Reset hotel selections and rebuild availability',
    description: 'Clears the current editable hotel selections, then performs the fresh live supplier hotel search used during itinerary creation.',
  })
  async resetItineraryHotelAvailability(
    @Param('quoteId') quoteId: string,
  ) {
    await this.itineraryAccessService.assertQuoteRevisionEditable(quoteId);
    await this.hotelAvailabilitySnapshotService.resetSelectionsOnly(quoteId);
    // Reset only mutates the persisted selections. The separate
    // check-availability endpoint owns the fresh hotel data and financial
    // summary, so this response must not read or serialize either one.
    return {
      resetApplied: true,
    };
  }

  @Post('hotel_details/:quoteId/remove')
  @ApiOperation({
    summary: 'Remove a selected hotel and mark the stay as arranged externally',
    description: 'Keeps the itinerary stay visible without hotel pricing. The marked stay is preserved through hotel reset and is excluded from automatic selection and confirmation booking flows.',
  })
  async removeItineraryHotelSelection(
    @Param('quoteId') quoteId: string,
    @Body() body: { hotelDetailsId?: number },
    @Req() req: any,
  ) {
    await this.itineraryAccessService.assertQuoteRevisionEditable(quoteId);
    return this.hotelAvailabilitySnapshotService.removeHotelSelection(
      quoteId,
      Number(body?.hotelDetailsId || 0),
      Number(req.user?.userId || 0),
    );
  }

  @Post('hotel_details/:quoteId/offline-availability')
  @ApiOperation({
    summary: 'Fetch offline hotels for one stay group or all stay groups',
    description: 'Does not call live suppliers. Existing hotel selections are preserved; missing groups may be auto-selected from the explicitly requested offline inventory.',
  })
  async fetchOfflineItineraryHotelAvailability(
    @Param('quoteId') quoteId: string,
    @Body() body: { routeId?: number },
    @Req() req: any,
  ) {
    await this.itineraryAccessService.assertQuoteRevisionEditable(quoteId);
    const result = await this.hotelAvailabilitySnapshotService.fetchOfflineForStay(
      quoteId,
      body?.routeId ? Number(body.routeId) : undefined,
      Number(req.user?.userId || 0),
    );
    const itinerary = await this.detailsService.getItineraryDetails(
      quoteId,
      undefined,
      req.user?.role,
    );
    return this.buildCompactHotelAvailabilityResponse(result, itinerary);
  }

  @Get('hotel_details/:quoteId/offline-catalogue/:routeId')
  @ApiOperation({ summary: 'Read current offline catalogue offers for an itinerary stay' })
  async readOfflineItineraryHotelCatalogue(
    @Param('quoteId') quoteId: string,
    @Param('routeId', ParseIntPipe) routeId: number,
    @Req() req: any,
  ) {
    const access = await this.itineraryAccessService.getQuoteAccessDecision(quoteId, req.user);
    if (!access.exists) throw new NotFoundException('Itinerary not found');
    if (!access.allowed) throw new ForbiddenException('You are not allowed to access this itinerary');
    if (routeId <= 0) throw new BadRequestException('Hotel stay route was not found');
    return this.hotelAvailabilitySnapshotService.readOfflineCatalogue(quoteId, routeId);
  }

  private buildCompactHotelAvailabilityResponse(
    result: any,
    itinerary: any,
    includeInventory = true,
  ) {
    const {
      recommendationAlgorithm: _recommendationAlgorithm,
      recommendationGeneration: _recommendationGeneration,
      hotelAvailability,
      ...resetHotelDetails
    } = result.response;
    const {
      recommendationAlgorithm: _availabilityRecommendationAlgorithm,
      recommendationGeneration: _availabilityRecommendationGeneration,
      sharedHotelInventory,
      authoritativeRecommendationRows,
      ...compactAvailability
    } = hotelAvailability || ({} as any);

    // Include the complete route/day inventory only for explicit inventory
    // responses. Normal refresh and live-check responses return selected rows
    // plus lightweight index/pagination metadata; the hotel pane loads the
    // cached inventory page-by-page.
    const toCompactHotelRow = (row: any) => {
      const {
        roomTypes: _roomTypes,
        nightlyRates: _nightlyRates,
        supplementSummary: _supplementSummary,
        selection: _selection,
        selectedPriceSnapshot: _selectedPriceSnapshot,
        selected_price_snapshot: _selectedPriceSnapshotLegacy,
        itinerary_route_id: _itineraryRouteIdLegacy,
        itinerary_route_date: _itineraryRouteDateLegacy,
        check_in_date: _checkInDateLegacy,
        check_out_date: _checkOutDateLegacy,
        ...summaryRow
      } = row || {};
      const nestedRefundableValue = Array.isArray(row?.roomTypes)
        ? row.roomTypes
            .map((roomType: any) => roomType?.isRefundable ?? roomType?.IsRefundable)
            .find((value: unknown) => value !== undefined && value !== null)
        : undefined;
      const refundableValue = row?.isRefundable ?? row?.IsRefundable ?? nestedRefundableValue;
      const summaryRowWithRefundability = refundableValue === undefined
        ? summaryRow
        : { ...summaryRow, isRefundable: refundableValue };
      // Keep the concrete options needed by the hotel card. Availability and
      // supplement rates are calculated per option by the API; removing this
      // array makes the UI inspect the parent summary row, which can have no
      // extra-bed/child rate and incorrectly render a valid hotel unavailable.
      const compactRateOptions = Array.isArray(row?.rateOptions)
        ? row.rateOptions.map((option: any) => {
            // Rate options can themselves contain the original supplier
            // rateOptions array. Never spread an option here: doing so
            // recursively serializes the same inventory and is the source of
            // the multi-hundred-thousand-line check response.
            const source = option && typeof option === 'object' ? option : {};
            const fields = [
              // Selection identity used by room/meal changes and booking.
              'id', 'rateOptionId', 'rate_option_id', 'optionKey', 'option_key',
              'selectionKey', 'selection_key', 'bookingCode', 'booking_code',
              'searchReference', 'search_reference', 'roomId', 'room_id',
              'rateId', 'rate_id', 'roomTypeId', 'room_type_id',
              // Display and provider identity.
              'provider', 'providerDisplayName', 'providerHotelCode', 'isPriority', 'hotelCode',
              'isRefundable', 'IsRefundable',
              'images', 'primaryImageUrl',
              'hotelName', 'category', 'currency', 'roomType', 'roomTypeName',
              'mealPlan', 'mealPlanCode', 'ratePlanName',
              // Payable/base price and tooltip/supplement fields.
              'price', 'netAmount', 'totalFare', 'pricePerNight',
              'totalPrice', 'totalStayPrice', 'totalAmount', 'totalAmountAfterTax',
              'totalHotelCost', 'totalHotelTaxAmount', 'taxAmount', 'roomRate',
              'basePricePerNight', 'baseTotalPrice', 'startingFromAmount',
              'startingFromBaseAmount', 'priceDifference',
              'extraBedRate', 'extra_bed_rate', 'childWithBedRate',
              'child_with_bed_rate', 'childWithoutBedRate',
              'child_without_bed_rate', 'extraChildRate', 'extra_child_rate',
              'extraBedCost', 'extra_bed_cost', 'childWithBedCost',
              'child_with_bed_cost', 'childWithoutBedCost',
              'child_without_bed_cost',
              'hotelMarginPercentage', 'hotelMarginAmount', 'hotelMarginStayAmount',
              'hotelMarginTotalAmount', 'amountIncludesHotelMargin',
              'pricingIncludesHotelMargin',
              'hotelMealPlanCost', 'totalHotelMealPlanCost',
              'tboRoomNightBreakdown',
              'tboMapFallbackApplied', 'tboMapFallbackSourceMealPlan',
              'tboMapFallbackBreakfastRate', 'tboMapFallbackBreakfastPerPerson',
              'tboMapFallbackBreakfastPerNight', 'tboMapFallbackBreakfastTotal',
              'tboMapFallbackTargetMealPlan', 'tboMapFallbackLunchRate',
              'tboMapFallbackLunchPerPerson', 'tboMapFallbackLunchPerNight',
              'tboMapFallbackLunchTotal', 'tboMapFallbackMealPlanTotal',
              'tboMapFallbackDinnerComponentPerNight', 'tboMapFallbackDinnerComponentTotal',
              'tboMapFallbackDinnerRate', 'tboMapFallbackDinnerPerPerson',
              'tboMapFallbackDinnerPerNight', 'tboMapFallbackDinnerTotal',
              // Availability and card display fields.
              'isLiveRate', 'isLiveBookable', 'isBookable', 'isSelectable',
              'bookingMode', 'priceSource', 'availabilityStatus',
              'availabilityState', 'availabilityMessage', 'hotelStayAvailableDates',
              'hotelStayUnavailableDates', 'hotelStayCompleteStayBookable',
              'hotelStayCompleteStayRouteIds', 'hotelStayAvailabilityStatus',
              'hotelStayAvailabilityMessage', 'hotelStayIsSelectable',
              'availableDates', 'unavailableDates', 'completeStayBookable',
              'completeStayRouteIds', 'requiresHotelApproval', 'approvalStatus',
              'manualConfirmationStatus', 'expiresAt',
              // The card renders these, but their nested supplier objects are
              // deliberately not copied because only the supplied display
              // values are needed by the current UI.
              'rateConditions', 'cancellationPolicy', 'cancellationPoliciesText',
              'inclusions', 'facilities', 'amenities', 'mandatorySupplements',
            ];
            return fields.reduce((compact: Record<string, unknown>, field: string) => {
              if (field === 'tboRoomNightBreakdown' && String(source.provider || row?.provider || '').trim().toLowerCase() !== 'tbo') {
                return compact;
              }
              if (source[field] !== undefined) compact[field] = source[field];
              return compact;
            }, {});
          })
        : undefined;
      return {
        ...summaryRowWithRefundability,
        ...(compactRateOptions ? { rateOptions: compactRateOptions } : {}),
      };
    };

    const inventoryRows = (includeInventory || compactAvailability.inventorySearchRunId) && Array.isArray(sharedHotelInventory)
      ? sharedHotelInventory
      : [];
    const normalizedHotelIdentity = (row: any): string => {
      const name = String(row?.hotelName || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
      return name || String(row?.hotelCode || row?.providerHotelCode || row?.hotelId || row?.canonicalHotelId || 'unknown')
        .trim().toLowerCase();
    };
    const persistedHotelIndex = Array.isArray((result.response as any)?.hotelIndex)
      ? (result.response as any).hotelIndex
      : [];
    const persistedRoutePagination = (result.response as any)?.routePagination &&
      typeof (result.response as any).routePagination === 'object'
      ? (result.response as any).routePagination
      : {};
    const compactAuthoritativeRows = Array.isArray(authoritativeRecommendationRows)
      ? authoritativeRecommendationRows.map(toCompactHotelRow)
      : [];
    const hotelIndex = Array.from(
      new Map(
        inventoryRows.map((row: any) => {
          const provider = String(row?.provider || '').trim().toLowerCase();
          const hotelCode = String(row?.hotelCode || row?.providerHotelCode || '').trim();
          const hotelName = String(row?.hotelName || '').trim();
          const routeId = Number(row?.itineraryRouteId || row?.routeId || 0);
          const groupType = Number(row?.groupType || 0);
          const key = [provider, normalizedHotelIdentity(row), groupType, routeId].join('|');
          return [key, {
            provider,
            providerDisplayName: row?.providerDisplayName,
            isPriority: Boolean(row?.isPriority) || Boolean(row?.rateOptions?.some?.((option: any) => option?.isPriority)),
            hotelId: row?.hotelId ?? row?.canonicalHotelId,
            hotelCode: hotelCode || undefined,
            hotelName,
            category: row?.category,
            hotelDropdownBookable: isHotelDropdownBookable(row),
            groupType,
            routeId,
            date: row?.date || row?.checkInDate,
          }];
        }),
      ).values(),
    );
    const compactRoutePagination: Record<string, { page: number; pageSize: number; total: number; hasMore: boolean; groupType: number }> = {};
    const compactRouteCounts = new Map<string, { groupType: number; total: number }>();
    const compactGroupTypes = Array.from(new Set<number>([
      ...(Array.isArray(result.response.hotelTabs)
        ? result.response.hotelTabs.map((tab: any) => Number(tab?.groupType || 0))
        : []),
      ...(Array.isArray(result.response.hotelSelectionState)
        ? result.response.hotelSelectionState.map((group: any) => Number(group?.groupType || 0))
        : []),
    ].filter((groupType) => groupType > 0)));
    if (compactGroupTypes.length === 0) compactGroupTypes.push(1);
    const compactRouteIdsOf = (row: any): number[] => Array.from(new Set<number>([
      row?.routeId,
      row?.itineraryRouteId,
      ...(Array.isArray(row?.routeIds) ? row.routeIds : []),
    ].map((value: unknown) => Number(value)).filter((value: number) => value > 0)));
    const countedHotelKeys = new Set<string>();
    inventoryRows.forEach((row: any) => {
      const rowGroupType = Number(row?.groupType || row?.group_type || 0);
      const groups = rowGroupType > 0 ? [rowGroupType] : compactGroupTypes;
      compactRouteIdsOf(row).forEach((routeId) => {
        groups.forEach((groupType) => {
          const key = `${groupType}-${routeId}`;
          const hotelKey = `${key}-${String(row?.provider || '').trim().toLowerCase()}-${normalizedHotelIdentity(row)}`;
          if (countedHotelKeys.has(hotelKey)) return;
          countedHotelKeys.add(hotelKey);
          const current = compactRouteCounts.get(key) || { groupType, total: 0 };
          current.total += 1;
          compactRouteCounts.set(key, current);
        });
      });
    });
    compactRouteCounts.forEach(({ groupType, total }, key) => {
      compactRoutePagination[key] = {
        // Zero means no candidate page has been transferred yet. The first
        // click therefore requests page 1 from the persisted inventory API.
        page: 0,
        pageSize: 20,
        total,
        hasMore: total > 0,
        groupType,
      };
    });
    const routeIdsOf = (row: any): number[] => Array.from(new Set<number>([
      row?.routeId,
      row?.itineraryRouteId,
      ...(Array.isArray(row?.routeIds) ? row.routeIds : []),
      ...(Array.isArray(row?.authoritativeRouteIds) ? row.authoritativeRouteIds : []),
    ].map((value: unknown) => Number(value)).filter((value: number) => value > 0)));
    const isMissingHotelName = (value: unknown): boolean => {
      const name = String(value || '').trim().toLowerCase();
      return !name || name === '-' || name === '--' || name === 'no hotel available' || name === 'no hotels available';
    };
    const compactHotels = (result.response.hotels || []).map(toCompactHotelRow);
    const initialHotels = compactHotels.map((row: any) => {
      if (!isMissingHotelName(row?.hotelName)) return row;
      const rowRouteIds = routeIdsOf(row);
      const rowGroupType = Number(row?.groupType || row?.group_type || 0);
     const authoritativeCandidate = (
  Array.isArray(authoritativeRecommendationRows)
    ? authoritativeRecommendationRows
    : []
).find((authoritative: any) => {
  const candidateGroupType = Number(authoritative?.groupType || authoritative?.group_type || 0);
  return (!rowGroupType || !candidateGroupType || rowGroupType === candidateGroupType) &&
    rowRouteIds.some((routeId) => routeIdsOf(authoritative).includes(routeId));
});
      if (!authoritativeCandidate) return row;
      const candidate = toCompactHotelRow(authoritativeCandidate);
      // The placeholder owns the route/date bucket; the authoritative row
      // owns the live hotel identity, price, availability, and rate options.
      return {
        ...candidate,
        ...row,
        hotelName: candidate.hotelName,
        hotelId: row.hotelId || candidate.hotelId,
        canonicalHotelId: row.canonicalHotelId || candidate.canonicalHotelId,
        hotelCode: row.hotelCode || candidate.hotelCode,
        provider: row.provider || candidate.provider,
        rateOptions: candidate.rateOptions || row.rateOptions,
      };
    });

    return {
      hotelDetails: {
        ...resetHotelDetails,
        hotels: initialHotels,
        hotelAvailability: {
          ...compactAvailability,
          authoritativeRecommendationRows: compactAuthoritativeRows,
          ...(includeInventory
            ? { sharedHotelInventory: inventoryRows.map(toCompactHotelRow) }
            : {}),
        },
        // The initial response gives the client identity-only inventory for
        // counts/lookup without transferring supplier rate payloads. The
        // complete rows remain available through the persisted/pane contract.
        hotelIndex: hotelIndex.length > 0 ? hotelIndex : persistedHotelIndex,
        routePagination: Object.keys(compactRoutePagination).length > 0
          ? compactRoutePagination
          : persistedRoutePagination,
        hotelTabs: (result.response.hotelTabs || []).map((tab: any) => ({
          groupType: tab.groupType,
          label: tab.label,
          totalAmount: tab.totalAmount,
          partialTotal: tab.partialTotal,
          complete: tab.complete,
          stayResults: (tab.stayResults || []).map((stay: any) => ({
            stayKey: stay.stayKey,
            parentRouteId: stay.parentRouteId,
            routeIds: stay.routeIds,
            destination: stay.destination,
            checkInDate: stay.checkInDate,
            checkOutDate: stay.checkOutDate,
            nights: stay.nights,
          })),
        })),
        hotelSelectionState: (result.response.hotelSelectionState || []).map((group: any) => ({
          ...group,
          routes: (group.routes || []).map((route: any) => {
            if (!route?.selected) return route;
            const snapshot = route.selected.selectedPriceSnapshot &&
              typeof route.selected.selectedPriceSnapshot === 'object'
              ? route.selected.selectedPriceSnapshot
              : {};
            const { selectedPriceSnapshot: _selectedPriceSnapshot, ...selected } = route.selected;
            // The snapshot is the authoritative payable selection produced by
            // the hotel availability rebuild. Legacy scalar columns can be
            // stale (for example room count and supplement totals after a
            // reset), so they must not overwrite the snapshot values.
            return {
              ...route,
         selected: {
  ...selected,
  ...snapshot,
  itineraryPlanHotelDetailsId:
    selected.itineraryPlanHotelDetailsId,
  ...(selected.cardQuote !== undefined
    ? { cardQuote: selected.cardQuote }
    : {}),
},
            };
          }),
        })),
      },
      changeSummary: result.changeSummary,
      financialSummary: {
        overallCost: itinerary?.overallCost ?? null,
        costBreakdown: itinerary?.costBreakdown ?? null,
      },
    };
  }

  @Post('hotel_details/:quoteId/rebuild')
  @ApiOperation({
    summary: 'Rebuild hotel cache for a quote and return fresh hotel details',
    description:
      'Deprecated compatibility command. Performs the same explicit availability refresh without clearing the active snapshot first.',
  })
  @ApiParam({
    name: 'quoteId',
    required: true,
    description: 'Quote ID generated for the itinerary',
    example: 'DVI_EXAMPLE_QUOTE_ID',
  })
  @ApiQuery({ name: 'page', required: false, example: 1, type: Number })
  @ApiQuery({ name: 'pageSize', required: false, example: 20, type: Number })
  @ApiQuery({ name: 'groupType', required: false, example: 1, type: Number })
  async rebuildItineraryHotelDetails(
    @Param('quoteId') quoteId: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
    @Query('groupType') groupType?: string,
  ): Promise<ItineraryHotelDetailsResponseDto> {
    await this.itineraryAccessService.assertQuoteRevisionEditable(quoteId);
    const pageNum = page ? Math.max(1, parseInt(page, 10) || 1) : 1;
    const pageSizeNum = pageSize ? Math.min(100, Math.max(1, parseInt(pageSize, 10) || 20)) : 20;
    const groupTypeNum = groupType ? parseInt(groupType, 10) : undefined;

    const result = await this.hotelAvailabilitySnapshotService.searchAndPersist(
      quoteId,
      'CHECK_AVAILABILITY',
      0,
    );
    return this.hotelAvailabilitySnapshotService.readPersisted(quoteId, {
      page: pageNum,
      pageSize: pageSizeNum,
      groupType: groupTypeNum,
    });
  }

  @Get('hotel_room_details/:quoteId')
  @ApiOperation({
    summary: 'Get hotel ROOM details for an itinerary by Quote ID',
    description:
      'Returns FRESH hotel room details from TBO API in real-time (no stale data). Structured per route / hotel / room / roomType. Optionally filter by specific itinerary route.',
  })
  @ApiParam({
    name: 'quoteId',
    required: true,
    description: 'Quote ID generated for the itinerary',
    example: 'DVI202512032',
  })
  @ApiQuery({
    name: 'itineraryRouteId',
    required: false,
    description: 'Optional: Filter rooms for a specific itinerary route/day',
    example: '12345',
    type: 'integer',
  })
  @ApiQuery({
    name: 'clearCache',
    required: false,
    description: 'Optional: Clear backend memory cache before fetching fresh data from TBO',
    example: 'true',
    type: 'boolean',
  })
  @ApiOkResponse({ description: 'Fresh hotel room details from TBO API' })
  async getItineraryHotelRoomDetails(
    @Param('quoteId') quoteId: string,
    @Query('itineraryRouteId') itineraryRouteId?: string,
    @Query('clearCache') clearCache?: string,
  ): Promise<ItineraryHotelRoomDetailsResponseDto> {
    const startTime = Date.now();
 this.logger.log('\n');
 this.logger.log(' INCOMING ITINERARY HOTEL ROOM DETAILS REQUEST (TBO - FRESH DATA)');
 this.logger.log(` Request Timestamp: ${new Date().toISOString()}`);
 this.logger.log(` Quote ID: ${quoteId}`);
    if (itineraryRouteId) {
 this.logger.log(` Filter Route ID: ${itineraryRouteId}`);
    }
    if (clearCache === 'true') {
 this.logger.log(` Clear Cache Requested: YES`);
    }
 this.logger.log('');

    try {
 // Clear backend memory cache if requested
      if (clearCache === 'true') {
        this.hotelDetailsTboService.clearCacheForQuote(quoteId);
 this.logger.log(' Backend cache cleared - will fetch fresh data from TBO');
      }

 // Use TBO service to fetch FRESH room details (no stale data)
 // Pass optional itineraryRouteId to filter results
      const routeIdNum = itineraryRouteId ? parseInt(itineraryRouteId, 10) : undefined;
      const result = await this.hotelDetailsTboService.getHotelRoomDetailsFromTbo(
        quoteId,
        routeIdNum,
      );
      const duration = Date.now() - startTime;

 this.logger.log('\n FRESH ROOM DETAILS GENERATED FROM TBO');
 this.logger.log(` Room Entries: ${result.rooms?.length || 0}`);
 this.logger.log(` Total Duration: ${duration}ms`);
 this.logger.log('\n');

      return result;
    } catch (error) {
      const duration = Date.now() - startTime;
      const errorMessage = error instanceof Error ? error.message : String(error);
 this.logger.error('\n FRESH ROOM DETAILS GENERATION FAILED');
 this.logger.error(` Error Message: ${errorMessage}`);
 this.logger.error(` Duration: ${duration}ms`);
 this.logger.log('\n');
      throw error;
    }
  }

  @Get('latest')
  @ApiOperation({ summary: 'Latest itineraries datatable' })
  async latest(@Query() q: LatestItineraryQueryDto, @Req() req: Request) {
    return this.detailsService.getLatestItinerariesDataTable(q, req);
  }

  @Get('latest/agents')
  @ApiOperation({ summary: 'Get agents for latest itineraries filter' })
  async getLatestAgents(@Req() req: Request) {
    return this.svc.getAgentsForFilter(req);
  }

  @Get('latest/locations')
  @ApiOperation({ summary: 'Get origin/destination locations from latest itineraries' })
  async getLatestLocations(@Req() req: Request) {
    return this.svc.getLocationsForLatestFilter(req);
  }

  @Delete('hotspot/:planId/:routeId/:hotspotId')
  @ApiOperation({ summary: 'Delete a hotspot from an itinerary route' })
  @ApiParam({ name: 'planId', example: 17940, description: 'Itinerary Plan ID' })
  @ApiParam({ name: 'routeId', example: 1, description: 'Route ID' })
  @ApiParam({ name: 'hotspotId', example: 123, description: 'Route Hotspot ID' })
  @ApiOkResponse({ description: 'Hotspot deleted successfully' })
  async deleteHotspot(
    @Param('planId') planId: string,
    @Param('routeId') routeId: string,
    @Param('hotspotId') hotspotId: string,
  ) {
    return this.svc.deleteHotspot(
      Number(planId),
      Number(routeId),
      Number(hotspotId),
    );
  }

  @Post('default-route-suggestions')
  @Public()
  @ApiOperation({
    summary:
      'Get default route suggestions based on arrival/departure locations and travel dates',
  })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        _no_of_route_days: {
          type: 'number',
          example: 4,
          description: 'Number of route days',
        },
        _arrival_location: {
          type: 'string',
          example: 'Chennai International Airport',
          description: 'Arrival location name',
        },
        _departure_location: {
          type: 'string',
          example: 'Chennai International Airport',
          description: 'Departure location name',
        },
        _formattedStartDate: {
          type: 'string',
          example: '06-01-2026',
          description: 'Start date in d-m-Y format',
        },
        _formattedEndDate: {
          type: 'string',
          example: '09-01-2026',
          description: 'End date in d-m-Y format',
        },
      },
      required: [
        '_no_of_route_days',
        '_arrival_location',
        '_departure_location',
        '_formattedStartDate',
        '_formattedEndDate',
      ],
    },
  })
  async getDefaultRouteSuggestions(@Body() body: any) {
    return this.routeSuggestionsService.getDefaultRouteSuggestions(
      body._no_of_route_days,
      body._arrival_location,
      body._departure_location,
      body._formattedStartDate,
      body._formattedEndDate,
    );
  }

  @Post('default-route-suggestions/v2')
  @Public()
  @ApiOperation({
    summary: 'Get default route suggestions with minimal JSON data (recommended)',
  })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        _no_of_route_days: {
          type: 'number',
          example: 5,
          description: 'Number of route days',
        },
        _arrival_location: {
          type: 'string',
          example: 'Chennai International Airport',
          description: 'Arrival location name',
        },
        _departure_location: {
          type: 'string',
          example: 'Madurai Airport',
          description: 'Departure location name',
        },
        _formattedStartDate: {
          type: 'string',
          example: '06-01-2026',
          description: 'Start date in d-m-Y format',
        },
        _formattedEndDate: {
          type: 'string',
          example: '10-01-2026',
          description: 'End date in d-m-Y format',
        },
      },
      required: [
        '_no_of_route_days',
        '_arrival_location',
        '_departure_location',
        '_formattedStartDate',
        '_formattedEndDate',
      ],
    },
  })
  async getDefaultRouteSuggestionsV2(@Body() body: any) {
    return this.routeSuggestionsV2Service.getDefaultRouteSuggestions(
      body._no_of_route_days,
      body._arrival_location,
      body._departure_location,
      body._formattedStartDate,
      body._formattedEndDate,
    );
  }

  @Post('hotel-arrival-policy')
  @ApiOperation({
    summary: 'Resolve arrival-time hotel decision policy',
    description:
      'Computes hotel search/check-in strategy from arrival time, route day, and normalized city context.',
  })
  @ApiBody({ type: HotelArrivalPolicyRequestDto })
  @ApiOkResponse({ type: HotelArrivalPolicyResponseDto })
  async resolveHotelArrivalPolicy(
    @Body() body: HotelArrivalPolicyRequestDto,
    @Req() req: Request,
  ): Promise<HotelArrivalPolicyResponseDto> {
    this.itineraryAccessService.assertVehicleAgentHotelMutation((req as any).user);
    return this.arrivalHotelPolicyService.resolvePolicy(body);
  }

  @Get('activities/available/:hotspotId')
  @ApiOperation({ summary: 'Get available activities for a hotspot location' })
  @ApiParam({
    name: 'hotspotId',
    example: 123,
    description: 'Hotspot Location ID',
  })
  @ApiOkResponse({ description: 'List of available activities' })
async getAvailableActivities(
  @Param('hotspotId') hotspotId: string,
  @Query('planId') planId?: string,
  @Query('routeId') routeId?: string,
) {
  return this.svc.getAvailableActivities(
    Number(hotspotId),
    planId ? Number(planId) : undefined,
    routeId ? Number(routeId) : undefined,
  );
}

  @Post('activities/preview')
  @ApiOperation({ summary: 'Preview activity addition to check for timing conflicts' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        planId: { type: 'number', example: 17940 },
        routeId: { type: 'number', example: 1 },
        routeHotspotId: { type: 'number', example: 123 },
        hotspotId: { type: 'number', example: 35 },
        activityId: { type: 'number', example: 180 },
      },
      required: ['planId', 'routeId', 'routeHotspotId', 'hotspotId', 'activityId'],
    },
  })
  @ApiOkResponse({ description: 'Activity preview with conflict information' })
  async previewActivityAddition(@Body() body: any) {
    return this.svc.previewActivityAddition(body);
  }

  @Post('activities/preview-all-hotspots')
  @ApiOperation({ summary: 'Preview activity addition across all hotspots in a route (day view)' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        planId: { type: 'number', example: 17940 },
        routeId: { type: 'number', example: 1 },
        activityId: { type: 'number', example: 5 },
      },
      required: ['planId', 'routeId', 'activityId'],
    },
  })
  @ApiOkResponse({ description: 'Activity preview for all hotspots with fit/conflict status' })
  async previewActivityForAllHotspots(@Body() body: any) {
    return this.svc.previewActivityForAllHotspots(body);
  }

  @Post('activities/add')
  @ApiOperation({ summary: 'Add an activity to a hotspot in the itinerary' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        planId: { type: 'number', example: 17940 },
        routeId: { type: 'number', example: 1 },
        routeHotspotId: { type: 'number', example: 123 },
        hotspotId: { type: 'number', example: 456 },
        activityId: { type: 'number', example: 789 },
        amount: { type: 'number', example: 500 },
        startTime: { type: 'string', example: '10:00:00', nullable: true },
        endTime: { type: 'string', example: '11:00:00', nullable: true },
        duration: { type: 'string', example: '01:00:00', nullable: true },
        skipConflictCheck: { type: 'boolean', example: false, nullable: true },
      },
      required: ['planId', 'routeId', 'routeHotspotId', 'hotspotId', 'activityId'],
    },
  })
  @ApiOkResponse({ description: 'Activity added successfully' })
  async addActivity(@Body() body: any) {
    return this.svc.addActivity(body);
  }

  @Post(':planId/activity/smart-preview')
  @ApiOperation({ summary: 'Preview smart activity fit for a selected route insertion gap' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        routeId: { type: 'number', example: 1 },
        activityId: { type: 'number', example: 789 },
        gapIndex: { type: 'number', example: 1, nullable: true },
        hotspotId: { type: 'number', example: 456, nullable: true },
        routeHotspotId: { type: 'number', example: 123, nullable: true },
        mode: { type: 'string', example: 'preview', nullable: true },
      },
      required: ['routeId', 'activityId'],
    },
  })
  @ApiOkResponse({ description: 'Smart fit preview generated successfully' })
  async smartPreviewActivity(@Param('planId') planId: string, @Body() body: any) {
    return this.svc.smartPreviewActivity(Number(planId), body);
  }

  @Post(':planId/activity/smart-insert')
  @ApiOperation({ summary: 'Apply smart activity insertion to selected route gap' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        routeId: { type: 'number', example: 1 },
        activityId: { type: 'number', example: 789 },
        gapIndex: { type: 'number', example: 1 },
        hotspotId: { type: 'number', example: 456, nullable: true },
        routeHotspotId: { type: 'number', example: 123, nullable: true },
        allowTopPriorityRemoval: { type: 'boolean', example: false, nullable: true },
      },
      required: ['routeId', 'activityId', 'gapIndex'],
    },
  })
  @ApiOkResponse({ description: 'Smart activity insertion completed successfully' })
  async smartInsertActivity(@Param('planId') planId: string, @Body() body: any) {
    return this.svc.smartInsertActivity(Number(planId), body);
  }

  @Delete('activities/:planId/:routeId/:activityId')
  @ApiOperation({ summary: 'Delete an activity from an itinerary route' })
  @ApiParam({ name: 'planId', example: 17940, description: 'Itinerary Plan ID' })
  @ApiParam({ name: 'routeId', example: 1, description: 'Route ID' })
  @ApiParam({
    name: 'activityId',
    example: 123,
    description: 'Route Activity ID',
  })
  @ApiOkResponse({ description: 'Activity deleted successfully' })
  async deleteActivity(
    @Param('planId') planId: string,
    @Param('routeId') routeId: string,
    @Param('activityId') activityId: string,
  ) {
    return this.svc.deleteActivity(
      Number(planId),
      Number(routeId),
      Number(activityId),
    );
  }

  @Get('hotspots/available/:routeId')
  @ApiOperation({ summary: 'Get available hotspots for a route' })
  @ApiParam({ name: 'routeId', example: 123, description: 'Route ID' })
  @ApiOkResponse({ description: 'List of available hotspots' })
  async getAvailableHotspots(@Param('routeId') routeId: string) {
    return this.svc.getAvailableHotspots(Number(routeId));
  }

  @Post('hotspots/available-for-anchor')
  @ApiOperation({ summary: 'Get available hotspots for a specific travel anchor on a route' })
  async getAvailableHotspotsForAnchor(
    @Body()
    body: {
      planId: number;
      routeId: number;
      anchorType: 'after_travel';
      anchorIndex: number;
    },
  ) {
    return this.svc.getAvailableHotspotsForAnchor({
      planId: Number(body.planId),
      routeId: Number(body.routeId),
      anchorType: body.anchorType,
      anchorIndex: Number(body.anchorIndex),
    });
  }

  @Post('hotspots/add')
  @ApiOperation({ summary: 'Add a hotspot to an itinerary route' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        planId: { type: 'number', example: 17940 },
        routeId: { type: 'number', example: 1 },
        hotspotId: { type: 'number', example: 456 },
      },
      required: ['planId', 'routeId', 'hotspotId'],
    },
  })
  @ApiOkResponse({ description: 'Hotspot added successfully' })
  async addHotspot(@Body() body: any) {
    return this.svc.addHotspot(body);
  }

  @Post('hotspots/preview-add')
  @ApiOperation({ summary: 'Preview adding a hotspot to an itinerary route' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        planId: { type: 'number', example: 17940 },
        routeId: { type: 'number', example: 1 },
        hotspotId: { type: 'number', example: 456 },
      },
      required: ['planId', 'routeId', 'hotspotId'],
    },
  })
  @ApiOkResponse({ description: 'Preview data for adding hotspot' })
  async previewAddHotspot(@Body() body: any) {
    return this.svc.previewAddHotspot(body);
  }

  @Get('hotels/available/:routeId')
  @ApiOperation({ summary: 'Get available hotels for a route' })
  @ApiParam({ name: 'routeId', example: 1, description: 'Route ID' })
  @ApiOkResponse({ description: 'List of available hotels' })
  async getAvailableHotels(@Param('routeId') routeId: string) {
    return this.svc.getAvailableHotels(Number(routeId));
  }

  @Post('hotels/select')
  @ApiOperation({ summary: 'Select/update hotel for a route' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        planId: { type: 'number', example: 17940 },
        routeId: { type: 'number', example: 1 },
        hotelId: {
          type: 'number',
          nullable: true,
          example: 123,
          description: 'Canonical dvi_hotel.hotel_id when mapped; null for live supplier-only rows such as TBO.',
        },
        roomTypeId: { type: 'number', example: 456 },
        groupType: { type: 'number', example: 2, description: '1=Budget, 2=Mid-Range, 3=Premium, 4=Luxury' },
        mealPlan: {
          type: 'object',
          properties: {
            all: { type: 'boolean' },
            breakfast: { type: 'boolean' },
            lunch: { type: 'boolean' },
            dinner: { type: 'boolean' },
          },
        },
      },
      required: ['planId', 'routeId', 'roomTypeId'],
    },
  })
  @ApiOkResponse({ description: 'Hotel selected successfully' })
  async selectHotel(@Body() body: any, @Req() req: Request) {
    this.itineraryAccessService.assertVehicleAgentHotelMutation((req as any).user);
    await this.itineraryAccessService.assertCanEditPlan(Number(body.planId), (req as any).user);
    const result = await this.svc.selectHotel({
      ...body,
      requestedBy: Number((req as any).user?.userId || 1),
    });
    await this.automaticOptimization.afterSave(Number(body.planId), (req as any).user, 'hotel');
    return result;
  }

  @Post('hotels/select-intent')
  @ApiOperation({ summary: 'Refresh, resolve, validate, and persist a hotel selection intent' })
  async selectHotelIntent(@Body() body: any, @Req() req: Request) {
    this.itineraryAccessService.assertVehicleAgentHotelMutation((req as any).user);
    await this.itineraryAccessService.assertCanEditPlan(Number(body.planId), (req as any).user);
    const result = await this.svc.selectHotelIntent({
      ...body,
      requestedBy: Number((req as any).user?.userId || 1),
    });
    await this.automaticOptimization.afterSave(Number(body.planId), (req as any).user, 'hotel');
    return result;
  }

  @Post('hotels/select-intent-preview')
  @ApiOperation({ summary: 'Resolve a hotel selection intent without persisting it' })
  async previewHotelIntent(@Body() body: any, @Req() req: Request) {
    this.itineraryAccessService.assertVehicleAgentHotelMutation((req as any).user);
    await this.itineraryAccessService.assertCanEditPlan(Number(body.planId), (req as any).user);
    return this.svc.previewHotelIntent({
      ...body,
      requestedBy: Number((req as any).user?.userId || 1),
    });
  }

  @Post('hotels/bulk-save')
  @ApiOperation({ summary: 'Save multiple hotel selections at once before confirming itinerary' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        planId: { type: 'number', example: 3 },
        hotels: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              routeId: { type: 'number', example: 89 },
              hotelId: { type: 'number', example: 1089687 },
              roomTypeId: { type: 'number', example: 1 },
              groupType: { type: 'number', example: 1, description: '1=Budget, 2=Mid-Range, 3=Premium, 4=Luxury' },
              mealPlan: {
                type: 'object',
                properties: {
                  all: { type: 'boolean' },
                  breakfast: { type: 'boolean' },
                  lunch: { type: 'boolean' },
                  dinner: { type: 'boolean' },
                },
              },
            },
          },
        },
      },
      required: ['planId', 'hotels'],
    },
  })
  @ApiOkResponse({ description: 'All hotels saved successfully' })
  async bulkSaveHotels(@Body() body: { planId: number; hotels: any[] }, @Req() req: Request) {
    this.itineraryAccessService.assertVehicleAgentHotelMutation((req as any).user);
    await this.itineraryAccessService.assertCanEditPlan(Number(body.planId), (req as any).user);
    const result = await this.svc.bulkSaveHotels(
      body.planId,
      body.hotels,
      Number((req as any).user?.userId || 1),
    );
    await this.automaticOptimization.afterSave(Number(body.planId), (req as any).user, 'hotel');
    return result;
  }

  @Post('vehicles/select-vendor')
  @ApiOperation({ summary: 'Select/update vehicle vendor for a vehicle type' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        planId: { type: 'number', example: 17940 },
        vehicleTypeId: { type: 'number', example: 1 },
        vendorEligibleId: { type: 'number', example: 123 },
      },
      required: ['planId', 'vehicleTypeId', 'vendorEligibleId'],
    },
  })
  @ApiOkResponse({ description: 'Vehicle vendor selected successfully' })
  async selectVehicleVendor(
    @Body() body: any,
    @Req() req: Request,
  ) {
    await this.itineraryAccessService.assertCanEditPlan(
      Number(body.planId),
      (req as any).user,
    );

    return this.svc.selectVehicleVendor(
      body,
      (req as any)?.user?.role,
    );
  }

  @Post('vehicles/confirm-upgrade')
  @ApiOperation({
    summary: 'Confirm a vehicle upgrade and recalculate itinerary pricing',
  })
  async confirmVehicleUpgrade(
    @Body() body: {
      planId: number;
      currentVehicleTypeId: number;
      newVehicleTypeId: number;
      expectedCurrentPrice: number;
      expectedNewPrice: number;
      selectedVendorEligibleId?: number;
    },
    @Req() req: Request,
  ) {
    await this.itineraryAccessService.assertCanEditPlan(
      Number(body.planId),
      (req as any).user,
    );

    return this.svc.confirmVehicleUpgrade(
      body,
      Number((req as any).user?.userId || 0),
      (req as any).user?.role,
    );
  }

  @Post('vehicles/select-slab')
  @ApiOperation({ summary: 'Select slab for a vendor vehicle and recalculate vehicle pricing' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        planId: { type: 'number', example: 17940 },
        vehicleTypeId: { type: 'number', example: 1 },
        vendorEligibleId: { type: 'number', example: 123 },
        timeLimitId: { type: 'number', example: 230 },
      },
      required: ['planId', 'vehicleTypeId', 'vendorEligibleId', 'timeLimitId'],
    },
  })
  @ApiOkResponse({ description: 'Vehicle slab selected and pricing recalculated successfully' })
  async selectVehicleSlab(@Body() body: any, @Req() req: Request) {
    await this.itineraryAccessService.assertCanEditPlan(Number(body.planId), (req as any).user);
    return this.svc.selectVehicleSlab(body);
  }

  @Post('vehicles/auto-select-slabs')
  @ApiOperation({ summary: 'Auto select the best slab for vendor vehicles based on effective KM/time and recalculate pricing' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        planId: { type: 'number', example: 17940 },
        vehicleTypeId: { type: 'number', example: 1 },
      },
      required: ['planId'],
    },
  })
  @ApiOkResponse({ description: 'Vehicle slabs auto-selected and pricing recalculated successfully' })
  async autoSelectVehicleSlabs(@Body() body: any, @Req() req: Request) {
    await this.itineraryAccessService.assertCanEditPlan(Number(body.planId), (req as any).user);
    return this.svc.autoSelectVehicleSlabs(body);
  }

  @Post(':planId/permit-build-sync')
  @ApiOperation({ summary: 'Run permit charge rebuild synchronously for staged itinerary loading' })
  @ApiParam({ name: 'planId', example: 17940, description: 'Itinerary Plan ID' })
  @ApiOkResponse({ description: 'Permit build completed successfully' })
  async buildPermitsSync(
    @Param('planId', ParseIntPipe) planId: number,
    @Req() req?: Request,
  ) {
    return this.svc.buildPermitsSync(planId, req);
  }

  @Post(':planId/vehicle-build-sync')
  @ApiOperation({ summary: 'Run vehicle rebuild synchronously for staged itinerary loading' })
  @ApiParam({ name: 'planId', example: 17940, description: 'Itinerary Plan ID' })
  @ApiOkResponse({ description: 'Vehicle build completed successfully' })
  async buildVehiclesSync(
    @Param('planId', ParseIntPipe) planId: number,
    @Req() req?: Request,
  ) {
    return this.svc.buildVehiclesSync(planId, req);
  }

  // DVI_LOCAL_SAVED_TAIL_REMOVAL_V1
  @Delete(':id/continuation-tail/:parentId')
  async removeLocalContinuationTail(
    @Param('id', ParseIntPipe) id: number,
    @Param('parentId', ParseIntPipe) parentId: number,
    @Req() req: Request,
  ) {
    const user = (req as any).user;
    const allowed: number[] = [SavedLegRole.ADMIN, SavedLegRole.ACCOUNTS, SavedLegRole.AGENT, SavedLegRole.TRAVEL_EXPERT];
    if (!allowed.includes(getSavedLegRole(user)) && !isSavedLegLegacyTE(user)) throw new ForbiddenException('You are not allowed to remove this route.');
    await this.itineraryAccessService.assertCanEditPlan(id, user);
    await this.itineraryAccessService.assertCanEditPlan(parentId, user);
    return this.svc.removeLocalContinuationTail(id, parentId);
  }

  @Get('edit/:id')
  @ApiOperation({ summary: 'Get itinerary raw plan data for editing' })
  @ApiParam({ name: 'id', example: 17940, description: 'Itinerary Plan ID' })
  @ApiOkResponse({
    description: 'Returns plan, routes, and vehicles for editing in the form',
  })
  async getPlanForEdit(
    @Param('id', ParseIntPipe) id: number,
    @Req() req: Request,
  ) {
    const access = await this.itineraryAccessService.getPlanAccessDecision(
      id,
      (req as any).user,
    );
    if (!access.exists || !access.allowed) return this.denyItineraryAccess(access.redirectTo || '/latest-itinerary');

    return this.svc.getPlanForEdit(id);
  }

 @Get('export/:id')
@ApiOperation({ summary: 'Export itinerary to Excel' })
@ApiParam({ name: 'id', example: 14, description: 'Itinerary Plan ID' })
async exportToExcel(
  @Param('id', ParseIntPipe) id: number,
  @Query('layout') layout: string,
  @Req() req: any,
  @Res() res: Response,
) {
  const role = Number(req.user?.role ?? req.user?.roleId ?? 0);
  const staffId = Number(req.user?.staffId ?? req.user?.staff_id ?? 0);

  const isAgent = role === 4;
  const isAccounts = role === 6;

  const isTravelExpert =
    (role === 3 || role === 8 || staffId > 0) &&
    !isAgent &&
    !isAccounts;

  const canDownloadExcel =
 role === 1 || // Admin
    isTravelExpert ||
    isAccounts;

  if (!canDownloadExcel) {
    throw new ForbiddenException(
      'Excel export is available only for Admin, Travel Expert, and Accounts users.',
    );
  }

  const access = await this.itineraryAccessService.getPlanAccessDecision(
    id,
    req.user,
  );
  if (!access.exists) {
    throw new NotFoundException('Itinerary plan not found');
  }
  if (!access.allowed) {
    throw new ForbiddenException('You are not allowed to access this itinerary.');
  }

  const { workbook, fileName } =
    await this.exportService.exportItineraryToExcel(id, layout === 'option2' ? 'option2' : 'legacy');

  res.setHeader(
    'Content-Type',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  );

  res.setHeader(
    'Content-Disposition',
    `attachment; filename="${fileName}"; filename*=UTF-8''${encodeURIComponent(fileName)}`,
  );

  await workbook.xlsx.write(res);
  res.end();
}

  @Get('customer-info/:planId')
  @ApiOperation({ summary: 'Get customer info form data for confirm quotation' })
  @ApiParam({ name: 'planId', example: 12, description: 'Itinerary Plan ID' })
  @ApiOkResponse({
    description: 'Returns quotation number, agent name, and wallet balance',
  })
  async getCustomerInfoForm(@Param('planId', ParseIntPipe) planId: number, @Req() req: Request) {
    await this.itineraryAccessService.assertCanViewPlan(planId, (req as any).user);
    return this.svc.getCustomerInfoForm(planId);
  }

  @Get('wallet-balance/:agentId')
  @ApiOperation({ summary: 'Check agent wallet balance' })
  @ApiParam({ name: 'agentId', example: 3, description: 'Agent ID' })
  @ApiOkResponse({ description: 'Returns agent wallet balance and sufficiency status' })
  async checkWalletBalance(@Param('agentId', ParseIntPipe) agentId: number, @Req() req: Request) {
    authorizeWalletActor((req as any).user, agentId, 0);
    return this.svc.checkWalletBalance(agentId);
  }

  @Post('hotels/prebook')
  @ApiOperation({ summary: 'Prebook selected hotels before final quotation confirmation' })
  async prebookHotels(
    @Body()
    body: {
      itinerary_plan_ID: number;
      hotel_bookings: any[];
      endUserIp?: string;
    },
    @Req() req: Request,
  ) {
    this.itineraryAccessService.assertVehicleAgentHotelMutation((req as any).user);
    await this.itineraryAccessService.assertCanEditPlan(Number(body.itinerary_plan_ID), (req as any).user);
    return this.svc.prebookHotels(body);
  }

  @Post('hotels/hold-eligibility')
  @ApiOperation({ summary: 'Check fresh VSR/TBO hold eligibility without creating a booking' })
  async checkHotelHoldEligibility(
    @Body() body: { itinerary_plan_ID: number; hotel_bookings: any[] },
    @Req() req: Request,
  ) {
    this.itineraryAccessService.assertVehicleAgentHotelMutation((req as any).user);
    await this.itineraryAccessService.assertCanEditPlan(Number(body.itinerary_plan_ID), (req as any).user);
    return this.svc.checkHotelHoldEligibility(body);
  }

  @Post(':planId/hotels/stay-extension-preview')
  @ApiOperation({ summary: 'Preview continuous multi-night hotel booking from current supplier availability' })
  async previewHotelStayExtension(
    @Param('planId', ParseIntPipe) planId: number,
    @Body() body: StayExtensionPreviewDto,
    @Req() req: Request,
  ) {
    this.itineraryAccessService.assertVehicleAgentHotelMutation((req as any).user);
    await this.itineraryAccessService.assertCanEditPlan(planId, (req as any).user);
    return this.hotelStayBlockValidationService.previewStayExtension({
      planId,
      routeId: Number(body.routeId),
      provider: body.provider,
      hotelCode: body.hotelCode,
      hotelName: body.hotelName,
      roomId: body.roomId,
      rateId: body.rateId,
      roomType: body.roomType,
      mealPlan: body.mealPlan,
      checkInDate: body.checkInDate,
      groupType: body.groupType,
    });
  }

@Post('online-hotel-checkout/prepare')
async prepareOnlineHotelCheckout(@Body() body: any, @Req() req: Request) {
  return this.onlineHotelCheckout.prepare(body, req);
}

@Post('confirm-quotation')
@ApiOperation({
  summary:
    'Confirm quotation with guest details and optional TBO hotel bookings',
})
@ApiBody({
  type: ConfirmQuotationDto,
})
@ApiOkResponse({
  description:
    'Quotation confirmed successfully',
})
async confirmQuotation(
  @Body() dto: ConfirmQuotationDto,
  @Req() req: Request,
) {
  const { owner } = await this.itineraryAccessService.authorizeBooking(
    Number(dto.itinerary_plan_ID), (req as any).user, 'confirm', dto.agent,
  );
  dto.agent = owner;
  const confirm = () => this.confirmQuotationForRequest(dto, req);
  const online = await this.onlineHotelCheckout.findByPlan(Number(dto.itinerary_plan_ID));
  if (online) return this.onlineHotelCheckout.confirm(online, dto, () => this.svc.withSplitVsrConfirmationLock(dto, confirm));
  return dto.hotel_bookings?.some(isTboBatchBooking)
    ? this.svc.withSplitVsrConfirmationLock(dto, confirm)
    : confirm();
}

private async confirmQuotationForRequest(dto: ConfirmQuotationDto, req: Request) {
  const authenticatedUser = (req as any).user || {};
  const actor = {
    id: Number(authenticatedUser.userId || 0),
    name: String(authenticatedUser.name || authenticatedUser.email || ''),
    type: 'STAFF',
    roleId: Number(authenticatedUser.roleID ?? authenticatedUser.role ?? 0),
    permissionRoleId: Number(authenticatedUser.permissionRoleId ?? 0),
    staffId: Number(authenticatedUser.staffId ?? authenticatedUser.staff_id ?? 0),
  };
  await this.hotelBlockingService.assertOfflinePaymentAcknowledgements(
    Number(dto.itinerary_plan_ID),
    Number((dto as any).selectedGroupType || dto.hotel_group_type || 0),
    dto.offlineHotelPaymentConfirmations || [],
    actor,
  );
  const baseResult =
    await this.svc.confirmQuotation(dto, actor.id);

  let finalResult: any;

  if (
    dto.hotel_bookings &&
    dto.hotel_bookings.length > 0
  ) {
const forwardedFor =
  req.headers['x-forwarded-for'];

const clientIp = String(
  process.env.TBO_END_USER_IP ||
    req.ip ||
    (
      Array.isArray(forwardedFor)
        ? forwardedFor[0]
        : forwardedFor
    ) ||
    '192.168.1.1',
);

    /*
     * This returns successfully only after
     * selected supplier hotel bookings have
     * completed successfully.
     */
    finalResult =
      await this.svc
        .processConfirmationWithTboBookings(
          baseResult,
          dto,
          clientIp,
          actor.id,
        );
  } else {
    const confirmedPlanId = Number(
      baseResult
        ?.confirmed_itinerary_plan_ID ||
        0,
    );

    const confirmedHotelDetails =
      confirmedPlanId > 0
        ? await this.svc
            .getConfirmedItineraryDetails(
              confirmedPlanId,
            )
        : null;

    finalResult = {
      ...baseResult,
      confirmedHotelDetails,
    };
  }

  const itineraryPlanId = Number(
    finalResult?.itinerary_plan_ID ||
      baseResult?.itinerary_plan_ID ||
      dto.itinerary_plan_ID ||
      0,
  );

  if (finalResult?.success !== false && itineraryPlanId > 0) {
    const providerFinalization = await this.hotelBlockingService.finalizePaidProviderHolds(
      itineraryPlanId,
      Number((dto as any).selectedGroupType || dto.hotel_group_type || 0),
      Number(finalResult?.confirmed_itinerary_plan_ID || baseResult?.confirmed_itinerary_plan_ID || 0),
      dto.offlineHotelPaymentConfirmations || [],
      actor,
    );
    finalResult.providerHoldFinalization = providerFinalization;
  }

  /*
   * The email notifier catches its own
   * errors. Email failure will not cancel
   * a successfully confirmed booking.
   */
  if (itineraryPlanId > 0) {
    await this
      .bookingConfirmationEmailNotifier
      .sendBookingConfirmationNotifications(
        itineraryPlanId,
      );
  }

  return finalResult;
}

  @Post('manual-confirm-quotation')
  @ApiOperation({ summary: 'Confirm a manually held package without supplier booking APIs' })
  async manualConfirmQuotation(@Body() dto: ConfirmQuotationDto, @Req() req: Request) {
    const { owner } = await this.itineraryAccessService.authorizeBooking(
      Number(dto.itinerary_plan_ID), (req as any).user, 'confirm', dto.agent,
    );
    dto.agent = owner;
    const online = await this.onlineHotelCheckout.findByPlan(Number(dto.itinerary_plan_ID));
    const groupType = Number((dto as any).selectedGroupType || dto.hotel_group_type || 0);
    const confirm = () => this.hotelBlockingService.withSplitVsrHoldConfirmationLock(Number(dto.itinerary_plan_ID), groupType,
      () => this.confirmHeldQuotation(dto, req, groupType));
    return online ? this.onlineHotelCheckout.confirm(online, dto, confirm, true) : confirm();
  }

  private async confirmHeldQuotation(dto: ConfirmQuotationDto, req: Request, groupType: number) {
    const authenticatedUser = (req as any).user || {};
    const actor = {
      id: Number(authenticatedUser.userId || 0),
      name: String(authenticatedUser.name || authenticatedUser.email || ''),
      type: 'STAFF',
      roleId: Number(authenticatedUser.roleID ?? authenticatedUser.role ?? 0),
      permissionRoleId: Number(authenticatedUser.permissionRoleId ?? 0),
      staffId: Number(authenticatedUser.staffId ?? authenticatedUser.staff_id ?? 0),
    };
    await this.hotelBlockingService.assertPlanReady(Number(dto.itinerary_plan_ID), groupType);
    await this.hotelBlockingService.assertOfflinePaymentAcknowledgements(
      Number(dto.itinerary_plan_ID),
      groupType,
      dto.offlineHotelPaymentConfirmations || [],
      actor,
    );

    // This path deliberately strips all supplier booking rows. The existing
    // confirmation service then performs only DVi persistence and wallet work;
    // the legacy confirm-quotation endpoint remains unchanged for supplier flows.
    const baseResult = await this.svc.confirmQuotation({
      ...dto,
      hotel_bookings: [],
      manualHotelHoldWorkflow: true,
    } as ConfirmQuotationDto, actor.id);
    const confirmedPlanId = Number(baseResult?.confirmed_itinerary_plan_ID || 0);
    const confirmedHotelDetails = confirmedPlanId > 0
      ? await this.svc.getConfirmedItineraryDetails(confirmedPlanId)
      : null;
    const finalResult: any = { ...baseResult, confirmedHotelDetails, supplierBookingCalls: 0 };
    const itineraryPlanId = Number(finalResult?.itinerary_plan_ID || dto.itinerary_plan_ID || 0);
    if (itineraryPlanId > 0) {
      const providerFinalization = await this.hotelBlockingService.finalizePaidProviderHolds(
        itineraryPlanId,
        groupType,
        Number(finalResult?.confirmed_itinerary_plan_ID || 0),
        dto.offlineHotelPaymentConfirmations || [],
        actor,
      );
      finalResult.providerHoldFinalization = providerFinalization;
      await this.bookingConfirmationEmailNotifier.sendBookingConfirmationNotifications(itineraryPlanId);
    }
    return finalResult;
  }

  @Post(':planId/hotels/selection-cost-preview')
  @ApiOperation({ summary: 'Preview temporary hotel selection costs without saving draft rows' })
  async previewHotelSelectionCost(
    @Param('planId', ParseIntPipe) planId: number,
    @Body() body: { selections?: Record<string, any> | any[]; groupType?: number },
    @Req() req: Request,
  ) {
    this.itineraryAccessService.assertVehicleAgentHotelMutation((req as any).user);
    await this.itineraryAccessService.assertCanViewPlan(planId, (req as any).user);
    return this.detailsService.previewHotelSelectionCost({
      planId,
      selections: body?.selections || {},
      groupType: body?.groupType ? Number(body.groupType) : undefined,
    });
  }

    @Post('cancel')
  @ApiOperation({ summary: 'Cancel a confirmed itinerary' })
  @ApiBody({ type: CancelItineraryDto })
  @ApiOkResponse({ description: 'Itinerary cancelled successfully' })
  async cancelItinerary(@Body() dto: CancelItineraryDto, @Req() req: Request) {
    const { owner, userId } = await this.itineraryAccessService.authorizeBooking(
      Number(dto.itinerary_plan_ID), (req as any).user, 'cancel',
    );
    return this.svc.cancelItinerary(dto, userId, owner);
  }

  @Get(':planId/cancellation-options')
  @ApiOperation({
    summary: 'Get cancellable components and their cancellation policies for a confirmed itinerary',
  })
  async getItineraryCancellationOptions(
    @Param('planId', ParseIntPipe) planId: number,
  ) {
    return this.svc.getItineraryCancellationDetails(planId);
  }

  @Get('confirmed')
  @ApiOperation({
    summary: 'Get confirmed itineraries list with pagination and filters',
  })
  @ApiQuery({ type: LatestItineraryQueryDto })
  async getConfirmedItineraries(
    @Query() query: LatestItineraryQueryDto,
    @Req() req: Request,
  ) {
    return this.svc.getConfirmedItineraries(query, req);
  }

  @Get('cancelled')
  @ApiOperation({
    summary: 'Get cancelled itineraries list with pagination and filters',
  })
  @ApiQuery({ type: LatestItineraryQueryDto })
  async getCancelledItineraries(
    @Query() query: LatestItineraryQueryDto,
    @Req() req: Request,
  ) {
    return this.svc.getCancelledItineraries(query, req);
  }

  @Get('accounts')
  @ApiOperation({
    summary: 'Get accounts itineraries list with pagination and filters',
  })
  @ApiQuery({ type: LatestItineraryQueryDto })
  async getAccountsItineraries(
    @Query() query: LatestItineraryQueryDto,
    @Req() req: Request,
  ) {
    return this.svc.getAccountsItineraries(query, req);
  }
  @Get('confirmed/agents')
  @ApiOperation({ summary: 'Get agents for confirmed itineraries filter' })
  @ApiOkResponse({ description: 'Returns list of agents with id and name' })
  async getConfirmedAgents(@Req() req: any) {
    return this.svc.getAgentsForFilter(req);
  }

  @Get('confirmed/locations')
  @ApiOperation({ summary: 'Get origin/destination locations from confirmed itineraries' })
  @ApiOkResponse({ description: 'Returns unique locations from arrival and departure' })
  async getConfirmedLocations(@Req() req: Request) {
    return this.svc.getLocationsForFilter(req);
  }

  @Get('confirmed/:confirmedId/booking-invoices')
  async listBookingInvoices(@Param('confirmedId', ParseIntPipe) id: number, @Req() req: Request) {
    if (!canDownloadHotelProfitInvoice((req as any).user)) throw new ForbiddenException('Only Admin and Accounts can view booking invoice drafts.');
    return this.itineraryPdfService.listBookingInvoices(id);
  }

  @Get('confirmed/:confirmedId/booking-invoices/:code.pdf')
  async previewBookingInvoice(@Param('confirmedId', ParseIntPipe) id: number, @Param('code') code: string, @Req() req: Request, @Res() res: Response) {
    if (!canDownloadHotelProfitInvoice((req as any).user)) throw new ForbiddenException('Only Admin and Accounts can view booking invoice drafts.');
    const pdf = await this.itineraryPdfService.generateBookingInvoiceBundle(id, code);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${code}-${id}.pdf"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(pdf);
  }

  @Get('confirmed/:confirmedId/booking-invoices.zip')
  async downloadBookingInvoices(@Param('confirmedId', ParseIntPipe) id: number, @Req() req: Request, @Res() res: Response) {
    if (!canDownloadHotelProfitInvoice((req as any).user)) throw new ForbiddenException('Only Admin and Accounts can download booking invoice drafts.');
    const zip = await this.itineraryPdfService.generateBookingInvoiceBundle(id);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="booking-invoices-${id}.zip"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(zip);
  }

  @Get('confirmed/:confirmedId/hotel-profit-invoice.pdf')
  @ApiOperation({ summary: 'Download internal itinerary cost and profit invoice (Admin / Accounts only)' })
  async downloadHotelProfitInvoice(
    @Param('confirmedId', ParseIntPipe) confirmedId: number,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    // Check the authenticated role before reading any confirmed booking data.
    const user = (req as any).user;
    if (!canDownloadHotelProfitInvoice(user)) {
      throw new ForbiddenException('Only Admin and Accounts can download itinerary profit invoices.');
    }
    const pdf = await this.itineraryPdfService.generateHotelProfitInvoice(confirmedId);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="itinerary-invoice-${confirmedId}.pdf"`);
    res.setHeader('Cache-Control', 'private, no-store, max-age=0');
    res.setHeader('Pragma', 'no-cache');
    res.send(pdf);
  }

  @Get('confirmed/:confirmedId')
  @ApiOperation({
    summary: 'Get confirmed itinerary details by ID',
    description: 'Returns confirmed itinerary with booked hotel details from database'
  })
  @ApiParam({
    name: 'confirmedId',
    example: 31,
    description: 'Confirmed Plan ID'
  })
  async getConfirmedItineraryDetails(
    @Param('confirmedId', ParseIntPipe) confirmedId: number,
    @Req() req: Request,
  ) {
    const access =
      await this.itineraryAccessService.getConfirmedPlanAccessDecision(
        confirmedId,
        (req as any).user,
      );
    if (!access.exists || !access.allowed) return this.denyItineraryAccess(access.redirectTo || '/latest-itinerary');

    return this.svc.getConfirmedItineraryDetails(confirmedId, getSavedLegRole((req as any).user));
  }

  @Get('confirmed/:confirmedId/guides')
  @ApiOperation({ summary: 'List confirmed itinerary guide assignments with slot costs' })
  async getConfirmedGuideAssignments(
    @Param('confirmedId', ParseIntPipe) confirmedId: number,
  ) {
    return this.svc.listConfirmedGuideAssignments(confirmedId);
  }

  @Post('confirmed/:confirmedId/guides/cancel-slot')
  @ApiOperation({ summary: 'Cancel a confirmed itinerary guide slot' })
  async cancelConfirmedGuideSlot(
    @Param('confirmedId', ParseIntPipe) confirmedId: number,
    @Body()
    body: {
      routeGuideId: number;
      guideSlotCostDetailsId: number;
      itineraryRouteId?: number;
      cancellationPercentage?: number;
      defectType?: string;
      reason?: string;
    },
    @Req() req: any,
  ) {
    const userId = Number(req.user?.userId ?? 1);
    return this.svc.cancelConfirmedGuideSlot(confirmedId, body, userId);
  }

  @Get(':id/voucher-details')
  @ApiOperation({ summary: 'Get voucher details for a confirmed itinerary' })
  async getVoucherDetails(@Param('id', ParseIntPipe) id: number, @Req() req: Request) {
    await this.itineraryAccessService.assertCanViewPlan(id, (req as any).user);
    return this.svc.getVoucherDetails(id);
  }

  @Get(':id/voucher-pdf')
  @ApiOperation({ summary: 'Download voucher details PDF for a confirmed itinerary' })
  async downloadVoucherPdf(
    @Param('id', ParseIntPipe) id: number,
    @Res() res: Response,
    @Req() req: Request,
  ) {
    await this.itineraryAccessService.assertCanViewPlan(id, (req as any).user);
    await this.itineraryPdfService.downloadVoucherPdf(id, res);
  }

  @Get(':id/provisional-all-voucher-pdf/:groupType/:branding')
  @ApiOperation({ summary: 'Download provisional itinerary vouchers before confirmation' })
  async downloadProvisionalAllVoucherPdf(
    @Param('id', ParseIntPipe) id: number,
    @Param('groupType', ParseIntPipe) groupType: number,
    @Param('branding') branding: string,
    @Res() res: Response,
    @Req() req: Request,
  ) {
    const user = (req as any).user;
    const role = getSavedLegRole(user);
    if (role !== SavedLegRole.ADMIN && role !== SavedLegRole.TRAVEL_EXPERT && !isSavedLegLegacyTE(user)) {
      throw new ForbiddenException('Offline booking is available to Travel Experts and Super Admins.');
    }
    this.itineraryAccessService.assertVehicleAgentHotelMutation(user);
    await this.itineraryAccessService.assertCanViewPlan(id, user);
    if (branding !== 'agent' && branding !== 'dvi') {
      throw new BadRequestException('Invalid voucher branding.');
    }
    await this.itineraryPdfService.downloadProvisionalAllVoucherPdf(id, groupType, branding, res);
  }

  @Get(':id/agent-hotel-voucher-pdf')
  @ApiOperation({ summary: 'Download agent-branded hotel voucher PDF' })
  async downloadAgentHotelVoucherPdf(
    @Param('id', ParseIntPipe) id: number,
    @Res() res: Response,
    @Req() req: Request,
  ) {
    await this.itineraryAccessService.assertCanViewPlan(id, (req as any).user);
    await this.itineraryPdfService.downloadHotelVoucherPdf(id, res, 'agent');
  }

  @Get(':id/hotel-voucher-pdf')
  @ApiOperation({ summary: 'Download hotel voucher PDF for a confirmed itinerary' })
  async downloadHotelVoucherPdf(
    @Param('id', ParseIntPipe) id: number,
    @Res() res: Response,
    @Req() req: Request,
  ) {
    await this.itineraryAccessService.assertCanViewPlan(id, (req as any).user);
    await this.itineraryPdfService.downloadHotelVoucherPdf(id, res);
  }

  @Get(':id/agent-vehicle-voucher-pdf')
  @ApiOperation({ summary: 'Download agent-branded vehicle voucher PDF' })
  async downloadAgentVehicleVoucherPdf(
    @Param('id', ParseIntPipe) id: number,
    @Res() res: Response,
    @Req() req: Request,
  ) {
    await this.itineraryAccessService.assertCanViewPlan(id, (req as any).user);
    await this.itineraryPdfService.downloadVehicleVoucherPdf(id, res, 'agent');
  }

  @Get(':id/vehicle-voucher-pdf')
  @ApiOperation({ summary: 'Download vehicle voucher PDF for a confirmed itinerary' })
  async downloadVehicleVoucherPdf(
    @Param('id', ParseIntPipe) id: number,
    @Res() res: Response,
    @Req() req: Request,
  ) {
    await this.itineraryAccessService.assertCanViewPlan(id, (req as any).user);
    await this.itineraryPdfService.downloadVehicleVoucherPdf(id, res);
  }


  @Get(':id/dvi-vehicle-voucher-pdf')
  @ApiOperation({
    summary:
      'Download DVI-branded Transport Voucher PDF for sharing',
  })
  async downloadDviVehicleVoucherPdf(
    @Param('id', ParseIntPipe)
    id: number,
    @Res()
    res: Response,
    @Req() req: Request,
  ) {
    await this.itineraryAccessService.assertCanViewPlan(id, (req as any).user);
    await this.itineraryPdfService.downloadDviVehicleVoucherPdf(
      id,
      res,
    );
  }

@Get(':id/pluck-card-data')
@ApiOperation({
  summary: 'Get pluck card data for a confirmed itinerary'
})
async getPluckCardData(
  @Param('id', ParseIntPipe) id: number,
  @Req() req: Request,
) {
  await this.itineraryAccessService.assertCanViewPlan(
    id,
    (req as any).user,
  );

  return this.svc.getPluckCardData(id);
}

  @Get(':id/agent-pluck-card-pdf')
  @ApiOperation({ summary: 'Download agent-branded pluck card PDF' })
  async downloadAgentPluckCardPdf(
    @Param('id', ParseIntPipe) id: number,
    @Res() res: Response,
    @Req() req: Request,
  ) {
    await this.itineraryAccessService.assertCanViewPlan(id, (req as any).user);
    await this.itineraryPdfService.downloadPluckCardPdf(id, res, 'agent');
  }

  @Get(':id/dvi-pluck-card-pdf')
  @ApiOperation({ summary: 'Download DVI-branded pluck card PDF' })
  async downloadDviPluckCardPdf(
    @Param('id', ParseIntPipe) id: number,
    @Res() res: Response,
    @Req() req: Request,
  ) {
    await this.itineraryAccessService.assertCanViewPlan(id, (req as any).user);
    await this.itineraryPdfService.downloadPluckCardPdf(id, res, 'dvi');
  }

@Get(':id/pluck-card-pdf')
@ApiOperation({
  summary: 'Download pluck card PDF for a confirmed itinerary'
})
async downloadPluckCardPdf(
  @Param('id', ParseIntPipe) id: number,
  @Res() res: Response,
  @Req() req: Request,
) {
  await this.itineraryAccessService.assertCanViewPlan(
    id,
    (req as any).user,
  );

  await this.itineraryPdfService.downloadPluckCardPdf(
    id,
    res,
  );
}

 // Hotel Voucher Endpoints
  @Get(':id/hotel-vouchers/cancellation-policies')
  @ApiOperation({ summary: 'Get all cancellation policies for itinerary hotels' })
  async getAllHotelCancellationPolicies(
    @Param('id', ParseIntPipe) itineraryPlanId: number,
    @Req() req: Request,
  ) {
    this.itineraryAccessService.assertVehicleAgentHotelMutation((req as any).user);
    await this.itineraryAccessService.assertCanViewPlan(itineraryPlanId, (req as any).user);
    return this.hotelVoucherService.getAllCancellationPolicies(itineraryPlanId);
  }

  @Get(':id/hotel-vouchers/:hotelId/cancellation-policies')
  @ApiOperation({ summary: 'Get cancellation policies for a specific hotel' })
  async getHotelCancellationPolicies(
    @Param('id', ParseIntPipe) itineraryPlanId: number,
    @Param('hotelId', ParseIntPipe) hotelId: number,
    @Req() req: Request,
  ) {
    this.itineraryAccessService.assertVehicleAgentHotelMutation((req as any).user);
    await this.itineraryAccessService.assertCanViewPlan(itineraryPlanId, (req as any).user);
    return this.hotelVoucherService.getHotelCancellationPolicies(itineraryPlanId, hotelId);
  }

  @Post(':id/hotel-vouchers/cancellation-policies')
  @ApiOperation({ summary: 'Add a cancellation policy for a hotel' })
  async addCancellationPolicy(
    @Param('id', ParseIntPipe) itineraryPlanId: number,
    @Body() dto: AddCancellationPolicyDto,
    @Req() req: any,
  ) {
    this.itineraryAccessService.assertVehicleAgentHotelMutation((req as any).user);
    await this.itineraryAccessService.assertCanEditPlan(itineraryPlanId, (req as any).user);
    const userId = Number(req.user?.userId ?? 1);
    return this.hotelVoucherService.addCancellationPolicy(
      { ...dto, itineraryPlanId },
      userId,
    );
  }

  @Delete(':id/hotel-vouchers/cancellation-policies/:policyId')
  @ApiOperation({ summary: 'Delete a cancellation policy' })
  async deleteCancellationPolicy(
    @Param('id', ParseIntPipe) itineraryPlanId: number,
    @Param('policyId', ParseIntPipe) policyId: number,
    @Req() req: Request,
  ) {
    this.itineraryAccessService.assertVehicleAgentHotelMutation((req as any).user);
    await this.itineraryAccessService.assertCanEditPlan(itineraryPlanId, (req as any).user);
    return this.hotelVoucherService.deleteCancellationPolicy(policyId);
  }

  @Post(':id/hotel-vouchers')
  @ApiOperation({ summary: 'Create hotel vouchers' })
  async createHotelVouchers(
    @Param('id', ParseIntPipe) itineraryPlanId: number,
    @Body() dto: CreateVoucherDto,
    @Req() req: any,
  ) {
    this.itineraryAccessService.assertVehicleAgentHotelMutation((req as any).user);
    await this.itineraryAccessService.assertCanEditPlan(itineraryPlanId, (req as any).user);
    const userId = Number(req.user?.userId ?? 1);
    return this.hotelVoucherService.createHotelVouchers(
      { ...dto, itineraryPlanId },
      userId,
    );
  }

  @Post(':id/hotel-cancellations')
  @ApiOperation({ summary: 'Cancel hotels for selected routes/hotel details or full itinerary' })
  async cancelHotelVouchers(
    @Param('id', ParseIntPipe) itineraryPlanId: number,
    @Body() dto: CancelHotelVouchersDto,
    @Req() req: any,
  ) {
    this.itineraryAccessService.assertVehicleAgentHotelMutation((req as any).user);
    await this.itineraryAccessService.assertCanEditPlan(itineraryPlanId, (req as any).user);
    const userId = Number(req.user?.userId ?? 1);
    return this.hotelVoucherService.cancelHotelsForItinerary(
      itineraryPlanId,
      dto,
      userId,
    );
  }

  @Get(':id/hotel-vouchers/default-terms')
  @ApiOperation({ summary: 'Get default voucher terms from global settings' })
  async getDefaultVoucherTerms(
    @Param('id', ParseIntPipe) itineraryPlanId: number,
    @Req() req: Request,
  ) {
    this.itineraryAccessService.assertVehicleAgentHotelMutation((req as any).user);
    await this.itineraryAccessService.assertCanViewPlan(itineraryPlanId, (req as any).user);
    return { terms: await this.hotelVoucherService.getDefaultVoucherTerms() };
  }

  @Get(':id/hotel-vouchers/:hotelId')
  @ApiOperation({ summary: 'Get existing voucher for a hotel' })
  async getHotelVoucher(
    @Param('id', ParseIntPipe) itineraryPlanId: number,
    @Param('hotelId', ParseIntPipe) hotelId: number,
    @Req() req: Request,
  ) {
    this.itineraryAccessService.assertVehicleAgentHotelMutation((req as any).user);
    await this.itineraryAccessService.assertCanViewPlan(itineraryPlanId, (req as any).user);
    return this.hotelVoucherService.getHotelVoucher(itineraryPlanId, hotelId);
  }

  @Get(':id/vehicle-vouchers/cancellation-policies')
  @ApiOperation({ summary: 'Get all cancellation policies for itinerary vehicles' })
  async getAllVehicleCancellationPolicies(
    @Param('id', ParseIntPipe) itineraryPlanId: number,
    @Req() req: Request,
  ) {
    await this.itineraryAccessService.assertCanViewPlan(itineraryPlanId, (req as any).user);
    return this.vehicleVoucherService.getAllCancellationPolicies(itineraryPlanId);
  }

  @Get(':id/vehicle-vouchers/:vendorId/:vendorVehicleTypeId/cancellation-policies')
  @ApiOperation({ summary: 'Get cancellation policies for a specific vendor vehicle type' })
  async getVehicleCancellationPolicies(
    @Param('id', ParseIntPipe) itineraryPlanId: number,
    @Param('vendorId', ParseIntPipe) vendorId: number,
    @Param('vendorVehicleTypeId', ParseIntPipe) vendorVehicleTypeId: number,
    @Req() req: Request,
  ) {
    await this.itineraryAccessService.assertCanViewPlan(itineraryPlanId, (req as any).user);
    return this.vehicleVoucherService.getVehicleCancellationPolicies(
      itineraryPlanId,
      vendorId,
      vendorVehicleTypeId,
    );
  }

  @Post(':id/vehicle-vouchers/cancellation-policies')
  @ApiOperation({ summary: 'Add a cancellation policy for a vehicle voucher group' })
  async addVehicleCancellationPolicy(
    @Param('id', ParseIntPipe) itineraryPlanId: number,
    @Body() dto: AddVehicleCancellationPolicyDto,
    @Req() req: any,
  ) {
    await this.itineraryAccessService.assertCanEditPlan(itineraryPlanId, (req as any).user);
    const userId = Number(req.user?.userId ?? 1);
    return this.vehicleVoucherService.addCancellationPolicy(
      { ...dto, itineraryPlanId },
      userId,
    );
  }

  @Delete(':id/vehicle-vouchers/cancellation-policies/:policyId')
  @ApiOperation({ summary: 'Delete a vehicle cancellation policy' })
  async deleteVehicleCancellationPolicy(
    @Param('id', ParseIntPipe) itineraryPlanId: number,
    @Param('policyId', ParseIntPipe) policyId: number,
    @Req() req: Request,
  ) {
    await this.itineraryAccessService.assertCanEditPlan(itineraryPlanId, (req as any).user);
    return this.vehicleVoucherService.deleteCancellationPolicy(policyId);
  }

  @Post(':id/vehicle-vouchers')
  @ApiOperation({ summary: 'Create or update vehicle vouchers' })
  async createVehicleVouchers(
    @Param('id', ParseIntPipe) itineraryPlanId: number,
    @Body() dto: CreateVehicleVoucherDto,
    @Req() req: any,
  ) {
    await this.itineraryAccessService.assertCanEditPlan(itineraryPlanId, (req as any).user);
    const userId = Number(req.user?.userId ?? 1);
    return this.vehicleVoucherService.createVehicleVouchers(
      { ...dto, itineraryPlanId },
      userId,
    );
  }

  @Get(':id/vehicle-vouchers/default-terms')
  @ApiOperation({ summary: 'Get default vehicle voucher terms from global settings' })
  async getDefaultVehicleVoucherTerms(@Param('id', ParseIntPipe) itineraryPlanId: number, @Req() req: Request) {
    await this.itineraryAccessService.assertCanViewPlan(itineraryPlanId, (req as any).user);
    return { terms: await this.vehicleVoucherService.getDefaultVoucherTerms() };
  }

  @Get(':id/vehicle-vouchers/:vendorEligibleId')
  @ApiOperation({ summary: 'Get existing voucher for a vehicle vendor-eligible row' })
  async getVehicleVoucher(
    @Param('id', ParseIntPipe) itineraryPlanId: number,
    @Param('vendorEligibleId', ParseIntPipe) vendorEligibleId: number,
    @Req() req: Request,
  ) {
    await this.itineraryAccessService.assertCanViewPlan(itineraryPlanId, (req as any).user);
    return this.vehicleVoucherService.getVehicleVoucher(itineraryPlanId, vendorEligibleId);
  }

  @Post(':id/vehicle-vouchers/:voucherId/email')
  async sendSupplierVehicleVoucher(
    @Param('id', ParseIntPipe) planId: number,
    @Param('voucherId', ParseIntPipe) voucherId: number,
    @Req() req: Request,
  ) {
    await this.itineraryAccessService.assertCanEditPlan(planId, (req as any).user);
    return this.supplierVoucherService.sendVehicleVoucher(planId, voucherId);
  }

  @Patch(':id/vehicle-vouchers/:vendorEligibleId/confirmation')
  @ApiOperation({ summary: 'Update supplier confirmation details for a vehicle voucher' })
  async updateVehicleVoucherConfirmation(
    @Param('id', ParseIntPipe) itineraryPlanId: number,
    @Param('vendorEligibleId', ParseIntPipe) vendorEligibleId: number,
    @Body() dto: UpdateVehicleVoucherConfirmationDto,
    @Req() req: Request,
  ) {
    await this.itineraryAccessService.assertCanEditPlan(itineraryPlanId, (req as any).user);
    return this.vehicleVoucherService.updateVehicleVoucherConfirmation(
      itineraryPlanId,
      vendorEligibleId,
      dto,
    );
  }

@Get('confirmed/:confirmedId/pluck-card-data')
@ApiOperation({
  summary: 'Get pluck card data by confirmed plan id'
})
async getPluckCardDataByConfirmedId(
  @Param('confirmedId', ParseIntPipe)
  confirmedId: number,
  @Req() req: Request,
) {
  const access =
    await this.itineraryAccessService
      .getConfirmedPlanAccessDecision(
        confirmedId,
        (req as any).user,
      );

  if (!access.exists || !access.allowed) {
    return this.denyItineraryAccess(
      access.redirectTo || '/confirmed-itinerary',
    );
  }

  return this.svc.getPluckCardDataByConfirmedId(
    confirmedId,
  );
}

  @Get(':id/invoice-data')
  @ApiOperation({ summary: 'Get invoice data for a confirmed itinerary' })
  @Public()
  async getInvoiceData(@Param('id', ParseIntPipe) id: number) {
    return this.svc.getInvoiceData(id);
  }

  @Get(':id/invoice-pdf')
  @ApiOperation({ summary: 'Download tax or proforma invoice PDF for a confirmed itinerary' })
  @ApiQuery({ name: 'type', required: false, enum: ['tax', 'proforma'] })
  @Public()
  async downloadInvoicePdf(
    @Param('id', ParseIntPipe) id: number,
    @Query('type') type: 'tax' | 'proforma' = 'tax',
    @Res() res: Response,
  ) {
    const normalizedType = String(type || 'tax').trim().toLowerCase() === 'proforma' ? 'proforma' : 'tax';
    await this.itineraryPdfService.downloadInvoicePdf(id, normalizedType, res);
  }

  @Post(':id/manual-hotspot/preview')
  @ApiOperation({ summary: 'Preview adding a manual hotspot to a route' })
  async previewManualHotspot(
    @Param('id', ParseIntPipe) planId: number,
    @Body()
    body: {
      routeId: number;
      hotspotId: number;
      hotspotIds?: number[];
      anchorType?: 'after_travel';
      anchorIndex?: number;
      allowTopPriorityRemoval?: boolean;
      selectedHotspotIds?: number[];
      debug?: boolean;
    },
  ) {
    const rawHotspotIds = Array.isArray(body.hotspotIds) && body.hotspotIds.length > 0
      ? body.hotspotIds
      : [body.hotspotId, ...(Array.isArray(body.selectedHotspotIds) ? body.selectedHotspotIds : [])];
    const resolvedHotspotIds = Array.from(new Set(
      (rawHotspotIds || [])
        .map((id) => Number(id || 0))
        .filter((id) => Number.isFinite(id) && id > 0),
    ));

    return this.svc.previewManualHotspotsBatch(planId, body.routeId, resolvedHotspotIds, {
      anchorType: body.anchorType,
      anchorIndex: body.anchorIndex,
      allowTopPriorityRemoval: body.allowTopPriorityRemoval === true,
      debug: body.debug === true,
      focusHotspotId: Number(body.hotspotId || 0) > 0 ? Number(body.hotspotId) : undefined,
      previewOnly: true,
    });
  }

  @Post(':id/manual-hotspot')
  @ApiOperation({ summary: 'Add a manual hotspot to a route and rebuild timeline' })
  async addManualHotspot(
    @Param('id', ParseIntPipe) planId: number,
    @Body()
    body: {
      routeId: number;
      hotspotId: number;
      anchorType?: 'after_travel';
      anchorIndex?: number;
      allowTopPriorityRemoval?: boolean;
    },
    @Req() req: any,
  ) {
    const userId = Number(req.user?.userId ?? 1);
    return this.svc.addManualHotspot(planId, body.routeId, body.hotspotId, userId, {
      anchorType: body.anchorType,
      anchorIndex: body.anchorIndex,
      allowTopPriorityRemoval: body.allowTopPriorityRemoval === true,
    });
  }

  @Post(':planId/manual-hotspot/fit-preview')
  @ApiOperation({ summary: 'Preview exact Fit Here manual hotspot insertion and cache the attempt' })
  async previewManualHotspotFitHere(
    @Param('planId', ParseIntPipe) planId: number,
    @Body()
    body: {
      routeId: number;
      selectedHotspotId: number;
      anchor: {
        anchorType?: 'BETWEEN_ROWS' | 'BEFORE_ROW' | 'AFTER_ROW' | 'BEFORE_HOTEL' | 'after_travel';
        anchorIndex?: number;
        anchorIntent?: 'AFTER_START' | 'AFTER_ATTRACTION';
        beforeRowId?: string | number | null;
        afterRowId?: string | number | null;
        beforeRowType?: string | null;      // NEW: accept from frontend
        afterRowType?: string | null;       // NEW: accept from frontend
        beforeHotspotId?: number | null;
        afterHotspotId?: number | null;
        beforeRouteHotspotId?: number | null; // NEW: accept from frontend
        afterRouteHotspotId?: number | null;  // NEW: accept from frontend
        anchorFrom?: string | null;
        anchorTo?: string | null;
        anchorLabel?: string | null;          // NEW: accept from frontend
        anchorTimeRange?: string | null;
      };
      allowP3Removal?: boolean;
      allowP1P2Removal?: boolean;
    },
  ) {
    return this.svc.previewManualHotspotFitHere(planId, body);
  }
  @Post(':planId/manual-hotspot/auto-fit-preview')
  @ApiOperation({ summary: 'Auto-preview selected manual hotspot across all valid Fit Here positions' })
  async previewManualHotspotAutoFitHere(
    @Param('planId', ParseIntPipe) planId: number,
    @Body()
    body: {
      routeId: number;
      selectedHotspotId: number;
      anchors: Array<{
        anchorType?: 'BETWEEN_ROWS';
        anchorIntent?: 'AFTER_START' | 'AFTER_ATTRACTION';
        anchorIndex?: number;
        beforeHotspotId?: number | null;
        afterHotspotId?: number | null;
        beforeRouteHotspotId?: number | null;
        afterRouteHotspotId?: number | null;
        anchorFrom?: string | null;
        anchorTo?: string | null;
        anchorLabel?: string | null;
        anchorTimeRange?: string | null;
        afterRowType?: string | null;
        beforeRowType?: string | null;
      }>;
      allowP3Removal?: boolean;
      allowP1P2Removal?: boolean;
    },
  ) {
    return this.svc.previewManualHotspotAutoFitHere(planId, body);
  }

  @Post(':planId/manual-hotspot/fit-confirm')
  @ApiOperation({ summary: 'Confirm a cached Fit Here manual hotspot insertion attempt' })
  async confirmManualHotspotFitHere(
    @Param('planId', ParseIntPipe) planId: number,
    @Body() body: {
      attemptId: string;
      allowTimingRisk?: boolean;
      allowPriorityRemoval?: boolean;
      allowClosedHotspotConflict?: boolean;
      acknowledgedRemovedHotspotIds?: number[];
    },
    @Req() req: any,
  ) {
    if (itineraryAutomaticOptimizationEnabled()) await this.itineraryAccessService.assertCanEditPlan(planId, req.user);
    return this.svc.confirmManualHotspotFitHere(
      planId,
      {
        attemptId: String(body?.attemptId || ''),
        allowTimingRisk: body?.allowTimingRisk === true,
        allowPriorityRemoval: body?.allowPriorityRemoval === true,
        allowClosedHotspotConflict: body?.allowClosedHotspotConflict === true,
        acknowledgedRemovedHotspotIds: Array.isArray(body?.acknowledgedRemovedHotspotIds)
          ? body.acknowledgedRemovedHotspotIds.map((id: any) => Number(id)).filter((id: number) => id > 0)
          : [],
      },
      Number(req?.user?.userId || 1),
    );
  }

  @Post(':planId/routes/:routeId/manual-hotspots/:candidateHotspotId/build-matrix')
  @ApiOperation({ summary: 'Build focused manual hotspot matrix for selected route slot pairs' })
  async buildManualHotspotMatrix(
    @Param('planId') planId: string,
    @Param('routeId') routeId: string,
    @Param('candidateHotspotId') candidateHotspotId: string,
    @Req() req: any,
  ) {
    const normalizedPlanId = Number(planId || 0);
    const normalizedRouteId = Number(routeId || 0);
    const normalizedCandidateHotspotId = Number(candidateHotspotId || 0);

    if (!Number.isInteger(normalizedPlanId) || normalizedPlanId <= 0) {
      throw new BadRequestException('planId must be a positive integer');
    }
    if (!Number.isInteger(normalizedRouteId) || normalizedRouteId <= 0) {
      throw new BadRequestException('routeId must be a positive integer');
    }
    if (!Number.isInteger(normalizedCandidateHotspotId) || normalizedCandidateHotspotId <= 0) {
      throw new BadRequestException('candidateHotspotId must be a positive integer');
    }

    return this.svc.buildMissingManualHotspotMatrix({
      planId: normalizedPlanId,
      routeId: normalizedRouteId,
      candidateHotspotId: normalizedCandidateHotspotId,
      userId: Number(req?.user?.userId || 1),
    });
  }

  @Post(':id/manual-hotspots/apply')
  @ApiOperation({ summary: 'Apply manual hotspots to a route as one optimized batch' })
  async applyManualHotspots(
    @Param('id', ParseIntPipe) planId: number,
    @Body()
    body: {
      routeId: number;
      hotspotIds: number[];
      anchorType?: 'after_travel';
      anchorIndex?: number;
      allowTopPriorityRemoval?: boolean;
      forceConflictInsertion?: boolean;
      manualTimingPolicy?: any;
      matrixPreferredSlot?: {
        fromHotspotId?: number;
        toHotspotId?: number;
        slotIndex?: number;
        source?: 'BEST_FIT';
      };
    },
    @Req() req: any,
    @Res({ passthrough: true }) res: Response,
  ) {
    const userId = Number(req.user?.userId ?? 1);
    const result: any = await this.svc.applyManualHotspotsBatch(planId, body.routeId, body.hotspotIds, userId, {
      anchorType: body.anchorType,
      anchorIndex: body.anchorIndex,
      allowTopPriorityRemoval: body.allowTopPriorityRemoval === true,
      forceConflictInsertion: body.forceConflictInsertion === true,
      manualTimingPolicy: body.manualTimingPolicy,
      matrixPreferredSlot: body.matrixPreferredSlot,
    });

    if (String(result?.code || '') === 'MANUAL_INSERT_EXCEEDS_DAY_END') {
      res.status(409);
    } else if (
      result?.success === false
      || (
        result?.inserted === false
        && String(result?.code || '') !== 'MANUAL_HOTSPOT_ALREADY_EXISTS_IN_ROUTE'
      )
    ) {
      res.status(409);
    }

    return result;
  }

  @Post(':planId/automatic-sightseeing/improve')
  @ApiOperation({ summary: 'Request a fresh AI sightseeing optimization for an editable quotation' })
  improveSightseeing(@Param('planId', ParseIntPipe) planId: number, @Req() req: Request) {
    return this.automaticOptimization.improveWithAi(planId, (req as any).user);
  }

  @Post(':planId/automatic-sightseeing')
  @ApiOperation({ summary: 'Schedule selected hotspots together in the destination stay' })
  addAutomaticSightseeing(@Param('planId', ParseIntPipe) planId: number,
    @Body() body: { routeId?: number; hotspotIds?: number[] }, @Req() req: Request) {
    const routeId = Number(body?.routeId);
    if (!Number.isSafeInteger(routeId) || routeId <= 0) throw new BadRequestException('Select an itinerary day.');
    return this.automaticOptimization.addVisits(planId, routeId, body?.hotspotIds, (req as any).user);
  }

  @Get(':quoteId/automatic-sightseeing')
  @Header('Cache-Control', 'no-store')
  async automaticSightseeingStatus(@Param('quoteId') quoteId: string, @Req() req: Request, @Query('run') run?: string) {
    if (!itineraryAutomaticOptimizationEnabled()) throw new NotFoundException();
    const decision = await this.itineraryAccessService.getQuoteAccessDecision(quoteId, (req as any).user);
    if (!decision.exists || !decision.allowed) throw new NotFoundException();
    const runId = run === undefined ? undefined : Number(run);
    if (runId !== undefined && (!Number.isSafeInteger(runId) || runId <= 0)) throw new BadRequestException('Invalid optimization run.');
    return this.automaticOptimization.status(quoteId, runId);
  }

  @Delete(':id/manual-hotspot/:hotspotId')
  @ApiOperation({ summary: 'Remove a manual hotspot and rebuild timeline' })
  async removeManualHotspot(
    @Param('id', ParseIntPipe) planId: number,
    @Param('hotspotId', ParseIntPipe) hotspotId: number,
    @Req() req: any,
  ) {
    const userId = Number(req.user?.userId ?? 1);
    return this.svc.removeManualHotspot(planId, hotspotId, userId);
  }

  @Post(':id/route/:routeId/rebuild')
  @ApiOperation({ summary: 'Rebuild hotspots for a route (clears exclusions and rebuilds fresh)' })
  @ApiParam({ name: 'id', example: 33977, description: 'Plan ID' })
  @ApiParam({ name: 'routeId', example: 207447, description: 'Route ID' })
  async rebuildRoute(
    @Param('id', ParseIntPipe) planId: number,
    @Param('routeId', ParseIntPipe) routeId: number,
    @Req() req: any,
  ) {
    const userId = Number(req.user?.userId ?? 1);
    const result = await this.svc.rebuildRouteHotspotsForDay(planId, routeId, userId);
    await this.automaticOptimization.afterSave(planId, req.user, 'reset', routeId);
    return result;
  }

  @Post(':planId/routes/:routeId/rebuild-hotspots')
  @ApiOperation({ summary: 'Reset and rebuild hotspots for a specific day/route' })
  @ApiParam({ name: 'planId', example: 33977, description: 'Plan ID' })
  @ApiParam({ name: 'routeId', example: 207447, description: 'Route ID' })
  async rebuildRouteHotspotsForDay(
    @Param('planId', ParseIntPipe) planId: number,
    @Param('routeId', ParseIntPipe) routeId: number,
    @Req() req: any,
  ) {
    const userId = Number(req.user?.userId ?? 1);
    const result = await this.svc.rebuildRouteHotspotsForDay(planId, routeId, userId);
    await this.automaticOptimization.afterSave(planId, req.user, 'reset', routeId);
    return result;
  }

   @Patch(':id/route/:routeId/via-routes')
  @ApiOperation({ summary: 'Update Via Routes for an editable Travel Expert itinerary day' })
  async updateDayViaRoutes(
    @Param('id', ParseIntPipe) planId: number,
    @Param('routeId', ParseIntPipe) routeId: number,
    @Body() body: { viaRouteIds?: unknown; expectedViaRouteIds?: unknown },
    @Req() req: any,
  ) {
    const viewer = req.user;
    if (getSavedLegRole(viewer) !== SavedLegRole.TRAVEL_EXPERT && !isSavedLegLegacyTE(viewer)) {
      throw new ForbiddenException('Via Route editing is available only to Travel Experts.');
    }
    const userId = Number(viewer?.userId);
    if (!Number.isSafeInteger(userId) || userId <= 0) {
      throw new ForbiddenException('An authenticated user is required.');
    }
    await this.itineraryAccessService.assertCanEditPlan(planId, viewer);
    const result = await this.svc.updateDayViaRoutes(planId, routeId, userId, body?.viaRouteIds, body?.expectedViaRouteIds);
    await this.automaticOptimization.afterSave(planId, viewer, 'route', routeId);
    return result;
  }

  @Patch(':id/route/:routeId/times')
  @ApiOperation({ summary: 'Update route start and end times' })
  async updateRouteTimes(
    @Param('id', ParseIntPipe) planId: number,
    @Param('routeId', ParseIntPipe) routeId: number,
    @Body()
    body: {
      startTime: string;
      endTime: string;
      previousDayBillingDecisionProvided?: boolean;
      previousDayBillingConfirmed?: boolean;
      transportEarlyArrivalOption?: TransportEarlyArrivalOption | null;
      transportEarlyArrivalHotelName?: string | null;
      transportEarlyArrivalLocationName?: string | null;
      transportEarlyArrivalRestMinutes?: number | null;
      changeType?: 'ROUTE_START' | 'ROUTE_END' | 'FINAL_DAY_DEPARTURE';
    },
    @Req() req: any,
  ) {
    const userId = Number(req.user?.userId);
    if (!Number.isSafeInteger(userId) || userId <= 0) throw new ForbiddenException('An authenticated user is required.');
    await this.itineraryAccessService.assertCanEditPlan(planId, req.user);
    const result = await this.svc.updateRouteTimes(
      planId,
      routeId,
      body.startTime,
      body.endTime,
      body.previousDayBillingDecisionProvided,
      body.previousDayBillingConfirmed,
      body.transportEarlyArrivalOption,
      body.transportEarlyArrivalHotelName,
      body.transportEarlyArrivalLocationName,
      body.transportEarlyArrivalRestMinutes,
      body.changeType,
      userId,
    );
    await this.automaticOptimization.afterSave(planId, req.user, 'route', routeId);
    return result;
  }

  @Post(':id/cross-day-optimizer/dry-run')
  @ApiOperation({ summary: 'Dry-run the same-city cross-day hotspot optimizer' })
  async dryRunSameCityCrossDayOptimizer(
    @Param('id', ParseIntPipe) planId: number,
    @Body()
    body: {
      quoteId?: string;
      maxMoves?: number;
    },
  ) {
    return this.sameCityCrossDayOptimizerService.analyzePlanId(planId, {
      quoteId: body?.quoteId,
      dryRun: true,
      maxMoves: body?.maxMoves,
    });
  }

  @Post(':id/cross-day-optimizer/apply')
  @ApiOperation({ summary: 'Apply the same-city cross-day hotspot optimizer' })
  async applySameCityCrossDayOptimizer(
    @Param('id', ParseIntPipe) planId: number,
    @Body()
    body: {
      quoteId?: string;
      maxMoves?: number;
    },
    @Req() req: any,
  ) {
    const userId = Number(req.user?.userId ?? 1);
    const result = await this.sameCityCrossDayOptimizerService.analyzePlanId(planId, {
      quoteId: body?.quoteId,
      dryRun: false,
      maxMoves: body?.maxMoves,
    });

    return {
      ...result,
      requestedByUserId: userId,
    };
  }

  @Post('templates/save')
  @ApiOperation({ summary: 'Save reusable itinerary template from an existing plan' })
  async saveReusableTemplate(
    @Body() body: { planId: number; templateName?: string },
    @Req() req: any,
  ) {
    const userId = Number(req.user?.userId ?? 1);
    return this.svc.saveReusableTemplate(body, userId);
  }

  @Get('templates/match')
  @ApiOperation({ summary: 'Load latest reusable itinerary template by source, destination, and day count' })
  async getReusableTemplateMatch(
    @Query('sourceLocation') sourceLocation: string,
    @Query('destinationLocation') destinationLocation: string,
    @Query('dayCount') dayCount: string,
    @Query('scope') scope?: string,
  ) {
    const parsedDayCount = Number(dayCount || 0);
    if (!Number.isInteger(parsedDayCount) || parsedDayCount <= 0) {
      throw new BadRequestException('dayCount must be a positive integer');
    }

    return this.svc.getReusableTemplateMatch(
      sourceLocation,
      destinationLocation,
      parsedDayCount,
      scope,
    );
  }

 /**
   * Hotel Cancellation Endpoints
 */
  @Get('cancellation/:confirmedPlanId')
  @ApiOperation({ summary: 'Get confirmed itinerary with hotels for cancellation page' })
  @ApiParam({ name: 'confirmedPlanId', example: 1, description: 'Confirmed Plan ID' })
  async getConfirmedItineraryForCancellation(
    @Param('confirmedPlanId', ParseIntPipe) confirmedPlanId: number,
  ) {
    return this.svc.getConfirmedItineraryForCancellation(confirmedPlanId);
  }

  @Post('cancellation/:confirmedPlanId/charges')
  @ApiOperation({ summary: 'Get cancellation charges for entire day' })
  @ApiParam({ name: 'confirmedPlanId', example: 1, description: 'Confirmed Plan ID' })
  async getEntireDayCancellationCharges(
    @Param('confirmedPlanId', ParseIntPipe) confirmedPlanId: number,
    @Body() body: { hotel_id: number; date: string; cancellation_percentage?: number },
  ) {
    return this.svc.getEntireDayCancellationCharges(
      confirmedPlanId,
      body.hotel_id,
      body.date,
      body.cancellation_percentage || 10,
    );
  }

  @Post('cancellation/:confirmedPlanId/cancel-hotel')
  @ApiOperation({ summary: 'Execute hotel cancellation' })
  @ApiParam({ name: 'confirmedPlanId', example: 1, description: 'Confirmed Plan ID' })
  async cancelHotel(
    @Param('confirmedPlanId', ParseIntPipe) confirmedPlanId: number,
    @Body()
    body: {
      hotel_id: number;
      date: string;
      total_cancellation_charge: number;
      total_refund_amount: number;
      defect_type?: string;
    },
  ) {
    return this.svc.cancelHotel(
      confirmedPlanId,
      body.hotel_id,
      body.date,
      body.total_cancellation_charge,
      body.total_refund_amount,
      body.defect_type || 'dvi',
    );
  }

  @Get('hotel-rooms/categories')
  @ApiOperation({ summary: 'Get hotel room categories for selection modal' })
  @ApiQuery({ name: 'itinerary_plan_hotel_details_ID', required: true, type: Number })
  @ApiQuery({ name: 'itinerary_plan_id', required: true, type: Number })
  @ApiQuery({ name: 'itinerary_route_id', required: true, type: Number })
  @ApiQuery({ name: 'hotel_id', required: true, type: Number })
  @ApiQuery({ name: 'group_type', required: true, type: Number })
  @ApiOkResponse({ type: HotelRoomCategoriesListResponseDto })
  async getHotelRoomCategories(@Query() query: GetHotelRoomCategoriesDto, @Req() req: Request) {
    this.itineraryAccessService.assertVehicleAgentHotelMutation((req as any).user);
    await this.itineraryAccessService.assertCanViewPlan(Number(query.itinerary_plan_id), (req as any).user);
 // Parse and validate group_type
    const groupType = Number(query.group_type);
    if (!groupType || groupType < 1 || groupType > 4) {
      throw new BadRequestException('Invalid group_type. Must be between 1-4 (Budget, Mid-Range, Premium, Luxury)');
    }

    return this.svc.getHotelRoomCategories({
      itinerary_plan_hotel_details_ID: Number(query.itinerary_plan_hotel_details_ID),
      itinerary_plan_id: Number(query.itinerary_plan_id),
      itinerary_route_id: Number(query.itinerary_route_id),
      hotel_id: Number(query.hotel_id),
      group_type: groupType,
      hotel_code: query.hotel_code,
      provider: query.provider,
      hotel_name: query.hotel_name,
    });
  }

  @Post('hotel-rooms/update-category')
  @ApiOperation({ summary: 'Update room category selection' })
  @ApiBody({ type: UpdateRoomCategoryDto })
  async updateRoomCategory(@Body() dto: UpdateRoomCategoryDto, @Req() req: Request) {
    this.itineraryAccessService.assertVehicleAgentHotelMutation((req as any).user);
    await this.itineraryAccessService.assertCanEditPlan(Number(dto.itinerary_plan_id), (req as any).user);
    return this.svc.updateRoomCategory({
      itinerary_plan_hotel_room_details_ID: dto.itinerary_plan_hotel_room_details_ID,
      itinerary_plan_hotel_details_ID: dto.itinerary_plan_hotel_details_ID,
      itinerary_plan_id: dto.itinerary_plan_id,
      itinerary_route_id: dto.itinerary_route_id,
      hotel_id: dto.hotel_id,
      group_type: dto.group_type,
      hotel_code: dto.hotel_code,
      provider: dto.provider,
      hotel_name: dto.hotel_name,
      room_type_id: dto.room_type_id,
      room_number: dto.room_number,
      room_qty: dto.room_qty,
      all_meal_plan: dto.all_meal_plan,
      breakfast_meal_plan: dto.breakfast_meal_plan,
      lunch_meal_plan: dto.lunch_meal_plan,
      dinner_meal_plan: dto.dinner_meal_plan,
    });
  }

  @Post('hotel-rooms/update-categories')
  @ApiOperation({ summary: 'Update all room category selections for one hotel night' })
  @ApiBody({ type: UpdateRoomCategoriesDto })
  async updateRoomCategories(@Body() dto: UpdateRoomCategoriesDto, @Req() req: Request) {
    this.itineraryAccessService.assertVehicleAgentHotelMutation((req as any).user);
    await this.itineraryAccessService.assertCanEditPlan(Number(dto.itinerary_plan_id), (req as any).user);
    return this.svc.updateRoomCategories({
      ...dto,
      rooms: dto.rooms,
    });
  }

 /**
   * ✅ MUST BE LAST.
   * Otherwise it will swallow routes like /customer-info/:planId, /confirmed, /latest, etc.
 */
@Get(':id/agent-profit')
async getAgentProfit(
  @Param('id', ParseIntPipe) id: number,
  @Req() req: Request,
) {
  const user = (req as any).user;

  const canViewAgentProfit =
    Number(user?.role) === 1 ||
    isAgentRole(user?.role);

  if (!canViewAgentProfit) {
    throw new ForbiddenException(
      'Only Admin and Agent can view agent profit',
    );
  }

  const access =
    await this.itineraryAccessService.getPlanAccessDecision(
      id,
      user,
    );

  if (!access.exists || !access.allowed) {
    return this.denyItineraryAccess(
      access.redirectTo || '/latest-itinerary',
    );
  }

  return this.detailsService.getAgentProfit(id);
}

  @Patch(':id/agent-profit')
  async saveAgentProfit(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { profit?: number; finalSellingPrice?: number },
    @Req() req: Request,
  ) {
    await this.itineraryAccessService.assertCanEditPlan(id, (req as any).user);
    const role = (req as any)?.user?.role;
    // Only the booking's agent may change agent-added profit.
    // Existing plan-access validation above protects the plan itself.
    if (!isAgentRole(role)) throw new ForbiddenException('Only an agent can update agent profit');
    const profit = Number(body?.profit);
    const finalSellingPrice = Number(body?.finalSellingPrice);
    if (!Number.isFinite(profit) || profit < 0 || profit > 100000000 ||
        !Number.isFinite(finalSellingPrice) || finalSellingPrice < 0 || finalSellingPrice > 100000000) {
      throw new BadRequestException('Invalid agent profit or final selling price');
    }
    return this.detailsService.saveAgentProfit(id, profit, finalSellingPrice);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get itinerary by plan id' })
  @ApiParam({ name: 'id', example: 17940 })
  @ApiQuery({
    name: 'groupType',
    required: false,
    description: 'Hotel recommendation group type (1-4)',
  })
  async findOne(
    @Param('id', ParseIntPipe) id: number,
    @Req() req: Request,
    @Query('groupType') groupType?: string,
  ) {
    const access = await this.itineraryAccessService.getPlanAccessDecision(
      id,
      (req as any).user,
    );
    if (!access.exists || !access.allowed) return this.denyItineraryAccess(access.redirectTo || '/latest-itinerary');

    const groupTypeNum = groupType ? Number(groupType) : undefined;
    return this.detailsService.findOne(id, groupTypeNum, (req as any)?.user?.role);
  }
}
