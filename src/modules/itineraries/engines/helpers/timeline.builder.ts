// FILE: src/modules/itineraries/engines/helpers/timeline.builder.ts
//
// PURPOSE:
// Orchestrate building rows for:
// dvi_itinerary_route_hotspot_details
// dvi_itinerary_route_hotspot_parking_charge
// using the helper builders.
//
// IMPORTANT:
// - This is a PHP-parity-oriented skeleton, not final parity.
// - You MUST plug in the real selected hotspots per route table
// and the real hotel location per route query where marked TODO.
// - It keeps createdByUserId = 1 to avoid changing other services.
// Later you can pass the real user id from controller service engine.

import { Prisma } from "@prisma/client";
import { BadRequestException } from "@nestjs/common";
import { chooseFeasibleViaSelectedOrder } from "./selected-via-schedule-order.helper";
import { normaliseViaSelectedHotspotIds, reserveExplicitViaVisits, mayAutoScheduleViaHotspot } from "../../utils/via-selected-hotspot-mode";
import { findReviewedSightseeingAlias } from "../../services/sightseeing-venue-identity";
import { isManualRouteHotspot } from "../../services/same-city-cross-day-optimizer.shared";
import { HotspotDetailRow, RouteRejectionSummary } from "./types";
import { RefreshmentBuilder } from "./refreshment.builder";
import { TravelSegmentBuilder } from "./travel-segment.builder";
import { HotspotSegmentBuilder } from "./hotspot-segment.builder";
import { HotelTravelBuilder, isDirectCityTransfer } from "./hotel-travel.builder";
import { ReturnSegmentBuilder } from "./return-segment.builder";
import {
  ParkingChargeBuilder,
  ParkingChargeRow,
} from "./parking-charge.builder";
import { timeToSeconds, addSeconds, secondsToTime, wrapToDay, normalizeTimeRange } from "./time.helper";
import { DistanceHelper } from "./distance.helper";
import { resolveEmptySameCityViaRoad } from "./empty-same-city-via-road.helper";
import { resolveSelectedSameCityRoad } from "./selected-same-city-road.helper";
import { MandatoryRoadTransferResolver, sharedMandatoryRoadEnabled } from "./mandatory-road-transfer.helper";
import { TimeConverter } from "./time-converter";
import { queueDeferredMustVisitHotspot } from "./deferred-retry.helper";
import {
  evaluateArrivalHotelPolicy,
  ArrivalWindow,
  HotelFlowAction,
  HotelSearchMode,
  PolicyResolutionStatus,
} from '../../services/arrival-hotel-policy.service';
import type { SameCityAllocationPlan } from '../../services/same-city-cross-day-optimizer.service';
import { CarryForwardRouteContext, TimelineRoutePolicyService } from './timeline-route-policy.service';
import { FixedTimelineAnchor, RealGapInterval, SameCityContinuationContext, TimelineAnchorPolicyService } from './timeline-anchor-policy.service';
import { TimelineOperatingHoursService } from './timeline-operating-hours.service';
import { DayTimeSlot, TimelineSlotPolicyService } from './timeline-slot-policy.service';
import { TimelineRejectionPolicyService } from './timeline-rejection-policy.service';
import { ArrivalPolicyDecisionState, TimelineDataAccessService } from './timeline-data-access.service';
import { TimelineTravelDataService } from './timeline-travel-data.service';
import { matchingHotelPoint } from '../../services/matching-hotel-point';
import { loadSightseeingLegs, shouldSwapForClosingTime, visitDuringOpeningWait } from './automatic-sightseeing-roads';
import { fillAutomaticSightseeingGaps } from './automatic-sightseeing-gap';
import { dailyKmLimit } from './strict-daily-km.helper';
import { fitLunchBeforeOpening, planFlexibleRouteLunch } from './timeline-flexible-lunch';
import { tripPoint } from '../../services/trip-advisor-road';
import type { dvi_itinerary_plan_details } from '@prisma/client';
import { TimelineCandidateFeasibilityService } from './timeline-candidate-feasibility.service';
import { TimelineCandidatePolicyService } from './timeline-candidate-policy.service';
import { TimelineDay1SourceFallbackService } from './timeline-day1-source-fallback.service';
import { TimelineRouteHotspotSelectionService } from './timeline-route-hotspot-selection.service';
import { TimelineArrivalHotelDecisionService, isMorningAirportReportWindow, isPlanAirportDepartureRoute, readMorningRouteClock, shouldKeepDestinationCandidatesBeforeMorningAirport } from './timeline-arrival-hotel-decision.service';
import { buildDirectAirportTransfer } from './direct-airport-transfer';
import { resolveSupplierAirportPickup, isUnresolvedSupplierPickup, AIRPORT_ROUTE_ESTIMATE_NOTE } from './airport-supplier-pickup.helper';
import { TimelineHotelFirstInsertionService } from './timeline-hotel-first-insertion.service';
import { TimelineNonHotelCutoffService } from './timeline-non-hotel-cutoff.service';
import { TimelineRouteHotspotPlanningService } from './timeline-route-hotspot-planning.service';
import { TimelineManualPlacementOrderingService } from './timeline-manual-placement-ordering.service';
import { TimelineDestinationReservationService } from './timeline-destination-reservation.service';
import { TimelineCarryForwardAttachmentService } from './timeline-carry-forward-attachment.service';
import { TimelineMatrixAutobuildService } from './timeline-matrix-autobuild.service';
import { TimelineCandidateReorderingService } from './timeline-candidate-reordering.service';
import { TimelineDay1CandidateGateService } from './timeline-day1-candidate-gate.service';
import { TimelineDay1CutoffMasterService } from './timeline-day1-cutoff-master.service';
import { TimelineDay1TravelProjectionService } from './timeline-day1-travel-projection.service';
import { TransportEarlyArrivalTimelineService } from './transport-early-arrival-timeline.service';
import { isEarlyDirectTransportTransfer } from '../../transport-early-arrival';
import {
  buildIntercityPhaseCandidateQueue,
  shouldAdvanceToPostSourceCandidate,
  INTERCITY_SOURCE_CUTOFF_SECONDS,
  automaticIntercityPhaseRank,
  classifyAutomaticIntercityPhase,
  fitsIntercitySourceWindow,
  orderAutomaticIntercityCandidates,
} from './timeline-intercity-phase.service';
import { TimelineRouteDirectionService, orderPriorityApproach, orderAdmittedCorridorStops } from './timeline-route-direction.service';
import type { TimelineOsrmRouteCache } from './timeline-osrm-route-cache';
import {
  buildSameCityRoutePolicyContexts,
  calculateSameCityPriorityLimit,
  filterSameCityAutomaticCandidates,
  findIneligibleSameCityGapFillCandidates,
  findSameCityPolicyViolations,
  shouldDeferSameCityAutomaticCandidate,
  SameCityHotspotPolicyConfig,
  SameCityRoutePolicyContext,
  type SameCityPriorityDecision,
} from './same-city-hotspot-priority-policy';
import { LUNCH_START_SECONDS, LUNCH_END_SECONDS, LUNCH_LABEL, requiresLunch, overlapsLunch, lunchSafeDeparture, outsideLunch, planLunchFinalTransfer, splitLunchFinalTransfer } from './timeline-lunch-policy';
import { ItineraryLunchConflict } from './itinerary-lunch-conflict';
import * as fs from 'fs';
import * as path from 'path';

type Tx = Prisma.TransactionClient;

interface PlanHeader {
  itinerary_plan_ID: number;
  trip_start_date: Date;
  trip_end_date: Date;
  trip_start_date_and_time?: Date | null;
  trip_end_date_and_time?: Date | null;
  pick_up_date_and_time: Date;
  arrival_type: number;
  departure_type: number;
  entry_ticket_required: number;
  nationality: number;
  total_adult: number;
  total_children: number;
  total_infants: number;
  itinerary_preference: number;
  arrival_location?: string | null;
  departure_location?: string | null;
}

interface RouteRow {
  itinerary_route_ID: number;
  no_of_days: number;
  vehicle_usage?: string;
  itinerary_plan_ID: number;
  itinerary_route_date: Date;
  route_start_time: string;
  route_end_time: string;
  location_name: string | null;
  next_visiting_location: string | null;
  location_id: number | null;
  same_city_priority_decision?: Prisma.JsonValue;
}

// Minimal view of a selected hotspot row.
// You MUST adjust table/field names in fetchSelectedHotspotsForRoute().
interface SelectedHotspot {
  hotspot_ID: number;
  isManualSelection?: boolean;
  isManual?: boolean;
  hotspot_plan_own_way?: number;
  display_order?: number;
  hotspot_priority?: number;
  matched_bucket?: string;
  hotspot_distance?: number;
  hotspot_name?: string;
  hotspot_location?: string;
  hotspot_to_location?: string;
  hotspot_type?: string;
}

interface CarryForwardHotspot extends SelectedHotspot {
  carryOrder: number;
  carriedFromRouteId: number;
  carriedFromDate: string;
  carriedFromRouteDay?: number;
  carriedFromRouteSourceCity?: string;
  carriedFromRouteDestinationCity?: string;
  carriedProtectedSlotStartSeconds?: number;
  carriedProtectedSlotEndSeconds?: number;
}

interface CandidateFeasibilityInput {
  scheduledTravelTime?: string;
  allowSplitSightseeingTravel?: boolean;
  reserveLunch?: boolean;
  canFinishLunchHotelTransfer?: (endSeconds: number, location: string, coords: { lat: number; lon: number }) => Promise<boolean>;
  tx: Tx;
  route: RouteRow;
  isLastRoute: boolean;
  routeStartSeconds: number;
  routeEndSeconds: number;
  currentTime: string;
  currentLocationName: string;
  currentCoords?: { lat: number; lon: number };
  destinationCoords?: { lat: number; lon: number };
  dayOfWeek: number;
  hotspotId: number;
  hotspotLocationName: string;
  hotspotDuration: string;
  hotspotCoords: { lat: number; lon: number };
  hotspotType?: string;
  hotspotPriority?: number;
  timingMap: Map<number, Map<number, any[]>>;
  plan: PlanHeader;
  destinationCity: string;
  lastRouteArrivalDeadlineSeconds: number;
  allowWaitUntilOpen: boolean;
  rejectIfOutsideOperatingWindow: boolean;
}

interface CandidateFeasibilityResult {
  lunchSplitTravel?: { start: number; travel: number };
  lunchTravelStartTime?: string;
  feasible: boolean;
  reason?: string;
  startSeconds?: number;
  endSeconds?: number;
  timeAfterTravel?: string;
  timeAfterSightseeing?: string;
  travelTimeToHotspot?: string;
  usedWaitUntilOpen?: boolean;
  waitGapSeconds?: number;
  rejectedByDayEndReturnCheck?: boolean;
}

interface AnchorGapFeasibilityResult {
  feasible: boolean;
  reason?: string;
  nextAnchorHotspotId?: number;
  nextAnchorStartSeconds?: number;
  arrivalAtNextAnchorSeconds?: number;
  travelToNextAnchorSeconds?: number;
}

interface ProtectedStrictSlot {
  hotspotId: number;
  routeId: number;
  startSeconds: number;
  endSeconds: number;
  sourceCandidate: SelectedHotspot;
  locked: true;
}

const HOTEL_FIRST_REST_GAP = "02:00:00";
const FREE_TIME_THRESHOLD_SECONDS = 30 * 60;
// If a hotspot won't open for this long, defer it (pass 1 only) so other hotspots fill the gap first.
const LARGE_WAIT_DEFER_THRESHOLD_SECONDS = 90 * 60;
const MIN_DESTINATION_HOTSPOTS_FOR_RESERVATION = 4;
const MAX_SCHEDULER_OPTIMIZATION_CYCLES = 4;
const MAX_MUST_VISIT_REPAIR_ATTEMPTS = 2;
/** Only a measured deadline failure on an eligible direct route may trigger a fresh rebuild. */
export class OptionalDirectTransferRetry extends ItineraryLunchConflict {
  constructor(public readonly routeId: number, message: string) { super(message); }
}

export class TimelineBuilder {
  private currentQuoteId: string | null = null;
  private readonly verboseTimelineLogs =
    (process.env.DEBUG_TIMELINE_LOGS || 'false').toLowerCase() === 'true';
  private readonly verboseTimelineProofLogs =
    (process.env.DEBUG_TIMELINE_PROOF || 'true').toLowerCase() === 'true';

  private readonly refreshmentBuilder = new RefreshmentBuilder();
  private readonly travelBuilder = new TravelSegmentBuilder();
  private readonly hotspotBuilder = new HotspotSegmentBuilder();
  private readonly hotelBuilder = new HotelTravelBuilder();
  private readonly returnBuilder = new ReturnSegmentBuilder();
 // Make parkingBuilder public so HotspotEngineService can use it for rebuilding parking charges
  public readonly parkingBuilder = new ParkingChargeBuilder();
  private readonly distanceHelper = new DistanceHelper();
  private readonly operatingHoursService = new TimelineOperatingHoursService();
  private readonly slotPolicyService = new TimelineSlotPolicyService();
  private readonly rejectionPolicyService = new TimelineRejectionPolicyService();
  private readonly routePolicyService = new TimelineRoutePolicyService();
  private readonly anchorPolicyService = new TimelineAnchorPolicyService();
  private readonly dataAccessService = new TimelineDataAccessService();
  private readonly travelDataService = new TimelineTravelDataService(this.distanceHelper);
  private readonly candidateFeasibilityService = new TimelineCandidateFeasibilityService(this.distanceHelper);
  private readonly day1SourceFallbackService = new TimelineDay1SourceFallbackService();
  private readonly routeHotspotSelectionService = new TimelineRouteHotspotSelectionService(this.distanceHelper);
  private readonly arrivalHotelDecisionService = new TimelineArrivalHotelDecisionService(this.distanceHelper);
  private readonly hotelFirstInsertionService = new TimelineHotelFirstInsertionService(this.hotelBuilder, this.refreshmentBuilder);
  private readonly nonHotelCutoffService = new TimelineNonHotelCutoffService(this.distanceHelper);
  private readonly routeHotspotPlanningService = new TimelineRouteHotspotPlanningService();
  private readonly manualPlacementOrderingService = new TimelineManualPlacementOrderingService(
    (...args) => (this.logBookingRule as any)(...args),
  );
  private readonly destinationReservationService = new TimelineDestinationReservationService();
  private readonly carryForwardAttachmentService = new TimelineCarryForwardAttachmentService();
  private readonly matrixAutobuildService = new TimelineMatrixAutobuildService();
  private readonly candidateReorderingService = new TimelineCandidateReorderingService();
  private readonly day1CandidateGateService = new TimelineDay1CandidateGateService();
  private readonly day1CutoffMasterService = new TimelineDay1CutoffMasterService();
  private readonly day1TravelProjectionService = new TimelineDay1TravelProjectionService();
  private readonly transportEarlyArrivalTimelineService = new TransportEarlyArrivalTimelineService();
  private readonly sameCityHotspotPolicy = {
    buildContexts: buildSameCityRoutePolicyContexts,
    filterCandidates: filterSameCityAutomaticCandidates,
  };
  private readonly candidatePolicyService = new TimelineCandidatePolicyService(
    this.operatingHoursService,
    this.slotPolicyService,
    this.rejectionPolicyService,
    this.routePolicyService,
  );

  constructor() {
    this.day1SourceFallbackService.setCallbacks({
      normalizeCityName: (...args) => (this.normalizeCityName as any)(...args),
      hotspotLocationMatchesCity: (...args) => (this.hotspotLocationMatchesCity as any)(...args),
    });
    this.routeHotspotSelectionService.setCallbacks({
      logTimeline: (...args) => (this.logTimeline as any)(...args),
      logBookingRule: (...args) => (this.logBookingRule as any)(...args),
      logHotspotCandidateEvaluation: (...args) => (this.logHotspotCandidateEvaluation as any)(...args),
      canonicalCityKey: (...args) => (this.canonicalCityKey as any)(...args),
      hotspotLocationMatchesCity: (...args) => (this.hotspotLocationMatchesCity as any)(...args),
      hotspotNameMatchesLocation: (...args) => (this.hotspotNameMatchesLocation as any)(...args),
      routeSpecificHotspotMatchesRouteChain: (...args) => (this.routeSpecificHotspotMatchesRouteChain as any)(...args),
      routeMovementOrder: (...args) => (this.routeMovementOrder as any)(...args),
      buildRouteLegs: (...args) => (this.buildRouteLegs as any)(...args),
      resolvePlaceCoords: (...args) => (this.resolvePlaceCoords as any)(...args),
      getTravelLocationType: (...args) => (this.getTravelLocationType as any)(...args),
    });
    this.arrivalHotelDecisionService.setCallbacks({
      getHotelDetailsForRoute: (...args) => (this.getHotelDetailsForRoute as any)(...args),
      canonicalCityKey: (...args) => (this.canonicalCityKey as any)(...args),
      toDateOnly: (...args) => (this.dataAccessService.toDateOnly as any)(...args),
      getArrivalPolicyDecisionStateForRoute: (...args) => (this.dataAccessService.getArrivalPolicyDecisionStateForRoute as any)(...args),
      extractPlanTimeOfDaySeconds: (...args) => (this.extractPlanTimeOfDaySeconds as any)(...args),
      logBookingRule: (...args) => (this.logBookingRule as any)(...args),
      logTimeline: (...args) => (this.logTimeline as any)(...args),
      getCurrentQuoteId: () => this.currentQuoteId,
    });
    this.hotelFirstInsertionService.setCallbacks({
      logBookingRule: (...args) => (this.logBookingRule as any)(...args),
    });
    this.nonHotelCutoffService.setCallbacks({
      canonicalCityKey: (...args) => (this.canonicalCityKey as any)(...args),
    });
    this.routeHotspotPlanningService.setCallbacks({
      fetchSelectedHotspots: (...args) => (this.fetchSelectedHotspotsForRoute as any)(...args),
      fetchDay1TopPrioritySourceHotspots: (...args) => (this.fetchDay1TopPrioritySourceHotspots as any)(...args),
      canonicalCityKey: (...args) => (this.canonicalCityKey as any)(...args),
      buildSameCityContinuationContext: (...args) => (this.buildSameCityContinuationContext as any)(...args),
      logBookingRule: (...args) => (this.logBookingRule as any)(...args),
    });
    this.candidatePolicyService.setCallbacks({
      canonicalCityKey: (...args) => (this.canonicalCityKey as any)(...args),
      logBookingRule: (...args) => (this.logBookingRule as any)(...args),
      appendProofTrace: (...args) => (this.appendProofTrace as any)(...args),
      getCurrentQuoteId: () => this.currentQuoteId,
      isVerboseTimelineProofLogs: () => this.verboseTimelineProofLogs,
    });
  }

  private logTimeline(...args: any[]): void {
    if (this.verboseTimelineLogs) {
 console.log(...args);
    }
  }

  private appendProofTrace(line: string): void {
    if (!this.verboseTimelineProofLogs) {
      return;
    }

    try {
      const outPath = path.resolve(process.cwd(), 'tmp', 'php-parity-trace.log');
      fs.appendFileSync(outPath, `${line}\n`, 'utf8');
    } catch {
 // Best-effort debugging only.
    }
  }

 // TODO: remove after validation
  private logBookingRule(payload: Record<string, unknown>): void {
    if (this.verboseTimelineProofLogs) {
 console.log('[BOOKING_RULE]', payload);
      try {
        this.appendProofTrace(`[BOOKING_RULE] ${JSON.stringify(payload)}`);
      } catch {
 // Best-effort debugging only.
      }
    }
  }

  private formatTimingTime(...args: any[]) { return (this.candidatePolicyService.formatTimingTime as any)(...args); }
  private getTimingWindowSummary(...args: any[]) { return (this.candidatePolicyService.getTimingWindowSummary as any)(...args); }
  private isHotspotClosedOnDay(...args: any[]) { return (this.candidatePolicyService.isHotspotClosedOnDay as any)(...args); }
  private isHotspotClosedOnAllDays(...args: any[]) { return (this.candidatePolicyService.isHotspotClosedOnAllDays as any)(...args); }
  private getRouteVisitDaysForClosedFilter(...args: any[]): Set<number> { return (this.candidatePolicyService.getRouteVisitDaysForClosedFilter as any)(...args) as Set<number>; }
  private getDayTimeSlot(...args: any[]) { return (this.candidatePolicyService.getDayTimeSlot as any)(...args); }
  private isShoppingHotspotType(...args: any[]) { return (this.candidatePolicyService.isShoppingHotspotType as any)(...args); }
  private evaluateShoppingDayWindow(...args: any[]) { return (this.candidatePolicyService.evaluateShoppingDayWindow as any)(...args); }
  private resolveTimelineBucket(...args: any[]) { return (this.candidatePolicyService.resolveTimelineBucket as any)(...args); }
  private isRouteMovementBucket(...args: any[]) { return (this.candidatePolicyService.isRouteMovementBucket as any)(...args); }
  private isSourceBucket(...args: any[]) { return (this.candidatePolicyService.isSourceBucket as any)(...args); }
  private shouldSkipWaitForOpening(...args: any[]) { return (this.candidatePolicyService.shouldSkipWaitForOpening as any)(...args); }
  private shouldAllowWaitUntilOpenForCandidate(...args: any[]) { return (this.candidatePolicyService.shouldAllowWaitUntilOpenForCandidate as any)(...args); }
  private getNextSlotStart(...args: any[]) { return (this.candidatePolicyService.getNextSlotStart as any)(...args); }
  private maxTimeString(...args: any[]) { return (this.candidatePolicyService.maxTimeString as any)(...args); }
  private buildFreeTimeBreakRow(...args: any[]) { return (this.candidatePolicyService.buildFreeTimeBreakRow as any)(...args); }
  private getCarryPriorityBucket(...args: any[]) { return (this.candidatePolicyService.getCarryPriorityBucket as any)(...args); }
  private sortCarryForwardHotspots(...args: any[]) { return (this.candidatePolicyService.sortCarryForwardHotspots as any)(...args); }
  private mergeCarryForwardIntoCandidates(...args: any[]) { return (this.candidatePolicyService.mergeCarryForwardIntoCandidates as any)(...args); }
  private logHotspotCandidateEvaluation(...args: any[]) { return (this.candidatePolicyService.logHotspotCandidateEvaluation as any)(...args); }
  private shouldApplyRouteEndBuffer(...args: any[]) { return (this.candidatePolicyService.shouldApplyRouteEndBuffer as any)(...args); }
  private getRouteEndBufferSeconds(...args: any[]) { return (this.candidatePolicyService.getRouteEndBufferSeconds as any)(...args); }
  private classifyRejectionReason(...args: any[]) { return (this.candidatePolicyService.classifyRejectionReason as any)(...args); }
  private buildRejectionGateBreakdown(...args: any[]) { return (this.candidatePolicyService.buildRejectionGateBreakdown as any)(...args); }
  private recordHotspotCandidateEvaluation(...args: any[]) { return (this.candidatePolicyService.recordHotspotCandidateEvaluation as any)(...args); }
  private normalizeCityName(...args: any[]) { return (this.candidatePolicyService.normalizeCityName as any)(...args); }
  private canonicalCityKey(...args: any[]) { return (this.candidatePolicyService.canonicalCityKey as any)(...args); }
  private isSameCity(...args: any[]) { return (this.candidatePolicyService.isSameCity as any)(...args); }
  private getSameCityRouteKey(...args: any[]) { return (this.candidatePolicyService.getSameCityRouteKey as any)(...args); }
  private buildReservedSameCityHotspotIdsByRoute(...args: any[]) { return (this.candidatePolicyService.buildReservedSameCityHotspotIdsByRoute as any)(...args); }
  private hotspotLocationMatchesCity(...args: any[]) { return (this.candidatePolicyService.hotspotLocationMatchesCity as any)(...args); }
  private buildRouteLegs(...args: any[]) { return (this.candidatePolicyService.buildRouteLegs as any)(...args); }
  private routeSpecificHotspotMatchesRouteChain(...args: any[]) { return (this.candidatePolicyService.routeSpecificHotspotMatchesRouteChain as any)(...args); }
  private routeMovementOrder(...args: any[]) { return (this.candidatePolicyService.routeMovementOrder as any)(...args); }
  private hotspotNameMatchesLocation(...args: any[]) { return (this.candidatePolicyService.hotspotNameMatchesLocation as any)(...args); }
  private isCarryForwardHotspotCompatibleWithRoute(...args: any[]) { return (this.candidatePolicyService.isCarryForwardHotspotCompatibleWithRoute as any)(...args); }
  private estimateRouteHotspotCapacity(...args: any[]) { return (this.candidatePolicyService.estimateRouteHotspotCapacity as any)(...args); }
  private checkHotspotOperatingHoursFromMap(...args: any[]) { return (this.candidatePolicyService.checkHotspotOperatingHoursFromMap as any)(...args); }

  async buildTimelineForPlan(
    tx: Tx,
    planId: number,
    existingHotspots?: any[],
  options?: {
  manualPlacementByRoute?: Record<number, {
    hotspotOrder?: number;
  }>;
  sameCityAllocationPlan?: SameCityAllocationPlan | null;
  osrmRouteCache?: TimelineOsrmRouteCache;

  /** Request-local record of accepted candidates. Only final visits are persisted. */
  acceptedVisits?: Map<string, string>;
  /** When set, only process/rebuild this route instead of the entire plan. */
  scopeToRouteId?: number;
  allowScopedSameCityFallback?: boolean;
  prepareAirportSightseeingWindow?: boolean;
  allowAirportPickupWarnings?: boolean;
  adjustLateAirportPickup?: boolean;
  /** Internal bounded retry; never change saved Via checkbox selections. */
  suppressOptionalSightseeingRouteIds?: readonly number[];
  /** Internal retry exclusions; never change persisted checkbox selections. */
  omitOptionalHotspotsByRoute?: ReadonlyMap<number, ReadonlySet<number>>;
  skipSameCityFallbackRouteIds?: ReadonlySet<number>;

  /**
   * Existing active sightseeing hotspots that must survive a route-scoped
   * preservation rebuild. Used after deleting one hotspot so unrelated
   * hotspots are not removed/replaced by normal candidate selection.
   */
  protectedHotspotIds?: number[];

  /**
   * When false, a scoped route is rebuilt from the automatic candidate pool
   * instead of reusing its persisted sightseeing set.
   */
  preserveExistingHotspots?: boolean;
},
  ): Promise<{
    hotspotRows: HotspotDetailRow[];
    parkingRows: ParkingChargeRow[];
    routeRejectionSummaryByRoute: Record<number, RouteRejectionSummary>;
    sameCityPriorityDecisions: Map<number, SameCityPriorityDecision | null>;
    fallbackHotspotByRoute: Map<number, number>;
    verifiedAirportRouteId?: number;
    adjustedAirportPickup?: { routeId: number; time: Date };
  }> {
    this.rejectionPolicyService.clear();
    const sameCityPriorityDecisions = new Map<number, SameCityPriorityDecision | null>();
    const fallbackHotspotByRoute = new Map<number, number>();

    const buildStart = Date.now();
    this.logTimeline('[TIMELINE] buildTimelineForPlan started for planId:', planId, existingHotspots ? `with ${existingHotspots.length} pre-loaded hotspots` : '');

    let opStart = Date.now();
    const plan = (await this.dataAccessService.loadPlan(tx, planId)) as (PlanHeader & dvi_itinerary_plan_details) | null;
    this.logTimeline('[TIMELINE] Fetch plan:', Date.now() - opStart, 'ms');

    if (!plan) {
      return { hotspotRows: [], parkingRows: [], routeRejectionSummaryByRoute: {}, sameCityPriorityDecisions, fallbackHotspotByRoute };
    }

    this.currentQuoteId = String(
      (plan as any).quote_id ??
        (plan as any).quoteId ??
        (plan as any).quote_ID ??
        (plan as any).itinerary_quote_ID ??
        '',
    );
    if (this.verboseTimelineProofLogs) {
      this.appendProofTrace(`[TRACE_START] planId=${planId} quoteId=${this.currentQuoteId}`);
    }

    opStart = Date.now();
    const routes = (await this.dataAccessService.loadRoutes(tx, planId)) as RouteRow[];
    this.logTimeline('[TIMELINE] Fetch routes:', Date.now() - opStart, 'ms, count:', routes.length);

    if (!routes.length) {
      return { hotspotRows: [], parkingRows: [], routeRejectionSummaryByRoute: {}, sameCityPriorityDecisions, fallbackHotspotByRoute };
    }

 // When scoped to a single route (preview mode), skip all other routes.
    options?.acceptedVisits?.clear();
    const scopedRoutes = options?.scopeToRouteId
      ? routes.filter((r) => r.itinerary_route_ID === options!.scopeToRouteId)
      : routes;

    const previousRouteByRouteId = new Map<number, RouteRow>();
    for (let i = 1; i < routes.length; i++) {
      previousRouteByRouteId.set(
        Number((routes[i] as any).itinerary_route_ID || 0),
        routes[i - 1],
      );
    }

 if (options?.scopeToRouteId && scopedRoutes.length === 0) {
  return {
    hotspotRows: [],
    parkingRows: [],
    routeRejectionSummaryByRoute: {},
    sameCityPriorityDecisions,
    fallbackHotspotByRoute,
  };
}

    for (const route of scopedRoutes) {
      if (route.same_city_priority_decision != null) {
        sameCityPriorityDecisions.set(route.itinerary_route_ID, null);
      }
    }

const protectedScopedHotspotIds = new Set<number>(
  (options?.protectedHotspotIds || [])
    .map((id) => Number(id || 0))
    .filter((id) => Number.isFinite(id) && id > 0),
);

const isScopedProtectedHotspot = (value: any): boolean => {
  if (!options?.scopeToRouteId) {
    return false;
  }

  const hotspotId = Number(value || 0);

  return (
    Number.isFinite(hotspotId) &&
    hotspotId > 0 &&
    protectedScopedHotspotIds.has(hotspotId)
  );
};

// The first automatic day cannot consume a later explicitly chosen visit.
let reservedExplicitViaIdToRoute: Map<number, number>;
try {
  reservedExplicitViaIdToRoute = reserveExplicitViaVisits(routes as any[]);
} catch (error: any) {
  throw new BadRequestException(String(error?.message || error));
}
const reservedSameCityHotspotIdsByRoute =
  this.buildReservedSameCityHotspotIdsByRoute(
    routes,
    existingHotspots,
    options?.scopeToRouteId,
  );

 // SCENARIO 2: Check if arrival city == departure city
 // If yes AND departure time > 4 PM, skip Day 1 local sightseeing and do it on last day
    const arrivalPoint = String(plan.arrival_location ?? '').trim();
    const departurePoint = String(plan.departure_location ?? '').trim();

    const isSameArrivalDepartureCity = this.isSameCity(arrivalPoint, departurePoint);

 // Check departure time (extract hour from trip_end_date_and_time)
    let departureTimeAfter4PM = false;
    if (plan.trip_end_date_and_time && plan.trip_end_date_and_time instanceof Date) {
      const departureHour = plan.trip_end_date_and_time.getUTCHours();
 departureTimeAfter4PM = departureHour >= 16; // 4 PM or later
    }

    const shouldDeferDay1Sightseeing = isSameArrivalDepartureCity && departureTimeAfter4PM;

 // PERFORMANCE OPTIMIZATION: Fetch all hotspots ONCE instead of once per route
    opStart = Date.now();
    const allHotspots = await this.dataAccessService.loadAllActiveHotspots(tx);
    this.logTimeline('[TIMELINE] Fetch ALL hotspots ONCE:', Date.now() - opStart, 'ms, count:', allHotspots.length);

 // PERF: Pre-load global settings once so distanceHelper.getBufferTime never hits DB.
 // Without this, every fromSourceAndDestination / fromCoordinates call issues a
 // dvi_global_settings.findFirst query that is 774+ serial queries just for hotspot scoring.
    const globalSettingsForBuilder = await (tx as any).dvi_global_settings?.findFirst({
      where: { status: 1, deleted: 0 },
      select: {
        itinerary_local_speed_limit: true,
        itinerary_outstation_speed_limit: true,
        itinerary_travel_by_road_buffer_time: true,
        itinerary_common_buffer_time: true,
        same_city_hotspot_rank_enabled: true,
        itinerary_distance_limit: true,
        same_city_hotspot_max_rank: true,
        same_city_hotspot_base_increment: true,
        same_city_hotspot_distribution_mode: true,
      },
    });
    if (globalSettingsForBuilder) {
      this.distanceHelper.setGlobalSettings(globalSettingsForBuilder);
    }

    const sameCityHotspotPolicyConfig: SameCityHotspotPolicyConfig = {
      enabled: Number(globalSettingsForBuilder?.same_city_hotspot_rank_enabled || 0) === 1,
      maxPriority: Number(globalSettingsForBuilder?.same_city_hotspot_max_rank || 30),
      baseIncrement: Number(globalSettingsForBuilder?.same_city_hotspot_base_increment || 10),
      distributionMode: String(globalSettingsForBuilder?.same_city_hotspot_distribution_mode || 'BALANCED').toUpperCase(),
    };

    this.logBookingRule({
      rule: 'SAME_CITY_PRIORITY_CONFIG',
      planId,
      enabled: sameCityHotspotPolicyConfig.enabled,
      maxPriority: sameCityHotspotPolicyConfig.maxPriority,
      baseIncrement: sameCityHotspotPolicyConfig.baseIncrement,
      distributionMode: sameCityHotspotPolicyConfig.distributionMode,
      scopeToRouteId: options?.scopeToRouteId ?? null,
    });

    const sameCityRoutePolicyContexts = this.sameCityHotspotPolicy.buildContexts(
      routes,
      (value: string) => this.canonicalCityKey(value),
    );
    const routeOnlyHotspotIdsByRoute = new Map<number, ReadonlySet<number>>();
    const priorityLimitsByRoute = new Map<number, number>();

 // Create hotspot lookup map for O(1) access (avoid repeated DB queries)
    const hotspotMap = new Map();
    for (const h of allHotspots) {
      hotspotMap.set(h.hotspot_ID, {
        hotspot_ID: h.hotspot_ID,
        hotspot_name: h.hotspot_name,
        hotspot_location: h.hotspot_location,
        hotspot_to_location: h.hotspot_to_location,
        hotspot_allow_reverse_auto_route: h.hotspot_allow_reverse_auto_route,
        hotspot_type: h.hotspot_type,
        hotspot_priority: h.hotspot_priority,
        hotspot_latitude: h.hotspot_latitude,
        hotspot_longitude: h.hotspot_longitude,
        hotspot_duration: h.hotspot_duration,
      });
    }
    this.logTimeline('[TIMELINE] Created hotspot lookup map');

 // Batch-fetch ALL timing data for ALL days at once (avoid 42+ individual queries)
    opStart = Date.now();
    const allTimings = await this.dataAccessService.loadAllActiveTimings(tx);
 // Group timings by hotspot_ID and day for O(1) lookup
    const timingMap = this.dataAccessService.buildTimingMap(allTimings);
    this.logTimeline('[TIMELINE] Batch-fetched ALL timing data:', Date.now() - opStart, 'ms, records:', allTimings.length);

    const permanentlyClosedHotspotIds = new Set<number>();
    for (const h of allHotspots) {
      const hotspotId = Number((h as any).hotspot_ID || 0);
      if (!hotspotId) continue;
      if (this.isHotspotClosedOnAllDays(timingMap, hotspotId)) {
        permanentlyClosedHotspotIds.add(hotspotId);
      }
    }

    const filteredHotspots = allHotspots.filter((h) => {
      const hotspotId = Number((h as any).hotspot_ID || 0);
      return hotspotId > 0 && !permanentlyClosedHotspotIds.has(hotspotId);
    });

    this.logBookingRule({
      rule: 'HOTSPOT_PREFILTER_ALL_DAYS_CLOSED',
      quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
      planId,
      closedHotspotCount: permanentlyClosedHotspotIds.size,
      closedHotspotSample: Array.from(permanentlyClosedHotspotIds.values()).slice(0, 30),
      beforeCount: allHotspots.length,
      afterCount: filteredHotspots.length,
    });

    const hotspotRows: HotspotDetailRow[] = [];
    let verifiedAirportRouteId: number | undefined;
    let adjustedAirportPickup: { routeId: number; time: Date } | undefined;
    const parkingRows: ParkingChargeRow[] = [];
    const viaSelectedPreflightFailures = new Map<number, string[]>();
    const lunchRouteIds = new Set<number>();
    const trailingSightseeingWindows = new Map<number, number>();
    // Keep a single occupied travel interval during optimisation. Materialise
    // the two physical driving rows only after candidate removal/reordering.
    const lunchSplitSightseeingRows = new Map<HotspotDetailRow, NonNullable<ReturnType<typeof splitLunchFinalTransfer>>>();

 // Track hotspots already added to THIS generated plan during this build.
 // IMPORTANT:
 // Always normalize hotspot_ID to Number before checking/adding.
 // Some Prisma/raw rows can return number/string/BigInt depending on query path.
 // If we add one shape and check another shape, duplicates can slip through.
    const addedHotspotIds = new Set<number>();
    const reservedHotspotIds = new Set([...reservedExplicitViaIdToRoute.keys(), ...protectedScopedHotspotIds]);
    const preservedHotspotIds = new Set<number>();
    const savedHotspotIds = new Set<number>();
    for (const row of existingHotspots ?? []) {
      if (Number(row.item_type) !== 4 || Number(row.deleted) !== 0 || Number(row.status) !== 1) continue;
      savedHotspotIds.add(Number(row.hotspot_ID));
      if (isManualRouteHotspot(row)) reservedHotspotIds.add(Number(row.hotspot_ID));
      if (options?.scopeToRouteId && options.preserveExistingHotspots !== false &&
          Number(row.itinerary_route_ID) === Number(options.scopeToRouteId)) {
        preservedHotspotIds.add(Number(row.hotspot_ID));
      }
    }

    const normalizePlannedHotspotId = (value: any): number => {
      const id = Number(value || 0);
      return Number.isFinite(id) && id > 0 ? id : 0;
    };

    const isHotspotAlreadyPlanned = (value: any): boolean => {
      const id = normalizePlannedHotspotId(value);
      return id > 0 && addedHotspotIds.has(id);
    };

    const markHotspotAsPlanned = (value: any): void => {
      const id = normalizePlannedHotspotId(value);
      if (id > 0) {
        addedHotspotIds.add(id);
      }
    };

    const automaticVenueConflict = (hotspotId: number, selection?: SelectedHotspot) => {
      if (selection?.isManualSelection || selection?.isManual || Number(selection?.hotspot_plan_own_way) === 1 ||
          reservedHotspotIds.has(hotspotId) || preservedHotspotIds.has(hotspotId)) return undefined;
      return findReviewedSightseeingAlias(hotspotId, addedHotspotIds) ??
        findReviewedSightseeingAlias(hotspotId, reservedHotspotIds);
    };

    const rejectDuplicatePlanHotspot = (
      hotspotIdValue: any,
      context: {
        routeId: number;
        routeDay?: number;
        sourceCity?: string;
        destinationCity?: string;
        branch: string;
        hotspotName?: string;
        selection?: SelectedHotspot;
      },
    ): boolean => {
      const hotspotId = normalizePlannedHotspotId(hotspotIdValue);
      if (!hotspotId) return true;

      const matchingVenueRecord = automaticVenueConflict(hotspotId, context.selection);
      if (!addedHotspotIds.has(hotspotId) && matchingVenueRecord === undefined) {
        return false;
      }

      this.logBookingRule({
        rule: 'DUPLICATE_PLAN_SCOPE_REJECTED_BEFORE_INSERT',
        quoteId:
          (plan as any).quote_id ??
          (plan as any).quoteId ??
          (plan as any).quote_ID ??
          null,
        planId,
        routeId: context.routeId,
        routeDay: context.routeDay ?? null,
        sourceCity: context.sourceCity ?? null,
        destinationCity: context.destinationCity ?? null,
        hotspotId,
        hotspotName: context.hotspotName || '',
        branch: context.branch,
        reason: matchingVenueRecord === undefined
          ? 'Hotspot already scheduled earlier in this generated plan.'
          : `Reviewed record ${matchingVenueRecord} for this venue is already scheduled or explicitly reserved.`,
      });

      return true;
    };

    if (options?.scopeToRouteId && Array.isArray(existingHotspots) && existingHotspots.length > 0) {
      const scopedRouteId = Number(options.scopeToRouteId || 0);
      for (const row of existingHotspots) {
        if (Number((row as any)?.deleted || 0) !== 0) continue;
        if (Number((row as any)?.item_type || 0) !== 4) continue;
        const routeId = Number((row as any)?.itinerary_route_ID || 0);
        const hotspotId = Number((row as any)?.hotspot_ID || 0);
        if (!routeId || !hotspotId) continue;
        if (routeId === scopedRouteId) continue;
        addedHotspotIds.add(hotspotId);
      }
    }

 // Track last added hotspot ID for cache-first distance computation (hotspothotspot)
    let lastAddedHotspotId: number | null = null;

 // TODO (later): pass real user id from controller/service.
    const createdByUserId = 1;

// Track route position for special Day 1 handling
let routeIndex = 0;
let carryForwardOrder = 0;
let carryForwardHotspots: CarryForwardHotspot[] = [];

const mandatoryRoadResolver = sharedMandatoryRoadEnabled() ? new MandatoryRoadTransferResolver(scopedRoutes.length) : null;
for (const route of scopedRoutes) {
  const actualRouteIndex = routes.findIndex(
    (planRoute) =>
      Number(planRoute.itinerary_route_ID || 0) ===
      Number(route.itinerary_route_ID || 0),
  );

  const isFirstRoute = actualRouteIndex === 0;

  routeIndex =
    actualRouteIndex >= 0
      ? actualRouteIndex + 1
      : routeIndex + 1;

  const skipOptionalSightseeingForTransfer = options?.suppressOptionalSightseeingRouteIds?.includes(Number(route.itinerary_route_ID)) === true;
  const routeProcessStart = Date.now();

  const sameCityRoutePolicyContext: SameCityRoutePolicyContext | undefined =
    sameCityRoutePolicyContexts.get(Number(route.itinerary_route_ID || 0));
  let sameCityStrictPriorityLimit = 3;
  let sameCityDailySoftTarget: number | null = null;
  const sameCityFallback = new Map<number, SelectedHotspot>();
  const unavailableSameCityHotspotIds = new Set([
    ...addedHotspotIds,
    ...(reservedSameCityHotspotIdsByRoute.get(route.itinerary_route_ID) || []),
  ]);

  const isRouteOnlyHotspotBucket = (value: unknown): boolean =>
    ['en_route', 'enroute', 'source_to_destination', 'via', 'boundary', 'corridor'].includes(
      String(value || '').trim().toLowerCase(),
    );

  const isSameCityAutomaticCandidate = (candidate: any): boolean => {
    if (!sameCityRoutePolicyContext?.eligible) return false;
    if (Boolean(candidate?.isManualSelection) || Boolean(candidate?.isManual)) return false;
    if (Number(candidate?.hotspot_plan_own_way || 0) === 1) return false;
    if (isRouteOnlyHotspotBucket(candidate?.matched_bucket || candidate?.__bucket)) return false;

    const hotspotId = Number(candidate?.hotspot_ID || 0);
    const master = hotspotMap.get(hotspotId) as any;
    const location = String(candidate?.hotspot_location || master?.hotspot_location || '');
    const toLocation = String(
      candidate?.hotspot_to_location || master?.hotspot_to_location || '',
    ).trim();
    return this.hotspotLocationMatchesCity(location, sameCityRoutePolicyContext.cityKey) &&
      (!toLocation || this.hotspotLocationMatchesCity(toLocation, sameCityRoutePolicyContext.cityKey));
  };

  const countScheduledSameCityAutomaticHotspots = (): number => {
    const ids = new Set<number>();
    for (const row of hotspotRows as any[]) {
      if (Number(row?.itinerary_route_ID || 0) !== Number(route.itinerary_route_ID || 0)) continue;
      if (Number(row?.item_type || 0) !== 4 || Number(row?.hotspot_plan_own_way || 0) === 1) continue;
      const hotspotId = Number(row?.hotspot_ID || 0);
      if (hotspotId > 0 && isSameCityAutomaticCandidate(row)) ids.add(hotspotId);
    }
    return ids.size;
  };

  const applySameCityPriorityPolicy = <T extends any[]>(
    candidates: T,
    stage: string,
  ): T => {
    const toCapacitySeconds = (value: unknown): number | null => {
      if (value instanceof Date && !Number.isNaN(value.getTime())) {
        return value.getUTCHours() * 3600 + value.getUTCMinutes() * 60 + value.getUTCSeconds();
      }
      const seconds = timeToSeconds(String(value ?? ''));
      return Number.isFinite(seconds) ? seconds : null;
    };

    const capacityStartSeconds = this.toAbsoluteSecondsForRoute(currentTime, routeStartSeconds);
    const capacityEndSeconds = Math.min(
      routeEndSeconds,
      lastRouteArrivalDeadlineSeconds,
      latestNonHotelEndSeconds,
    );
    const capacityRowsForRoute = hotspotRows
      .filter((row: any) => Number(row?.itinerary_route_ID || 0) === Number(route.itinerary_route_ID || 0));
    const capacityBusyIntervals = capacityRowsForRoute
      .map((row: any) => {
        const start = toCapacitySeconds(row?.hotspot_start_time);
        const end = toCapacitySeconds(row?.hotspot_end_time);
        if (start === null || end === null) return null;
        let absoluteStart = start;
        let absoluteEnd = end;
        while (absoluteStart < routeStartSeconds) absoluteStart += 86400;
        while (absoluteEnd < absoluteStart) absoluteEnd += 86400;
        return { start_seconds: absoluteStart, end_seconds: absoluteEnd };
      })
      .filter((interval): interval is { start_seconds: number; end_seconds: number } => interval !== null);
    const capacityCandidateDurations = (candidates || [])
      .map((candidate: any) => {
        const master = hotspotMap.get(Number(candidate?.hotspot_ID || 0)) as any;
        return toCapacitySeconds(master?.hotspot_duration || candidate?.hotspot_duration);
      })
      .filter((duration): duration is number => duration !== null && duration > 0);
    const travelDurations = capacityRowsForRoute
      .filter((row: any) => Number(row?.item_type || 0) === 3)
      .map((row: any) => {
        const start = toCapacitySeconds(row?.hotspot_start_time);
        const end = toCapacitySeconds(row?.hotspot_end_time);
        if (start === null || end === null) return 0;
        let absoluteStart = start;
        let absoluteEnd = end;
        while (absoluteStart < routeStartSeconds) absoluteStart += 86400;
        while (absoluteEnd < absoluteStart) absoluteEnd += 86400;
        return absoluteEnd - absoluteStart;
      })
      .filter((duration) => duration > 0);

    const routeOnlyHotspotIds = new Set<number>(
      (candidates || [])
        .filter((candidate: any) =>
          isRouteOnlyHotspotBucket(candidate?.matched_bucket || candidate?.__bucket),
        )
        .map((candidate: any) => Number(candidate?.hotspot_ID || 0))
        .filter((hotspotId) => hotspotId > 0),
    );
    routeOnlyHotspotIdsByRoute.set(route.itinerary_route_ID, routeOnlyHotspotIds);

    const futureSameCityCapacity = sameCityRoutePolicyContext?.eligible
      ? routes.reduce((total, futureRoute) => {
          const futureContext = sameCityRoutePolicyContexts.get(
            Number(futureRoute.itinerary_route_ID || 0),
          );
          if (
            !futureContext?.eligible ||
            futureContext.groupId !== sameCityRoutePolicyContext.groupId ||
            futureContext.cityDay <= sameCityRoutePolicyContext.cityDay
          ) {
            return total;
          }

          return total + this.estimateRouteHotspotCapacity(futureRoute as any);
        }, 0)
      : 0;

    const result = this.sameCityHotspotPolicy.filterCandidates({
      candidates: (candidates || []) as any,
      allHotspots: allHotspots as any,
      context: sameCityRoutePolicyContext,
      config: sameCityHotspotPolicyConfig,
      estimatedCapacity: this.estimateRouteHotspotCapacity({
        ...(route as any),
        capacity_start_seconds: capacityStartSeconds,
        capacity_end_seconds: capacityEndSeconds,
        capacity_busy_intervals: capacityBusyIntervals,
        capacity_candidate_durations_seconds: capacityCandidateDurations,
        capacity_travel_buffer_seconds: travelDurations.length > 0
          ? travelDurations.reduce((sum, value) => sum + value, 0) / travelDurations.length
          : undefined,
        capacity_suppressed: forceNoSightseeingOnThisRoute,
      }),
      futureCapacity: futureSameCityCapacity,
      routeOnlyHotspotIds,
      unavailableHotspotIds: unavailableSameCityHotspotIds,
      findBlockedVenueAlias: automaticVenueConflict,
      hotspotLocationMatchesCity: (location: string, cityKey: string) =>
        this.hotspotLocationMatchesCity(location, cityKey),
    });

    sameCityStrictPriorityLimit =
      sameCityHotspotPolicyConfig.enabled && sameCityRoutePolicyContext?.eligible
        ? result.limit
        : 3;
    sameCityDailySoftTarget =
      sameCityHotspotPolicyConfig.enabled && sameCityRoutePolicyContext?.eligible
        ? result.capacity.softTarget
        : null;

    if (sameCityHotspotPolicyConfig.enabled && sameCityRoutePolicyContext?.eligible) {
      for (const candidate of result.fallback as SelectedHotspot[]) {
        sameCityFallback.set(Number(candidate.hotspot_ID), candidate);
      }
      priorityLimitsByRoute.set(route.itinerary_route_ID, result.limit);
      this.logBookingRule({
        rule: 'SAME_CITY_PRIORITY_POOL',
        planId,
        routeId: route.itinerary_route_ID,
        cityKey: sameCityRoutePolicyContext.cityKey,
        cityDay: sameCityRoutePolicyContext.cityDay,
        groupId: sameCityRoutePolicyContext.groupId,
        stage,
        poolCount: result.diagnostics.poolCount,
        effectiveCount: result.diagnostics.effectiveCount,
        invalidPriorityIds: result.diagnostics.invalidPriorityIds,
        missingPriorities: result.diagnostics.missingPriorities,
        duplicatePriorities: result.diagnostics.duplicatePriorities,
        selectedCount: result.candidates.length,
        removedCount: result.removed.length,
      });
      this.logBookingRule({
        rule: 'SAME_CITY_PRIORITY_DAY_LIMIT',
        planId,
        routeId: route.itinerary_route_ID,
        cityKey: sameCityRoutePolicyContext.cityKey,
        cityDay: sameCityRoutePolicyContext.cityDay,
        limit: result.limit,
        selectedHotspotIds: result.candidates.map((candidate: any) => Number(candidate?.hotspot_ID || 0)),
        removedHotspotIds: result.removed.map((candidate: any) => Number(candidate?.hotspot_ID || 0)),
      });
      this.logBookingRule({
        rule: stage === 'post-carry-forward'
          ? 'SAME_CITY_CARRY_FORWARD'
          : stage === 'pre-scheduler-validation'
            ? 'SAME_CITY_POLICY_VALIDATION'
            : 'SAME_CITY_BALANCED_ALLOCATION',
        planId,
        routeId: route.itinerary_route_ID,
        cityKey: sameCityRoutePolicyContext.cityKey,
        cityDay: sameCityRoutePolicyContext.cityDay,
        capacityEstimate: this.estimateRouteHotspotCapacity(route as any),
        futureCapacity: futureSameCityCapacity,
        softTarget: result.capacity.softTarget,
        reserveForFutureDays: result.capacity.reserveForFutureDays,
        eligibleCandidateCount: result.candidates.length,
        filteredCandidateCount: result.removed.length,
      });
      this.logBookingRule({
        rule: 'SAME_CITY_CAPACITY',
        planId,
        routeId: route.itinerary_route_ID,
        cityKey: sameCityRoutePolicyContext.cityKey,
        cityDay: sameCityRoutePolicyContext.cityDay,
        estimatedCapacity: result.capacity.estimatedCapacity,
        futureCapacity: futureSameCityCapacity,
        softTarget: result.capacity.softTarget,
        reserveForFutureDays: result.capacity.reserveForFutureDays,
      });
    }

    if (stage === 'post-scoped-preservation' && result.priorityDecision &&
        !skipAutomaticHillStationSightseeing && !isHouseboatDay && !existingForceNoSightseeingOnThisRoute &&
        !normaliseViaSelectedHotspotIds((route as any).via_selected_hotspot_ids).length) {
      sameCityPriorityDecisions.set(route.itinerary_route_ID, result.priorityDecision);
    }
    return result.candidates as T;
  };

  this.logTimeline(
    '[TIMELINE] Processing route',
    routeIndex,
    '/',
    routes.length,
    '- routeId:',
    route.itinerary_route_ID,
  );

  // PHP includeHotspotInItinerary checks duplicates at itinerary-plan scope.
  // Keep addedHotspotIds across routes, but reset chaining state per route.
  lastAddedHotspotId = null;

 // Determine if this is the last route BEFORE processing
      const isLastRoute = await this.isLastRouteOfPlan(
        tx,
        planId,
        route.itinerary_route_ID,
      );

 // PHP BEHAVIOR: Last route starts at order 2 (no refreshment, order starts at 2)
      let order = isLastRoute ? 2 : 1;

 // Convert Date objects to HH:MM:SS time strings
 // IMPORTANT: Use UTC methods because database stores times as UTC timestamps
      const routeStartTime: string = typeof route.route_start_time === 'string'
        ? route.route_start_time
        : route.route_start_time && typeof route.route_start_time === 'object'
        ? `${String((route.route_start_time as any).getUTCHours()).padStart(2, '0')}:${String((route.route_start_time as any).getUTCMinutes()).padStart(2, '0')}:${String((route.route_start_time as any).getUTCSeconds()).padStart(2, '0')}`
        : '09:00:00';

      let routeEndTime: string = typeof route.route_end_time === 'string'
        ? route.route_end_time
        : route.route_end_time && typeof route.route_end_time === 'object'
        ? `${String((route.route_end_time as any).getUTCHours()).padStart(2, '0')}:${String((route.route_end_time as any).getUTCMinutes()).padStart(2, '0')}:${String((route.route_end_time as any).getUTCSeconds()).padStart(2, '0')}`
        : '18:00:00';

 // RULE: Use saved routeStartTime and routeEndTime from database as source of truth.
 // These are set by user manual edits via PATCH /api/v1/itineraries/:planId/route/:routeId/times
 // Do NOT override with hardcoded times here.
 // Conditional overrides (e.g., early-arrival deferred flow) are applied later after arrival policy evaluation.
      const reserveLunch = requiresLunch({
        isArrivalDay: isFirstRoute,
        isDepartureDay: isLastRoute,
        arrivalSeconds: this.extractPlanTimeOfDaySeconds(plan.trip_start_date_and_time) ??
          this.extractPlanTimeOfDaySeconds(plan.pick_up_date_and_time) ?? timeToSeconds(routeStartTime),
        routeStartSeconds: timeToSeconds(routeStartTime),
        routeEndSeconds: timeToSeconds(routeEndTime),
      });
      if (reserveLunch) lunchRouteIds.add(Number(route.itinerary_route_ID));
      if ((route as any).vehicle_usage === 'STANDBY') {
        const leisure = this.buildFreeTimeBreakRow({ planId, routeId: route.itinerary_route_ID, order, startTime: routeStartTime, endTime: routeEndTime, userId: createdByUserId });
        const ownTransfer = String(route.location_name ?? '').trim().toLowerCase() !== String(route.next_visiting_location ?? '').trim().toLowerCase();
        leisure.via_location_name = ownTransfer
          ? `No Vehicle — Own transport: ${route.location_name} → ${route.next_visiting_location}`
          : 'No Vehicle — Free day / own arrangements';
        hotspotRows.push(leisure);
        continue;
      }
      let effectiveRouteStartTime = routeStartTime;

      const computeRouteEndSeconds = (startSeconds: number): number => {
        let endSeconds = timeToSeconds(routeEndTime);
        if (endSeconds < startSeconds) {
 endSeconds += 86400; // Add 24 hours in seconds for overnight windows
        }
        endSeconds += this.getRouteEndBufferSeconds(route.itinerary_route_ID);
        return endSeconds;
      };

      let currentTime = effectiveRouteStartTime;
      let routeStartSeconds = timeToSeconds(effectiveRouteStartTime);
      let routeEndSeconds = computeRouteEndSeconds(routeStartSeconds);
      let lastRouteArrivalDeadlineSeconds = routeEndSeconds;
      if (isLastRoute) {
 // Strict report-time rule for departure terminal:
 // deadline = trip_end_date_and_time (flight/train/etc) - departure buffer.
 // Use route_end_time as fallback, and never exceed it.
        const departureSecondsRaw =
          this.extractPlanTimeOfDaySeconds((plan as any).trip_end_date_and_time) ??
          this.extractPlanTimeOfDaySeconds((plan as any).trip_end_date);
        if (departureSecondsRaw !== null) {
          let departureSeconds = departureSecondsRaw;

          if (departureSeconds < routeStartSeconds) {
            departureSeconds += 86400;
          }

          const departureBufferSeconds =
            Number((plan as any).departure_type || 0) === 1
              ? 2 * 3600
              : Number((plan as any).departure_type || 0) === 2
                ? 1 * 3600
                : 0;

          const reportDeadlineSeconds = Math.max(
            routeStartSeconds,
            departureSeconds - departureBufferSeconds,
          );

          lastRouteArrivalDeadlineSeconds = Math.min(routeEndSeconds, reportDeadlineSeconds);
        } else {
 // Fallback to route_end_time when no departure datetime is available.
          lastRouteArrivalDeadlineSeconds = routeEndSeconds;
        }
      }

 // Maintain current logical location name for distance calculations.
 // Start with the route's location_name (same as PHP "route start city").
 // Parse pipe-separated location to get first/main location only
      const rawStartLocation = (route.location_name as string) ||
        (route.next_visiting_location as string) ||
        (plan.departure_location as string) ||
        "";
      let currentLocationName: string = rawStartLocation.split('|')[0].trim();

 // Get starting coordinates from stored_locations using location_id (PHP: getITINEARYROUTE_DETAILS + getSTOREDLOCATIONDETAILS)
 // PHP line 1108-1109: $staring_location_latitude = getSTOREDLOCATIONDETAILS($start_location_id, 'source_location_lattitude');
      let currentCoords: { lat: number; lon: number } | undefined = undefined;
      let destCityCoords: { lat: number; lon: number } | undefined = undefined;
      let sourceCity = "";
      let destinationCity = "";
      let destinationCityId = 0;

 // RULE 1: ENFORCE 22:00 CUTOFF (destination arrival deadline)
 // Calculate: latestAllowedHotspotEnd = 22:00 - (travel to destination + buffer)
 // This ensures user reaches destination city by 22:00 for hotel check-in
 // PHP includeHotspotInItinerary parity: gate by hotspot end <= route_end_time.
 // Do not pre-reserve extra time for later destination travel while selecting hotspots.

 // Route fields are the source of truth for scheduling/candidate matching.
 // location_id/stored_locations may be stale or reused, so use it only for coordinates.
      const routeSourceCity = String((route as any).location_name || '')
        .split('|')[0]
        .trim();

      const routeDestinationCity = String((route as any).next_visiting_location || '')
        .split('|')[0]
        .trim();

      sourceCity = routeSourceCity;
      destinationCity = routeDestinationCity;

      if (route.location_id) {
        const storedLoc = await (tx as any).dvi_stored_locations?.findFirst({
          where: {
            location_ID: Number(route.location_id),
            deleted: 0,
            status: 1,
          },
        });

        if (storedLoc) {
          const destinationKey = this.canonicalCityKey(routeDestinationCity);
          const storedDestinationMatches = !destinationKey || [
            storedLoc.destination_location,
            storedLoc.destination_location_city,
          ].some((name) => this.canonicalCityKey(String(name || '')) === destinationKey);

          if (storedDestinationMatches) {
            destinationCityId = Number(storedLoc.destination_city_id || 0);
          }
 // Use stored_locations only for coordinates.
 // Do NOT overwrite sourceCity/destinationCity when route fields already exist.
          currentCoords = {
            lat: Number(storedLoc.source_location_lattitude ?? 0),
            lon: Number(storedLoc.source_location_longitude ?? 0),
          };
          destCityCoords = {
            lat: Number(storedLoc.destination_location_lattitude ?? 0),
            lon: Number(storedLoc.destination_location_longitude ?? 0),
          };

          if (!sourceCity) {
            sourceCity = String(storedLoc.source_location || '').split('|')[0].trim();
          }

          if (!destinationCity) {
            destinationCity = String(storedLoc.destination_location || '').split('|')[0].trim();
          }
        }
      }

 // Fallback for routes where location_id is 0 or the stored row is missing coordinates.
 // This keeps source/destination coordinate resolution anchored to the route cities.
      if (!this.hasUsableCoords(currentCoords)) {
        currentCoords =
          (await this.resolvePlaceCoords(tx, sourceCity, 'source')) ||
          (await this.resolvePlaceCoords(tx, routeSourceCity, 'source')) ||
          undefined;
      }

      if (!this.hasUsableCoords(destCityCoords)) {
        destCityCoords =
          (await this.resolvePlaceCoords(tx, destinationCity, 'destination')) ||
          (await this.resolvePlaceCoords(tx, routeDestinationCity, 'destination')) ||
          undefined;
      }

 // Final fallback only if route fields and stored_locations are both missing.
      if (!sourceCity) sourceCity = String((route as any).location_name || '').split('|')[0].trim();
      if (!destinationCity) destinationCity = String((route as any).next_visiting_location || '').split('|')[0].trim();

      const routeStartLocationName = currentLocationName;
      const routeStartCoords = currentCoords
        ? { lat: Number(currentCoords.lat ?? 0), lon: Number(currentCoords.lon ?? 0) }
        : null;

 // Route-level hotel context is reused for both hotspot gating and final hotel segment.
      const arrivalHotelDecision = await this.arrivalHotelDecisionService.evaluate({
        tx,
        planId,
        route,
        plan,
        isFirstRoute,
        isLastRoute,
        sourceCity,
        destinationCity,
        arrivalPoint,
        currentCoords,
        destCityCoords,
        routeStartTime,
        routeEndTime,
        effectiveRouteStartTime,
        currentTime,
        routeStartSeconds,
        routeEndSeconds,
        lastRouteArrivalDeadlineSeconds,
        computeRouteEndSeconds,
        allowMorningAirportSightseeing:
          process.env.DVI_DEPARTURE_MORNING_SIGHTSEEING === '1' && !options?.scopeToRouteId,
      });

      effectiveRouteStartTime = arrivalHotelDecision.effectiveRouteStartTime;
      currentTime = arrivalHotelDecision.currentTime;
      routeStartSeconds = arrivalHotelDecision.routeStartSeconds;
      routeEndSeconds = arrivalHotelDecision.routeEndSeconds;
      lastRouteArrivalDeadlineSeconds = arrivalHotelDecision.lastRouteArrivalDeadlineSeconds;
      const {
        hotelInfoForRoute,
        normalizedArrivalCity,
        isArrivalCityStayRoute,
        evaluatedArrivalPolicy,
        arrivalPolicyWantsHotelDeferredToEnd,
        isEarlyArrivalAwaitingDecisionSameDayFlow,
        suppressHotelInsertionUntilEndOfDay,
        isEarlyArrivalResolvedSameDayDeferredFlow,
        arrivalPolicyAllowsHotelFirst,
        enforceStrictDay1EarlyArrivalDeferredFlow,
        firstSightseeingMovementTime,
        isEarlyArrivalPrevDayConfirmed,
        arrivalHour,
        isArrivalAfterNoon,
        isSpecialDay1OnePmHotelFirstFlow,
        fullDayMarkerRaw,
        hasReliableFullDayMarker,
        isFullDayTrip,
        fallbackHotelCoords,
        hotelDistanceFromArrivalKm,
        shouldHotelFirstByDistance,
        shouldHotelLastByDistance,
isHouseboatDay,
forceNoSightseeingOnThisRoute: existingForceNoSightseeingOnThisRoute,
        wrappedLastRouteArrivalDeadlineSeconds,
                isTransferOnlyLastRouteByReportDeadline,
        skipInitialRefreshmentForImmediateHotelCheckin,
      } = arrivalHotelDecision;

      const freshScopedRebuild = options?.allowScopedSameCityFallback === true && options.preserveExistingHotspots === false;
      const addDirectAirportWindow = async (earliestPickup = 0, adjustmentOnly = false): Promise<boolean> => {
        if (!(options?.prepareAirportSightseeingWindow && Number(options.scopeToRouteId) === Number(route.itinerary_route_ID) &&
          isLastRoute && !isFirstRoute && !isHouseboatDay && isPlanAirportDepartureRoute(route, plan) &&
          !options.protectedHotspotIds?.length &&
          !normaliseViaSelectedHotspotIds((route as any).via_selected_hotspot_ids).length &&
          !(existingHotspots ?? []).some(row => Number(row.itinerary_route_ID) === Number(route.itinerary_route_ID) && Number(row.item_type) === 4 && Number(row.deleted) === 0 && Number(row.status) === 1))) return false;
        const previousRoute = previousRouteByRouteId.get(Number(route.itinerary_route_ID));
        const hasVia = await tx.dvi_itinerary_via_route_details.count({ where: {
          itinerary_route_ID: route.itinerary_route_ID, itinerary_plan_ID: planId, deleted: 0, status: 1,
        }});
        if (previousRoute && this.isSameCity(previousRoute.next_visiting_location || '', sourceCity) && !hasVia) {
          const routePickup = readMorningRouteClock(route.route_start_time);
          const pickup = routePickup === null ? null : Math.max(routePickup, earliestPickup);
          const deadline = Math.min(lastRouteArrivalDeadlineSeconds, timeToSeconds(routeEndTime));
          const transportOnly = Number(plan.itinerary_preference) === 2;
          const canAdjustPickup = options?.adjustLateAirportPickup === true;
          if (pickup === null || !Number.isFinite(deadline) || deadline <= 0 ||
              (!canAdjustPickup && deadline <= pickup)) {
            throw new BadRequestException('Airport pickup must be before the reporting deadline.');
          }
          const pickupHotel = transportOnly ? null : await this.getHotelDetailsForRoute(tx, planId, previousRoute.itinerary_route_ID);
          let supplierPickup: { lat: number; lon: number } | null = null;
          if (!transportOnly && !pickupHotel?.hotelId) {
            try {
              const supplier = await resolveSupplierAirportPickup(tx, planId, previousRoute.itinerary_route_ID);
              supplierPickup = supplier.point;
              this.logBookingRule({ rule: 'AIRPORT_SUPPLIER_PICKUP_VERIFIED', planId, routeId: route.itinerary_route_ID, hotelName: supplier.name });
            } catch (error: any) {
              if (!isUnresolvedSupplierPickup(error)) throw error;
              this.logBookingRule({ rule: 'AIRPORT_SUPPLIER_PICKUP_UNRESOLVED_USE_ROUTE_ESTIMATE', planId, routeId: route.itinerary_route_ID, reason: String(error?.message) });
            }
          }
          const buildTransfer = () => buildDirectAirportTransfer(tx, {
            planId, routeId: route.itinerary_route_ID, locationId: route.location_id,
            hotelId: pickupHotel?.hotelId ?? null, source: sourceCity, destination: destinationCity,
            pickupSeconds: pickup, reportDeadlineSeconds: deadline, order, userId: createdByUserId,
            allowStoredSource: transportOnly || (!pickupHotel?.hotelId && !supplierPickup), reserveLeisure: true, verifiedSupplierPickup: supplierPickup,
            earliestAdjustedPickupSeconds: canAdjustPickup ? earliestPickup : undefined,
          });
          let result: Awaited<ReturnType<typeof buildTransfer>>;
          try {
            result = await buildTransfer();
          } catch (error) {
            // When the existing pickup still has a window, allow the normal
            // sightseeing scheduler to try its verified route. Otherwise the
            // old pickup is impossible and the edit must roll back.
            if (adjustmentOnly && deadline > pickup && error instanceof BadRequestException) return false;
            throw error;
          }
          const { adjustedAirportPickupTime, ...terminal } = result;
          if (adjustmentOnly && !adjustedAirportPickupTime) return false;
          const effectivePickup = adjustedAirportPickupTime
            ? timeToSeconds(TimeConverter.toTimeString(adjustedAirportPickupTime)) : pickup;
          if (adjustedAirportPickupTime) {
            adjustedAirportPickup = { routeId: route.itinerary_route_ID, time: adjustedAirportPickupTime };
          }
          if (!transportOnly && !pickupHotel?.hotelId && !supplierPickup) {
            terminal.isConflict = true;
            terminal.conflictReason = AIRPORT_ROUTE_ESTIMATE_NOTE;
          }
          const transferStart = timeToSeconds(TimeConverter.toTimeString(terminal.hotspot_start_time));
          if (transferStart > effectivePickup) {
            const leisure = this.buildFreeTimeBreakRow({ planId, routeId: route.itinerary_route_ID,
              order: order++, startTime: secondsToTime(effectivePickup), endTime: secondsToTime(transferStart), userId: createdByUserId });
            leisure.via_location_name = 'Leisure / Shopping Time';
            hotspotRows.push(leisure);
          }
          terminal.hotspot_order = order++;
          hotspotRows.push(terminal);
          this.logBookingRule({ rule: 'AIRPORT_TIME_EDIT_VERIFIED_LEISURE_WINDOW', planId, routeId: route.itinerary_route_ID,
            pickup: effectivePickup, deadline, transferStart, leisureSeconds: transferStart - effectivePickup, distanceKm: terminal.hotspot_travelling_distance });
          return true;
        }
        return false;
      };
      // Before evaluating sightseeing for a shortened final day, give the
      // verified direct transfer a chance to move an impossible pickup earlier.
      // If the current pickup fits, Auto Add still evaluates sightseeing normally.
      if (freshScopedRebuild && options?.adjustLateAirportPickup &&
          await addDirectAirportWindow(0, true)) continue;
      if (!freshScopedRebuild && await addDirectAirportWindow()) continue;
      const baseRouteKm = Number(String((route as any).no_of_km ?? '').trim());
      const hillStationCity =
        destinationCityId > 0 && Number.isFinite(baseRouteKm) && baseRouteKm > 250
          ? await tx.dvi_cities.findFirst({
              where: { id: destinationCityId, deleted: 0, is_hill_station: true },
              select: { id: true },
            })
          : null;
      const skipAutomaticHillStationSightseeing = hillStationCity !== null;
      const forceNoSightseeingOnThisRoute =
        existingForceNoSightseeingOnThisRoute || skipAutomaticHillStationSightseeing || skipOptionalSightseeingForTransfer;

      console.log('[HILL_STATION_POLICY_CHECK]', {
        planId,
        routeId: route.itinerary_route_ID,
        sourceCity,
        destinationCity,
        destinationCityId,
        baseRouteKm,
        skipAutomaticHillStationSightseeing,
      });

      if (skipAutomaticHillStationSightseeing) {
        this.logBookingRule({
          rule: 'HILL_STATION_AUTO_SIGHTSEEING_SKIPPED',
          planId,
          routeId: route.itinerary_route_ID,
          destinationCityId,
          baseRouteKm,
        });
      }

      const isArrivalDayRoute =
        Number(routes[0]?.itinerary_route_ID || 0) ===
        Number(route.itinerary_route_ID || 0);

      const shoppingArrivalTimeSeconds =
        this.extractPlanTimeOfDaySeconds(
          (plan as any).trip_start_date_and_time,
        ) ??
        this.extractPlanTimeOfDaySeconds(
          (plan as any).pick_up_date_and_time,
        ) ??
        timeToSeconds(routeStartTime);

      const shoppingDepartureTimeSeconds =
        this.extractPlanTimeOfDaySeconds(
          (plan as any).trip_end_date_and_time,
        ) ??
        this.extractPlanTimeOfDaySeconds(
          (plan as any).trip_end_date,
        ) ??
        timeToSeconds(routeEndTime);

      const resolveShoppingDayWindow = (
        hotspotType: string | null | undefined,
        availableFromTime: string,
        availableUntilSecondsOverride?: number,
      ) => {
        let availableFromSeconds = timeToSeconds(availableFromTime);

        while (availableFromSeconds < routeStartSeconds) {
          availableFromSeconds += 86400;
        }

        return this.evaluateShoppingDayWindow({
          hotspotType,
          isArrivalDay: isArrivalDayRoute,
          isDepartureDay: isLastRoute,
          arrivalTimeSeconds: shoppingArrivalTimeSeconds,
          departureTimeSeconds: shoppingDepartureTimeSeconds,
          availableFromSeconds,
          availableUntilSeconds:
            availableUntilSecondsOverride ??
            (
              isLastRoute
                ? lastRouteArrivalDeadlineSeconds
                : routeEndSeconds
            ),
        });
      };

      let didHotelFirstCheckin = false;

      const transportEarlyArrivalResult =
        await this.transportEarlyArrivalTimelineService.apply({
          tx,
          planId,
          routeId: route.itinerary_route_ID,
          plan,
          isFirstRoute,
          isLastRoute,
          routeEndSeconds,
          currentTime,
          currentLocationName,
          order,
          createdByUserId,
        });
      hotspotRows.push(...transportEarlyArrivalResult.rows);
      if (transportEarlyArrivalResult.handled) {
        order += transportEarlyArrivalResult.rows.length;
        currentTime = transportEarlyArrivalResult.currentTime;
        currentLocationName = transportEarlyArrivalResult.currentLocationName;
        currentCoords = undefined;
      }
      const isVehicleHotelRestEarlyArrival =
        transportEarlyArrivalResult.handled &&
        Number(plan.itinerary_preference || 0) === 2 &&
        String((plan as any).transport_early_arrival_option || '').trim().toUpperCase() === 'HOTEL_REST';

 // 1) ADD REFRESHMENT BREAK (PHP line 969-993)
 // PHP adds 1-hour refreshment at route start EXCEPT for last route
 // Last route starts directly with hotspots (order 2) and skips refreshment ROW
 // BUT PHP still advances currentTime by buffer amount for last route (without creating row)
      const isEarlyDirectTransport = isFirstRoute && isEarlyDirectTransportTransfer(
        plan.itinerary_preference, routeStartTime, route.location_name, route.next_visiting_location,
      );
      const skipInitialRefreshment =
        isEarlyDirectTransport ||
        transportEarlyArrivalResult.skipGenericRefreshment ||
        skipInitialRefreshmentForImmediateHotelCheckin;
      if (!isLastRoute && !skipInitialRefreshment) {
        const globalSettings = await (tx as any).dvi_global_settings?.findFirst({
          where: { status: 1, deleted: 0 },
          select: { itinerary_common_buffer_time: true },
        });

        const bufferTime = enforceStrictDay1EarlyArrivalDeferredFlow
          ? '01:00:00'
          : (globalSettings?.itinerary_common_buffer_time
            ? (globalSettings.itinerary_common_buffer_time instanceof Date
              ? `${String(globalSettings.itinerary_common_buffer_time.getUTCHours()).padStart(2, '0')}:${String(globalSettings.itinerary_common_buffer_time.getUTCMinutes()).padStart(2, '0')}:${String(globalSettings.itinerary_common_buffer_time.getUTCSeconds()).padStart(2, '0')}`
              : String(globalSettings.itinerary_common_buffer_time))
            : '01:00:00');

        const bufferSeconds = timeToSeconds(bufferTime);
        const refreshmentEndTime = enforceStrictDay1EarlyArrivalDeferredFlow && firstSightseeingMovementTime
          ? firstSightseeingMovementTime
          : addSeconds(currentTime, bufferSeconds);
        const refreshmentEndSeconds = timeToSeconds(refreshmentEndTime);

 // Only add refreshment if it fits within route time
        if (refreshmentEndSeconds <= routeEndSeconds) {
 // PHP line 978: refreshment fields - use TimeConverter to match other builders
          hotspotRows.push({
            itinerary_plan_ID: planId,
            itinerary_route_ID: route.itinerary_route_ID,
            item_type: 1,
            hotspot_order: order++,
            hotspot_traveling_time: TimeConverter.toDate(bufferTime),
            hotspot_start_time: TimeConverter.toDate(currentTime),
            hotspot_end_time: TimeConverter.toDate(refreshmentEndTime),
            createdby: createdByUserId,
            status: 1,
            deleted: 0,
          });

 // Update current time after refreshment
          currentTime = refreshmentEndTime;

          if (enforceStrictDay1EarlyArrivalDeferredFlow && firstSightseeingMovementTime) {
 // Hard policy rule: first sightseeing movement must start exactly at 09:00.
            currentTime = firstSightseeingMovementTime;
          }
        }
      } else if (isLastRoute && !isEarlyDirectTransport && !transportEarlyArrivalResult.handled) {
 // PHP BEHAVIOR: Last route doesn't create refreshment ROW but still advances time
        if (!isTransferOnlyLastRouteByReportDeadline) {
          const globalSettings = await (tx as any).dvi_global_settings?.findFirst({
            where: { status: 1, deleted: 0 },
            select: { itinerary_common_buffer_time: true },
          });

          const bufferTime = globalSettings?.itinerary_common_buffer_time
            ? (globalSettings.itinerary_common_buffer_time instanceof Date
              ? `${String(globalSettings.itinerary_common_buffer_time.getUTCHours()).padStart(2, '0')}:${String(globalSettings.itinerary_common_buffer_time.getUTCMinutes()).padStart(2, '0')}:${String(globalSettings.itinerary_common_buffer_time.getUTCSeconds()).padStart(2, '0')}`
              : String(globalSettings.itinerary_common_buffer_time))
            : '01:00:00';

          const bufferSeconds = timeToSeconds(bufferTime);
          currentTime = addSeconds(currentTime, bufferSeconds);
        }
      }

      const hotelFirstInsertion = await this.hotelFirstInsertionService.insert({
        tx,
        planId,
        routeId: route.itinerary_route_ID,
        plan,
        currentTime,
        currentLocationName,
        currentCoords,
        destinationLocationName: ((route.next_visiting_location as string) || currentLocationName).split('|')[0].trim(),
        destinationCoords: destCityCoords,
        hotelInfo: hotelInfoForRoute,
        order,
        createdByUserId,
        isLastRoute,
        suppressHotelInsertionUntilEndOfDay,
        isEarlyArrivalPrevDayConfirmed,
        isSpecialDay1OnePmHotelFirstFlow,
        shouldHotelFirstByDistance,
        hotelDistanceFromArrivalKm,
        isArrivalAfterNoon,
      });
      hotspotRows.push(...hotelFirstInsertion.rows);
      order = hotelFirstInsertion.order;
      currentTime = hotelFirstInsertion.currentTime;
      currentLocationName = hotelFirstInsertion.currentLocationName;
      currentCoords = hotelFirstInsertion.currentCoords;
      didHotelFirstCheckin = hotelFirstInsertion.didHotelFirstCheckin;
      // Interior intercity days must leave enough time for the *actual* final
      // hotel drive, its buffer and lunch, not just a city-centre projection.
      // Do not change arrival/departure-day or same-city scheduling policies.
      const reserveInteriorHotelTravel = reserveLunch && !isFirstRoute && !isLastRoute &&
        !!sourceCity && !!destinationCity &&
        this.canonicalCityKey(sourceCity) !== this.canonicalCityKey(destinationCity) &&
        (!didHotelFirstCheckin || shouldHotelLastByDistance);
      const useMandatoryRoad = !!mandatoryRoadResolver && !isFirstRoute && !isLastRoute &&
        !!sourceCity && !!destinationCity && this.canonicalCityKey(sourceCity) !== this.canonicalCityKey(destinationCity);
      let configuredLunchDeadline = timeToSeconds(routeEndTime);
      if (configuredLunchDeadline < routeStartSeconds) configuredLunchDeadline += 86400;
      const lunchHotelDeadline = Math.min(routeEndSeconds, configuredLunchDeadline);
      const validHotelTransferCoords = (coords?: { lat: number; lon: number } | null) =>
        coords && Number.isFinite(Number(coords.lat)) && Number.isFinite(Number(coords.lon)) &&
        (Number(coords.lat) !== 0 || Number(coords.lon) !== 0)
          ? { lat: Number(coords.lat), lon: Number(coords.lon) } : undefined;
      let automaticHotelPoint: { lat: number; lon: number } | undefined;
      let roadLeg: Awaited<ReturnType<typeof loadSightseeingLegs>> | undefined;
      let hotelRoadBuffer: string | undefined;
      let lunchHotelInfoPromise: ReturnType<typeof this.getHotelDetailsForRoute> | undefined;
      const lunchHotelTransferCache = new Map<string, { travel: number; buffer: number; km: number }>();
      const canFinishLunchHotelTransfer = async (endSeconds: number, location: string, coords: { lat: number; lon: number }): Promise<boolean> => {
        if (!reserveInteriorHotelTravel) return true;
        const hotel = hotelInfoForRoute ?? await (lunchHotelInfoPromise ??=
          this.getHotelDetailsForRoute(tx, planId, route.itinerary_route_ID));
        const from = location.split('|')[0].trim();
        const to = String(route.next_visiting_location || location).split('|')[0].trim();
        const fromCoords = validHotelTransferCoords(coords);
        const toCoords = automaticHotelPoint ?? validHotelTransferCoords(hotel?.coords) ?? validHotelTransferCoords(destCityCoords);
        const key = JSON.stringify([from, to, fromCoords, toCoords]);
        let metrics = lunchHotelTransferCache.get(key);
        if (!metrics) {
          // Match TravelSegmentBuilder item_type=5 (outstation travel + buffer).
          // A candidate is a sightseeing stop, so preferStoredRouteDistance is false.
          const result = useMandatoryRoad && this.canonicalCityKey(from) !== this.canonicalCityKey(to)
            ? await mandatoryRoadResolver!.resolve(fromCoords,toCoords,await this.distanceHelper.getBufferTime(tx,2),true)
            : (automaticHotelPoint && roadLeg?.(fromCoords, automaticHotelPoint, hotelRoadBuffer)) ??
              await this.distanceHelper.fromSourceAndDestination(tx, from, to, 2, fromCoords, toCoords, false);
          // An optional visit is not admitted on an unverified mandatory onward drive.
          if (!result) return false;
          metrics = { travel: timeToSeconds(result.travelTime), buffer: timeToSeconds(result.bufferTime),
            km: Number(Number(result.distanceKm).toFixed(2)) };
          lunchHotelTransferCache.set(key, metrics);
        }
        if (from.toLowerCase() !== to.toLowerCase() && (!Number.isFinite(metrics.km) || metrics.km <= 0)) return false;
        // Match the split eligibility at final insertion: the last hotspot may
        // already be in the destination city, in which case splitting is not allowed.
        const allowSplit = this.canonicalCityKey(from) !== this.canonicalCityKey(to);
        const scheduled = planLunchFinalTransfer(endSeconds, lunchHotelDeadline, metrics.travel, metrics.buffer, metrics.km, allowSplit);
        if (!scheduled) {
          this.logBookingRule({ rule: 'LUNCH_HOTEL_TIMING_DETAIL', planId,
            routeId: route.itinerary_route_ID, from, to, visitEndSeconds: endSeconds,
            deadlineSeconds: lunchHotelDeadline, travelSeconds: metrics.travel,
            bufferSeconds: metrics.buffer, distanceKm: metrics.km, allowSplit });
        }
        return scheduled !== null;
      };

      // Source-phase transitions may advance the logical clock without a real
      // activity. Keep the original position/time for a narrow final-transfer
      // recovery; never move a persisted activity or change the phase policy.
      let sourcePhaseClockAdvance: {
        fromTime: string;
        toTime: string;
        rowCount: number;
        positionKey: string;
      } | null = null;
      const sourcePhasePositionKey = () => JSON.stringify([
        currentLocationName,
        currentCoords?.lat ?? null,
        currentCoords?.lon ?? null,
      ]);
      const advanceSourcePhaseClock = (toTime: string): void => {
        if (reserveInteriorHotelTravel &&
            timeToSeconds(currentTime) < timeToSeconds(toTime)) {
          sourcePhaseClockAdvance = {
            fromTime: currentTime,
            toTime,
            rowCount: hotspotRows.length,
            positionKey: sourcePhasePositionKey(),
          };
        }
        currentTime = toTime;
      };
      const recoverableSourcePhaseDeparture = (hotelStartTime: string): number | null => {
        const advance = sourcePhaseClockAdvance;
        if (!reserveInteriorHotelTravel || !advance ||
            hotelStartTime !== advance.toTime ||
            hotspotRows.length !== advance.rowCount ||
            sourcePhasePositionKey() !== advance.positionKey) return null;
        const earlier = this.toAbsoluteSecondsForRoute(advance.fromTime, routeStartSeconds);
        const later = this.toAbsoluteSecondsForRoute(advance.toTime, routeStartSeconds);
        if (!Number.isSafeInteger(earlier) || !Number.isSafeInteger(later) ||
            earlier < routeStartSeconds || earlier >= later) return null;
        // A later scheduler pass may have adjusted an existing row in place.
        // Do not rewind over any activity already recorded for this route.
        const noLaterActivity = hotspotRows.every(row => {
          if (Number(row.itinerary_route_ID) !== Number(route.itinerary_route_ID)) return true;
          if (row.hotspot_end_time == null) return false;
          const end = this.toAbsoluteSecondsForRoute(
            TimeConverter.toTimeString(row.hotspot_end_time), routeStartSeconds);
          return Number.isSafeInteger(end) && end <= earlier;
        });
        return noLaterActivity ? earlier : null;
      };

      const isHotelPreferenceEarlyArrival =
        Number(plan.itinerary_preference || 0) === 1 &&
        isFirstRoute &&
        arrivalHour !== null &&
        arrivalHour < 8;

 // 2) CALCULATE LATEST HOTSPOT END USING ROUTE'S CONFIGURED END TIME
 // Use route_end_time (not hardcoded cutoffs) so users can adjust end time
      const nonHotelCutoff = await this.nonHotelCutoffService.calculate({
        tx,
        route,
        isLastRoute,
        routeEndSeconds,
        routeEndTime,
        sourceCity,
        destinationCity,
        destCityCoords,
      });
let latestNonHotelEndSeconds = nonHotelCutoff.latestNonHotelEndSeconds;
let latestNonHotelEndTime = nonHotelCutoff.latestNonHotelEndTime;

// Transport Only - Day 1 local sightseeing.
// Keep the route and hotel travel end times unchanged.
const enforceTransportDay1LocalSightseeingCutoff =
  Number(plan.itinerary_preference || 0) === 2 &&
  isFirstRoute &&
  isArrivalCityStayRoute === true;

const transportDay1AutoSightseeingEndSeconds = 17 * 3600;

// All automatic hotspot passes must share the local-stay sightseeing deadline.
// Hotel travel/check-in still uses routeEndSeconds, not this candidate cutoff.
if (enforceTransportDay1LocalSightseeingCutoff) {
  latestNonHotelEndSeconds = Math.min(
    latestNonHotelEndSeconds,
    transportDay1AutoSightseeingEndSeconds,
  );
  latestNonHotelEndTime = secondsToTime(latestNonHotelEndSeconds);
}

// Limit automatic sightseeing feasibility, not the route or hotel end time.
const getTransportDay1CandidateEndSeconds = (
  isManualSelection: boolean,
): number => {
  if (
    enforceTransportDay1LocalSightseeingCutoff &&
    !isManualSelection
  ) {
    return Math.min(
      latestNonHotelEndSeconds,
      transportDay1AutoSightseeingEndSeconds,
    );
  }

  return routeEndSeconds;
};

 // 2) SELECTED HOTSPOTS FOR THIS ROUTE
 // DAY-1 DIFFERENT CITIES: If Day 1 and source city != destination city, enforce max 3 priority hotspots
      const routeHotspotPlanning = await this.routeHotspotPlanningService.select({
        tx,
        planId,
        route,
        plan,
        routes,
        scopedRoutes,
        routeIndex,
        previousRouteByRouteId,
        sourceCity,
        destinationCity,
        arrivalPoint,
        departurePoint,
        currentLocationName,
        filteredHotspots: filteredHotspots.filter((hotspot: any) => {
          return mayAutoScheduleViaHotspot(reservedExplicitViaIdToRoute, Number(route.itinerary_route_ID || 0), Number(hotspot.hotspot_ID || 0));
        }),
        hotspotRows,
        carryForwardHotspots,
        isFirstRoute,
        isLastRoute,
        shouldDeferDay1Sightseeing,
        forceNoSightseeingOnThisRoute,
        forceDirectDestinationSightseeing: isEarlyArrivalPrevDayConfirmed,
        verboseTimelineProofLogs: this.verboseTimelineProofLogs,
      });
      let selectedHotspots = (routeHotspotPlanning.selectedHotspots as SelectedHotspot[]).filter(hotspot => {
        return mayAutoScheduleViaHotspot(reservedExplicitViaIdToRoute, Number(route.itinerary_route_ID || 0), Number(hotspot.hotspot_ID || 0));
      });
      carryForwardHotspots = routeHotspotPlanning.carryForwardHotspots;
      const {
        day1SourceCompare,
        day1DestinationCompare,
        nextRoute,
        currentRouteViaRows,
        currentRouteViaLocationNames,
        hasExplicitViaRouteOnCurrentRoute,
        isIntercityTransferWithExplicitVia,
        directToNextForCurrentRoute,
        isIntercityDirectDestinationTransfer,
        isIntercityMovementFirstTransfer,
        sameCityContinuationContextForRoute,
        nextRouteSameCityContinuation,
        isDay1DifferentCities,
        directToNextForDestinationReservation,
        isEligibleForDestinationReservation,
        isRouteSourceTerminal,
        remainingRoutes,
        hasLaterOvernightInSourceCity,
        tracePhpIncludeFlow,
        isLoopbackRoute,
        shouldApplySourceHotspotCutoff,
      } = routeHotspotPlanning;

      {
        const previousRoute = previousRouteByRouteId.get(Number((route as any).itinerary_route_ID || 0));
        const visitDays = this.getRouteVisitDaysForClosedFilter(route, previousRoute);

        const beforeClosedFilterCount = selectedHotspots.length;
        selectedHotspots = selectedHotspots.filter((h: any) => {
          const hotspotId = Number((h as any).hotspot_ID || 0);
          if (!hotspotId) return false;
          if (permanentlyClosedHotspotIds.has(hotspotId)) return false;

          for (const dayOfWeek of visitDays.values()) {
            if (this.isHotspotClosedOnDay(timingMap, hotspotId, dayOfWeek)) {
              return false;
            }
          }
          return true;
        });

        if (selectedHotspots.length !== beforeClosedFilterCount) {
          this.logBookingRule({
            rule: 'HOTSPOT_PREFILTER_VISIT_DAY_CLOSED',
            quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
            planId,
            routeId: route.itinerary_route_ID,
            visitDays: Array.from(visitDays.values()).sort((a, b) => a - b),
            filteredCount: beforeClosedFilterCount - selectedHotspots.length,
          });
        }
      }

      const reservedSameCityHotspotIds = reservedSameCityHotspotIdsByRoute.get(
        Number(route.itinerary_route_ID || 0),
      );
      if (reservedSameCityHotspotIds && reservedSameCityHotspotIds.size > 0) {
        const beforeCount = selectedHotspots.length;
        selectedHotspots = selectedHotspots.filter((h: any) => {
          if ((h as any).isManualSelection) return true;
          const hotspotId = Number((h as any).hotspot_ID || 0);
          return hotspotId > 0 && !reservedSameCityHotspotIds.has(hotspotId);
        });

        if (selectedHotspots.length !== beforeCount) {
          this.logBookingRule({
            rule: 'SAME_CITY_RESERVED_HOTSPOTS_FILTERED',
            quoteId:
              (plan as any).quote_id ??
              (plan as any).quoteId ??
              (plan as any).quote_ID ??
              null,
            planId,
            routeId: route.itinerary_route_ID,
            filteredCount: Math.max(0, beforeCount - selectedHotspots.length),
            reservedHotspotIds: Array.from(reservedSameCityHotspotIds.values()),
            reason:
              options?.scopeToRouteId
                ? 'Route-scoped rebuild: keep same-city hotspots already present on sibling routes from being auto-selected again.'
                : 'Full rebuild: keep hotspots manually reserved on sibling same-city routes from being auto-selected earlier in the plan.',
          });
        }
      }

      if (didHotelFirstCheckin) {
        this.logBookingRule({
          rule: 'POST_HOTEL_SIGHTSEEING_PASS',
          quoteId:
            (plan as any).quote_id ??
            (plan as any).quoteId ??
            (plan as any).quote_ID ??
            null,
          planId,
          routeId: route.itinerary_route_ID,
          ran: selectedHotspots.length > 0,
          selectedHotspotCount: selectedHotspots.length,
        });
      }

      if (this.verboseTimelineProofLogs) {
        const routeTrace = JSON.stringify({
          routeId: route.itinerary_route_ID,
          day: route.itinerary_route_date,
          selected: selectedHotspots.map((h: any) => ({
            id: Number(h.hotspot_ID || 0),
            bucket: String((h as any).matched_bucket || 'unknown'),
            priority: Number((h as any).hotspot_priority ?? 0),
            distance: Number((h as any).hotspot_distance ?? 0),
          })),
        });
 console.log('[TRACE_SELECTED_ROUTE]', routeTrace);
        this.appendProofTrace(`[TRACE_SELECTED_ROUTE] ${routeTrace}`);
      }

      if (String((plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? '') === 'DVI20260589') {
 console.log('[DVI20260589 HOTSPOT ORDER TRACE]', {
          routeId: route.itinerary_route_ID,
          sourceCity,
          destinationCity,
          selected: selectedHotspots.map((h: any) => ({
            matched_bucket: String((h as any).matched_bucket || 'unknown'),
            hotspot_priority: Number((h as any).hotspot_priority ?? 0),
            hotspot_name: String((h as any).hotspot_name || ''),
          })),
        });
      }

 // Lunch reservation is evaluated separately from existing route cutoffs.
 // Day 1: Schedule ALL top priority hotspots without time constraints
 // User can reach hotel at any time

 // STRATEGY: For Day-1 different cities, process hotspots with strict priority walk
 // For other days, use multi-pass scheduling to fill gaps with deferred hotspots

      const manualPlacementOrdering = this.manualPlacementOrderingService.apply({
        options,
        route,
        plan,
        planId,
        selectedHotspots,
        existingHotspots,
      });
      selectedHotspots = manualPlacementOrdering.selectedHotspots;
      selectedHotspots = applySameCityPriorityPolicy(
        selectedHotspots,
        'post-manual-placement',
      ) as SelectedHotspot[];
      const { routeDesiredMovableSet, desiredMovableOrderRank, routePreferredAdjacencyPairs } = manualPlacementOrdering;

      // A short final airport day is not a full local sightseeing day. Keep
      // destination candidates available today; normal feasibility and plan-wide
      // duplicate checks decide which are actually scheduled.
      const nextRouteIdForMorningReservation = Number(nextRoute?.itinerary_route_ID || 0);
      const keepDestinationCandidatesBeforeMorningAirport = shouldKeepDestinationCandidatesBeforeMorningAirport({
        enabled: process.env.DVI_DEPARTURE_MORNING_SIGHTSEEING === '1' && !options?.scopeToRouteId,
        eligibleForReservation: isEligibleForDestinationReservation,
        movementFirst: isIntercityMovementFirstTransfer,
        nextRouteIsLast: nextRouteIdForMorningReservation > 0 &&
          nextRouteIdForMorningReservation === Number(routes[routes.length - 1]?.itinerary_route_ID || 0),
        nextRoute, plan,
        departureSeconds: this.extractPlanTimeOfDaySeconds((plan as any).trip_end_date_and_time) ??
          this.extractPlanTimeOfDaySeconds((plan as any).trip_end_date),
        nextRouteEndBufferSeconds: nextRouteIdForMorningReservation > 0
          ? this.getRouteEndBufferSeconds(nextRouteIdForMorningReservation) : 0,
      });
      if (keepDestinationCandidatesBeforeMorningAirport) {
        this.logBookingRule({ rule: 'DESTINATION_RESERVATION_SKIPPED_SHORT_AIRPORT_DAY', planId,
          routeId: route.itinerary_route_ID, nextRouteId: nextRouteIdForMorningReservation,
          candidateCount: selectedHotspots.length });
      }
      selectedHotspots = isHouseboatDay ? [] : skipAutomaticHillStationSightseeing ? selectedHotspots : await this.destinationReservationService.apply({
        tx,
        planId,
        routeIndex,
        route,
        plan,
        nextRoute,
        sourceCity,
        destinationCity,
        currentRouteViaLocationNames,
        isEligibleForDestinationReservation: isEligibleForDestinationReservation && !keepDestinationCandidatesBeforeMorningAirport &&
          (Boolean(options?.scopeToRouteId) || hasExplicitViaRouteOnCurrentRoute ||
            routeDesiredMovableSet.size > 0 || isEarlyArrivalPrevDayConfirmed ||
            selectedHotspots.some(h => h.isManualSelection || h.isManual ||
              Number(h.hotspot_plan_own_way || 0) === 1 || isScopedProtectedHotspot(h.hotspot_ID))),
        isIntercityMovementFirstTransfer,
        allHotspots,
        addedHotspotIds,
        selectedHotspots,
        hotspotMap,
        minimumReservationCount: MIN_DESTINATION_HOTSPOTS_FOR_RESERVATION,
        estimateRouteHotspotCapacity: (...args) => (this.estimateRouteHotspotCapacity as any)(...args),
        isHotspotAlreadyPlanned,
        fetchSelectedHotspots: (...args) => (this.fetchSelectedHotspotsForRoute as any)(...args),
        fetchDay1TopPrioritySourceHotspots: (...args) => (this.fetchDay1TopPrioritySourceHotspots as any)(...args),
        hotspotLocationMatchesCity: (...args) => (this.hotspotLocationMatchesCity as any)(...args),
        logBookingRule: (...args) => (this.logBookingRule as any)(...args),
      });





      selectedHotspots = applySameCityPriorityPolicy(
        selectedHotspots,
        'post-destination-reservation',
      ) as SelectedHotspot[];

      const carryForwardAttachment = this.carryForwardAttachmentService.apply({
        route,
        plan,
        planId,
        routeIndex,
        sourceCity,
        destinationCity,
        selectedHotspots,
        carryForwardHotspots,
        addedHotspotIds,
        forceNoSightseeingOnThisRoute,
        sameCityChainContinuation: sameCityContinuationContextForRoute.isSameCityChainContinuation,
        mergeCarryForwardIntoCandidates: (...args) => (this.mergeCarryForwardIntoCandidates as any)(...args),
        logBookingRule: (...args) => (this.logBookingRule as any)(...args),
      });
      selectedHotspots = carryForwardAttachment.selectedHotspots;
      selectedHotspots = applySameCityPriorityPolicy(
        selectedHotspots,
        'post-carry-forward',
      ) as SelectedHotspot[];
      const { hasOnlySourceFallbackCandidates } = carryForwardAttachment;
      this.logTimeline('[TIMELINE] Selected hotspots for route:', selectedHotspots.length);
 // Matrix-assisted auto-build merge (optional, behind feature flag)
      selectedHotspots = isHouseboatDay ? [] : skipAutomaticHillStationSightseeing ? selectedHotspots : await this.matrixAutobuildService.apply({
        tx,
        route,
        plan,
        planId,
        sourceCity,
        destinationCity,
        currentTime,
        routeStartSeconds,
        routeEndSeconds,
        timingMap,
        hotspotMap,
        selectedHotspots,
        isHotspotAlreadyPlanned,
        getBetweenCandidatesForRouteSlots: (...args) => (this.dataAccessService.getBetweenCandidatesForRouteSlots as any)(...args),
        logTimeline: (...args) => (this.logTimeline as any)(...args),
        logBookingRule: (...args) => (this.logBookingRule as any)(...args),
        canonicalCityKey: (...args) => (this.canonicalCityKey as any)(...args),
        hotspotLocationMatchesCity: (...args) => (this.hotspotLocationMatchesCity as any)(...args),
        checkHotspotOperatingHoursFromMap: (...args) => (this.checkHotspotOperatingHoursFromMap as any)(...args),
      });



      selectedHotspots = applySameCityPriorityPolicy(
        selectedHotspots,
        'post-matrix-autobuild',
      ) as SelectedHotspot[];

 // Re-order candidates: preserve manual selections and priority>0 first (protected),
 // then sort remaining candidates by matrix_score desc, then distance asc.

    selectedHotspots = this.candidateReorderingService.reorder(
  selectedHotspots,
  (...args) => (this.logTimeline as any)(...args),
);

    selectedHotspots = applySameCityPriorityPolicy(
      selectedHotspots,
      'pre-scheduler-validation',
    ) as SelectedHotspot[];

/**
 * IMPORTANT:
 * For a route-scoped rebuild, the existing active sightseeing set is the
 * source of truth.
 *
 * Example:
 * Existing route: A -> B -> C -> D
 * User deletes B during a preservation rebuild
 *
 * Preservation rebuild MUST operate on:
 * A -> C -> D
 *
 * It must not:
 * - replace C/D with newly selected candidates
 * - remove C/D because candidate generation did not return them
 * - reorder the remaining sightseeing unnecessarily
 */
if (
  !isHouseboatDay &&
  !skipAutomaticHillStationSightseeing &&
  options?.scopeToRouteId &&
  Array.isArray(existingHotspots) &&
  options?.preserveExistingHotspots !== false
) {
  const scopedRouteId = Number(options.scopeToRouteId || 0);

  const existingScopedHotspotRows = existingHotspots
    .filter(
      (row: any) =>
        Number(row?.itinerary_route_ID || 0) === scopedRouteId &&
        Number(row?.item_type || 0) === 4 &&
        Number(row?.deleted || 0) === 0 &&
        Number(row?.status || 0) === 1 &&
        Number(row?.hotspot_ID || 0) > 0 &&
        (
          protectedScopedHotspotIds.size === 0 ||
          protectedScopedHotspotIds.has(
            Number(row?.hotspot_ID || 0),
          )
        ),
    )
    .sort((a: any, b: any) => {
      const orderDiff =
        Number(a?.hotspot_order || 0) -
        Number(b?.hotspot_order || 0);

      if (orderDiff !== 0) {
        return orderDiff;
      }

      return (
        Number(a?.route_hotspot_ID || 0) -
        Number(b?.route_hotspot_ID || 0)
      );
    });

  const selectedByHotspotId = new Map<number, SelectedHotspot>();

  for (const hotspot of selectedHotspots) {
    const hotspotId = Number(
      (hotspot as any)?.hotspot_ID || 0,
    );

    if (
      hotspotId > 0 &&
      !selectedByHotspotId.has(hotspotId)
    ) {
      selectedByHotspotId.set(hotspotId, hotspot);
    }
  }

  const preservedScopedHotspots: SelectedHotspot[] = [];

  for (let index = 0; index < existingScopedHotspotRows.length; index++) {
    const existingRow = existingScopedHotspotRows[index];

    const hotspotId = Number(
      existingRow?.hotspot_ID || 0,
    );

    if (!hotspotId) {
      continue;
    }

    const existingSelectedCandidate =
      selectedByHotspotId.get(hotspotId);

    const masterHotspot =
      hotspotMap.get(hotspotId) as any;

    /*
     * Candidate generation may have dropped this hotspot completely.
     * Re-create the candidate from master data + the old persisted route row.
     */
    const preservedCandidate: SelectedHotspot = {
      ...(masterHotspot || {}),
      ...(existingSelectedCandidate || {}),

      hotspot_ID: hotspotId,

      display_order:
        Number(existingRow?.hotspot_order || 0) > 0
          ? Number(existingRow.hotspot_order)
          : index + 1,

      hotspot_priority:
        Number(
          existingSelectedCandidate?.hotspot_priority ??
          masterHotspot?.hotspot_priority ??
          0,
        ),

      hotspot_name:
        String(
          existingSelectedCandidate?.hotspot_name ??
          masterHotspot?.hotspot_name ??
          '',
        ),

      hotspot_location:
        String(
          existingSelectedCandidate?.hotspot_location ??
          masterHotspot?.hotspot_location ??
          '',
        ),

      hotspot_to_location:
        String(
          existingSelectedCandidate?.hotspot_to_location ??
          masterHotspot?.hotspot_to_location ??
          masterHotspot?.hotspot_location ??
          '',
        ),

      hotspot_type:
        String(
          existingSelectedCandidate?.hotspot_type ??
          masterHotspot?.hotspot_type ??
          '',
        ),
    };

    preservedScopedHotspots.push(preservedCandidate);
  }

  const beforeScopedPreserveCount =
    selectedHotspots.length;

  /*
   * CRITICAL:
   * Do NOT filter the generated candidate list here.
   * Replace it with the persisted remaining sightseeing set.
   */
  selectedHotspots = preservedScopedHotspots;

  this.logBookingRule({
    rule: 'SCOPED_REBUILD_EXISTING_HOTSPOTS_PRESERVED',
    quoteId:
      (plan as any).quote_id ??
      (plan as any).quoteId ??
      (plan as any).quote_ID ??
      null,
    planId,
    routeId: scopedRouteId,
    beforeCount: beforeScopedPreserveCount,
    afterCount: selectedHotspots.length,
    protectedHotspotIds: Array.from(
      protectedScopedHotspotIds.values(),
    ),
    finalHotspotIds: selectedHotspots.map(
      (hotspot: any) =>
        Number(hotspot?.hotspot_ID || 0),
    ),
    reason:
      'Route-scoped rebuild uses the remaining persisted sightseeing set as source of truth.',
  });
}

selectedHotspots = applySameCityPriorityPolicy(
  selectedHotspots,
  'post-scoped-preservation',
) as SelectedHotspot[];

// Restricted transfer days keep only manually selected hotspots.
if (skipAutomaticHillStationSightseeing && !isHouseboatDay) {
  selectedHotspots = selectedHotspots.filter((hotspot: any) =>
    hotspot.isManualSelection === true,
  );
}

// DVI_VIA_SELECTED_ONLY: use user-chosen Via Route hotspots BEFORE scheduling.
// No selected IDs = the existing automatic planning path remains unchanged.
const viaSelectedIds = normaliseViaSelectedHotspotIds((route as any).via_selected_hotspot_ids);
if (viaSelectedIds.length > 0) {
  if (Boolean((route as any).prefer_houseboats) ||
      String((route as any).vehicle_usage || '') === 'STANDBY' ||
      existingForceNoSightseeingOnThisRoute || isHouseboatDay) {
    throw new BadRequestException(`Day ${(route as any).no_of_days || routeIndex + 1}: selected sightseeing is not available for this route.`);
  }
  const unavailable = viaSelectedIds.filter(id => !hotspotMap.has(id));
  if (unavailable.length > 0) {
    throw new BadRequestException(`Day ${(route as any).no_of_days || routeIndex + 1}: selected hotspot master records are unavailable.`);
  }
  const kmOmittedViaIds = options?.omitOptionalHotspotsByRoute?.get(Number(route.itinerary_route_ID));
  selectedHotspots = viaSelectedIds.filter(id => !kmOmittedViaIds?.has(id)).map((id, index) => {
    const master = hotspotMap.get(id) as any;
    return {
      ...master,
      hotspot_ID: id,
      hotspot_name: String(master.hotspot_name || ''),
      hotspot_location: String(master.hotspot_location || ''),
      hotspot_to_location: String(master.hotspot_to_location || master.hotspot_location || ''),
      matched_bucket: 'via',
      display_order: index + 1,
      isManualSelection: true,
      __explicit_via_stop: true,
    } as SelectedHotspot;
  });
  // Do not carry previously deferred automatic candidates into this day.
  carryForwardHotspots = [];
  this.logBookingRule({
    rule: 'VIA_SELECTED_ONLY', planId,
    routeId: route.itinerary_route_ID,
    selectedHotspotIds: viaSelectedIds,
  });
}

// Both the Day-1 priority walk and the multi-pass scheduler use these policies.
// Ordinary automatic intercity planning: phase membership comes from the
// current hotspot master, never from a globally sorted priority or stale bucket.
const useOrderedIntercitySightseeing =
  !!sourceCity && !!destinationCity &&
  this.canonicalCityKey(sourceCity) !== this.canonicalCityKey(destinationCity) &&
  !hasExplicitViaRouteOnCurrentRoute && !viaSelectedIds.length &&
  !isEarlyArrivalPrevDayConfirmed && !routeDesiredMovableSet.size &&
  !(options?.scopeToRouteId && options?.preserveExistingHotspots !== false) &&
  !selectedHotspots.some(h => h.isManualSelection || h.isManual ||
    Number(h.hotspot_plan_own_way || 0) === 1 || isScopedProtectedHotspot(h.hotspot_ID));

if (useOrderedIntercitySightseeing) {
  const routeLegs = this.buildRouteLegs(sourceCity, [], destinationCity);
  selectedHotspots = orderAutomaticIntercityCandidates(selectedHotspots.flatMap(candidate => {
    const master = hotspotMap.get(Number(candidate.hotspot_ID));
    if (!master || master.hotspot_latitude == null || master.hotspot_longitude == null ||
        String(master.hotspot_latitude).trim() === '' || String(master.hotspot_longitude).trim() === '' ||
        !TimelineRouteDirectionService.usable({ lat: Number(master.hotspot_latitude), lon: Number(master.hotspot_longitude) })) return [];
    const from = String(master.hotspot_location || '');
    const to = String(master.hotspot_to_location || from);
    const phase = classifyAutomaticIntercityPhase({
      from, to, source: sourceCity, destination: destinationCity,
      matchesCity: (locations, city) => this.hotspotLocationMatchesCity(locations, city),
      matchesCorridor: this.routeSpecificHotspotMatchesRouteChain(from, to, routeLegs,
        Number((master as any).hotspot_allow_reverse_auto_route) === 1).matches,
      // Explicit Direct Destination must continue skipping pickup-city visits.
      allowSource: Number((route as any).direct_to_next_visiting_place || 0) !== 1 && !didHotelFirstCheckin,
    });
    if (!phase || (didHotelFirstCheckin && phase !== 'destination')) return [];
    return [{ ...candidate, matched_bucket: phase, __bucket: phase }];
  }));
  this.logBookingRule({ rule: 'AUTOMATIC_INTERCITY_PHASE_ORDER', planId,
    routeId: route.itinerary_route_ID,
    candidates: selectedHotspots.map(h => ({ id: h.hotspot_ID, phase: h.matched_bucket })) });
}

let committedIntercityPhase = 0;
const intercityPhaseAllowed = (candidate: SelectedHotspot) =>
  !useOrderedIntercitySightseeing ||
  automaticIntercityPhaseRank(candidate.matched_bucket) >= committedIntercityPhase;
const commitIntercityPhase = (candidate: SelectedHotspot) => {
  if (useOrderedIntercitySightseeing) {
    committedIntercityPhase = Math.max(committedIntercityPhase, automaticIntercityPhaseRank(candidate.matched_bucket));
  }
};
// Preserve the existing measured-road/operating-hours scheduler. This gate
// only adds the actual hotel/overnight transfer check for ordinary intercity
// candidates (including arrival day and non-lunch itineraries).
const canFinishOrderedIntercityTransfer = async (endSeconds: number, location: string,
  coords: { lat: number; lon: number }): Promise<boolean> => {
  if (!useOrderedIntercitySightseeing || isLastRoute ||
      (didHotelFirstCheckin && !shouldHotelLastByDistance)) return true;
  if (reserveInteriorHotelTravel) return canFinishLunchHotelTransfer(endSeconds, location, coords);
  const hotel = hotelInfoForRoute ?? await (lunchHotelInfoPromise ??=
    this.getHotelDetailsForRoute(tx, planId, route.itinerary_route_ID));
  const city = String(route.next_visiting_location || destinationCity).split('|')[0].trim();
  const overnight = Number(plan.itinerary_preference || 0) === 2 && isFirstRoute
    ? String((plan as any).transport_overnight_location_name || '').trim() : '';
  const separateOvernight = !!overnight && this.normalizePlaceLookupKey(overnight) !== this.normalizePlaceLookupKey(city);
  const target = overnight || city;
  const targetCoords = validHotelTransferCoords(hotel?.coords) ??
    (separateOvernight ? validHotelTransferCoords(await this.resolvePlaceCoords(tx, overnight, 'destination')) :
      validHotelTransferCoords(destCityCoords));
  if (!target || !targetCoords || !validHotelTransferCoords(coords)) return false;
  const from = location.split('|')[0].trim();
  const transfer = await this.distanceHelper.fromSourceAndDestination(tx, from, target, 2, coords, targetCoords, false);
  const travel = timeToSeconds(transfer.travelTime);
  const buffer = timeToSeconds(transfer.bufferTime);
  const km = Number(transfer.distanceKm);
  if (![travel, buffer, km].every(Number.isFinite) || travel < 0 || buffer < 0 || km < 0) return false;
  // A zero result is only valid at the same known point, not a missing road.
  if ((travel === 0 || km === 0) && (coords.lat !== targetCoords.lat || coords.lon !== targetCoords.lon)) return false;
  if (reserveLunch) {
    return planLunchFinalTransfer(endSeconds, lunchHotelDeadline, travel, buffer, km,
      !isFirstRoute && this.canonicalCityKey(from) !== this.canonicalCityKey(target)) !== null;
  }
  return endSeconds + travel + buffer <= routeEndSeconds;
};

const directionRoads = new TimelineRouteDirectionService(undefined, options?.osrmRouteCache);
const directionRejectedIds = new Set<number>();
const priorityApproachIds = new Set<number>();
let priorityApproachPrepared = false;
let returnDetourKm = 0;
let returnDetourSeconds = 0;
const directionBucket = (hs: any) => String(hs?.matched_bucket || hs?.__bucket || '').toLowerCase();
const directionIsCorridor = (hs: any) => ['en_route', 'source_to_destination'].includes(directionBucket(hs));
const directionIsDestination = (hs: any) => ['destination', 'dest'].includes(directionBucket(hs));
const useAutomaticCorridorOrder = this.canonicalCityKey(sourceCity) !== this.canonicalCityKey(destinationCity) &&
  !!sourceCity && !!destinationCity &&
  String(process.env.HOTSPOT_ROUTE_DIRECTION || 'true').toLowerCase() !== 'false' &&
  !hasExplicitViaRouteOnCurrentRoute &&
  !(options?.scopeToRouteId && options?.preserveExistingHotspots !== false) &&
  !(selectedHotspots as any[]).some(h => h.isManualSelection || h.isManual);
const useRouteDirectionPolicy = useAutomaticCorridorOrder && Number((route as any).direct_to_next_visiting_place || 0) !== 1;
// Local rollout gate: automatic, non-scoped interior intercity routes only.
const allowSplitSightseeingTravel = process.env.DVI_SPLIT_LUNCH_SIGHTSEEING === '1' &&
  reserveInteriorHotelTravel && !options?.scopeToRouteId && useRouteDirectionPolicy;
const directionCoords = (hs: any) => {
  const master = hotspotMap.get(Number(hs.hotspot_ID)) as any;
  return { lat: Number(master?.hotspot_latitude), lon: Number(master?.hotspot_longitude) };
};
const prepareAutomaticApproach = async (queue: SelectedHotspot[], candidates: SelectedHotspot[]) => {
  if (useOrderedIntercitySightseeing) {
    const ordered = orderAutomaticIntercityCandidates(queue);
    // Prefer measured driving distance along the corridor where available.
    // The deterministic master-coordinate distance order is the fallback.
    const corridor = ordered.filter(directionIsCorridor);
    if (!useAutomaticCorridorOrder || corridor.length < 2 || !this.hasUsableCoords(currentCoords)) return ordered;
    const drivingOrder = await orderAdmittedCorridorStops({
      queue: corridor, from: currentCoords, coords: directionCoords, roads: directionRoads,
      group: () => 'current-intercity-corridor',
    });
    return [...ordered.filter(h => automaticIntercityPhaseRank(h.matched_bucket) === 0),
      ...drivingOrder, ...ordered.filter(directionIsDestination)];
  }
  if (useAutomaticCorridorOrder && this.hasUsableCoords(currentCoords)) {
    queue = await orderAdmittedCorridorStops({ queue, from: currentCoords, coords: directionCoords, roads: directionRoads,
      group: (hs: any) => {
        const master = hotspotMap.get(Number(hs.hotspot_ID)) as any;
        return directionIsCorridor(hs) && Number(master?.hotspot_allow_reverse_auto_route) === 1
          ? `${String(master.hotspot_location || '').trim().toLowerCase()}|${String(master.hotspot_to_location || '').trim().toLowerCase()}`
          : null;
      },
    });
  }
  if (!useRouteDirectionPolicy || priorityApproachPrepared || !this.hasUsableCoords(currentCoords)) return queue;
  priorityApproachPrepared = true;
  const prepared = await orderPriorityApproach({
    queue, candidates: candidates.filter(hs => !isHotspotAlreadyPlanned(hs.hotspot_ID)),
    id: (hs: any) => Number(hs.hotspot_ID), coords: directionCoords,
    eligible: (hs: any) => Number(hs.hotspot_priority) > 0 && !isScopedProtectedHotspot(Number(hs.hotspot_ID)) &&
      (directionIsCorridor(hs) || (directionIsDestination(hs) && Number(hs.hotspot_priority) <= 3)),
    target: (hs: any) => directionIsDestination(hs) && Number(hs.hotspot_priority) >= 1 && Number(hs.hotspot_priority) <= 3,
    targetPriority: (hs: any) => Number(hs.hotspot_priority),
    shouldSkip: isDay1DifferentCities ? (hs: any) =>
      !isScopedProtectedHotspot(Number(hs.hotspot_ID)) && this.day1CandidateGateService.shouldSkip({
        route, hotspot: hs, currentTime, isRouteSourceTerminal, hasLaterOvernightInSourceCity,
        isShoppingHotspot: this.isShoppingHotspotType(String(
          (hotspotMap.get(Number(hs.hotspot_ID)) as any)?.hotspot_type || hs.hotspot_type || '',
        )),
        isHotspotAlreadyPlanned,
        resolveTimelineBucket: (...args) => (this.resolveTimelineBucket as any)(...args),
        isRouteMovementBucket: (...args) => (this.isRouteMovementBucket as any)(...args),
        isSourceBucket: (...args) => (this.isSourceBucket as any)(...args),
        logHotspotCandidateEvaluation: () => undefined,
      }) : undefined,
    from: currentCoords,
    startSeconds: this.toAbsoluteSecondsForRoute(currentTime, routeStartSeconds), roads: directionRoads,
    project: async (hs: any, from, startSeconds, roadSeconds) => {
      const master = hotspotMap.get(Number(hs.hotspot_ID)) as any;
      if (!master || !TimelineRouteDirectionService.usable(directionCoords(hs))) return null;
      const estimated = timeToSeconds(await this.calculateTravelTimeWithCoords(
        tx, currentLocationName, String(master.hotspot_location || ''), from, directionCoords(hs),
      ));
      const projected = await this.evaluateCandidateInsertion({
        allowSplitSightseeingTravel,
        reserveLunch,
        canFinishLunchHotelTransfer,
        tx, route, isLastRoute, routeStartSeconds, routeEndSeconds: getTransportDay1CandidateEndSeconds(false),
        currentTime: secondsToTime(startSeconds + Math.max(0, roadSeconds - estimated)),
        currentLocationName, currentCoords: from, destinationCoords: destCityCoords,
        dayOfWeek: (new Date(route.itinerary_route_date).getDay() + 6) % 7,
        hotspotId: Number(hs.hotspot_ID), hotspotLocationName: String(master.hotspot_location || ''),
        hotspotDuration: master.hotspot_duration || '01:00:00', hotspotCoords: directionCoords(hs),
        hotspotPriority: Number(hs.hotspot_priority || 0), hotspotType: String(master.hotspot_type || ''),
        timingMap, plan, destinationCity, lastRouteArrivalDeadlineSeconds,
        allowWaitUntilOpen: true, rejectIfOutsideOperatingWindow: true,
      });
      return projected.feasible && projected.endSeconds != null ? projected.endSeconds : null;
    },
  });
  prepared.approachIds.forEach(id => priorityApproachIds.add(id));
  this.logBookingRule({ rule: 'PRIORITY_DESTINATION_ROAD_APPROACH', planId,
    routeId: route.itinerary_route_ID, approachIds: [...priorityApproachIds],
    candidateOrder: prepared.queue.map((hs: any) => Number(hs.hotspot_ID)) });
  return prepared.queue;
};
const checkAutomaticCorridorReturn = async (hs: SelectedHotspot) => {
  const hotspotId = Number(hs.hotspot_ID);
  const isSourceReturn = ['source', 'source_fallback'].includes(directionBucket(hs));
  if (directionRejectedIds.has(hotspotId)) return { allowed: false, detour: null };
  if (useOrderedIntercitySightseeing || !useRouteDirectionPolicy || isScopedProtectedHotspot(hotspotId) ||
      !(directionIsCorridor(hs) || isSourceReturn) ||
      !hotspotRows.some((row: any) => Number(row.itinerary_route_ID) === Number(route.itinerary_route_ID) &&
        Number(row.item_type) === 4 && selectedHotspots.some(candidate =>
          Number(candidate.hotspot_ID) === Number(row.hotspot_ID) &&
          (directionIsDestination(candidate) || (isSourceReturn && directionIsCorridor(candidate)))))) {
    return { allowed: true, detour: null };
  }
  const fit = this.hasUsableCoords(currentCoords) && this.hasUsableCoords(destCityCoords)
    ? await directionRoads.insertion(currentCoords, directionCoords(hs), destCityCoords) : null;
  if (TimelineRouteDirectionService.withinBudget(fit, returnDetourKm, returnDetourSeconds)) {
    return { allowed: true, detour: fit };
  }
  directionRejectedIds.add(hotspotId);
  this.logBookingRule({ rule: 'AUTO_ROUTE_BACKTRACK_REJECTED', planId, routeId: route.itinerary_route_ID, hotspotId,
    reason: fit ? 'excessive_return_after_route_progress' : 'return_route_fit_unavailable',
    extraKm: fit?.extraKm ?? null, extraMinutes: fit ? fit.extraSeconds / 60 : null });
  return { allowed: false, detour: null };
};

const routeLoopStart = Date.now();
let hotspotQueryCount = 0;
let distanceCalcCount = 0;
let operatingHoursCount = 0;

if (skipOptionalSightseeingForTransfer) {
  // Skip the scheduling phases entirely, including artificial source-phase waits.
  // Initial mandatory refreshment/hotel movements and the final transfer remain.
  if (isFirstRoute || isLastRoute || hasExplicitViaRouteOnCurrentRoute || viaSelectedIds.length || options?.scopeToRouteId) {
    throw new BadRequestException('Optional transfer recovery cannot suppress a mandatory Via, arrival or departure route.');
  }
  selectedHotspots = [];
  carryForwardHotspots = [];
  this.logBookingRule({ rule: 'DIRECT_TRANSFER_WITHOUT_OPTIONAL_SIGHTSEEING', planId, routeId: route.itinerary_route_ID });
} else if (isHouseboatDay) {
  // Do not enter either sightseeing scheduler. Hotel transfer/check-in below stays intact.
  selectedHotspots = [];
  this.logBookingRule({ rule: 'HOUSEBOAT_SCHEDULER_BYPASSED', planId, routeId: route.itinerary_route_ID });
} else if (skipAutomaticHillStationSightseeing && selectedHotspots.length === 0) {
  // Skip the sightseeing scheduler; retain the existing hotel/transfer flow.
} else if (isDay1DifferentCities) {
 // DAY-1 DIFFERENT CITIES: Strict priority walk with operating hour waiting
 // Process each hotspot in priority order, wait for next operating window if needed

        selectedHotspots = await prepareAutomaticApproach(selectedHotspots, selectedHotspots);
        // Keep the original strict pass intact. Retry only destination fillers
        // when it produced no sightseeing, without enabling legacy gap mutation.
        const allowDay1DestinationFallback =
          !useOrderedIntercitySightseeing && process.env.DVI_DAY1_DESTINATION_FALLBACK === '1' &&
          isFirstRoute && !isLastRoute && isRouteSourceTerminal &&
          isArrivalAfterNoon && !reserveLunch && !forceNoSightseeingOnThisRoute &&
          !skipAutomaticHillStationSightseeing && !options?.scopeToRouteId &&
          useRouteDirectionPolicy && !hasExplicitViaRouteOnCurrentRoute &&
          !selectedHotspots.some(h => (h as any).isManualSelection || (h as any).isManual);
        const destinationFallbackCandidates = allowDay1DestinationFallback
          ? this.day1CandidateGateService.destinationFallbackCandidates(
              selectedHotspots, h => this.resolveTimelineBucket(h),
              bucket => this.isRouteMovementBucket(bucket),
            )
          : [];
        let destinationFallbackStarted = false;
        const day1Attempts = [
          ...selectedHotspots.map(sh => ({ sh, destinationFallback: false })),
          ...destinationFallbackCandidates.map(sh => ({ sh, destinationFallback: true })),
        ];
        for (const { sh, destinationFallback } of day1Attempts) {
          // Preserve latest staging Via Route reservation protection.
          if (reservedExplicitViaIdToRoute.has(Number(sh.hotspot_ID)) &&
              reservedExplicitViaIdToRoute.get(Number(sh.hotspot_ID)) !== Number(route.itinerary_route_ID)) continue;
          if (destinationFallback && !destinationFallbackStarted) {
            if (hotspotRows.some(row =>
              Number(row.itinerary_route_ID) === Number(route.itinerary_route_ID) &&
              Number(row.item_type) === 4 && Number(row.hotspot_ID) > 0)) break;
            destinationFallbackStarted = true;
            this.logBookingRule({ rule: 'DAY1_DESTINATION_FALLBACK_STARTED', planId,
              routeId: route.itinerary_route_ID,
              candidateIds: destinationFallbackCandidates.map(h => Number(h.hotspot_ID)) });
          }
          if (!intercityPhaseAllowed(sh)) continue;
          if (automaticVenueConflict(Number(sh.hotspot_ID), sh) !== undefined) continue;
          const returnDecision = await checkAutomaticCorridorReturn(sh);
          if (!returnDecision.allowed) continue;
          const bucket = this.resolveTimelineBucket(sh);
          const hotspotPriority = Number((sh as any).hotspot_priority ?? 0);
          const preserveScopedHotspot =
  isScopedProtectedHotspot(
    (sh as any).hotspot_ID,
  ) || viaSelectedIds.includes(Number((sh as any).hotspot_ID || 0));
          const isManualSelection = Boolean((sh as any).isManualSelection);
          const isRouteMovementBucket = this.isRouteMovementBucket(bucket);
          const isSourceBucket = this.isSourceBucket(bucket);

          const gateHotspotData = hotspotMap.get(
            Number((sh as any).hotspot_ID || 0),
          ) as any;

          const gateHotspotType = String(
            gateHotspotData?.hotspot_type ||
            gateHotspotData?.hotspotType ||
            (sh as any).hotspot_type ||
            '',
          ).trim().toLowerCase();


         if (
  !preserveScopedHotspot &&
  this.day1CandidateGateService.shouldSkip({
            route,
            hotspot: sh,
            currentTime,
            isRouteSourceTerminal,
            hasLaterOvernightInSourceCity,
            allowDestinationFallback: destinationFallback,
            orderedIntercitySightseeing: useOrderedIntercitySightseeing,
            isShoppingHotspot:
              this.isShoppingHotspotType(gateHotspotType),
            isHotspotAlreadyPlanned,
            resolveTimelineBucket: (...args) => (this.resolveTimelineBucket as any)(...args),
            isRouteMovementBucket: (...args) => (this.isRouteMovementBucket as any)(...args),
            isSourceBucket: (...args) => (this.isSourceBucket as any)(...args),
            logHotspotCandidateEvaluation: (...args) => (this.logHotspotCandidateEvaluation as any)(...args),
          })) {
            continue;
          }


         const hotspotData = this.day1CutoffMasterService.resolve({
  route,
  hotspot: sh,
  hotspotMap,
  bucket,
  currentTime,
  orderedIntercitySightseeing: useOrderedIntercitySightseeing,
  shouldApplySourceHotspotCutoff:
    !preserveScopedHotspot &&
    shouldApplySourceHotspotCutoff &&
    !this.isShoppingHotspotType(gateHotspotType),
  logHotspotCandidateEvaluation: (...args) =>
    (this.logHotspotCandidateEvaluation as any)(...args),
});
          if (!hotspotData) continue;

                    const hotspotLocationName =
            hotspotData.hotspot_location as string || currentLocationName;

          const hotspotDuration =
            hotspotData.hotspot_duration || '01:00:00';

          const hotspotType = String(
            hotspotData.hotspot_type ||
            hotspotData.hotspotType ||
            '',
          ).trim().toLowerCase();

          const destCoords = {
            lat: Number(hotspotData.hotspot_latitude ?? 0),
            lon: Number(hotspotData.hotspot_longitude ?? 0),
          };

          const shoppingDayWindow = resolveShoppingDayWindow(
            hotspotType,
            currentTime,
            isLastRoute
              ? lastRouteArrivalDeadlineSeconds
              : latestNonHotelEndSeconds,
          );

          if (
            shoppingDayWindow.applies &&
            !shoppingDayWindow.allowed
          ) {
            this.logBookingRule({
              rule: 'SHOPPING_DAY_WINDOW_REJECTED',
              quoteId:
                (plan as any).quote_id ??
                (plan as any).quoteId ??
                (plan as any).quote_ID ??
                null,
              planId,
              routeId: route.itinerary_route_ID,
              hotspotId: Number(sh.hotspot_ID || 0),
              hotspotType,
              isArrivalDay: isArrivalDayRoute,
              isDepartureDay: isLastRoute,
              arrivalTimeSeconds: shoppingArrivalTimeSeconds,
              departureTimeSeconds: shoppingDepartureTimeSeconds,
              availableFreeTimeSeconds:
                shoppingDayWindow.availableFreeTimeSeconds,
              reason: shoppingDayWindow.reason,
              branch: 'day1_different_city',
            });

            this.logHotspotCandidateEvaluation({
              routeId: route.itinerary_route_ID,
              hotspotId: Number(sh.hotspot_ID || 0),
              name: String(
                hotspotData.hotspot_name ||
                `hotspot_${Number(sh.hotspot_ID || 0)}`,
              ),
              matchedBucket: (sh as any).matched_bucket ?? null,
              priority: Number((sh as any).hotspot_priority ?? 0),
              isMustVisit:
                Number((sh as any).hotspot_priority ?? 0) > 0,
              distanceFromRoute:
                Number.isFinite(
                  Number((sh as any).hotspot_distance),
                )
                  ? Number((sh as any).hotspot_distance)
                  : null,
              openingTime: null,
              closingTime: null,
              visitTime: `${currentTime} - ${currentTime}`,
              isOpenAtVisitTime: false,
              selected: false,
              rejectedReasons: [
                `Rejected: ${shoppingDayWindow.reason}`,
              ],
            });

            continue;
          }

          const shoppingSchedulingStartTime =
            shoppingDayWindow.applies
              ? secondsToTime(
                  wrapToDay(
                    shoppingDayWindow.schedulingStartSeconds,
                  ),
                )
              : currentTime;

          const travelProjection =
            await this.day1TravelProjectionService.project({
              tx,
              route,
              hotspot: sh,
              hotspotData,
              currentLocationName,
              hotspotLocationName,
              currentCoords,
              sourceCity,
              destCoords,
              destCityCoords,
              currentTime: shoppingSchedulingStartTime,
              hotspotDuration,
            routeStartSeconds,
            routeEndSeconds,
            routeEndTime,
            isLastRoute,
            tracePhpIncludeFlow,
            distanceCalcCount,
            hasUsableCoords: (...args) => (this.hasUsableCoords as any)(...args),
            resolvePlaceCoords: (...args) => (this.resolvePlaceCoords as any)(...args),
            calculateTravelTimeWithCoords: (...args) => (this.calculateTravelTimeWithCoords as any)(...args),
            calculateProjectedArrivalToRouteDestination: (...args) => (this.calculateProjectedArrivalToRouteDestination as any)(...args),
            logHotspotCandidateEvaluation: (...args) => (this.logHotspotCandidateEvaluation as any)(...args),
          });
          if (!travelProjection || (useOrderedIntercitySightseeing && !this.hasUsableCoords(travelProjection.currentCoords))) continue;
          currentCoords = travelProjection.currentCoords;
          distanceCalcCount = travelProjection.distanceCalcCount;
          let {
            travelTimeToHotspot,
            travelDurationSeconds,
            currentTimeSeconds,
            hotspotDurationSeconds,
            absoluteVisitStartSeconds,
            absoluteVisitEndSeconds,
            timeAfterTravel,
            timeAfterSightseeing,
            projectedArrivalSeconds,
            travelToDestSeconds,
          } = travelProjection;

          let lunchDay1Departure: number | null = null;
          if (reserveLunch) {
            const shifted = lunchSafeDeparture(currentTimeSeconds, travelDurationSeconds, absoluteVisitStartSeconds, absoluteVisitEndSeconds);
            if (shifted) {
              lunchDay1Departure = shifted.departure;
              absoluteVisitStartSeconds = shifted.evaluationDeparture + travelDurationSeconds;
              absoluteVisitEndSeconds = absoluteVisitStartSeconds + hotspotDurationSeconds;
              timeAfterTravel = secondsToTime(wrapToDay(absoluteVisitStartSeconds));
              timeAfterSightseeing = secondsToTime(wrapToDay(absoluteVisitEndSeconds));
              if ((travelToDestSeconds == null || absoluteVisitEndSeconds + travelToDestSeconds > routeEndSeconds)) continue;
            }
          }
 // Get day of week for operating hours check
          const jsDay = route.itinerary_route_date ? new Date(route.itinerary_route_date).getDay() : 0;
          const dayOfWeek = (jsDay + 6) % 7;
          const timingSummary = this.getTimingWindowSummary(
            timingMap,
            sh.hotspot_ID,
            dayOfWeek,
          );

 // CRITICAL: Pass ABSOLUTE seconds to operating hours check, not wrapped times
 // Check operating hours (using pre-fetched timing map)
          operatingHoursCount++;
          let operatingCheck = this.checkHotspotOperatingHoursFromMap(
            timingMap,
            sh.hotspot_ID,
            dayOfWeek,
            absoluteVisitStartSeconds,
            absoluteVisitEndSeconds,
          );
          let openingWindowStartSeconds: number | null = null;

 // If hotspot opens later today, wait and schedule in the opening window only
 // for wait-friendly hotspot types.
          if (
  !operatingCheck.canVisitNow &&
  operatingCheck.nextWindowStart &&
  (
    preserveScopedHotspot ||
    this.shouldAllowWaitUntilOpenForCandidate(
      Number((sh as any).hotspot_priority ?? 0),
      hotspotType,
    )
  )
) {
            let nextWindowStartSeconds = timeToSeconds(operatingCheck.nextWindowStart);
            while (nextWindowStartSeconds < absoluteVisitStartSeconds) {
              nextWindowStartSeconds += 86400;
            }

            if (reserveLunch && overlapsLunch(nextWindowStartSeconds, nextWindowStartSeconds + hotspotDurationSeconds)) nextWindowStartSeconds = LUNCH_END_SECONDS;
            const waitedVisitEndSeconds = nextWindowStartSeconds + hotspotDurationSeconds;
            if (waitedVisitEndSeconds <= routeEndSeconds) {
              const waitedCheck = this.checkHotspotOperatingHoursFromMap(
                timingMap,
                sh.hotspot_ID,
                dayOfWeek,
                nextWindowStartSeconds,
                waitedVisitEndSeconds,
              );

              if (waitedCheck.canVisitNow) {
                absoluteVisitStartSeconds = nextWindowStartSeconds;
                absoluteVisitEndSeconds = waitedVisitEndSeconds;
                openingWindowStartSeconds = nextWindowStartSeconds;
                timeAfterTravel = secondsToTime(wrapToDay(absoluteVisitStartSeconds));
                timeAfterSightseeing = secondsToTime(wrapToDay(absoluteVisitEndSeconds));
                operatingCheck = { canVisitNow: true, nextWindowStart: null, isClosedForDay: false };
              }
            }
          }


          if (reserveLunch && (overlapsLunch(absoluteVisitStartSeconds, absoluteVisitEndSeconds) || (travelToDestSeconds == null || absoluteVisitEndSeconds + travelToDestSeconds > routeEndSeconds))) continue;
          if (!operatingCheck.canVisitNow) {
 // No operating hours available - skip
            this.logHotspotCandidateEvaluation({
              routeId: route.itinerary_route_ID,
              hotspotId: Number(sh.hotspot_ID || 0),
              name: String(hotspotData.hotspot_location || `hotspot_${Number(sh.hotspot_ID || 0)}`),
              matchedBucket: (sh as any).matched_bucket ?? null,
              priority: Number((sh as any).hotspot_priority ?? 0),
              isMustVisit: Number((sh as any).hotspot_priority ?? 0) > 0,
              distanceFromRoute: Number.isFinite(Number((sh as any).hotspot_distance))
                ? Number((sh as any).hotspot_distance)
                : null,
              openingTime: timingSummary.openingTime,
              closingTime: timingSummary.closingTime,
              visitTime: `${timeAfterTravel} - ${timeAfterSightseeing}`,
                isOpenAtVisitTime: false,
                selected: false,
                rejectedReasons: [
                  operatingCheck.isClosedForDay
                    ? 'Rejected: closed on this day'
                    : (
                        !this.shouldAllowWaitUntilOpenForCandidate(Number((sh as any).hotspot_priority ?? 0), hotspotType)
                          ? `Rejected: wait-to-open disabled for priority ${Number((sh as any).hotspot_priority ?? 0)} hotspot`
                          : operatingCheck.nextWindowStart
                            ? `Rejected: outside operating hours and wait window does not fit (next opens at ${operatingCheck.nextWindowStart})`
                            : 'Rejected: outside operating hours'
                      ),
              ],
            });
              continue;
          }

          if (useOrderedIntercitySightseeing &&
              (absoluteVisitEndSeconds > routeEndSeconds || !fitsIntercitySourceWindow(bucket, absoluteVisitEndSeconds) ||
                !(await canFinishOrderedIntercityTransfer(absoluteVisitEndSeconds, hotspotLocationName, destCoords)))) {
            this.logBookingRule({ rule: 'AUTOMATIC_INTERCITY_VISIT_TIME_REJECTED', planId,
              routeId: route.itinerary_route_ID, hotspotId: sh.hotspot_ID, bucket,
              endSeconds: absoluteVisitEndSeconds, sourceCutoffSeconds: INTERCITY_SOURCE_CUTOFF_SECONDS });
            continue;
          }

          // The fallback may wait for opening hours. Recheck the actual final
          // transfer (including buffer) after waiting, against the saved day end.
          if (destinationFallback) {
            const deadline = Math.min(routeEndSeconds, timeToSeconds(routeEndTime));
            if (!this.hasUsableCoords(destCoords) || !Number.isFinite(deadline) ||
                absoluteVisitEndSeconds > deadline) continue;
            if (!didHotelFirstCheckin || shouldHotelLastByDistance) {
              const hotel = hotelInfoForRoute ?? await this.getHotelDetailsForRoute(tx, planId, route.itinerary_route_ID);
              const city = String(route.next_visiting_location || destinationCity).split('|')[0].trim();
              const overnight = Number(plan.itinerary_preference || 0) === 2
                ? String((plan as any).transport_overnight_location_name ?? '').trim() : '';
              const target = overnight || city;
              const overnightCoords = overnight && this.normalizePlaceLookupKey(overnight) !== this.normalizePlaceLookupKey(city)
                ? await this.resolvePlaceCoords(tx, overnight, 'destination') : undefined;
              const targetCoords = validHotelTransferCoords(hotel?.coords) ??
                (overnight && this.normalizePlaceLookupKey(overnight) !== this.normalizePlaceLookupKey(city)
                  ? validHotelTransferCoords(overnightCoords) : validHotelTransferCoords(destCityCoords));
              if (!target || !targetCoords) continue;
              const transfer = await this.distanceHelper.fromSourceAndDestination(
                tx, hotspotLocationName.split('|')[0].trim(), target, 2, destCoords, targetCoords, false,
              );
              const travelSeconds = timeToSeconds(transfer.travelTime);
              const bufferSeconds = timeToSeconds(transfer.bufferTime);
              const km = Number(transfer.distanceKm);
              if (!Number.isFinite(km) || km <= 0 || !Number.isFinite(travelSeconds) || travelSeconds <= 0 ||
                  !Number.isFinite(bufferSeconds) || bufferSeconds < 0 ||
                  absoluteVisitEndSeconds + travelSeconds + bufferSeconds > deadline) {
                this.logBookingRule({ rule: 'DAY1_DESTINATION_FALLBACK_TRANSFER_REJECTED', planId,
                  routeId: route.itinerary_route_ID, hotspotId: sh.hotspot_ID,
                  visitEndSeconds: absoluteVisitEndSeconds, travelSeconds, bufferSeconds, deadline });
                continue;
              }
            }
          }

          // Transport Only, Day 1, local arrival-city stay:
          // Automatically selected sightseeing must finish by 5:00 PM.
          // Preserve existing scoped hotspots and manually selected visits.
          if (
            enforceTransportDay1LocalSightseeingCutoff &&
            !preserveScopedHotspot &&
            !isManualSelection &&
            absoluteVisitEndSeconds > transportDay1AutoSightseeingEndSeconds
          ) {
            this.logBookingRule({
              rule: 'TRANSPORT_DAY1_AUTO_SIGHTSEEING_5PM_REJECTED',
              planId,
              routeId: route.itinerary_route_ID,
              hotspotId: Number(sh.hotspot_ID || 0),
              visitEndTime: secondsToTime(
                wrapToDay(absoluteVisitEndSeconds),
              ),
              cutoffTime: '17:00:00',
              reason: 'automatic_sightseeing_exceeds_5pm',
            });

            continue;
          }

 // Last-route guard: keep enough time after this hotspot to travel to departure terminal.
          if (isLastRoute) {
            const departureTargetName = String((plan.departure_location as string) || destinationCity || currentLocationName)
              .split('|')[0]
              .trim();
            const candidateCity = hotspotLocationName.split('|')[0].trim();
            const travelToDepartureType = this.getTravelLocationType(candidateCity, departureTargetName);
            const travelToDeparture = await this.distanceHelper.fromSourceAndDestination(
              tx,
              candidateCity,
              departureTargetName,
              travelToDepartureType,
              destCoords,
              destCityCoords,
            );
            const toDepartureSeconds =
              timeToSeconds(travelToDeparture.travelTime) +
              timeToSeconds(travelToDeparture.bufferTime);
            const projectedArrivalAtDeparture = absoluteVisitEndSeconds + toDepartureSeconds;

            if (projectedArrivalAtDeparture > lastRouteArrivalDeadlineSeconds) {
              this.logHotspotCandidateEvaluation({
                routeId: route.itinerary_route_ID,
                hotspotId: Number(sh.hotspot_ID || 0),
                name: String(hotspotData.hotspot_location || `hotspot_${Number(sh.hotspot_ID || 0)}`),
                matchedBucket: (sh as any).matched_bucket ?? null,
                priority: Number((sh as any).hotspot_priority ?? 0),
                isMustVisit: Number((sh as any).hotspot_priority ?? 0) > 0,
                distanceFromRoute: Number.isFinite(Number((sh as any).hotspot_distance))
                  ? Number((sh as any).hotspot_distance)
                  : null,
                openingTime: timingSummary.openingTime,
                closingTime: timingSummary.closingTime,
                visitTime: `${timeAfterTravel} - ${timeAfterSightseeing}`,
                isOpenAtVisitTime: false,
                selected: false,
                rejectedReasons: [
                  `Rejected: last-route transfer to departure would end at ${secondsToTime(wrapToDay(projectedArrivalAtDeparture))}, beyond arrival deadline ${secondsToTime(wrapToDay(lastRouteArrivalDeadlineSeconds))}`,
                ],
              });
              continue;
            }
          }

         if (
  (!preserveScopedHotspot || viaSelectedIds.includes(Number(sh.hotspot_ID))) &&
  rejectDuplicatePlanHotspot(sh.hotspot_ID, {
    routeId: Number(route.itinerary_route_ID || 0),
    routeDay: Number(
      (route as any).no_of_days ||
      routeIndex ||
      0,
    ),
    sourceCity,
    destinationCity,
    branch: 'day1_open_window_fill',
    selection: sh,
    hotspotName: String(
      (hotspotData as any)?.hotspot_name || '',
    ),
  })
) {
  continue;
}

          const isEarlyArrivalHotelDeparture =
            (isHotelPreferenceEarlyArrival || isVehicleHotelRestEarlyArrival) &&
            lastAddedHotspotId === null;
          const currentOrder = order;
          let travelStartSeconds = lunchDay1Departure ?? currentTimeSeconds;
          let travelStartTime = lunchDay1Departure === null ? shoppingSchedulingStartTime : secondsToTime(wrapToDay(travelStartSeconds));
          let alignedDepartureFromHotel = false;

          const currentTimeBeforeShoppingStart =
            this.toAbsoluteSecondsForRoute(
              currentTime,
              routeStartSeconds,
            );

          const shoppingPreStartGapSeconds =
            shoppingDayWindow.applies
              ? Math.max(
                  0,
                  shoppingDayWindow.schedulingStartSeconds -
                    currentTimeBeforeShoppingStart,
                )
              : 0;

          if (
            shoppingPreStartGapSeconds >=
            FREE_TIME_THRESHOLD_SECONDS
          ) {
            const shoppingWaitRow =
              this.buildFreeTimeBreakRow({
                planId,
                routeId: route.itinerary_route_ID,
                order: currentOrder,
                startTime: currentTime,
                endTime: shoppingSchedulingStartTime,
                userId: createdByUserId,
              });

            shoppingWaitRow.via_location_name =
              'Free time before shopping';

            hotspotRows.push(shoppingWaitRow);
          }

          if (
            isEarlyArrivalHotelDeparture &&
            openingWindowStartSeconds !== null
          ) {
            const desiredDepartureSeconds = openingWindowStartSeconds - travelDurationSeconds;
            if (desiredDepartureSeconds > travelStartSeconds &&
                (!reserveLunch || !overlapsLunch(desiredDepartureSeconds, openingWindowStartSeconds))) {
              travelStartSeconds = desiredDepartureSeconds;
              travelStartTime = secondsToTime(wrapToDay(desiredDepartureSeconds));
              alignedDepartureFromHotel = true;

              const hotelWaitSeconds = desiredDepartureSeconds - currentTimeSeconds;
              if (hotelWaitSeconds >= FREE_TIME_THRESHOLD_SECONDS) {
                const hotelWaitRow = this.buildFreeTimeBreakRow({
                  planId,
                  routeId: route.itinerary_route_ID,
                  order: currentOrder,
                  startTime: currentTime,
                  endTime: travelStartTime,
                  userId: createdByUserId,
                });
                hotelWaitRow.via_location_name =
                  `Wait at ${currentLocationName} before ${hotspotLocationName} opens`;
                hotspotRows.push(hotelWaitRow);

                this.logBookingRule({
                  rule: 'EARLY_ARRIVAL_HOTEL_DEPARTURE_ALIGNED_TO_OPENING',
                  quoteId:
                    (plan as any).quote_id ??
                    (plan as any).quoteId ??
                    (plan as any).quote_ID ??
                    null,
                  planId,
                  routeId: route.itinerary_route_ID,
                  hotspotId: sh.hotspot_ID,
                  sourceLocationName: currentLocationName,
                  destinationLocationName: hotspotLocationName,
                  departureTime: travelStartTime,
                  arrivalTime: timeAfterTravel,
                  waitMinutes: Math.floor(hotelWaitSeconds / 60),
                });
              }
            }
          }

 // Add travel segment
          const travelLocationType = this.getTravelLocationType(currentLocationName, hotspotLocationName);

          if (
            suppressHotelInsertionUntilEndOfDay &&
            this.normalizeCityName(hotspotLocationName) === 'hotel'
          ) {
            this.logBookingRule({
              rule: 'HOTEL_SEGMENT_SUPPRESSED_IN_HOTSPOT_LOOP',
              quoteId:
                (plan as any).quote_id ??
                (plan as any).quoteId ??
                (plan as any).quote_ID ??
                null,
              planId,
              routeId: route.itinerary_route_ID,
              hotspotId: sh.hotspot_ID,
              hotspotLocationName,
              reason:
                'Arrival policy requires sightseeing first: suppress hotel insertion during hotspot scheduling.',
            });
            continue;
          }

          const { row: travelRow } = await this.travelBuilder.buildTravelSegment(tx, {
            planId,
            routeId: route.itinerary_route_ID,
            order: currentOrder,
            item_type: 3,
            travelLocationType,
            startTime: travelStartTime,
            userId: createdByUserId,
            sourceLocationName: currentLocationName,
            destinationLocationName: hotspotLocationName,
            hotspotId: sh.hotspot_ID,
            fromHotspotId: lastAddedHotspotId ?? undefined,
            sourceCoords: currentCoords,
            destCoords: destCoords,
          });

          hotspotRows.push(
            this.dataAccessService.normalizeTravelRowDistance(
              travelRow,
              currentLocationName,
              hotspotLocationName,
            ),
          );
          const travelArrivalTime = secondsToTime(wrapToDay(travelStartSeconds + travelDurationSeconds));
          const waitGapSeconds = alignedDepartureFromHotel
            ? 0
            : Math.max(0, timeToSeconds(timeAfterTravel) - timeToSeconds(travelArrivalTime));

          if (waitGapSeconds >= FREE_TIME_THRESHOLD_SECONDS) {
            hotspotRows.push(
              this.buildFreeTimeBreakRow({
                planId,
                routeId: route.itinerary_route_ID,
                order: currentOrder,
                startTime: travelArrivalTime,
                endTime: timeAfterTravel,
                userId: createdByUserId,
              }),
            );

            this.logBookingRule({
              rule: 'FREE_TIME_INSERTED_WAITING_WINDOW',
              quoteId:
                (plan as any).quote_id ??
                (plan as any).quoteId ??
                (plan as any).quote_ID ??
                null,
              planId,
              routeId: route.itinerary_route_ID,
              hotspotId: sh.hotspot_ID,
              reason: 'No feasible hotspot during waiting window after travel; inserted explicit free-time segment.',
              gapStart: travelArrivalTime,
              gapEnd: timeAfterTravel,
              gapMinutes: Math.floor(waitGapSeconds / 60),
            });
          }

 // KEY FIX: Update currentTime to wrapped open-window start for builder compatibility
          currentTime = timeAfterTravel;
          currentLocationName = hotspotLocationName;
          currentCoords = destCoords;

 // Add hotspot segment
          const { row: hotspotRow } = await this.hotspotBuilder.build(tx, {
            planId,
            routeId: route.itinerary_route_ID,
            order: currentOrder,
            hotspotId: sh.hotspot_ID,
            selection: sh as any,
 startTime: timeAfterTravel, // Use wrapped time for builder input
            userId: createdByUserId,
            totalAdult: plan.total_adult,
            totalChildren: plan.total_children,
            totalInfants: plan.total_infants,
            nationality: plan.nationality,
            itineraryPreference: plan.itinerary_preference,
            isConflict: false,
            conflictReason: '',
          });

          hotspotRows.push(hotspotRow);
          options?.acceptedVisits?.set(route.itinerary_route_ID + '/' + sh.hotspot_ID,
            viaSelectedIds.includes(Number(sh.hotspot_ID)) ? 'You selected this visit on the via route.' :
            destinationFallback ? 'No initial stop fit. This destination visit fit a later opening window or time slot.' :
            'DVi scheduled this ' + (isSourceBucket ? 'departure-area' : isRouteMovementBucket ? 'en route' : 'destination') +
            ' visit in priority order, allowing for travel and opening hours.');
          if (returnDecision.detour) {
            returnDetourKm += returnDecision.detour.extraKm;
            returnDetourSeconds += returnDecision.detour.extraSeconds;
          }
          commitIntercityPhase(sh);
          markHotspotAsPlanned(sh.hotspot_ID);
          lastAddedHotspotId = sh.hotspot_ID;
          order++;
          currentTime = timeAfterSightseeing;

 // Parking charges
          const parkingRowsForHotspot = await this.parkingBuilder.buildForHotspot(tx, {
            planId,
            routeId: route.itinerary_route_ID,
            hotspotId: sh.hotspot_ID,
            userId: createdByUserId,
          });

          if (parkingRowsForHotspot && parkingRowsForHotspot.length > 0) {
            parkingRows.push(...parkingRowsForHotspot);
          }

          this.logHotspotCandidateEvaluation({
            routeId: route.itinerary_route_ID,
            hotspotId: Number(sh.hotspot_ID || 0),
            name: String(hotspotData.hotspot_location || `hotspot_${Number(sh.hotspot_ID || 0)}`),
            matchedBucket: (sh as any).matched_bucket ?? null,
            priority: Number((sh as any).hotspot_priority ?? 0),
            isMustVisit: Number((sh as any).hotspot_priority ?? 0) > 0,
            distanceFromRoute: Number.isFinite(Number((sh as any).hotspot_distance))
              ? Number((sh as any).hotspot_distance)
              : null,
            openingTime: null,
            closingTime: null,
            visitTime: `${timeAfterTravel} - ${timeAfterSightseeing}`,
            isOpenAtVisitTime: true,
            selected: true,
            rejectedReasons: [],
          });
        }

 // Legacy Day-1 prepend gap-fill mutates existing row orders and is disabled by default.
 // Enable only for controlled rollback testing.
        const enableDay1LegacyPrependGapFill = !useOrderedIntercitySightseeing && !reserveLunch && process.env.ENABLE_DAY1_LEGACY_PREPEND_GAP_FILL === '1';

 // GAP-FILLING: Try to insert skipped hotspots into time gaps before first hotspot
        const skippedHotspots = selectedHotspots.filter(sh => !isHotspotAlreadyPlanned(sh.hotspot_ID) &&
          !directionRejectedIds.has(Number(sh.hotspot_ID)));

        if (!enableDay1LegacyPrependGapFill && skippedHotspots.length > 0) {
          this.logBookingRule({
            rule: 'DAY1_LEGACY_PREPEND_GAP_FILL_DISABLED',
            quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
            planId,
            routeId: route.itinerary_route_ID,
            skippedCount: skippedHotspots.length,
            reason: 'Disabled by default to avoid in-place order mutation risks.',
          });
        }

        if (enableDay1LegacyPrependGapFill && skippedHotspots.length > 0) {
 // Find first added hotspot
          const firstHotspotRow = hotspotRows.find((r) =>
            Number((r as any).itinerary_route_ID || 0) === Number(route.itinerary_route_ID || 0) &&
            Number((r as any).item_type || 0) === 4,
          );

          if (firstHotspotRow) {
            const firstHotspotStartTime = TimeConverter.toTimeString(firstHotspotRow.hotspot_start_time);
            const firstHotspotStartSeconds = timeToSeconds(firstHotspotStartTime);

 // Find when route actually starts (after arrival)
            const arrivalRow = hotspotRows.find((r) =>
              Number((r as any).itinerary_route_ID || 0) === Number(route.itinerary_route_ID || 0) &&
              Number((r as any).item_type || 0) === 1,
            );
            const routeStartTime = arrivalRow ? TimeConverter.toTimeString(arrivalRow.hotspot_end_time) : currentTime;
            const routeStartSeconds = timeToSeconds(routeStartTime);

            const gapBeforeFirst = firstHotspotStartSeconds - routeStartSeconds;

// Try to fit skipped hotspots in this gap
for (const sh of skippedHotspots) {
  const preserveScopedHotspot =
    isScopedProtectedHotspot(
      (sh as any).hotspot_ID,
    ) || viaSelectedIds.includes(Number((sh as any).hotspot_ID || 0));

  const hotspotData = await tx.dvi_hotspot_place.findUnique({
                where: { hotspot_ID: sh.hotspot_ID },
                select: {
                  hotspot_location: true,
                  hotspot_latitude: true,
                  hotspot_longitude: true,
                  hotspot_duration: true,
                },
              });

              if (!hotspotData) continue;

              const hotspotLocationName = hotspotData.hotspot_location as string;
              const hotspotDuration = hotspotData.hotspot_duration || '01:00:00';
              const hotspotDurationSeconds = timeToSeconds(hotspotDuration);
              const destCoords = {
                lat: Number(hotspotData.hotspot_latitude ?? 0),
                lon: Number(hotspotData.hotspot_longitude ?? 0),
              };

 // Calculate travel from current location to this hotspot
              const travelToHotspot = await this.calculateTravelTimeWithCoords(
                tx,
                currentLocationName,
                hotspotLocationName,
                currentCoords,
                destCoords,
              );

              const travelSeconds = timeToSeconds(travelToHotspot);
              const totalNeeded = travelSeconds + hotspotDurationSeconds;

 // Check if it fits in the gap (leave buffer for travel to next hotspot)
              if (totalNeeded <= gapBeforeFirst - 1800) {
 // Check if adding it still allows reaching destination by 10 PM
                const visitEndTime = addSeconds(routeStartTime, totalNeeded);

                const parsedHotspotLocation = hotspotLocationName.split('|')[0].trim();
                const rawDestination = (route.next_visiting_location as string) || currentLocationName;
                const destinationCity = rawDestination.split('|')[0].trim();

                const travelToDestResult = await this.distanceHelper.fromSourceAndDestination(
                  tx,
                  parsedHotspotLocation,
                  destinationCity,
                  2,
                  destCoords,
                  destCityCoords,
                );

                const travelToDestSeconds = timeToSeconds(travelToDestResult.travelTime);

 // Use route's configured end time
                const projectedArrivalSeconds = timeToSeconds(visitEndTime) + travelToDestSeconds;

                if (projectedArrivalSeconds <= routeEndSeconds) {
                if (
  (!preserveScopedHotspot || viaSelectedIds.includes(Number(sh.hotspot_ID))) &&
  rejectDuplicatePlanHotspot(sh.hotspot_ID, {
    routeId: Number(
      route.itinerary_route_ID || 0,
    ),
    routeDay: Number(
      (route as any).no_of_days ||
      routeIndex ||
      0,
    ),
    sourceCity,
    destinationCity,
    branch: 'day1_open_window_fill',
    selection: sh,
    hotspotName: String(
      (hotspotData as any)?.hotspot_name || '',
    ),
  })
) {
  continue;
}

 // It fits! Insert it before first hotspot
                  const insertOrder = Math.max(1, Number(firstHotspotRow.hotspot_order || 1));
                  for (const row of hotspotRows as Array<any>) {
                    if (Number((row as any).itinerary_route_ID || 0) !== Number(route.itinerary_route_ID || 0)) continue;
                    const rowOrder = Number((row as any).hotspot_order || 0);
                    if (rowOrder >= insertOrder) {
                      (row as any).hotspot_order = rowOrder + 1;
                    }
                  }

 // Add travel segment
                  const travelLocationType = this.getTravelLocationType(currentLocationName, hotspotLocationName);
                  const { row: travelRow } = await this.travelBuilder.buildTravelSegment(tx, {
                    planId,
                    routeId: route.itinerary_route_ID,
                    order: insertOrder,
                    item_type: 3,
                    travelLocationType,
                    startTime: routeStartTime,
                    userId: createdByUserId,
                    sourceLocationName: currentLocationName,
                    destinationLocationName: hotspotLocationName,
                    hotspotId: sh.hotspot_ID,
                    fromHotspotId: lastAddedHotspotId ?? undefined,
                    sourceCoords: currentCoords,
                    destCoords: destCoords,
                  });

                  hotspotRows.push(
                    this.dataAccessService.normalizeTravelRowDistance(
                      travelRow,
                      currentLocationName,
                      hotspotLocationName,
                    ),
                  );

 // Add hotspot segment
                  const visitStartTime = addSeconds(routeStartTime, travelSeconds);
                  const { row: hotspotRow } = await this.hotspotBuilder.build(tx, {
                    planId,
                    routeId: route.itinerary_route_ID,
                    order: insertOrder,
                    hotspotId: sh.hotspot_ID,
            selection: sh as any,
                    startTime: visitStartTime,
                    userId: createdByUserId,
                    totalAdult: plan.total_adult,
                    totalChildren: plan.total_children,
                    totalInfants: plan.total_infants,
                    nationality: plan.nationality,
                    itineraryPreference: plan.itinerary_preference,
                  });

                  hotspotRows.push(hotspotRow);
                  options?.acceptedVisits?.set(route.itinerary_route_ID + '/' + sh.hotspot_ID,
                    'This visit filled an available slot on the arrival day.');
                  markHotspotAsPlanned(sh.hotspot_ID);
 lastAddedHotspotId = sh.hotspot_ID; // Update for next hotspot-to-hotspot travel segment

 // Add parking
                  const parkingRowsForHotspot = await this.parkingBuilder.buildForHotspot(tx, {
                    planId,
                    routeId: route.itinerary_route_ID,
                    hotspotId: sh.hotspot_ID,
                    userId: createdByUserId,
                  });

                  if (parkingRowsForHotspot && parkingRowsForHotspot.length > 0) {
                    parkingRows.push(...parkingRowsForHotspot);
                  }

 // Update the first hotspot's segments to start AFTER the gap-filled hotspot
                  const visitEndTime = addSeconds(visitStartTime, hotspotDurationSeconds);

 // Find travel and visit segments for first hotspot (same order)
                  const firstHotspotTravelRow = hotspotRows.find((r: any) =>
                    Number((r as any).itinerary_route_ID || 0) === Number(route.itinerary_route_ID || 0) &&
                    Number((r as any).item_type || 0) === 3 &&
                    Number((r as any).hotspot_order || 0) === Number(firstHotspotRow.hotspot_order || 0) + 1,
                  );

                  if (firstHotspotTravelRow && firstHotspotRow) {
 // Get first hotspot data for recalculating travel
                    const firstHotspotData = await tx.dvi_hotspot_place.findUnique({
                      where: { hotspot_ID: firstHotspotRow.hotspot_ID },
                      select: { hotspot_location: true, hotspot_latitude: true, hotspot_longitude: true },
                    });

                    if (firstHotspotData) {
                      const firstHotspotLocation = firstHotspotData.hotspot_location as string;
                      const firstHotspotCoords = {
                        lat: Number(firstHotspotData.hotspot_latitude ?? 0),
                        lon: Number(firstHotspotData.hotspot_longitude ?? 0),
                      };

 // Calculate travel from gap-filled hotspot to first hotspot
                      const travelToFirst = await this.calculateTravelTimeWithCoords(
                        tx,
                        hotspotLocationName,
                        firstHotspotLocation,
                        destCoords,
                        firstHotspotCoords,
                      );

                      const travelToFirstSeconds = timeToSeconds(travelToFirst);
                      const travelEndTime = addSeconds(visitEndTime, travelToFirstSeconds);

 // Update travel segment times
                      firstHotspotTravelRow.hotspot_start_time = TimeConverter.toDate(visitEndTime);
                      firstHotspotTravelRow.hotspot_end_time = TimeConverter.toDate(travelEndTime);

 // Update first hotspot visit start time
                      firstHotspotRow.hotspot_start_time = TimeConverter.toDate(travelEndTime);
 // End time stays as it is (will be waiting time until opening)
                    }
                  }

 break; // Only insert one hotspot to avoid complexity
                } else {
                }
              } else {
              }
            }
          }
        }

      } else {
 // OTHER DAYS: Multi-pass scheduling with deferred hotspots
        this.logTimeline('[TIMELINE] Day 1 loop stats - Queries:', hotspotQueryCount, '| Distance calcs:', distanceCalcCount, '| Operating hours:', operatingHoursCount, '| Time:', Date.now() - routeLoopStart, 'ms');

        const getCandidateBucket = (hs: any): string =>
          String(hs?.matched_bucket || hs?.__bucket || '').toLowerCase();

        const getCandidatePriority = (hs: any): number =>
          Number(hs?.hotspot_priority ?? 0);

        const isSourcePhaseBucket = (hs: any): boolean => {
          const bucket = getCandidateBucket(hs);
          return bucket === 'source' || bucket === 'source_fallback';
        };

        const isConfiguredPriority = (priority: number): boolean => {
          return priority >= 1 && priority < 9999;
        };

        const routeSourceKeyForPhase = this.canonicalCityKey(
          String(sourceCity || currentLocationName || route.location_name || ''),
        );

        const routeDestinationKeyForPhase = this.canonicalCityKey(
          String(destinationCity || route.next_visiting_location || ''),
        );

        const directToNextForPhase = Number((route as any).direct_to_next_visiting_place || 0);

        const phaseViaRows =
          (await (tx as any).dvi_itinerary_via_route_details?.findMany({
            where: {
              itinerary_plan_ID: planId,
              itinerary_route_ID: route.itinerary_route_ID,
              deleted: 0,
              status: 1,
            },
          })) || [];

        const phaseViaLocationNames = phaseViaRows
          .map((viaRoute: any) =>
            String(
              viaRoute?.itinerary_via_location_name ??
                viaRoute?.via_route_name ??
                '',
            ).trim(),
          )
          .filter(Boolean);

        const routeLegsForPhase = this.buildRouteLegs(
          sourceCity || currentLocationName || route.location_name || '',
          phaseViaLocationNames,
          destinationCity || route.next_visiting_location || '',
        );

        const hasExplicitViaRouteForPhase = phaseViaLocationNames.length > 0;

        const isIntercityRoute =
          routeSourceKeyForPhase !== '' &&
          routeDestinationKeyForPhase !== '' &&
          routeSourceKeyForPhase !== routeDestinationKeyForPhase;
        const isIntercityDirectRoute =
          isIntercityRoute &&
          directToNextForPhase === 1 &&
          !hasExplicitViaRouteForPhase;
        const isIntercityNonDirectRoute =
          isIntercityRoute &&
          (directToNextForPhase !== 1 || hasExplicitViaRouteForPhase);
        const shouldBypassSourcePhaseForViaTransfer =
          isIntercityRoute && hasExplicitViaRouteForPhase;
        // Prevent pickup-city sightseeing from entering a Transport Only
        // Day 1 intercity transfer through the scheduler's source fallback.
        const transportDay1IntercityTransferForPhase =
          Number(plan.itinerary_preference || 0) === 2 &&
          isFirstRoute &&
          isIntercityRoute &&
          (hasExplicitViaRouteForPhase || directToNextForPhase === 1);
        const shouldBypassSourcePhaseForMovementTransfer =
          isIntercityRoute &&
          (transportDay1IntercityTransferForPhase || hasExplicitViaRouteForPhase || directToNextForPhase === 1);

        const candidateKey = (hs: any): string =>
          `${Number(hs?.hotspot_ID || 0)}:${getCandidateBucket(hs)}`;

        const normalizeSchedulerBucketsForRoute = (
          input: Array<SelectedHotspot>,
        ): Array<SelectedHotspot> => {
          const proofRows: Array<any> = [];
          const normalized = (input || []).map((hs: any) => {
            const hotspotId = Number(hs?.hotspot_ID || 0);
            const beforeBucket = String(hs?.matched_bucket || hs?.__bucket || 'unknown').toLowerCase();
            const master = (hotspotMap.get(hotspotId) as any) || hs || {};
            const masterLocation = String(master?.hotspot_location || '');
            const masterToLocation = String(master?.hotspot_to_location || masterLocation || '');

            let afterBucket = beforeBucket;
            let reason = 'preserved';

            const routeChainMatch = this.routeSpecificHotspotMatchesRouteChain(
              masterLocation,
              masterToLocation,
              routeLegsForPhase,
              Number(master.hotspot_allow_reverse_auto_route) === 1 && !hasExplicitViaRouteForPhase,
            );

            if (isIntercityRoute && routeChainMatch.matches) {
              afterBucket = 'en_route';
              reason = isIntercityDirectRoute
                ? 'scheduler_direct_route_chain_corridor_override'
                : 'scheduler_route_chain_corridor_override';
            }

            const next = {
              ...hs,
              matched_bucket: afterBucket,
              __bucket: afterBucket,
              __bucket_reason: reason,
              __route_chain_from_index:
                Number((hs as any)?.__route_chain_from_index ?? (routeChainMatch.matches ? routeChainMatch.fromIndex : -1)),
              __route_chain_to_index:
                Number((hs as any)?.__route_chain_to_index ?? (routeChainMatch.matches ? routeChainMatch.toIndex : -1)),
              __route_movement_order:
                Number(
                  (hs as any)?.__route_movement_order ??
                    (routeChainMatch.matches
                      ? this.routeMovementOrder(routeChainMatch.fromIndex, routeChainMatch.toIndex, 'en_route')
                      : 999999),
                ),
            };

            proofRows.push({
              hotspotId,
              beforeBucket,
              afterBucket,
              masterLocation,
              masterToLocation,
              reason,
            });

            return next as SelectedHotspot;
          });

          this.logBookingRule({
            rule: 'SCHEDULER_BUCKET_NORMALIZATION_PROOF',
            quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
            planId,
            routeId: route.itinerary_route_ID,
            candidates: proofRows,
          });

          return normalized;
        };

        if (!useOrderedIntercitySightseeing) {
          selectedHotspots = normalizeSchedulerBucketsForRoute(selectedHotspots as Array<SelectedHotspot>);
        }
        const getMasterHotspot = (hotspotId: number): any => {
          return (hotspotMap.get(hotspotId) as any) || {};
        };
        if (!useOrderedIntercitySightseeing && isIntercityDirectRoute) {
          const destinationCityKeyForDirect = routeDestinationKeyForPhase;
          const explicitViaRouteExistsForThisRoute =
            String((route as any).via_route || '').trim() !== '' ||
            (Array.isArray((route as any).via_routes) && (route as any).via_routes.length > 0);
selectedHotspots = (
  selectedHotspots as Array<SelectedHotspot>
).filter((hs: any) => {
  const bucket = String(
    hs?.matched_bucket ||
    hs?.__bucket ||
    '',
  ).toLowerCase();

  const hotspotId = Number(
    hs?.hotspot_ID || 0,
  );

  /*
   * A previously persisted hotspot must survive a scoped rebuild even
   * if today's normal direct-route candidate classification would not
   * select it again.
   */
  if (isScopedProtectedHotspot(hotspotId) || viaSelectedIds.includes(hotspotId) ||
      (skipAutomaticHillStationSightseeing && hs?.isManualSelection === true)) {
    return true;
  }

  const master = getMasterHotspot(hotspotId);
            const masterLocation = String(master?.hotspot_location || '');
            const masterToLocation = String(master?.hotspot_to_location || masterLocation || '');

            const isDestinationByBucket = bucket === 'destination' || bucket === 'dest';
            const masterLocationKey = this.canonicalCityKey(masterLocation);
            const masterToLocationKey = this.canonicalCityKey(masterToLocation);
            const isRouteSpecificMaster =
              masterLocationKey !== '' &&
              masterToLocationKey !== '' &&
              masterLocationKey !== masterToLocationKey;
            const routeChainMatchForDirect = this.routeSpecificHotspotMatchesRouteChain(
              masterLocation,
              masterToLocation,
              routeLegsForPhase,
              Number(master.hotspot_allow_reverse_auto_route) === 1 && !hasExplicitViaRouteForPhase,
            );
            const isDirectRouteCorridorHotspot =
              isRouteSpecificMaster && routeChainMatchForDirect.matches;
            const isDestinationByLocation =
              this.hotspotLocationMatchesCity(masterLocation, destinationCityKeyForDirect) ||
              (!isRouteSpecificMaster &&
                this.hotspotLocationMatchesCity(masterToLocation, destinationCityKeyForDirect));
            const isViaBucket = bucket === 'via';

            if (isDirectRouteCorridorHotspot) {
              return true;
            }

            if (isDestinationByBucket || isDestinationByLocation) {
              return true;
            }
            if (isViaBucket && explicitViaRouteExistsForThisRoute) return true;

            this.logBookingRule({
              rule: 'DIRECT_ROUTE_NON_DESTINATION_BLOCKED',
              planId,
              routeId: route.itinerary_route_ID,
              hotspotId,
              hotspotName: String(master?.hotspot_name || ''),
              bucket,
              masterLocation,
              masterToLocation,
              isRouteSpecificMaster,
              routeChainMatchForDirect,
              isDirectRouteCorridorHotspot,
              destinationCity: routeDestinationKeyForPhase,
              reason: 'Direct route keeps only destination hotspots or explicit via hotspots',
            });

            return false;
          });
        }
        const isCorridorMasterHotspot = (hotspotId: number): boolean => {
          const master = getMasterHotspot(hotspotId);
          const masterLocationKey = this.canonicalCityKey(String(master?.hotspot_location || ''));
          const masterToLocationKey = this.canonicalCityKey(String(master?.hotspot_to_location || ''));

          return (
            !!masterLocationKey &&
            !!masterToLocationKey &&
            masterLocationKey !== masterToLocationKey
          );
        };
        const corridorBelongsToCurrentRoute = (hotspotId: number): boolean => {
          const master = getMasterHotspot(hotspotId);
          return this.routeSpecificHotspotMatchesRouteChain(
            String(master?.hotspot_location || ''),
            String(master?.hotspot_to_location || master?.hotspot_location || ''),
            routeLegsForPhase,
            Number(master?.hotspot_allow_reverse_auto_route) === 1 && !hasExplicitViaRouteForPhase,
          ).matches;
        };
      selectedHotspots = (
  selectedHotspots as Array<SelectedHotspot>
).filter((hs: any) => {
  const hotspotId = Number(
    hs?.hotspot_ID || 0,
  );

  if (isScopedProtectedHotspot(hotspotId) || viaSelectedIds.includes(hotspotId) ||
      (skipAutomaticHillStationSightseeing && hs?.isManualSelection === true)) {
    return true;
  }

  if (
    !useOrderedIntercitySightseeing && isCorridorMasterHotspot(hotspotId) &&
    !corridorBelongsToCurrentRoute(hotspotId)
  ) {
            this.logBookingRule({
              rule: 'CORRIDOR_HOTSPOT_WRONG_ROUTE_BLOCKED',
              quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
              planId,
              routeId: route.itinerary_route_ID,
              hotspotId,
              hotspotName: String(getMasterHotspot(hotspotId)?.hotspot_name || ''),
              sourceCity,
              destinationCity,
              masterLocation: String(getMasterHotspot(hotspotId)?.hotspot_location || ''),
              masterToLocation: String(getMasterHotspot(hotspotId)?.hotspot_to_location || ''),
              reason: 'corridor_hotspot_not_owned_by_current_route',
            });
            return false;
          }
          return true;
        });
const strictHotspots = (
  selectedHotspots as Array<SelectedHotspot>
).filter((hs: any) => {
  const hotspotId = Number(
    hs?.hotspot_ID || 0,
  );

  const priority = getCandidatePriority(hs);

  const bucket = String(
    (hs as any).matched_bucket ||
    (hs as any).__bucket ||
    '',
  ).toLowerCase();

  const isExplicitViaStop =
    Boolean((hs as any).__explicit_via_stop);

  /*
   * Existing sightseeing on a scoped rebuild is mandatory.
   * Its master priority must not decide whether it survives deletion
   * of another hotspot.
   */
  if (isScopedProtectedHotspot(hotspotId) || viaSelectedIds.includes(hotspotId)) {
    return true;
  }

  if (priority >= 1 && priority <= sameCityStrictPriorityLimit) {
    return true;
  }
          if (
            isIntercityNonDirectRoute &&
            hasExplicitViaRouteForPhase &&
            isExplicitViaStop &&
            bucket === 'via'
          ) {
            return true;
          }
          if (
            isIntercityRoute &&
            (bucket === 'en_route' || bucket === 'source_to_destination') &&
            corridorBelongsToCurrentRoute(Number(hs?.hotspot_ID || 0))
          ) {
            return true;
          }

          if (
            isIntercityNonDirectRoute &&
            isSourcePhaseBucket(hs) &&
            isConfiguredPriority(priority)
          ) {
            return true;
          }

          return false;
        });

        if (viaSelectedIds.length > 0) {
          const strictIds = new Set(strictHotspots.map((hs: any) => Number(hs?.hotspot_ID || 0)));
          const missingStrict = viaSelectedIds.filter(id => !strictIds.has(id));
          if (missingStrict.length) {
            this.logBookingRule({ rule: 'VIA_SELECTED_PRECHECK_SKIPPED', planId,
              routeId: route.itinerary_route_ID, skippedHotspotIds: missingStrict });
          }
          this.logBookingRule({
            rule: 'VIA_SELECTED_ONLY_STRICT_READY', planId, routeId: route.itinerary_route_ID,
            selectedHotspotIds: viaSelectedIds, strictHotspotIds: [...strictIds],
          });
        }
        const strictCandidateKeys = new Set(
          strictHotspots.map((hs: any) => candidateKey(hs)),
        );

        let fillerHotspots = (selectedHotspots as Array<SelectedHotspot>).filter((hs: any) => {
          return !strictCandidateKeys.has(candidateKey(hs));
        });
        const isCorridorBucket = (hs: any): boolean => {
          const bucket = String(hs?.matched_bucket || hs?.__bucket || '').toLowerCase();
          return bucket === 'en_route' || bucket === 'source_to_destination';
        };
        const getCorridorPriorityRank = (hs: any): number => {
          const priority = Number(hs?.hotspot_priority ?? 0);
          if (priority >= 1 && priority < 9999) return priority;
          return 9999;
        };
        const corridorHotspots = (selectedHotspots as Array<SelectedHotspot>)
          .filter((hs: any) => isCorridorBucket(hs))
          .sort((a: any, b: any) => {
            const priorityDiff = getCorridorPriorityRank(a) - getCorridorPriorityRank(b);
            if (priorityDiff !== 0) return priorityDiff;
            const distanceDiff = Number(a?.hotspot_distance ?? 999999) - Number(b?.hotspot_distance ?? 999999);
            if (distanceDiff !== 0) return distanceDiff;
            return Number(a?.hotspot_ID ?? 0) - Number(b?.hotspot_ID ?? 0);
          });
        const positiveCorridorHotspots = corridorHotspots.filter((hs: any) => {
          const priority = Number(hs?.hotspot_priority ?? 0);
          return priority >= 1 && priority < 9999;
        });
        const optionalCorridorHotspots = corridorHotspots.filter((hs: any) => {
          const priority = Number(hs?.hotspot_priority ?? 0);
          return priority <= 0 || priority >= 9999;
        });
        const getPendingPositiveCorridorHotspots = (): Array<SelectedHotspot> => {
          return positiveCorridorHotspots.filter((hs: any) => {
            const id = Number(hs?.hotspot_ID || 0);
            return id > 0 && !isHotspotAlreadyPlanned(id) && !directionRejectedIds.has(id);
          });
        };
        const getPendingOptionalCorridorHotspots = (): Array<SelectedHotspot> => {
          return optionalCorridorHotspots.filter((hs: any) => {
            const id = Number(hs?.hotspot_ID || 0);
            return id > 0 && !isHotspotAlreadyPlanned(id) && !directionRejectedIds.has(id);
          });
        };
        this.logBookingRule({
          rule: 'CORRIDOR_PRIORITY_QUEUE_PROOF',
          quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
          planId,
          routeId: route.itinerary_route_ID,
          sourceCity: String(sourceCity || ''),
          destinationCity: String(destinationCity || ''),
          corridorCandidates: corridorHotspots.map((hs: any) => {
            const id = Number(hs?.hotspot_ID || 0);
            const master = hotspotMap.get(id) as any;
            return {
              hotspotId: id,
              name: String(master?.hotspot_name || hs?.hotspot_name || ''),
              bucket: String(hs?.matched_bucket || hs?.__bucket || '').toLowerCase(),
              priority: Number(hs?.hotspot_priority ?? 0),
              corridorPriorityRank: getCorridorPriorityRank(hs),
              distance: Number(hs?.hotspot_distance ?? 999999),
            };
          }),
        });
        this.logBookingRule({
          rule: 'VALARA_CHEEYAPPARA_POOL_PROOF',
          quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
          planId,
          routeId: route.itinerary_route_ID,
          sourceCity: String(sourceCity || ''),
          destinationCity: String(destinationCity || ''),
          selected: (selectedHotspots as Array<SelectedHotspot>)
            .filter((hs: any) => [228, 357].includes(Number(hs?.hotspot_ID || 0)))
            .map((hs: any) => {
              const hotspotId = Number(hs?.hotspot_ID || 0);
              const master = hotspotMap.get(hotspotId) as any;
              return {
                hotspotId,
                name: String(master?.hotspot_name || hs?.hotspot_name || ''),
                bucket: String(hs?.matched_bucket || hs?.__bucket || '').toLowerCase(),
                priority: Number(hs?.hotspot_priority ?? 0),
                inStrictHotspots: strictHotspots.some((s: any) => Number(s?.hotspot_ID || 0) === hotspotId),
                inFillerHotspots: fillerHotspots.some((s: any) => Number(s?.hotspot_ID || 0) === hotspotId),
                inCorridorHotspots: corridorHotspots.some((s: any) => Number(s?.hotspot_ID || 0) === hotspotId),
                corridorRank: getCorridorPriorityRank(hs),
                masterLocation: String(master?.hotspot_location || ''),
                masterToLocation: String(master?.hotspot_to_location || ''),
                alreadyAdded: isHotspotAlreadyPlanned(hotspotId),
              };
            }),
        });

        // Explicit selections and saved placements keep their own timing and order contracts.
        const automaticHotels = !isLastRoute && !isHouseboatDay && Number(plan.itinerary_preference) === 3 &&
          (isFirstRoute ? !didHotelFirstCheckin : this.canonicalCityKey(sourceCity) !== this.canonicalCityKey(destinationCity));
        const automaticSelections = !hasExplicitViaRouteOnCurrentRoute &&
          !viaSelectedIds.length && !routeDesiredMovableSet.size &&
          !selectedHotspots.some(h => h.isManualSelection || h.isManual || isScopedProtectedHotspot(h.hotspot_ID));
        const automaticDay = automaticSelections && (!options?.scopeToRouteId || (automaticHotels && options.preserveExistingHotspots === false));
        const canTrySameCityFallback = automaticSelections && sameCityFallback.size > 0 &&
          (!options?.scopeToRouteId || freshScopedRebuild) &&
          !options?.sameCityAllocationPlan && !options?.protectedHotspotIds?.length &&
          !options?.skipSameCityFallbackRouteIds?.has(route.itinerary_route_ID) && !forceNoSightseeingOnThisRoute;
        if (automaticDay && automaticHotels && (selectedHotspots.length || canTrySameCityFallback)) {
          const previous = previousRouteByRouteId.get(Number(route.itinerary_route_ID));
          const hasMoved = hotspotRows.some(row => row.itinerary_route_ID === route.itinerary_route_ID &&
            ([4, 5, 7].includes(row.item_type) || row.item_type === 3 && !row.allow_break_hours));
          const [pickupPoint, hotelPoint] = await Promise.all([
            previous && !hasMoved && this.isSameCity(previous.next_visiting_location || '', sourceCity)
              ? this.verifiedRouteHotelPoint(tx, planId, previous.itinerary_route_ID, sourceCity) : undefined,
            this.verifiedRouteHotelPoint(tx, planId, route.itinerary_route_ID, destinationCity),
          ]);
          if (pickupPoint) currentCoords = pickupPoint;
          automaticHotelPoint = hotelPoint;
          if (hotelPoint) hotelRoadBuffer = await this.distanceHelper.getBufferTime(tx, 2);
        }
        roadLeg = automaticDay && selectedHotspots.length
          ? await loadSightseeingLegs([currentCoords, ...selectedHotspots.map(directionCoords), automaticHotelPoint])
          : undefined;
        const weekday = (new Date(route.itinerary_route_date).getDay() + 6) % 7;
        type VisitCursor = { time: string; location: string; coords: typeof currentCoords };
        const projectRoadVisit = async (candidate: SelectedHotspot, cursor: VisitCursor): Promise<VisitCursor | undefined> => {
          const master = hotspotMap.get(candidate.hotspot_ID);
          const coords = directionCoords(candidate);
          const leg = roadLeg?.(cursor.coords, coords);
          if (!master || !leg || isHotspotAlreadyPlanned(candidate.hotspot_ID)) return undefined;
          const location = String(master.hotspot_location || '');
          const checked = await this.evaluateCandidateInsertion({
            tx, route, plan, isLastRoute, routeStartSeconds, routeEndSeconds: getTransportDay1CandidateEndSeconds(false),
            dayOfWeek: weekday, timingMap, currentTime: cursor.time, currentLocationName: cursor.location,
            currentCoords: cursor.coords, scheduledTravelTime: leg.travelTime, destinationCoords: destCityCoords,
            destinationCity, lastRouteArrivalDeadlineSeconds, reserveLunch, canFinishLunchHotelTransfer,
            hotspotId: candidate.hotspot_ID, hotspotLocationName: location, hotspotCoords: coords,
            hotspotDuration: master.hotspot_duration || '01:00:00', hotspotPriority: candidate.hotspot_priority,
            hotspotType: String(master.hotspot_type || ''), rejectIfOutsideOperatingWindow: true, allowWaitUntilOpen: true,
          });
          return checked.feasible && checked.timeAfterSightseeing
            ? { time: checked.timeAfterSightseeing, location, coords } : undefined;
        };
        let strictPassHotspots = [...strictHotspots];
        const sourcePhaseEndSeconds = useOrderedIntercitySightseeing
          ? INTERCITY_SOURCE_CUTOFF_SECONDS : timeToSeconds('12:00:00');
        let priorityDestinationPreemption: SelectedHotspot | null = null;
        // Direct routes also admit matching corridor visits. Keep those visits
        // together before destination sightseeing so approach ordering can run.
        if (!useOrderedIntercitySightseeing && (isIntercityNonDirectRoute || (useAutomaticCorridorOrder && isIntercityDirectRoute))) {
          const destinationStrict = strictPassHotspots.filter((hs) => {
            const bucket = String((hs as any).matched_bucket || '').toLowerCase();
            return bucket === 'destination' || bucket === 'dest';
          });
          const nonDestinationStrict = strictPassHotspots.filter((hs) => {
            const bucket = String((hs as any).matched_bucket || '').toLowerCase();
            return !(bucket === 'destination' || bucket === 'dest');
          });

          if (nonDestinationStrict.length > 0 || destinationStrict.length > 0) {
            const viaStrict = strictPassHotspots.filter((hs) => {
              const bucket = String((hs as any).matched_bucket || '').toLowerCase();
              return bucket === 'via';
            });

            const sourceStrict = strictPassHotspots.filter((hs) => {
              const bucket = String((hs as any).matched_bucket || '').toLowerCase();
              return bucket === 'source' || bucket === 'source_fallback';
            });
            const enRouteStrict = strictPassHotspots.filter((hs) => {
              const bucket = String((hs as any).matched_bucket || '').toLowerCase();
              return bucket === 'en_route' || bucket === 'source_to_destination';
            });

            const destinationOnlyStrict = strictPassHotspots.filter((hs) => {
              const bucket = String((hs as any).matched_bucket || '').toLowerCase();
              return bucket === 'destination' || bucket === 'dest';
            });

            priorityDestinationPreemption = [...destinationOnlyStrict]
              .filter((hs: any) => Number(hs?.hotspot_priority ?? 0) === 1)
              .sort((a: any, b: any) => Number(a?.hotspot_ID ?? 0) - Number(b?.hotspot_ID ?? 0))[0] || null;

            const compareSchedulerRouteMovementCandidates = (a: any, b: any) => {
              const ao = Number(a.__route_movement_order ?? 999999);
              const bo = Number(b.__route_movement_order ?? 999999);
              if (ao !== bo) return ao - bo;

              const ap = Number(a.hotspot_priority ?? 0);
              const bp = Number(b.hotspot_priority ?? 0);
              const ar = ap > 0 ? ap : 9999;
              const br = bp > 0 ? bp : 9999;
              if (ar !== br) return ar - br;

              const ad = Number(a.hotspot_distance ?? 999999);
              const bd = Number(b.hotspot_distance ?? 999999);
              if (ad !== bd) return ad - bd;

              return Number(a.hotspot_ID ?? 0) - Number(b.hotspot_ID ?? 0);
            };

            const routeMovementStrict = [
              ...enRouteStrict,
              ...viaStrict,
            ].sort(compareSchedulerRouteMovementCandidates);

            if (isIntercityDirectRoute) {
              strictPassHotspots = [
                ...routeMovementStrict,
                ...destinationOnlyStrict,
              ];
            } else {
              strictPassHotspots = isIntercityNonDirectRoute
                ? (shouldBypassSourcePhaseForViaTransfer || transportDay1IntercityTransferForPhase)
                  ? [
                      ...routeMovementStrict,
                      ...destinationOnlyStrict,
                    ]
                  : [
                      ...sourceStrict,
                      ...routeMovementStrict,
                      ...destinationOnlyStrict,
                    ]
                : [
                    ...viaStrict,
                    ...sourceStrict,
                    ...destinationOnlyStrict,
                  ];
            }

 console.log('[HOTSPOT ORDER FIX]', {
              routeId: route.itinerary_route_ID,
              via: viaStrict.map((x: any) => ({
                id: x.hotspot_ID,
                name: x.hotspot_name,
                priority: x.hotspot_priority,
              })),
              source: sourceStrict.map((x: any) => ({
                id: x.hotspot_ID,
                name: x.hotspot_name,
                priority: x.hotspot_priority,
              })),
              destination: destinationOnlyStrict.map((x: any) => ({
                id: x.hotspot_ID,
                name: x.hotspot_name,
                priority: x.hotspot_priority,
              })),
              reason: shouldBypassSourcePhaseForMovementTransfer
                ? 'Explicit via or direct destination route: source sightseeing is suppressed; route movement is processed first.'
                : 'Intercity non-direct route without explicit via: source/corridor/destination order preserved.',
            });
            this.logBookingRule({
              rule: 'STRICT_PHASE_ORDER_DEBUG',
              quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
              planId,
              routeId: route.itinerary_route_ID,
              sourceIds: sourceStrict.map((x: any) => Number(x.hotspot_ID || 0)),
              enRouteIds: enRouteStrict.map((x: any) => Number(x.hotspot_ID || 0)),
              viaIds: viaStrict.map((x: any) => Number(x.hotspot_ID || 0)),
              destinationIds: destinationOnlyStrict.map((x: any) => Number(x.hotspot_ID || 0)),
              finalOrder: strictPassHotspots.map((x: any) => ({
                id: Number(x.hotspot_ID || 0),
                bucket: String((x as any).matched_bucket || '').toLowerCase(),
              })),
            });
            this.logBookingRule({
              rule: 'CORRIDOR_PHASE_STARTED',
              quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
              planId,
              routeId: route.itinerary_route_ID,
              sourceIds: sourceStrict.map((x: any) => Number(x.hotspot_ID || 0)),
              corridorIds: enRouteStrict.map((x: any) => Number(x.hotspot_ID || 0)),
            });
          }
        }

        /*
 * Normal intercity scheduling can reorder source/en-route/via/destination
 * candidates.
 *
 * During a scoped rebuild we are not selecting a new itinerary.
 * We are rebuilding the already-selected sightseeing after one deletion.
 *
 * Therefore preserve the persisted order.
 */
if (
  options?.scopeToRouteId &&
  protectedScopedHotspotIds.size > 0
) {
  strictPassHotspots = [
    ...(selectedHotspots as Array<SelectedHotspot>),
  ];

  this.logBookingRule({
    rule: 'SCOPED_REBUILD_STRICT_ORDER_PRESERVED',
    quoteId:
      (plan as any).quote_id ??
      (plan as any).quoteId ??
      (plan as any).quote_ID ??
      null,
    planId,
    routeId: route.itinerary_route_ID,
    protectedHotspotIds: Array.from(
      protectedScopedHotspotIds.values(),
    ),
    finalOrder: strictPassHotspots.map(
      (hotspot: any) =>
        Number(hotspot?.hotspot_ID || 0),
    ),
  });
}

// DVI_VIA_SELECTED_ORDER_V2: visit-order preflight using the same travel,
// operating-hours and return checks as the real scheduler. A user's checkbox
// order is NOT a valid substitute for route optimisation.
if (viaSelectedIds.length > 0) {
  const candidatesById = new Map(
    (strictPassHotspots as SelectedHotspot[]).map((candidate: any) =>
      [Number(candidate.hotspot_ID || 0), candidate] as const),
  );
  const candidateOrder = viaSelectedIds.map(id => candidatesById.get(id))
    .filter((candidate): candidate is SelectedHotspot => candidate !== undefined);
  if (candidateOrder.length > 1) {
    type VisitState = {
      currentSeconds: number;
      locationName: string;
      coords: { lat: number; lon: number } | undefined;
    };
    const visitDay = route.itinerary_route_date
      ? new Date(route.itinerary_route_date).getDay()
      : 0;
    const dayOfWeek = (visitDay + 6) % 7;
    const ordered = await chooseFeasibleViaSelectedOrder<SelectedHotspot, VisitState>({
      candidates: candidateOrder,
      initialState: {
        currentSeconds: this.toAbsoluteSecondsForRoute(currentTime, routeStartSeconds),
        locationName: String(currentLocationName || ''),
        coords: currentCoords,
      },
      score: state => state.currentSeconds,
      preferFeasiblePrefix: true,
      priority: candidate => Number((hotspotMap.get(Number(candidate.hotspot_ID)) as any)?.hotspot_priority),
      maxEvaluations: candidateOrder.length <= 3 ? 32 : Math.min(400, candidateOrder.length * (candidateOrder.length + 1) / 2 + 56),
      evaluate: async (candidate, visitState) => {
        const id = Number(candidate.hotspot_ID || 0);
        const master = hotspotMap.get(id) as any;
        if (!master) return { feasible: false, reason: 'hotspot master missing' };
        const latitude = Number(master.hotspot_latitude);
        const longitude = Number(master.hotspot_longitude);
        if (!Number.isFinite(latitude) || !Number.isFinite(longitude) ||
            latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180 ||
            (latitude === 0 && longitude === 0)) {
          return { feasible: false, reason: 'missing or invalid hotspot coordinates' };
        }
        const hotspotLocationName = String(master.hotspot_location || '').trim();
        if (!hotspotLocationName) {
          return { feasible: false, reason: 'missing hotspot travel location' };
        }
        const coords = { lat: latitude, lon: longitude };
        const checked = await this.evaluateCandidateInsertion({
          reserveLunch,
          canFinishLunchHotelTransfer,
          tx,
          route,
          isLastRoute,
          routeStartSeconds,
          routeEndSeconds,
          currentTime: secondsToTime(wrapToDay(visitState.currentSeconds)),
          currentLocationName: visitState.locationName,
          currentCoords: visitState.coords,
          destinationCoords: destCityCoords,
          dayOfWeek,
          hotspotId: id,
          hotspotLocationName,
          hotspotDuration: master.hotspot_duration || '01:00:00',
          hotspotCoords: coords,
          hotspotPriority: Number((candidate as any).hotspot_priority || 0),
          timingMap,
          plan,
          destinationCity,
          lastRouteArrivalDeadlineSeconds,
          allowWaitUntilOpen: true,
          rejectIfOutsideOperatingWindow: true,
          hotspotType: String(master.hotspot_type || ''),
        });
        if (!checked.feasible || !Number.isFinite(checked.endSeconds)) {
          return { feasible: false, reason: checked.reason || 'travel or operating-hours restriction' };
        }
        return {
          feasible: true,
          nextState: {
            currentSeconds: checked.endSeconds as number,
            locationName: hotspotLocationName,
            coords,
          },
        };
      },
    });
    // Prefer the best verified partial order when a complete order is not found.
    // The real scheduling gates decide which visits fit. Never add automatic
    // fallback attractions on a day with explicit Via selections.
    strictPassHotspots = ordered.ordered;
    this.logBookingRule({
      rule: 'VIA_SELECTED_ORDER_PREFLIGHT',
      planId,
      routeId: route.itinerary_route_ID,
      complete: ordered.complete,
      searchExhausted: ordered.exhausted,
      candidateCount: candidateOrder.length,
      evaluations: ordered.evaluations,
      order: strictPassHotspots.map((candidate: any) => Number(candidate.hotspot_ID)),
      rejectionReasons: ordered.complete ? [] : ordered.rejectionReasons,
    });
    if (!ordered.complete && ordered.rejectionReasons.length > 0) {
      viaSelectedPreflightFailures.set(Number(route.itinerary_route_ID || 0), ordered.exhausted
        ? ['Visit-order search budget exhausted; no complete feasible order found in the bounded search.', ...ordered.rejectionReasons]
        : ordered.rejectionReasons);
    }
  } else {
    strictPassHotspots = candidateOrder;
  }
}

if (useOrderedIntercitySightseeing) {
  strictPassHotspots = orderAutomaticIntercityCandidates(selectedHotspots);
  fillerHotspots = [];
}
const PASS_STRICT = 1;
        
        const PASS_FILLER_PRIMARY = 2;
        const PASS_DEFERRED_PRIMARY = 3;
        const PASS_REJECTED_RETRY = 4;
        const PASS_FILLER_SECONDARY = 5;
        const PASS_DEFERRED_SECONDARY = 6;
        const maxPasses = PASS_DEFERRED_SECONDARY;
        let pass = 1;
        let addedInLastPass = true;
        const deferredPriorityHotspots: SelectedHotspot[] = [];
        const deferredPriorityHotspotIds = new Set<number>();
        const rejectedRetryHotspots: SelectedHotspot[] = [];
        const rejectedRetryHotspotIds = new Set<number>();
        const resolvedPositiveCorridorIds = new Set<number>();
        const sourceCutoffRejectedHotspotIds = new Set<number>();
        const strictHotspotIdSet = new Set<number>(
          strictHotspots
            .map((hs) => Number((hs as any).hotspot_ID || 0))
            .filter((id) => id > 0),
        );
        const protectedStrictSlots: ProtectedStrictSlot[] = [];
        const enableProtectedStrictSlots = isLoopbackRoute;
        let optimizationCycle = 1;
        let mustVisitRepairAttempts = 0;
        let previousCycleStateHash = '';
        let enRoutePhaseStarted = false;
 // Cycle 4 relaxed-fill currently remains intentionally scoped to same-city routes.
        const isCycle4GapFillRoute =
          !skipAutomaticHillStationSightseeing &&
          this.isSameCity(String(sourceCity || currentLocationName), String(destinationCity || route.next_visiting_location || currentLocationName));

        const previousDaySameCityHotspotIds = sameCityContinuationContextForRoute.previousDayHotspotIds;

        const buildRemainingGapIntervals = () => {
          const anchors = this.buildFixedTimelineAnchors(
            hotspotRows,
            Number((route as any).itinerary_route_ID || 0),
            routeStartSeconds,
            routeEndSeconds,
            currentTime,
          );
          const gaps = this.buildRealGapIntervals(anchors);
          if (gaps.length > 0) {
            this.logBookingRule({
              rule: 'GAP_INTERVAL_BUILT',
              quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
              planId,
              routeId: route.itinerary_route_ID,
              cycle: optimizationCycle,
              intervalCount: gaps.length,
              intervals: gaps.slice(0, 12),
            });
            return gaps;
          }

          let currentSeconds = timeToSeconds(currentTime);
          if (currentSeconds < routeStartSeconds) currentSeconds += 86400;
          const remainingSeconds = Math.max(0, routeEndSeconds - currentSeconds);
          return [{ start: currentSeconds, end: routeEndSeconds, durationSeconds: remainingSeconds }];
        };

        const buildSchedulingStateHash = () => {
          const scheduled = selectedHotspots
            .map((hs) => Number((hs as any).hotspot_ID || 0))
            .filter((id) => id > 0 && isHotspotAlreadyPlanned(id))
            .sort((a, b) => a - b)
            .join(',');
          const deferred = Array.from(deferredPriorityHotspotIds.values()).sort((a, b) => a - b).join(',');
          const retried = Array.from(rejectedRetryHotspotIds.values()).sort((a, b) => a - b).join(',');
          return `${scheduled}|${deferred}|${retried}|${currentTime}`;
        };
        const traceHotspot241 = (reason: string, extra: Record<string, unknown> = {}) => {
          if (!this.verboseTimelineProofLogs) return;
          this.logBookingRule({
            rule: 'HOTSPOT_241_TRACE',
            quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
            planId,
            routeId: route.itinerary_route_ID,
            hotspotId: 241,
            reason,
            ...extra,
          });
        };
       const isSourcePhaseEligibleCandidate = (
  hs: any,
): boolean => {
  const bucket = String(
    hs?.matched_bucket ||
    hs?.__bucket ||
    '',
  ).toLowerCase();

  const hotspotId = Number(
    hs?.hotspot_ID || 0,
  );

  /*
   * Do not let normal source/en-route phase classification remove a
   * sightseeing hotspot that already existed before this scoped rebuild.
   */
  if (isScopedProtectedHotspot(hotspotId) || viaSelectedIds.includes(hotspotId)) {
    return true;
  }

  const master =
    hotspotMap.get(hotspotId) as any;
          const hotspotLocation = String(
            hs?.hotspot_location ||
              master?.hotspot_location ||
              '',
          );

          const hotspotToLocation = String(
            hs?.hotspot_to_location ||
              master?.hotspot_to_location ||
              hotspotLocation ||
              '',
          );

          if (bucket === 'source') return true;

          if (bucket === 'source_fallback') {
            return (
              this.hotspotLocationMatchesCity(hotspotLocation, sourceCity) ||
              this.hotspotLocationMatchesCity(hotspotToLocation, sourceCity)
            );
          }

          if (
            bucket === 'matrix' ||
            bucket === 'manual' ||
            bucket === '' ||
            bucket === 'unknown' ||
            bucket === 'carry_forward'
          ) {
            return (
              this.hotspotLocationMatchesCity(hotspotLocation, sourceCity) ||
              this.hotspotLocationMatchesCity(hotspotToLocation, sourceCity)
            );
          }

          return false;
        };
        const getPendingSourcePhaseCandidates = (
          candidates: Array<SelectedHotspot>,
        ): Array<SelectedHotspot> => {
          return (Array.isArray(candidates) ? candidates : []).filter((hs: any) => {
            const hotspotId = Number(hs?.hotspot_ID || 0);
            return (
              hotspotId > 0 &&
              !isHotspotAlreadyPlanned(hotspotId) &&
              isSourcePhaseEligibleCandidate(hs)
            );
          });
        };
        const getPendingPostSourcePhaseCandidates = (
          candidates: Array<SelectedHotspot>,
        ): Array<SelectedHotspot> => {
          return (Array.isArray(candidates) ? candidates : []).filter((hs: any) => {
            const hotspotId = Number(hs?.hotspot_ID || 0);
            return (
              hotspotId > 0 &&
              !isHotspotAlreadyPlanned(hotspotId) &&
              !isSourcePhaseEligibleCandidate(hs)
            );
          });
        };
        const logHotspotBucketTrace = (payload: {
          hotspotId: number;
          hotspotName: string | null;
          bucket: string;
          priority: number;
          currentTime: string;
          sourcePhaseActive: boolean;
          accepted: boolean;
          rejectionReason: string | null;
        }) => {
          this.logBookingRule({
            rule: 'HOTSPOT_BUCKET_TRACE',
            quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
            planId,
            routeId: route.itinerary_route_ID,
            ...payload,
          });
        };

        const scoreFillerHotspot = (hs: SelectedHotspot): number => {
          const hotspotId = Number((hs as any).hotspot_ID || 0);
          const distanceKm = Number((hs as any).hotspot_distance ?? 9999);
          const priority = Number((hs as any).hotspot_priority ?? 0);
          const bucket = String((hs as any).matched_bucket || '').toLowerCase();
          const routeDay = route.itinerary_route_date ? new Date(route.itinerary_route_date).getDay() : 0;
          const dayOfWeek = (routeDay + 6) % 7;
          const timingSummary = this.getTimingWindowSummary(timingMap, hotspotId, dayOfWeek);
          const nowSecondsRaw = timeToSeconds(currentTime);
          let nowSeconds = nowSecondsRaw;
          if (nowSeconds < routeStartSeconds) nowSeconds += 86400;

 // Real gaps currently influence filler scoring and diagnostics only.
          const remainingIntervals = buildRemainingGapIntervals();
          const remainingGapSeconds = remainingIntervals.reduce((sum, g) => sum + Math.max(0, g.durationSeconds), 0);
          const openingSecs = timingSummary.openingTime ? timeToSeconds(timingSummary.openingTime) : null;
          let waitPenaltyMinutes = 0;
          if (openingSecs !== null) {
            let openingCandidate = openingSecs;
            while (openingCandidate < nowSeconds) openingCandidate += 86400;
            waitPenaltyMinutes = Math.max(0, Math.floor((openingCandidate - nowSeconds) / 60));
          }

          const bucketBias = bucket === 'destination' ? 18 : (bucket === 'via' ? 8 : 0);
          const distanceScore = Number.isFinite(distanceKm) ? Math.max(0, 60 - Math.floor(distanceKm)) : 0;
          const waitScore = Math.max(0, 80 - waitPenaltyMinutes);
          const windowFitScore = Math.min(50, Math.floor(remainingGapSeconds / 900));
          const desiredRank = desiredMovableOrderRank.get(hotspotId);
          const desiredMovableScore =
            desiredRank == null
              ? 0
              : Math.max(0, 5000 - (desiredRank * 250));
          const adjacencyScore = routePreferredAdjacencyPairs.some(([anchorId, movedId]) => {
            return movedId === hotspotId && routeDesiredMovableSet.has(anchorId);
          })
            ? 2000
            : 0;

          return (priority * 10) + bucketBias + distanceScore + waitScore + windowFitScore + desiredMovableScore + adjacencyScore;
        };
        const getPhaseRank = (bucketRaw: string): number => {
          const bucket = String(bucketRaw || '').toLowerCase();
          if (bucket === 'source' || bucket === 'source_fallback') return 1;
          if (bucket === 'en_route' || bucket === 'source_to_destination') return 2;
          if (bucket === 'via') return 3;
          if (bucket === 'destination' || bucket === 'dest') return 4;
          return 5;
        };

        const queueRejectedHotspotForRetry = (hotspot: SelectedHotspot, reason: string): boolean => {
          if (pass !== PASS_STRICT) return false;
          const hotspotId = Number(hotspot?.hotspot_ID || 0);
          if (hotspotId <= 0) return false;
          if (isHotspotAlreadyPlanned(hotspotId)) return false;
          if (deferredPriorityHotspotIds.has(hotspotId)) return false;
          if (rejectedRetryHotspotIds.has(hotspotId)) return false;

          rejectedRetryHotspots.push(hotspot);
          rejectedRetryHotspotIds.add(hotspotId);

          this.logBookingRule({
            rule: 'REJECTED_HOTSPOT_QUEUED_FOR_RETRY',
            quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
            planId,
            routeId: route.itinerary_route_ID,
            hotspotId,
            reason,
          });

          return true;
        };

        const runPreFillerDistanceOptimization = async (): Promise<boolean> => {
          if (fillerHotspots.length < 3) {
            return false;
          }

          const locationFor = (hs: SelectedHotspot): string => {
            const data = hotspotMap.get(Number((hs as any).hotspot_ID || 0));
            return String((data as any)?.hotspot_location || currentLocationName);
          };

          const coordsFor = (hs: SelectedHotspot): { lat: number; lon: number } | undefined => {
            const data = hotspotMap.get(Number((hs as any).hotspot_ID || 0));
            if (!data) return undefined;
            return {
              lat: Number((data as any).hotspot_latitude ?? 0),
              lon: Number((data as any).hotspot_longitude ?? 0),
            };
          };

          let moved = false;
          const maxSwaps = Math.min(4, fillerHotspots.length - 1);
          for (let i = 0; i < maxSwaps; i++) {
            const prev = i === 0 ? null : fillerHotspots[i - 1];
            const a = fillerHotspots[i];
            const b = fillerHotspots[i + 1];
            if (!a || !b) break;

            const aPriority = Number((a as any).hotspot_priority ?? 0);
            const bPriority = Number((b as any).hotspot_priority ?? 0);
            if (aPriority >= 1 || bPriority >= 1) continue;

            const prevLocation = prev ? locationFor(prev) : currentLocationName;
            const prevCoords = prev ? coordsFor(prev) : currentCoords;

            const aLocation = locationFor(a);
            const bLocation = locationFor(b);
            const aCoords = coordsFor(a);
            const bCoords = coordsFor(b);

            const [prevToA, aToB, prevToB, bToA] = await Promise.all([
              this.calculateTravelTimeWithCoords(tx, prevLocation, aLocation, prevCoords, aCoords),
              this.calculateTravelTimeWithCoords(tx, aLocation, bLocation, aCoords, bCoords),
              this.calculateTravelTimeWithCoords(tx, prevLocation, bLocation, prevCoords, bCoords),
              this.calculateTravelTimeWithCoords(tx, bLocation, aLocation, bCoords, aCoords),
            ]);

            const currentDelta = timeToSeconds(prevToA) + timeToSeconds(aToB);
            const swappedDelta = timeToSeconds(prevToB) + timeToSeconds(bToA);
            const gain = currentDelta - swappedDelta;

            if (gain > 0) {
              const tmp = fillerHotspots[i];
              fillerHotspots[i] = fillerHotspots[i + 1];
              fillerHotspots[i + 1] = tmp;
              moved = true;

              this.logBookingRule({
                rule: 'OPTIMIZATION_REORDER_ACCEPTED',
                quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
                planId,
                routeId: route.itinerary_route_ID,
                cycle: optimizationCycle,
                reason: 'pre_filler_distance_optimization_improved',
                hotspotA: Number((a as any).hotspot_ID || 0),
                hotspotB: Number((b as any).hotspot_ID || 0),
                distanceGainSeconds: gain,
              });
            } else {
              this.logBookingRule({
                rule: 'OPTIMIZATION_REORDER_REJECTED',
                quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
                planId,
                routeId: route.itinerary_route_ID,
                cycle: optimizationCycle,
                reason: 'pre_filler_distance_optimization_not_improved',
                hotspotA: Number((a as any).hotspot_ID || 0),
                hotspotB: Number((b as any).hotspot_ID || 0),
                distanceGainSeconds: gain,
              });
            }
          }

          return moved;
        };

 // PHP includeHotspotInItinerary parity:
 // no precomputed "latest allowed to still reach destination" cutoff.

        while (optimizationCycle <= MAX_SCHEDULER_OPTIMIZATION_CYCLES) {
          pass = 1;
          let addedInCurrentCycle = false;

          const cycleAllowedPasses: number[] =
            optimizationCycle === 1
              ? [PASS_STRICT]
              : optimizationCycle === 2
                ? [PASS_FILLER_PRIMARY]
                : optimizationCycle === 3
                  ? [PASS_DEFERRED_PRIMARY, PASS_REJECTED_RETRY, PASS_DEFERRED_SECONDARY]
                  : [];

          this.logBookingRule({
            rule: 'SCHEDULER_OPTIMIZATION_CYCLE_STARTED',
            quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
            planId,
            routeId: route.itinerary_route_ID,
            cycle: optimizationCycle,
            remainingIntervals: buildRemainingGapIntervals(),
            cycleAllowedPasses,
          });

          if (optimizationCycle === 2) {
            const pendingPositiveCorridorIds = getPendingPositiveCorridorHotspots().map((hs: any) => Number((hs as any).hotspot_ID || 0));
            this.logBookingRule({
              rule: 'PREFILLER_ENTRY_PROOF',
              quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
              planId,
              routeId: route.itinerary_route_ID,
              cycle: optimizationCycle,
              pendingPositiveCorridorIds,
              addedHotspotIds: Array.from(addedHotspotIds.values()),
              willRunPreFiller: fillerHotspots.length >= 3,
            });
            if (pendingPositiveCorridorIds.length > 0) {
              this.logBookingRule({
                rule: 'PREFILLER_BLOCKED_CORRIDOR_PENDING',
                quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
                planId,
                routeId: route.itinerary_route_ID,
                cycle: optimizationCycle,
                pendingPositiveCorridorIds,
                reason: 'positive_priority_corridor_pending',
              });
            } else {
              const reordered = await runPreFillerDistanceOptimization();
              addedInCurrentCycle = reordered;
            }
          }

          while (pass <= maxPasses) {
          if (!cycleAllowedPasses.includes(pass)) {
            pass++;
            continue;
          }
          addedInLastPass = false;
          const isFillerPass = pass === PASS_FILLER_PRIMARY || pass === PASS_FILLER_SECONDARY;
          let sortedFillerHotspots: Array<SelectedHotspot> = [];
          if (isFillerPass) {
            const scored = [...(fillerHotspots as Array<SelectedHotspot>)].map((hs) => ({
              hs,
              score: scoreFillerHotspot(hs),
            }));
            scored.sort((a, b) => {
              const aPriority = Number((a.hs as any).hotspot_priority ?? 0);
              const bPriority = Number((b.hs as any).hotspot_priority ?? 0);
              if (aPriority === 0 && bPriority === 0) {
                const aDistance = Number((a.hs as any).hotspot_distance ?? Number.POSITIVE_INFINITY);
                const bDistance = Number((b.hs as any).hotspot_distance ?? Number.POSITIVE_INFINITY);
                if (aDistance !== bDistance) return aDistance - bDistance;
              }

              if (b.score !== a.score) return b.score - a.score;

              const aDistance = Number((a.hs as any).hotspot_distance ?? Number.POSITIVE_INFINITY);
              const bDistance = Number((b.hs as any).hotspot_distance ?? Number.POSITIVE_INFINITY);
              if (aDistance !== bDistance) return aDistance - bDistance;

              return Number((a.hs as any).hotspot_ID ?? 0) - Number((b.hs as any).hotspot_ID ?? 0);
            });

            const preview = scored.slice(0, 5).map((x) => ({ hotspotId: Number((x.hs as any).hotspot_ID || 0), score: x.score }));
            if (preview.length > 0) {
              this.logBookingRule({
                rule: 'FILLER_SCORING_PREVIEW',
                quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
                planId,
                routeId: route.itinerary_route_ID,
                cycle: optimizationCycle,
                pass,
                preview,
              });
            }

            sortedFillerHotspots = scored.map((x) => x.hs);
          }

          let hotspotsToTry =
            pass === PASS_STRICT
              ? (strictPassHotspots as Array<SelectedHotspot>)
              : (pass === PASS_FILLER_PRIMARY || pass === PASS_FILLER_SECONDARY)
                ? sortedFillerHotspots
                  : (pass === PASS_DEFERRED_PRIMARY || pass === PASS_DEFERRED_SECONDARY)
                    ? [...(deferredPriorityHotspots as Array<SelectedHotspot>)].sort((a, b) => {
                        const pa = Number((a as any).hotspot_priority ?? 0);
                        const pb = Number((b as any).hotspot_priority ?? 0);
                        if (pa !== pb) return pa - pb;
                        return Number((a as any).hotspot_distance ?? 9999) - Number((b as any).hotspot_distance ?? 9999);
                      })
                  : (rejectedRetryHotspots as Array<SelectedHotspot>);
          const pendingPositiveCorridorHotspots = getPendingPositiveCorridorHotspots();
          const pendingPositiveCorridorIds = pendingPositiveCorridorHotspots.map((hs: any) => Number(hs?.hotspot_ID || 0));
          if (
            isIntercityNonDirectRoute &&
            pendingPositiveCorridorIds.length > 0 &&
            (pass === PASS_FILLER_PRIMARY || pass === PASS_FILLER_SECONDARY || pass === PASS_DEFERRED_PRIMARY || pass === PASS_DEFERRED_SECONDARY || pass === PASS_REJECTED_RETRY)
          ) {
            const blockedFillerIds = hotspotsToTry
              .filter((hs: any) => !pendingPositiveCorridorIds.includes(Number(hs?.hotspot_ID || 0)))
              .map((hs: any) => Number(hs?.hotspot_ID || 0))
              .filter((id) => id > 0);
            this.logBookingRule({
              rule: 'FILLER_BLOCKED_CORRIDOR_PENDING',
              quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
              planId,
              routeId: route.itinerary_route_ID,
              cycle: optimizationCycle,
              pass,
              passType:
                pass === PASS_FILLER_PRIMARY || pass === PASS_FILLER_SECONDARY
                  ? 'filler'
                  : (pass === PASS_DEFERRED_PRIMARY || pass === PASS_DEFERRED_SECONDARY)
                    ? 'deferred'
                    : 'retry',
              pendingPositiveCorridorIds,
              blockedFillerIds,
              reason: 'positive_priority_corridor_pending',
            });
            hotspotsToTry =
              pass === PASS_FILLER_PRIMARY || pass === PASS_FILLER_SECONDARY
                ? [...pendingPositiveCorridorHotspots, ...getPendingOptionalCorridorHotspots()]
                : pendingPositiveCorridorHotspots;
          }
          const pendingOptionalCorridorHotspots = getPendingOptionalCorridorHotspots();
          if (
            isIntercityNonDirectRoute &&
            pendingPositiveCorridorIds.length === 0 &&
            pendingOptionalCorridorHotspots.length > 0 &&
            (pass === PASS_FILLER_PRIMARY || pass === PASS_FILLER_SECONDARY)
          ) {
            hotspotsToTry = pendingOptionalCorridorHotspots;
            this.logBookingRule({
              rule: 'OPTIONAL_CORRIDOR_FILLER_STARTED',
              quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
              planId,
              routeId: route.itinerary_route_ID,
              cycle: optimizationCycle,
              pass,
              optionalCorridorIds: pendingOptionalCorridorHotspots.map((hs: any) => Number(hs?.hotspot_ID || 0)),
            });
          }
          if (
            !useOrderedIntercitySightseeing && isIntercityNonDirectRoute &&
            pass === PASS_STRICT &&
            !shouldBypassSourcePhaseForMovementTransfer
          ) {
            const currentSecs = timeToSeconds(currentTime);
            if (currentSecs < sourcePhaseEndSeconds) {
              const remainingStrictSourceCandidates = getPendingSourcePhaseCandidates(
                strictPassHotspots as Array<SelectedHotspot>,
              );
              const pendingFillerSourceCandidates = getPendingSourcePhaseCandidates(
                fillerHotspots as Array<SelectedHotspot>,
              );
              const pendingDeferredSourceCandidates = getPendingSourcePhaseCandidates(
                deferredPriorityHotspots as Array<SelectedHotspot>,
              );
              const pendingRetrySourceCandidates = getPendingSourcePhaseCandidates(
                rejectedRetryHotspots as Array<SelectedHotspot>,
              );

              const remainingSourceCandidates = [
                ...remainingStrictSourceCandidates,
                ...pendingFillerSourceCandidates,
                ...pendingDeferredSourceCandidates,
                ...pendingRetrySourceCandidates,
              ].filter((hs: any, idx: number, arr: any[]) => {
                const id = Number(hs?.hotspot_ID || 0);
                return id > 0 && arr.findIndex((x: any) => Number(x?.hotspot_ID || 0) === id) === idx;
              });

              if (remainingSourceCandidates.length > 0) {
                hotspotsToTry = [
                  ...remainingSourceCandidates,
                  ...getPendingPostSourcePhaseCandidates(strictPassHotspots),
                ];
                this.logBookingRule({
                  rule: 'SOURCE_PHASE_CLOCK_PRESERVED_FOR_NON_STRICT_SOURCE_CANDIDATES',
                  quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
                  planId,
                  routeId: route.itinerary_route_ID,
                  cycle: optimizationCycle,
                  pass,
                  currentTime,
                  sourcePhaseEndTime: secondsToTime(sourcePhaseEndSeconds),
                  strictSourceCount: remainingStrictSourceCandidates.length,
                  fillerSourceCount: pendingFillerSourceCandidates.length,
                  deferredSourceCount: pendingDeferredSourceCandidates.length,
                  retrySourceCount: pendingRetrySourceCandidates.length,
                  preservedCandidateIds: remainingSourceCandidates.map((hs: any) => Number(hs?.hotspot_ID || 0)),
                });
              } else {
                if (!(useRouteDirectionPolicy && priorityDestinationPreemption)) {
                  advanceSourcePhaseClock(secondsToTime(sourcePhaseEndSeconds));
                }
                hotspotsToTry = getPendingPostSourcePhaseCandidates(strictPassHotspots);
                this.logBookingRule({
                  rule: 'SOURCE_PHASE_ADVANCED_TO_CORRIDOR_PHASE',
                  quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
                  planId,
                  routeId: route.itinerary_route_ID,
                  cycle: optimizationCycle,
                  pass,
                  currentTime,
                  sourcePhaseEndTime: secondsToTime(sourcePhaseEndSeconds),
                  reason: 'No pending source-phase candidates remain across strict, filler, deferred, or retry pools.',
                });
              }
            } else {
              hotspotsToTry = pendingPositiveCorridorHotspots.length > 0
                ? pendingPositiveCorridorHotspots
                : corridorHotspots.filter((hs: any) => !isHotspotAlreadyPlanned(Number(hs?.hotspot_ID || 0)));
            }
          }
          const passCandidateIds = new Set<number>(hotspotsToTry.map((hs: any) => Number(hs?.hotspot_ID || 0)));
          if (passCandidateIds.has(228) || passCandidateIds.has(357)) {
            this.logBookingRule({
              rule: 'VALARA_CHEEYAPPARA_PASS_CANDIDATES',
              quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
              planId,
              routeId: route.itinerary_route_ID,
              cycle: optimizationCycle,
              pass,
              passType:
                pass === PASS_STRICT
                  ? 'strict'
                  : (pass === PASS_FILLER_PRIMARY || pass === PASS_FILLER_SECONDARY)
                    ? 'filler'
                    : (pass === PASS_DEFERRED_PRIMARY || pass === PASS_DEFERRED_SECONDARY)
                      ? 'deferred'
                      : 'retry',
              currentTime,
              sourcePhaseActive: isIntercityNonDirectRoute && timeToSeconds(currentTime) < sourcePhaseEndSeconds,
              candidates: hotspotsToTry
                .filter((hs: any) => [228, 357].includes(Number(hs?.hotspot_ID || 0)))
                .map((hs: any) => {
                  const hotspotId = Number(hs?.hotspot_ID || 0);
                  const master = hotspotMap.get(hotspotId) as any;
                  return {
                    hotspotId,
                    name: String(master?.hotspot_name || hs?.hotspot_name || ''),
                    bucket: String(hs?.matched_bucket || hs?.__bucket || '').toLowerCase(),
                    priority: Number(hs?.hotspot_priority ?? 0),
                    corridorRank: getCorridorPriorityRank(hs),
                    inStrictHotspots: strictHotspots.some((s: any) => Number(s?.hotspot_ID || 0) === hotspotId),
                    inFillerHotspots: fillerHotspots.some((s: any) => Number(s?.hotspot_ID || 0) === hotspotId),
                    inCorridorHotspots: corridorHotspots.some((s: any) => Number(s?.hotspot_ID || 0) === hotspotId),
                    alreadyAdded: isHotspotAlreadyPlanned(hotspotId),
                  };
                }),
            });
          }
          const sourcePhaseActiveNow =
            !useOrderedIntercitySightseeing && isIntercityNonDirectRoute &&
            !shouldBypassSourcePhaseForMovementTransfer &&
            timeToSeconds(currentTime) < sourcePhaseEndSeconds;
          if (sourcePhaseActiveNow) {
            const sourceOnlyCandidates = hotspotsToTry.filter((hs: any) => isSourcePhaseEligibleCandidate(hs));

            if (sourceOnlyCandidates.length > 0) {
              hotspotsToTry = pass === PASS_STRICT
                ? buildIntercityPhaseCandidateQueue(
                    hotspotsToTry,
                    isSourcePhaseEligibleCandidate,
                    priorityDestinationPreemption && !isHotspotAlreadyPlanned(Number(priorityDestinationPreemption.hotspot_ID || 0))
                      ? priorityDestinationPreemption
                      : null,
                  )
                : sourceOnlyCandidates;
            } else if (timeToSeconds(currentTime) < sourcePhaseEndSeconds &&
              !(useRouteDirectionPolicy && priorityDestinationPreemption)) {
              this.logBookingRule({
                rule: 'SOURCE_PHASE_ADVANCE_TO_NOON',
                quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
                planId,
                routeId: route.itinerary_route_ID,
                cycle: optimizationCycle,
                pass,
                fromTime: currentTime,
                toTime: '12:00:00',
                reason: 'No source-phase candidates remain before noon; advance scheduler clock before intercity movement.',
              });
              advanceSourcePhaseClock('12:00:00');
            }
          }
          this.logBookingRule({
            rule: 'SOURCE_PHASE_CANDIDATES',
            quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
            planId,
            routeId: route.itinerary_route_ID,
            cycle: optimizationCycle,
            pass,
            currentTime,
            sourcePhaseActive: sourcePhaseActiveNow,
            candidates: hotspotsToTry.map((hs: any) => ({
              hotspotLocation: String((hotspotMap.get(Number(hs?.hotspot_ID || 0)) as any)?.hotspot_location || ''),
              sourceCity: String(sourceCity || ''),
              sourceCityKey: this.canonicalCityKey(String(sourceCity || '')),
              hotspotLocationMatchesSourceCity: this.hotspotLocationMatchesCity(
                String((hotspotMap.get(Number(hs?.hotspot_ID || 0)) as any)?.hotspot_location || ''),
                sourceCity,
              ),
              hotspotId: Number(hs?.hotspot_ID || 0),
              hotspotName: String(hs?.hotspot_name || ''),
              bucket: String(hs?.matched_bucket || '').toLowerCase(),
              priority: Number(hs?.hotspot_priority ?? 0),
              sourcePhaseActive: sourcePhaseActiveNow,
              allowedBySourcePhase: !sourcePhaseActiveNow ? true : isSourcePhaseEligibleCandidate(hs),
              reason: !sourcePhaseActiveNow
                ? 'source_phase_inactive'
                : 'pre_filtered_source_phase',
            })),
          });
          for (const hs of hotspotsToTry as any[]) {
            if (Number(hs?.hotspot_ID || 0) !== 228) continue;
            const bucket = String(hs?.matched_bucket || hs?.__bucket || '').toLowerCase();
            const hotspotLocation = String((hotspotMap.get(Number(hs?.hotspot_ID || 0)) as any)?.hotspot_location || '');
            this.logBookingRule({
              rule: 'CHEEYAPPARA_SOURCE_PHASE_PROOF',
              quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
              planId,
              routeId: route.itinerary_route_ID,
              hotspotId: 228,
              bucket,
              hotspotLocation,
              sourceCity: String(sourceCity || ''),
              sourceCityKey: this.canonicalCityKey(String(sourceCity || '')),
              allowedBySourcePhase: isSourcePhaseEligibleCandidate(hs),
            });
          }

          if (hotspotsToTry.length === 0) {
            pass++;
            continue;
          }
          const passType =
            pass === PASS_STRICT
              ? 'strict'
              : (pass === PASS_FILLER_PRIMARY || pass === PASS_FILLER_SECONDARY)
                ? 'filler'
                : (pass === PASS_DEFERRED_PRIMARY || pass === PASS_DEFERRED_SECONDARY)
                  ? 'deferred'
                  : 'retry';
          this.logBookingRule({
            rule: 'CYCLE_PASS_CANDIDATE_ORDER',
            quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
            planId,
            routeId: route.itinerary_route_ID,
            cycle: optimizationCycle,
            pass,
            passType,
            currentTime,
            candidates: hotspotsToTry.map((hs: any) => {
              const hotspotId = Number(hs?.hotspot_ID || 0);
              const bucket = String(hs?.matched_bucket || hs?.__bucket || '').toLowerCase();
              const meta = hotspotMap.get(hotspotId) as any;
              return {
                hotspotId,
                name: String(hs?.hotspot_name || ''),
                bucket,
                priority: Number(hs?.hotspot_priority ?? 0),
                phaseRank: getPhaseRank(bucket),
                sourceCity: String(sourceCity || ''),
                destinationCity: String(destinationCity || ''),
                hotspotLocation: String(meta?.hotspot_location || ''),
                hotspotToLocation: String(meta?.hotspot_to_location || meta?.hotspot_location || ''),
                alreadyAdded: isHotspotAlreadyPlanned(hotspotId),
                enRouteAlreadyScheduled: enRoutePhaseStarted,
              };
            }),
          });
          if (isIntercityNonDirectRoute) {
            const cheeyappara = corridorHotspots.find((hs: any) => Number(hs?.hotspot_ID || 0) === 228);
            const valara = corridorHotspots.find((hs: any) => Number(hs?.hotspot_ID || 0) === 357);
            this.logBookingRule({
              rule: 'CHEEYAPPARA_VALARA_ORDER_PROOF',
              quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
              planId,
              routeId: route.itinerary_route_ID,
              cheeyappara: {
                present: !!cheeyappara,
                bucket: String((cheeyappara as any)?.matched_bucket || (cheeyappara as any)?.__bucket || '').toLowerCase(),
                priority: Number((cheeyappara as any)?.hotspot_priority ?? 0),
                corridorRank: cheeyappara ? getCorridorPriorityRank(cheeyappara) : null,
                added: isHotspotAlreadyPlanned(228),
                rejectedReason: null,
              },
              valara: {
                present: !!valara,
                bucket: String((valara as any)?.matched_bucket || (valara as any)?.__bucket || '').toLowerCase(),
                priority: Number((valara as any)?.hotspot_priority ?? 0),
                corridorRank: valara ? getCorridorPriorityRank(valara) : null,
                added: isHotspotAlreadyPlanned(357),
                rejectedReason: null,
              },
            });
          }

          if (pass === PASS_STRICT) hotspotsToTry = [...await prepareAutomaticApproach(hotspotsToTry, strictPassHotspots)];

 // Build travel + hotspot segments in order with the existing feasibility gates.
        for (let hsIdx = 0; hsIdx < hotspotsToTry.length; hsIdx++) {
         const first = hotspotsToTry[hsIdx], next = hotspotsToTry[hsIdx + 1];
         const firstRank = Number(first.hotspot_priority), nextRank = Number(next?.hotspot_priority);
         if (roadLeg && pass === PASS_STRICT && next && !useAutomaticCorridorOrder &&
             firstRank > 1 && nextRank >= firstRank && (firstRank <= 3) === (nextRank <= 3) &&
             directionBucket(first) === directionBucket(next)) {
           const close = (h: SelectedHotspot) => this.getTimingWindowSummary(timingMap, h.hotspot_ID, weekday).closingTime;
           const firstClose = close(first), nextClose = close(next);
           if (nextClose && firstClose && nextClose < firstClose &&
               await shouldSwapForClosingTime(first, next, { time: currentTime, location: currentLocationName, coords: currentCoords }, projectRoadVisit, afterFirst => {
                 const leg = roadLeg(afterFirst.coords, directionCoords(next));
                 const duration = hotspotMap.get(next.hotspot_ID)?.hotspot_duration || '01:00:00';
                 return !!leg && timeToSeconds(afterFirst.time) + timeToSeconds(leg.travelTime) + timeToSeconds(duration) > timeToSeconds(nextClose);
               })) {
             [hotspotsToTry[hsIdx], hotspotsToTry[hsIdx + 1]] = [next, first];
             this.logBookingRule({ rule: 'EARLIER_CLOSING_VISIT_FIRST', planId, routeId: route.itinerary_route_ID,
               earlierId: next.hotspot_ID, laterId: first.hotspot_ID, nextClose, firstClose });
           }
         }
         const sh = hotspotsToTry[hsIdx];
         if (!intercityPhaseAllowed(sh)) continue;
         const reservedOwner = reservedExplicitViaIdToRoute.get(Number((sh as any).hotspot_ID || 0));
         if (reservedOwner !== undefined && reservedOwner !== Number(route.itinerary_route_ID)) continue;

        const hotspotPriority = Number((sh as any).hotspot_priority ?? 0);
        const isStageAPriority = (hotspotPriority >= 1 && hotspotPriority <= 3) ||
          viaSelectedIds.includes(Number((sh as any).hotspot_ID || 0));
      const bucket =
  (sh as any).matched_bucket as
    | string
    | undefined;

const hotspotId = Number(
  (sh as any).hotspot_ID || 0,
);

const isExplicitUserViaHotspot = viaSelectedIds.includes(hotspotId);
const preserveScopedHotspot =
  isScopedProtectedHotspot(hotspotId) || isExplicitUserViaHotspot;

        const returnDecision = await checkAutomaticCorridorReturn(sh);
        if (!returnDecision.allowed) {
          resolvedPositiveCorridorIds.add(hotspotId);
          continue;
        }

const normalizedBucket = String(
  bucket || '',
).toLowerCase();
        const isOptionalCorridorCandidate =
          isCorridorBucket(sh) && (hotspotPriority <= 0 || hotspotPriority >= 9999);
        const unresolvedPositiveCorridorIds = positiveCorridorHotspots
          .map((h: any) => Number(h?.hotspot_ID || 0))
          .filter((id: number) => id > 0 && !isHotspotAlreadyPlanned(id) && !resolvedPositiveCorridorIds.has(id));
       if (
  !preserveScopedHotspot &&
  !useOrderedIntercitySightseeing && isIntercityNonDirectRoute &&
  isOptionalCorridorCandidate &&
  unresolvedPositiveCorridorIds.length > 0
) {
          this.logBookingRule({
            rule: 'OPTIONAL_CORRIDOR_WAITING_FOR_POSITIVE',
            quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
            planId,
            routeId: route.itinerary_route_ID,
            cycle: optimizationCycle,
            pass,
            hotspotId,
            unresolvedPositiveCorridorIds,
          });
          continue;
        }
        const isSourcePhaseBucketNow = normalizedBucket === 'source' || normalizedBucket === 'source_fallback';
        const allowSourceCutoffRetryBypass =
          pass === PASS_REJECTED_RETRY && sourceCutoffRejectedHotspotIds.has(hotspotId);


        hotspotQueryCount++;

 // USER REQUIREMENT: Day 1 schedules ALL hotspots - no route time limit
 // Other days: stop if we have run out of route time
        if (!isFirstRoute) {
          let currentSeconds = timeToSeconds(currentTime);
 // Handle overnight: if current time < start time, add 24 hours
          if (currentSeconds < routeStartSeconds) {
            currentSeconds += 86400;
          }

          if (currentSeconds >= routeEndSeconds) {
            for (let j = hsIdx; j < hotspotsToTry.length; j++) {
              const rem = hotspotsToTry[j] as any;
              this.logHotspotCandidateEvaluation({
                routeId: route.itinerary_route_ID,
                hotspotId: Number(rem.hotspot_ID || 0),
                name: `hotspot_${Number(rem.hotspot_ID || 0)}`,
                matchedBucket: rem.matched_bucket ?? null,
                priority: Number(rem.hotspot_priority ?? 0),
                isMustVisit: Number(rem.hotspot_priority ?? 0) > 0,
                distanceFromRoute: Number.isFinite(Number(rem.hotspot_distance))
                  ? Number(rem.hotspot_distance)
                  : null,
                openingTime: null,
                closingTime: null,
                visitTime: `${currentTime} - ${currentTime}`,
                isOpenAtVisitTime: false,
                selected: false,
                rejectedReasons: ['Rejected: no remaining day window'],
              });
            }
            break;
          }
        }

 // DAY 1 TRAVEL CUTOFF: We'll check if this hotspot would finish after cutoff
 // AFTER calculating timeAfterSightseeing (lines ~835-851)
 // Don't break here - we need to try scheduling and see if it fits

 // PHP CHECK: Skip if hotspot already added to THIS PLAN (any previous route in this rebuild)
 // Line 15159 in sql_functions.php: check_hotspot_already_added_the_itineary_plan
     if (
  (!preserveScopedHotspot || isExplicitUserViaHotspot) &&
  (isHotspotAlreadyPlanned(sh.hotspot_ID) || automaticVenueConflict(hotspotId, sh) !== undefined)
) {
          logHotspotBucketTrace({
            hotspotId,
            hotspotName: String((sh as any).hotspot_name || ''),
            bucket: normalizedBucket,
            priority: hotspotPriority,
            currentTime,
            sourcePhaseActive: isIntercityNonDirectRoute && timeToSeconds(currentTime) < sourcePhaseEndSeconds,
            accepted: false,
            rejectionReason: 'duplicate_plan_scope',
          });
          if (hotspotId === 241) {
            traceHotspot241('rejected_duplicate_plan_scope', {
              pass,
              currentTime,
              bucket: normalizedBucket || null,
              priority: hotspotPriority,
            });
          }
          this.logHotspotCandidateEvaluation({
            routeId: route.itinerary_route_ID,
            hotspotId: Number(sh.hotspot_ID || 0),
            name: `hotspot_${Number(sh.hotspot_ID || 0)}`,
            matchedBucket: (sh as any).matched_bucket ?? null,
            priority: Number((sh as any).hotspot_priority ?? 0),
            isMustVisit: Number((sh as any).hotspot_priority ?? 0) > 0,
            distanceFromRoute: Number.isFinite(Number((sh as any).hotspot_distance))
              ? Number((sh as any).hotspot_distance)
              : null,
            openingTime: null,
            closingTime: null,
            visitTime: `${currentTime} - ${currentTime}`,
            isOpenAtVisitTime: false,
            selected: false,
            rejectedReasons: ['Rejected: duplicate'],
          });
          continue;
        }

        if (!useOrderedIntercitySightseeing && isIntercityNonDirectRoute) {
          const currentSecs = timeToSeconds(currentTime);
          let sourcePhaseActive =
            !shouldBypassSourcePhaseForMovementTransfer &&
            currentSecs < sourcePhaseEndSeconds;
        if (
  !preserveScopedHotspot &&
  enRoutePhaseStarted &&
  (
    normalizedBucket === 'source' ||
    normalizedBucket === 'source_fallback'
  )
) {
            this.logBookingRule({
              rule: 'PHASE_GUARD_REJECTED',
              quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
              planId,
              routeId: route.itinerary_route_ID,
              cycle: optimizationCycle,
              pass,
              hotspotId,
              name: String((sh as any).hotspot_name || ''),
              bucket: normalizedBucket,
              phaseRank: getPhaseRank(normalizedBucket),
              reason: 'source_blocked_after_en_route_started',
            });
            logHotspotBucketTrace({
              hotspotId,
              hotspotName: String((sh as any).hotspot_name || ''),
              bucket: normalizedBucket,
              priority: hotspotPriority,
              currentTime,
              sourcePhaseActive,
              accepted: false,
              rejectionReason: 'source_blocked_after_en_route_started',
            });
            continue;
          }
          if (sourcePhaseActive && !isSourcePhaseEligibleCandidate(sh) && !priorityApproachIds.has(hotspotId)) {
            const isPriorityDestinationPreemption =
              pass === PASS_STRICT &&
              priorityDestinationPreemption !== null &&
              Number(priorityDestinationPreemption.hotspot_ID || 0) === hotspotId &&
              !isHotspotAlreadyPlanned(hotspotId) &&
              hotspotRows.filter((row: any) =>
                Number(row?.itinerary_route_ID || 0) === Number(route.itinerary_route_ID || 0) &&
                Number(row?.item_type || 0) === 4,
              ).length === 0;

            if (isPriorityDestinationPreemption) {
              sourcePhaseActive = false;
              this.logBookingRule({
                rule: 'PRIORITY_DESTINATION_PREEMPTED_SOURCE_PHASE',
                quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
                planId,
                routeId: route.itinerary_route_ID,
                hotspotId,
                priority: hotspotPriority,
                reason: 'Unplanned priority-1 destination hotspot is tried before lower-priority source sightseeing so its operating window is preserved.',
              });
            } else if (pass === PASS_STRICT && shouldAdvanceToPostSourceCandidate(
              hotspotsToTry,
              hsIdx,
              isSourcePhaseEligibleCandidate,
              (candidate: any) => isHotspotAlreadyPlanned(Number(candidate?.hotspot_ID || 0)),
            )) {
              advanceSourcePhaseClock(secondsToTime(sourcePhaseEndSeconds));
              sourcePhaseActive = false;
              this.logBookingRule({
                rule: 'SOURCE_PHASE_ADVANCED_TO_POST_SOURCE_CANDIDATE',
                quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
                planId,
                routeId: route.itinerary_route_ID,
                cycle: optimizationCycle,
                pass,
                hotspotId,
                bucket: normalizedBucket,
                sourcePhaseEndTime: secondsToTime(sourcePhaseEndSeconds),
                reason: 'Strict source candidates are exhausted; continue with ordered movement/destination candidates.',
              });
            } else {
              if (hotspotId === 228 || hotspotId === 357) {
                this.logBookingRule({
                  rule: 'CHEEYAPPARA_REJECTED_BEFORE_VALARA',
                  quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
                  planId,
                  routeId: route.itinerary_route_ID,
                  cycle: optimizationCycle,
                  pass,
                  passType:
                    pass === PASS_STRICT
                      ? 'strict'
                      : (pass === PASS_FILLER_PRIMARY || pass === PASS_FILLER_SECONDARY)
                        ? 'filler'
                        : (pass === PASS_DEFERRED_PRIMARY || pass === PASS_DEFERRED_SECONDARY)
                          ? 'deferred'
                          : 'retry',
                  currentTime,
                  bucket: normalizedBucket,
                  priority: hotspotPriority,
                  reason: 'source_phase_gate_non_source_bucket',
                  rejectionSource: 'source_phase_gate',
                  valaraAlreadyAdded: isHotspotAlreadyPlanned(357),
                });
              }
              logHotspotBucketTrace({
                hotspotId,
                hotspotName: String((sh as any).hotspot_name || ''),
                bucket: normalizedBucket,
                priority: hotspotPriority,
                currentTime,
                sourcePhaseActive,
                accepted: false,
                rejectionReason: 'source_phase_gate_non_source_bucket',
              });
              if (hotspotId === 241) {
                traceHotspot241('rejected_source_phase_gate', {
                  pass,
                  currentTime,
                  sourcePhaseEnd: '12:00:00',
                  bucket: normalizedBucket || null,
                  priority: hotspotPriority,
                });
              }
              continue;
            }
          }
        }

 // PHP CUTOFF TIME PARITY (config.php):
 // $source_cutoff_time = '12:00:00' stop source hotspots after 12:00
 // $via_cutoff_time = '19:00:00' stop via hotspots after 19:00
 // $destination_cutoff_time = '21:00:00' stop destination hotspots after 21:00
 // PHP checks: if (strtotime($hotspot_siteseeing_travel_start_time) >= strtotime($xxx_cutoff_time)) break;
 // In Nest, currentTime is equivalent to $hotspot_siteseeing_travel_start_time
        {
          const currentSecs = timeToSeconds(currentTime);
 const sourceCutoffSecs = sourcePhaseEndSeconds;
 const viaCutoffSecs = timeToSeconds('19:00:00'); // 68400
 const destCutoffSecs = timeToSeconds('21:00:00'); // 75600
          let cutoffHit = false;
          const isSourceLikeBucket =
            normalizedBucket === 'source' ||
            normalizedBucket === 'source_fallback';

          const cutoffHotspotData = hotspotMap.get(hotspotId) as any;
          const cutoffHotspotType = String(
            cutoffHotspotData?.hotspot_type ||
            cutoffHotspotData?.hotspotType ||
            (sh as any).hotspot_type ||
            '',
          ).trim().toLowerCase();

          const isShoppingSpecialDayCandidate =
            (isArrivalDayRoute || isLastRoute) &&
            this.isShoppingHotspotType(cutoffHotspotType);
if (
  !preserveScopedHotspot &&
  isSourceLikeBucket &&
  !isShoppingSpecialDayCandidate &&
  shouldApplySourceHotspotCutoff &&
            currentSecs >= sourceCutoffSecs &&
            !allowSourceCutoffRetryBypass &&
            String(sourceCity || '').trim().toLowerCase() !==
              String(destinationCity || '').trim().toLowerCase() &&
            !hasOnlySourceFallbackCandidates
          ) {
            cutoffHit = true;
          }

         if (
  !preserveScopedHotspot &&
  bucket === 'via' &&
  currentSecs >= viaCutoffSecs
) {
  cutoffHit = true;
}

        if (
  !preserveScopedHotspot &&
  bucket === 'destination' &&
  currentSecs >= destCutoffSecs
) {
  cutoffHit = true;
}
          if (cutoffHit) {
            if (hotspotId === 228 || hotspotId === 357) {
              this.logBookingRule({
                rule: 'CHEEYAPPARA_REJECTED_BEFORE_VALARA',
                quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
                planId,
                routeId: route.itinerary_route_ID,
                cycle: optimizationCycle,
                pass,
                passType:
                  pass === PASS_STRICT
                    ? 'strict'
                    : (pass === PASS_FILLER_PRIMARY || pass === PASS_FILLER_SECONDARY)
                      ? 'filler'
                      : (pass === PASS_DEFERRED_PRIMARY || pass === PASS_DEFERRED_SECONDARY)
                        ? 'deferred'
                        : 'retry',
                currentTime,
                bucket: normalizedBucket,
                priority: hotspotPriority,
                reason: `php_${normalizedBucket || 'unknown'}_cutoff`,
                rejectionSource: 'source_cutoff_branch',
                valaraAlreadyAdded: isHotspotAlreadyPlanned(357),
              });
            }
            logHotspotBucketTrace({
              hotspotId,
              hotspotName: String((sh as any).hotspot_name || ''),
              bucket: normalizedBucket,
              priority: hotspotPriority,
              currentTime,
              sourcePhaseActive:
                isIntercityNonDirectRoute &&
                !shouldBypassSourcePhaseForMovementTransfer &&
                currentSecs < sourcePhaseEndSeconds,
              accepted: false,
              rejectionReason: `php_${normalizedBucket || 'unknown'}_cutoff`,
            });
            if (pass === PASS_STRICT && normalizedBucket === 'source' && !(isIntercityNonDirectRoute && currentSecs >= sourceCutoffSecs)) {
              sourceCutoffRejectedHotspotIds.add(hotspotId);
              queueRejectedHotspotForRetry(
                sh,
                `source_cutoff_breached_at:${currentTime}`,
              );
            }
            this.logBookingRule({
              rule: 'SOURCE_CUTOFF_PROOF',
              quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
              planId,
              routeId: route.itinerary_route_ID,
              cycle: optimizationCycle,
              pass,
              hotspotId,
              bucket: normalizedBucket,
              currentTime,
              cutoff: secondsToTime(sourceCutoffSecs),
              intercityNonDirect: isIntercityNonDirectRoute,
              rejected: true,
            });
            if (hotspotId === 241) {
              traceHotspot241('rejected_cutoff', {
                pass,
                currentTime,
                bucket: normalizedBucket || null,
                priority: hotspotPriority,
                allowSourceCutoffRetryBypass,
              });
            }
            this.logHotspotCandidateEvaluation({
              routeId: route.itinerary_route_ID,
              hotspotId: Number(sh.hotspot_ID || 0),
              name: `hotspot_${Number(sh.hotspot_ID || 0)}`,
              matchedBucket: bucket ?? null,
              priority: Number((sh as any).hotspot_priority ?? 0),
              isMustVisit: false,
              distanceFromRoute: null,
              openingTime: null,
              closingTime: null,
              visitTime: `${currentTime} - ${currentTime}`,
              isOpenAtVisitTime: false,
              selected: false,
              rejectedReasons: [`Rejected: PHP ${bucket}_cutoff_time breached (currentTime=${currentTime})`],
            });
            continue;
          }
        }

 // 2.a) Get hotspot details from pre-fetched map (NO DB QUERY)
        const hotspotData = hotspotMap.get(sh.hotspot_ID);
        if (!hotspotData) {
          logHotspotBucketTrace({
            hotspotId,
            hotspotName: String((sh as any).hotspot_name || ''),
            bucket: normalizedBucket,
            priority: hotspotPriority,
            currentTime,
            sourcePhaseActive: isIntercityNonDirectRoute && timeToSeconds(currentTime) < sourcePhaseEndSeconds,
            accepted: false,
            rejectionReason: 'hotspot_master_missing',
          });
          if (hotspotId === 241) {
            traceHotspot241('rejected_hotspot_master_missing', {
              pass,
              currentTime,
              bucket: normalizedBucket || null,
              priority: hotspotPriority,
            });
          }
          this.logHotspotCandidateEvaluation({
            routeId: route.itinerary_route_ID,
            hotspotId: Number(sh.hotspot_ID || 0),
            name: `hotspot_${Number(sh.hotspot_ID || 0)}`,
            matchedBucket: (sh as any).matched_bucket ?? null,
            priority: Number((sh as any).hotspot_priority ?? 0),
            isMustVisit: Number((sh as any).hotspot_priority ?? 0) > 0,
            distanceFromRoute: Number.isFinite(Number((sh as any).hotspot_distance))
              ? Number((sh as any).hotspot_distance)
              : null,
            openingTime: null,
            closingTime: null,
            visitTime: `${currentTime} - ${currentTime}`,
            isOpenAtVisitTime: false,
            selected: false,
            rejectedReasons: ['Rejected: hotspot master missing'],
          });
          continue;
        }

        const sameCityScheduledCount = countScheduledSameCityAutomaticHotspots();
        if (
          !isHotspotAlreadyPlanned(hotspotId) &&
          shouldDeferSameCityAutomaticCandidate({
            candidate: sh as any,
            context: sameCityRoutePolicyContext,
            config: sameCityHotspotPolicyConfig,
            scheduledCount: sameCityScheduledCount,
            softTarget: sameCityDailySoftTarget,
            isLocalCandidate: isSameCityAutomaticCandidate(sh),
          })
        ) {
          this.logBookingRule({
            rule: 'SAME_CITY_CAPACITY_TARGET_REACHED',
            quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
            planId,
            routeId: route.itinerary_route_ID,
            cityKey: sameCityRoutePolicyContext?.cityKey ?? null,
            cityDay: sameCityRoutePolicyContext?.cityDay ?? null,
            hotspotId,
            scheduledCount: sameCityScheduledCount,
            softTarget: sameCityDailySoftTarget,
            reason: 'Defer the feasible same-city automatic candidate so remaining capacity is not exhausted before the next city day.',
          });
          continue;
        }

        logHotspotBucketTrace({
          hotspotId,
          hotspotName: String((hotspotData as any)?.hotspot_name || (sh as any).hotspot_name || ''),
          bucket: normalizedBucket,
          priority: hotspotPriority,
          currentTime,
          sourcePhaseActive: isIntercityNonDirectRoute && timeToSeconds(currentTime) < sourcePhaseEndSeconds,
          accepted: true,
          rejectionReason: null,
        });
        if (isIntercityNonDirectRoute && normalizedBucket === 'en_route') {
          enRoutePhaseStarted = true;
        }
        this.logBookingRule({
          rule: 'HOTSPOT_ACCEPTED_ORDER_PROOF',
          quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
          planId,
          routeId: route.itinerary_route_ID,
          cycle: optimizationCycle,
          pass,
          acceptedIndex: hotspotRows.filter((r: any) => Number((r as any).itinerary_route_ID || 0) === Number(route.itinerary_route_ID || 0) && Number((r as any).item_type || 0) === 4).length + 1,
          hotspotId,
          name: String((hotspotData as any)?.hotspot_name || (sh as any).hotspot_name || ''),
          bucket: normalizedBucket,
          priority: hotspotPriority,
          phaseRank: getPhaseRank(normalizedBucket),
          currentTimeBefore: currentTime,
          currentTimeAfter: null,
          enRouteAlreadyScheduledBefore: (isIntercityNonDirectRoute && normalizedBucket !== 'en_route') ? enRoutePhaseStarted : (isIntercityNonDirectRoute ? false : false),
          enRouteAlreadyScheduledAfter: enRoutePhaseStarted,
          previousAcceptedHotspots: hotspotRows
            .filter((r: any) => Number((r as any).itinerary_route_ID || 0) === Number(route.itinerary_route_ID || 0) && Number((r as any).item_type || 0) === 4)
            .map((r: any) => Number((r as any).hotspot_ID || 0)),
        });

 // PHP parity: preserve full hotspot_location string for travel-type semantics.
        const hotspotLocationName =
          hotspotData.hotspot_location as string ||
          currentLocationName;

        const hotspotDuration =
          hotspotData.hotspot_duration || '01:00:00';

        const hotspotType = String(
          hotspotData.hotspot_type ||
          hotspotData.hotspotType ||
          '',
        ).trim().toLowerCase();

        const destCoords = {
          lat: Number(hotspotData.hotspot_latitude ?? 0),
          lon: Number(hotspotData.hotspot_longitude ?? 0),
        };

        const shoppingDayWindow = resolveShoppingDayWindow(
          hotspotType,
          currentTime,
          isLastRoute
            ? lastRouteArrivalDeadlineSeconds
            : latestNonHotelEndSeconds,
        );

        if (
          shoppingDayWindow.applies &&
          !shoppingDayWindow.allowed
        ) {
          this.logBookingRule({
            rule: 'SHOPPING_DAY_WINDOW_REJECTED',
            quoteId:
              (plan as any).quote_id ??
              (plan as any).quoteId ??
              (plan as any).quote_ID ??
              null,
            planId,
            routeId: route.itinerary_route_ID,
            hotspotId,
            hotspotType,
            isArrivalDay: isArrivalDayRoute,
            isDepartureDay: isLastRoute,
            arrivalTimeSeconds: shoppingArrivalTimeSeconds,
            departureTimeSeconds: shoppingDepartureTimeSeconds,
            availableFreeTimeSeconds:
              shoppingDayWindow.availableFreeTimeSeconds,
            reason: shoppingDayWindow.reason,
            branch: 'main_scheduling_loop',
          });

          this.logHotspotCandidateEvaluation({
            routeId: route.itinerary_route_ID,
            hotspotId,
            name: String(
              hotspotData.hotspot_name ||
              `hotspot_${hotspotId}`,
            ),
            matchedBucket: (sh as any).matched_bucket ?? null,
            priority: hotspotPriority,
            isMustVisit: hotspotPriority > 0,
            distanceFromRoute:
              Number.isFinite(
                Number((sh as any).hotspot_distance),
              )
                ? Number((sh as any).hotspot_distance)
                : null,
            openingTime: null,
            closingTime: null,
            visitTime: `${currentTime} - ${currentTime}`,
            isOpenAtVisitTime: false,
            selected: false,
            rejectedReasons: [
              `Rejected: ${shoppingDayWindow.reason}`,
            ],
          });

          continue;
        }

        const shoppingSchedulingStartTime =
          shoppingDayWindow.applies
            ? secondsToTime(
                wrapToDay(
                  shoppingDayWindow.schedulingStartSeconds,
                ),
              )
            : currentTime;

 // If this is the first hotspot and we don't have starting coords,
 // assume minimal travel time (starting near the first hotspot)
        if (useOrderedIntercitySightseeing && !this.hasUsableCoords(currentCoords)) {
          currentCoords = await this.resolvePlaceCoords(tx, currentLocationName, 'source');
          if (!this.hasUsableCoords(currentCoords)) continue;
        }
        if (!currentCoords) {
 // Set currentCoords to first hotspot location for subsequent calculations
          currentCoords = destCoords;
        }

        const sharedJsDay = route.itinerary_route_date
          ? new Date(route.itinerary_route_date).getDay()
          : 0;
        const sharedDayOfWeek = (sharedJsDay + 6) % 7;
        const timingSummary = this.getTimingWindowSummary(
          timingMap,
          sh.hotspot_ID,
          sharedDayOfWeek,
        );

        const scheduledRoadLeg = roadLeg?.(currentCoords, destCoords);
        const sharedFeasibility = await this.evaluateCandidateInsertion({
          scheduledTravelTime: scheduledRoadLeg?.travelTime,
          allowSplitSightseeingTravel: allowSplitSightseeingTravel && !(sh as any).isManualSelection && !(sh as any).isManual,
          reserveLunch,
          canFinishLunchHotelTransfer,
          tx,
          route,
          isLastRoute,
routeStartSeconds,
routeEndSeconds: getTransportDay1CandidateEndSeconds(
  Boolean((sh as any).isManualSelection),
),
currentTime: shoppingSchedulingStartTime,
          currentLocationName,
          currentCoords,
          destinationCoords: destCityCoords,
          dayOfWeek: sharedDayOfWeek,
          hotspotId,
          hotspotLocationName,
          hotspotDuration,
          hotspotCoords: destCoords,
          hotspotPriority: Number((sh as any).hotspot_priority ?? 0),
          timingMap,
          plan,
          destinationCity,
          lastRouteArrivalDeadlineSeconds,
         allowWaitUntilOpen:
  preserveScopedHotspot ||
  Number((sh as any).hotspot_priority ?? 0) > 0,
          rejectIfOutsideOperatingWindow: true,
          hotspotType,
        });

if (
  enforceTransportDay1LocalSightseeingCutoff &&
  !(sh as any).isManualSelection &&
  sharedFeasibility.feasible &&
  (
    sharedFeasibility.endSeconds === undefined ||
    sharedFeasibility.endSeconds > transportDay1AutoSightseeingEndSeconds
  )
) {
  this.logBookingRule({
    rule: 'TRANSPORT_DAY1_AUTO_SIGHTSEEING_5PM_REJECTED',
    planId,
    routeId: route.itinerary_route_ID,
    hotspotId,
    hotspotName: String(
      hotspotData.hotspot_name || (sh as any).hotspot_name || '',
    ),
    calculatedVisitEndSeconds: sharedFeasibility.endSeconds ?? null,
    cutoffSeconds: transportDay1AutoSightseeingEndSeconds,
    branch: 'main_scheduling_loop',
    reason: 'Automatically selected Day 1 sightseeing must finish by 5 PM.',
  });

  continue;
}

if (!sharedFeasibility.feasible) {
          if (hotspotId === 228 || hotspotId === 357) {
            this.logBookingRule({
              rule: 'CHEEYAPPARA_REJECTED_BEFORE_VALARA',
              quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
              planId,
              routeId: route.itinerary_route_ID,
              cycle: optimizationCycle,
              pass,
              passType:
                pass === PASS_STRICT
                  ? 'strict'
                  : (pass === PASS_FILLER_PRIMARY || pass === PASS_FILLER_SECONDARY)
                    ? 'filler'
                    : (pass === PASS_DEFERRED_PRIMARY || pass === PASS_DEFERRED_SECONDARY)
                      ? 'deferred'
                      : 'retry',
              currentTime,
              bucket: normalizedBucket,
              priority: hotspotPriority,
              reason: sharedFeasibility.reason || 'shared_feasibility_rejected',
              rejectionSource: 'shared_feasibility',
              valaraAlreadyAdded: isHotspotAlreadyPlanned(357),
            });
          }
          if (sharedFeasibility.rejectedByDayEndReturnCheck) {
            this.logBookingRule({
              rule: 'DAY_END_RETURN_CHECK_FAILED',
              quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
              planId,
              routeId: route.itinerary_route_ID,
              hotspotId,
              reason: sharedFeasibility.reason,
            });

            if (pass === PASS_FILLER_PRIMARY || pass === PASS_FILLER_SECONDARY) {
              this.logBookingRule({
                rule: 'ANCHOR_APPEND_GATE_RETURN_CHECK_FAILED',
                quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
                planId,
                routeId: route.itinerary_route_ID,
                hotspotId,
                reason: sharedFeasibility.reason,
              });
            }
          }

          if (pass === PASS_STRICT && isStageAPriority) {
            queueDeferredMustVisitHotspot(
              deferredPriorityHotspots,
              deferredPriorityHotspotIds,
              sh,
              pass,
              isStageAPriority,
            );

            if (sharedFeasibility.reason === 'outside_operating_hours_for_visit_window') {
              queueRejectedHotspotForRetry(
                sh,
                `outside_operating_window_shared_eval`,
              );
            }
          }

          if (pass === PASS_FILLER_PRIMARY || pass === PASS_FILLER_SECONDARY) {
            this.logBookingRule({
              rule: 'ANCHOR_APPEND_GATE_REJECTED',
              quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
              planId,
              routeId: route.itinerary_route_ID,
              hotspotId,
              reason: sharedFeasibility.reason || 'shared_feasibility_rejected',
            });

            this.logBookingRule({
              rule: 'FILLER_INSERTION_REJECTED',
              quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
              planId,
              routeId: route.itinerary_route_ID,
              hotspotId,
              reason: sharedFeasibility.reason || 'shared_feasibility_rejected',
            });
          }

          continue;
        }

        if (useOrderedIntercitySightseeing &&
            (sharedFeasibility.endSeconds == null ||
              !fitsIntercitySourceWindow(normalizedBucket, sharedFeasibility.endSeconds) ||
              !(await canFinishOrderedIntercityTransfer(sharedFeasibility.endSeconds, hotspotLocationName, destCoords)))) {
          this.logBookingRule({ rule: 'AUTOMATIC_INTERCITY_VISIT_TIME_REJECTED', planId,
            routeId: route.itinerary_route_ID, hotspotId, bucket: normalizedBucket,
            endSeconds: sharedFeasibility.endSeconds, sourceCutoffSeconds: INTERCITY_SOURCE_CUTOFF_SECONDS });
          continue;
        }

        if (!useOrderedIntercitySightseeing && sharedFeasibility.usedWaitUntilOpen && pass === PASS_STRICT && isStageAPriority) {
          if (
            enableProtectedStrictSlots &&
            optimizationCycle === 1 &&
            sharedFeasibility.startSeconds !== undefined &&
            sharedFeasibility.endSeconds !== undefined
          ) {
            if (!protectedStrictSlots.some((s) => s.hotspotId === hotspotId && s.routeId === Number(route.itinerary_route_ID || 0))) {
              protectedStrictSlots.push({
                hotspotId,
                routeId: Number(route.itinerary_route_ID || 0),
                startSeconds: sharedFeasibility.startSeconds,
                endSeconds: sharedFeasibility.endSeconds,
                sourceCandidate: sh,
                locked: true,
              });
            }

            this.logBookingRule({
              rule: 'STRICT_DEFERRED_TO_LATER_WINDOW',
              quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
              planId,
              routeId: route.itinerary_route_ID,
              hotspotId,
              resolvedStart: sharedFeasibility.timeAfterTravel,
              mode: 'protected_strict_slot_created',
            });
            continue;
          }

          if (!enableProtectedStrictSlots) {
            const waitGapSeconds = Number(sharedFeasibility.waitGapSeconds || 0);
            if (waitGapSeconds > LARGE_WAIT_DEFER_THRESHOLD_SECONDS) {
              queueDeferredMustVisitHotspot(
                deferredPriorityHotspots,
                deferredPriorityHotspotIds,
                sh,
                pass,
                isStageAPriority,
              );

              this.logBookingRule({
                rule: 'STRICT_DEFERRED_TO_LATER_WINDOW',
                quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
                planId,
                routeId: route.itinerary_route_ID,
                hotspotId,
                resolvedStart: sharedFeasibility.timeAfterTravel,
                waitGapMinutes: Math.floor(waitGapSeconds / 60),
                mode: 'intercity_deferred_without_protected_slot',
              });
              continue;
            }

            this.logBookingRule({
              rule: 'STRICT_DEFERRED_TO_LATER_WINDOW',
              quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
              planId,
              routeId: route.itinerary_route_ID,
              hotspotId,
              resolvedStart: sharedFeasibility.timeAfterTravel,
              waitGapMinutes: Math.floor(waitGapSeconds / 60),
              mode: 'intercity_wait_window_scheduled_now',
            });
          }

          this.logBookingRule({
            rule: 'STRICT_DEFERRED_TO_LATER_WINDOW',
            quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
            planId,
            routeId: route.itinerary_route_ID,
            hotspotId,
            resolvedStart: sharedFeasibility.timeAfterTravel,
          });
        }

        const timeAfterTravel = sharedFeasibility.timeAfterTravel || shoppingSchedulingStartTime;
        const timeAfterSightseeing = sharedFeasibility.timeAfterSightseeing || timeAfterTravel;

        if (hotspotId === 228 || hotspotId === 357) {
          this.logBookingRule({
            rule: 'VALARA_CHEEYAPPARA_ACCEPT_ATTEMPT',
            quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
            planId,
            routeId: route.itinerary_route_ID,
            cycle: optimizationCycle,
            pass,
            passType:
              pass === PASS_STRICT
                ? 'strict'
                : (pass === PASS_FILLER_PRIMARY || pass === PASS_FILLER_SECONDARY)
                  ? 'filler'
                  : (pass === PASS_DEFERRED_PRIMARY || pass === PASS_DEFERRED_SECONDARY)
                    ? 'deferred'
                    : 'retry',
            hotspotId,
            name: String((hotspotData as any)?.hotspot_name || (sh as any).hotspot_name || ''),
            bucket: normalizedBucket,
            priority: hotspotPriority,
            currentTimeBefore: currentTime,
            currentLocationName,
            sourceCity: String(sourceCity || ''),
            destinationCity: String(destinationCity || ''),
            reason: 'about_to_push_hotspot_row',
            previousAcceptedHotspots: Array.from(addedHotspotIds.values()),
          });
        }

        if (pass === PASS_FILLER_PRIMARY || pass === PASS_FILLER_SECONDARY) {
          const anchorGapFeasibility = await this.evaluateAnchorGapInsertion(
            tx,
            hotspotRows,
            hotspotMap,
            Number(route.itinerary_route_ID || 0),
            routeStartSeconds,
            routeEndSeconds,
            shoppingSchedulingStartTime,
            hotspotLocationName,
            destCoords,
            Number(sharedFeasibility.endSeconds || timeToSeconds(timeAfterSightseeing)),
            enableProtectedStrictSlots ? protectedStrictSlots : undefined,
          );

          if (!anchorGapFeasibility.feasible) {
            if (positiveCorridorHotspots.some((h: any) => Number(h?.hotspot_ID || 0) === hotspotId)) {
              resolvedPositiveCorridorIds.add(hotspotId);
              this.logBookingRule({
                rule: 'POSITIVE_CORRIDOR_RESOLVED_BY_REJECTION',
                quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
                planId,
                routeId: route.itinerary_route_ID,
                hotspotId,
                reason: anchorGapFeasibility.reason || 'anchor_append_gate_rejected',
              });
            }
            if (anchorGapFeasibility.reason === 'next_anchor_timing_broken') {
              this.logBookingRule({
                rule: 'ANCHOR_APPEND_GATE_NEXT_POINT_BROKEN',
                quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
                planId,
                routeId: route.itinerary_route_ID,
                hotspotId,
                nextAnchorHotspotId: anchorGapFeasibility.nextAnchorHotspotId,
                nextAnchorStartTime: anchorGapFeasibility.nextAnchorStartSeconds !== undefined
                  ? secondsToTime(wrapToDay(anchorGapFeasibility.nextAnchorStartSeconds))
                  : null,
                projectedArrivalAtNextAnchor: anchorGapFeasibility.arrivalAtNextAnchorSeconds !== undefined
                  ? secondsToTime(wrapToDay(anchorGapFeasibility.arrivalAtNextAnchorSeconds))
                  : null,
              });
            }

            this.logBookingRule({
              rule: 'ANCHOR_APPEND_GATE_REJECTED',
              quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
              planId,
              routeId: route.itinerary_route_ID,
              hotspotId,
              reason: anchorGapFeasibility.reason || 'anchor_append_gate_rejected',
            });

            this.logBookingRule({
              rule: 'FILLER_INSERTION_REJECTED',
              quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
              planId,
              routeId: route.itinerary_route_ID,
              hotspotId,
              reason: anchorGapFeasibility.reason || 'anchor_append_gate_rejected',
            });
            continue;
          }
        }

        if (isFillerPass && scheduledRoadLeg && sharedFeasibility.usedWaitUntilOpen &&
            this.canonicalCityKey(sourceCity) === this.canonicalCityKey(destinationCity) &&
            !protectedStrictSlots.length && !this.isShoppingHotspotType(hotspotType)) {
          const later = hotspotsToTry.slice(hsIdx + 1).filter(candidate => {
            const id = candidate.hotspot_ID;
            if (id === hotspotId || isHotspotAlreadyPlanned(id) || directionBucket(candidate) !== directionBucket(sh) ||
                reservedExplicitViaIdToRoute.has(id) || automaticVenueConflict(id, candidate) ||
                findReviewedSightseeingAlias(id, [hotspotId]) ||
                this.isShoppingHotspotType(String(hotspotMap.get(id)?.hotspot_type || ''))) return false;
            return !shouldDeferSameCityAutomaticCandidate({ candidate: sh, context: sameCityRoutePolicyContext,
              config: sameCityHotspotPolicyConfig, scheduledCount: sameCityScheduledCount + Number(isSameCityAutomaticCandidate(candidate)),
              softTarget: sameCityDailySoftTarget, isLocalCandidate: isSameCityAutomaticCandidate(sh) });
          });
          const extra = await visitDuringOpeningWait(later, sh,
            { time: currentTime, location: currentLocationName, coords: currentCoords }, timeAfterSightseeing, projectRoadVisit);
          if (extra) {
            // Re-enter the normal admission and persistence path for both visits.
            hotspotsToTry = [...hotspotsToTry];
            hotspotsToTry.splice(hotspotsToTry.indexOf(extra, hsIdx + 1), 1);
            hotspotsToTry.splice(hsIdx, 0, extra);
            this.logBookingRule({ rule: 'TRY_VISIT_DURING_OPENING_WAIT', planId, routeId: route.itinerary_route_ID,
              hotspotId: extra.hotspot_ID, waitingForId: hotspotId, preservedStart: timeAfterTravel, preservedEnd: timeAfterSightseeing });
            hsIdx--;
            continue;
          }
        }
        distanceCalcCount++;

        if (tracePhpIncludeFlow) {
 console.log('[PHP_INCLUDE_TRACE_CANDIDATE]', JSON.stringify({
            routeId: route.itinerary_route_ID,
            dayMode: 'normal_multi_pass',
            hotspotId: Number(sh.hotspot_ID || 0),
            bucket: (sh as any).matched_bucket ?? null,
            priority: Number((sh as any).hotspot_priority ?? 0),
            pass,
            gateCurrentTime: currentTime,
            gateTravelStart: timeAfterTravel,
            gateVisitEnd: timeAfterSightseeing,
            routeEndTime,
            phpGates: [
              'duplicate_plan_scope',
              'bucket_cutoff',
              'shared_feasibility_gate',
            ],
          }));
        }

     if (
  (!preserveScopedHotspot || isExplicitUserViaHotspot) &&
  rejectDuplicatePlanHotspot(hotspotId, {
    routeId: Number(
      route.itinerary_route_ID || 0,
    ),
    routeDay: Number(
      (route as any).no_of_days ||
      routeIndex ||
      0,
    ),
    sourceCity,
    destinationCity,
    branch: 'main_scheduling_loop',
    selection: sh,
    hotspotName: String(
      (hotspotData as any)?.hotspot_name ||
      (sh as any)?.hotspot_name ||
      '',
    ),
  })
) {
  continue;
}
 // 2.c) Build TRAVEL SEGMENT (item_type = 3)
 // PHP BEHAVIOR: Travel and Visit segments share the SAME hotspot_order
        const currentOrder = order;

        const isEarlyArrivalHotelDeparture =
          (isHotelPreferenceEarlyArrival || isVehicleHotelRestEarlyArrival) &&
          lastAddedHotspotId === null;
        let travelStartTime = sharedFeasibility.lunchTravelStartTime || shoppingSchedulingStartTime;
        let alignedDepartureFromHotel = false;

        if (
          isEarlyArrivalHotelDeparture &&
          !sharedFeasibility.lunchSplitTravel &&
          sharedFeasibility.startSeconds !== undefined &&
          sharedFeasibility.travelTimeToHotspot
        ) {
          const travelDurationSeconds = timeToSeconds(sharedFeasibility.travelTimeToHotspot);
          const currentAbsoluteSeconds = this.toAbsoluteSecondsForRoute(shoppingSchedulingStartTime, routeStartSeconds);
          const desiredDepartureSeconds = sharedFeasibility.startSeconds - travelDurationSeconds;

          if (desiredDepartureSeconds > currentAbsoluteSeconds &&
              (!reserveLunch || !overlapsLunch(desiredDepartureSeconds, sharedFeasibility.startSeconds))) {
            travelStartTime = secondsToTime(wrapToDay(desiredDepartureSeconds));
            alignedDepartureFromHotel = true;

            const hotelWaitSeconds = desiredDepartureSeconds - currentAbsoluteSeconds;
            if (hotelWaitSeconds >= FREE_TIME_THRESHOLD_SECONDS) {
              const hotelWaitRow = this.buildFreeTimeBreakRow({
                planId,
                routeId: route.itinerary_route_ID,
                order: currentOrder,
                startTime: currentTime,
                endTime: travelStartTime,
                userId: createdByUserId,
              });
              hotelWaitRow.via_location_name =
                `Wait at ${currentLocationName} before ${hotspotLocationName} opens`;
              hotspotRows.push(hotelWaitRow);

              this.logBookingRule({
                rule: 'EARLY_ARRIVAL_HOTEL_DEPARTURE_ALIGNED_TO_OPENING',
                quoteId:
                  (plan as any).quote_id ??
                  (plan as any).quoteId ??
                  (plan as any).quote_ID ??
                  null,
                planId,
                routeId: route.itinerary_route_ID,
                hotspotId,
                sourceLocationName: currentLocationName,
                destinationLocationName: hotspotLocationName,
                departureTime: travelStartTime,
                arrivalTime: sharedFeasibility.timeAfterTravel,
                waitMinutes: Math.floor(hotelWaitSeconds / 60),
              });
            }
          }
        }

        if (
          suppressHotelInsertionUntilEndOfDay &&
          this.normalizeCityName(hotspotLocationName) === 'hotel'
        ) {
          this.logBookingRule({
            rule: 'HOTEL_SEGMENT_SUPPRESSED_IN_HOTSPOT_LOOP',
            quoteId:
              (plan as any).quote_id ??
              (plan as any).quoteId ??
              (plan as any).quote_ID ??
              null,
            planId,
            routeId: route.itinerary_route_ID,
            hotspotId: sh.hotspot_ID,
            hotspotLocationName,
              reason:
                'Arrival policy requires sightseeing first: suppress hotel insertion during hotspot scheduling.',
          });
          continue;
        }

        const travelLocationType = this.getTravelLocationType(
          currentLocationName,
          hotspotLocationName,
        );
        const { row: travelRow, nextTime: tToHotspot } =
          await this.travelBuilder.buildTravelSegment(tx, {
            planId,
            routeId: route.itinerary_route_ID,
 order: currentOrder, // Use current order without incrementing
 item_type: 3, // Site Seeing Traveling
            travelLocationType,
            startTime: travelStartTime,
            userId: createdByUserId,
            sourceLocationName: currentLocationName,
            destinationLocationName: hotspotLocationName,
 hotspotId: sh.hotspot_ID, // PHP sets hotspot_ID for item_type=3
            scheduledRoadLeg,
            fromHotspotId: lastAddedHotspotId ?? undefined,
 sourceCoords: currentCoords, // Use current location coordinates
            destCoords: destCoords,
          });

        const normalizedTravelRow = this.dataAccessService.normalizeTravelRowDistance(
          travelRow, currentLocationName, hotspotLocationName,
        );
        const split = sharedFeasibility.lunchSplitTravel;
        if (split) {
          const measured = timeToSeconds(TimeConverter.toTimeString(normalizedTravelRow.hotspot_traveling_time));
          const buffer = normalizedTravelRow.itinerary_travel_type_buffer_time == null ? 0 :
            timeToSeconds(TimeConverter.toTimeString(normalizedTravelRow.itinerary_travel_type_buffer_time));
          const actualStart = this.toAbsoluteSecondsForRoute(travelStartTime, routeStartSeconds);
          const parts = actualStart === split.start && measured === split.travel && buffer === 0 &&
            this.toAbsoluteSecondsForRoute(tToHotspot, routeStartSeconds) === actualStart + measured &&
            Number(normalizedTravelRow.hotspot_travelling_distance) > 0.1
            ? splitLunchFinalTransfer(actualStart, actualStart + measured,
                Number(sharedFeasibility.startSeconds), measured, 0,
                Number(normalizedTravelRow.hotspot_travelling_distance)) : null;
          if (!parts) {
            throw new ItineraryLunchConflict(`Unable to verify lunch-split sightseeing travel on route ${route.itinerary_route_ID}. Rebuild the route.`);
          }
          normalizedTravelRow.hotspot_end_time = TimeConverter.toDate(secondsToTime(wrapToDay(parts[1].end)));
          lunchSplitSightseeingRows.set(normalizedTravelRow, parts);
          currentTime = secondsToTime(wrapToDay(parts[1].end));
        } else {
          currentTime = tToHotspot;
        }
        hotspotRows.push(normalizedTravelRow);

        const gapBeforeVisitSeconds = alignedDepartureFromHotel
          ? 0
          : Math.max(0, timeToSeconds(timeAfterTravel) - timeToSeconds(currentTime));
        if (gapBeforeVisitSeconds >= FREE_TIME_THRESHOLD_SECONDS) {
          const freeTimeRow = this.buildFreeTimeBreakRow({
            planId,
            routeId: route.itinerary_route_ID,
            order: currentOrder,
            startTime: currentTime,
            endTime: timeAfterTravel,
            userId: createdByUserId,
          });
          hotspotRows.push(freeTimeRow);
          this.logBookingRule({
            rule: 'FREE_TIME_INSERTED_WAITING_WINDOW',
            quoteId:
              (plan as any).quote_id ??
              (plan as any).quoteId ??
              (plan as any).quote_ID ??
              null,
            planId,
            routeId: route.itinerary_route_ID,
            hotspotId: sh.hotspot_ID,
            reason: 'No feasible hotspot during waiting window after travel; inserted explicit free-time segment.',
            gapStart: currentTime,
            gapEnd: timeAfterTravel,
            gapMinutes: Math.floor(gapBeforeVisitSeconds / 60),
          });
          currentTime = timeAfterTravel;
        }

 // If hotspot opens later than travel arrival, wait at location before visit.
        if (timeToSeconds(timeAfterTravel) > timeToSeconds(currentTime)) {
          currentTime = timeAfterTravel;
        }
        currentLocationName = hotspotLocationName;
 currentCoords = destCoords; // Update to hotspot coordinates

 // 2.d) Build HOTSPOT STAY SEGMENT (item_type = 4)
        const { row: hotspotRow, nextTime: tAfterHotspot } =
          await this.hotspotBuilder.build(tx, {
            planId,
            routeId: route.itinerary_route_ID,
 order: currentOrder, // Use same order as travel segment
            hotspotId: sh.hotspot_ID,
            selection: sh as any,
            startTime: currentTime,
            userId: createdByUserId,
            totalAdult: plan.total_adult,
            totalChildren: plan.total_children,
            totalInfants: plan.total_infants,
            nationality: plan.nationality,
            itineraryPreference: plan.itinerary_preference,
            isConflict: false,
            conflictReason: '',
          });

          hotspotRows.push(hotspotRow);
          if (options?.acceptedVisits) {
            const area = normalizedBucket === 'destination' ? 'at the destination' :
              normalizedBucket === 'source' ? 'in the departure area' : 'along the route';
            const why = isExplicitUserViaHotspot ? 'You selected this stop on the via route.' :
              preserveScopedHotspot ? 'The edit kept this previously scheduled visit.' :
              pass === PASS_STRICT ? 'DVi placed this priority stop ' + area + ' before looking for extra visits.' :
              (pass === PASS_FILLER_PRIMARY || pass === PASS_FILLER_SECONDARY) ?
                'This stop ' + area + ' fit the time left after priority visits.' :
              (pass === PASS_DEFERRED_PRIMARY || pass === PASS_DEFERRED_SECONDARY) ?
                'DVi reconsidered this stop ' + area + ' after scheduling the earlier visits.' :
                'This stop ' + area + ' fit on a later scheduling pass.';
            options.acceptedVisits.set(route.itinerary_route_ID + '/' + hotspotId, why +
              (sharedFeasibility.usedWaitUntilOpen ? ' The schedule allows time for the venue to open.' : ''));
          }
          if (returnDecision.detour) {
            returnDetourKm += returnDecision.detour.extraKm;
            returnDetourSeconds += returnDecision.detour.extraSeconds;
          }
          if (positiveCorridorHotspots.some((h: any) => Number(h?.hotspot_ID || 0) === hotspotId)) {
            resolvedPositiveCorridorIds.add(hotspotId);
          }
        if (
          isIntercityNonDirectRoute &&
          isOptionalCorridorCandidate &&
          unresolvedPositiveCorridorIds.length === 0
        ) {
          this.logBookingRule({
            rule: 'OPTIONAL_CORRIDOR_ALLOWED_AFTER_POSITIVE',
            quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
            planId,
            routeId: route.itinerary_route_ID,
            cycle: optimizationCycle,
            pass,
            positiveResolvedIds: Array.from(resolvedPositiveCorridorIds.values()),
            optionalHotspotId: hotspotId,
          });
        }
        if (hotspotId === 228 || hotspotId === 357) {
          this.logBookingRule({
            rule: 'VALARA_CHEEYAPPARA_ACCEPTED',
            quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
            planId,
            routeId: route.itinerary_route_ID,
            cycle: optimizationCycle,
            pass,
            passType:
              pass === PASS_STRICT
                ? 'strict'
                : (pass === PASS_FILLER_PRIMARY || pass === PASS_FILLER_SECONDARY)
                  ? 'filler'
                  : (pass === PASS_DEFERRED_PRIMARY || pass === PASS_DEFERRED_SECONDARY)
                    ? 'deferred'
                    : 'retry',
            hotspotId,
            name: String((hotspotData as any)?.hotspot_name || (sh as any).hotspot_name || ''),
            bucket: normalizedBucket,
            priority: hotspotPriority,
            currentTimeBefore: timeAfterTravel,
            currentTimeAfter: tAfterHotspot,
            insertedBy: 'main_candidate_loop',
            addedHotspotIds: Array.from(addedHotspotIds.values()).concat([hotspotId]),
          });
        }

 // Mark this hotspot as added to prevent duplicates in subsequent routes
        commitIntercityPhase(sh);
        markHotspotAsPlanned(hotspotId);
        if (carryForwardHotspots.some((h) => Number((h as any).hotspot_ID || 0) === hotspotId)) {
          carryForwardHotspots = carryForwardHotspots.filter((h) => Number((h as any).hotspot_ID || 0) !== hotspotId);
          this.logBookingRule({
            rule: 'STRICT_CARRY_FORWARD_CONSUMED',
            quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
            planId,
            routeId: route.itinerary_route_ID,
            consumedHotspotIds: [hotspotId],
            reason: 'Carried strict hotspot scheduled successfully and removed from in-memory queue.',
          });
        }
 lastAddedHotspotId = hotspotId; // Update for next hotspot-to-hotspot travel segment

 // NOW increment order after both travel and visit are added
        order++;

        currentTime = tAfterHotspot;
 // currentLocationName remains at the hotspot.

 // PHP parity: adjusted route hotspot end time is computed once per route.
 // Do not dynamically relax/recompute cutoff after each hotspot.

 // Lunch reservation is persisted after scheduling.

 // 2.d) PARKING CHARGE ROWS for this hotspot (one per vendor vehicle)
        const parkingRowsForHotspot = await this.parkingBuilder.buildForHotspot(tx, {
          planId,
          routeId: route.itinerary_route_ID,
          hotspotId: sh.hotspot_ID,
          userId: createdByUserId,
        });

        if (parkingRowsForHotspot && parkingRowsForHotspot.length > 0) {
          parkingRows.push(...parkingRowsForHotspot);
        }

        addedInLastPass = true;
        addedInCurrentCycle = true;

        if (pass === PASS_FILLER_PRIMARY || pass === PASS_FILLER_SECONDARY) {
          this.logBookingRule({
            rule: 'ANCHOR_APPEND_GATE_ACCEPTED',
            quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
            planId,
            routeId: route.itinerary_route_ID,
            hotspotId,
            startTime: timeAfterTravel,
            endTime: timeAfterSightseeing,
          });

          this.logBookingRule({
            rule: 'FILLER_INSERTION_ACCEPTED',
            quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
            planId,
            routeId: route.itinerary_route_ID,
            hotspotId,
            startTime: timeAfterTravel,
            endTime: timeAfterSightseeing,
          });
        }

        this.logHotspotCandidateEvaluation({
          routeId: route.itinerary_route_ID,
          hotspotId: Number(sh.hotspot_ID || 0),
          name: String(hotspotData.hotspot_location || `hotspot_${Number(sh.hotspot_ID || 0)}`),
          matchedBucket: (sh as any).matched_bucket ?? null,
          priority: Number((sh as any).hotspot_priority ?? 0),
          isMustVisit: Number((sh as any).hotspot_priority ?? 0) > 0,
          distanceFromRoute: Number.isFinite(Number((sh as any).hotspot_distance))
            ? Number((sh as any).hotspot_distance)
            : null,
          openingTime: timingSummary.openingTime,
          closingTime: timingSummary.closingTime,
          visitTime: `${timeAfterTravel} - ${timeAfterSightseeing}`,
          isOpenAtVisitTime: true,
          selected: true,
          rejectedReasons: [],
        });
      }

 // End of hotspot scheduling loop
      pass++;
 } // End of pass loop for this optimization cycle

      if (useOrderedIntercitySightseeing) break;

      if (enableProtectedStrictSlots && optimizationCycle === 2 && protectedStrictSlots.length > 0) {
        const routeIdNum = Number(route.itinerary_route_ID || 0);
        const pendingSlots = [...protectedStrictSlots]
          .filter((slot) => slot.routeId === routeIdNum)
          .sort((a, b) => a.startSeconds - b.startSeconds);

        for (const slot of pendingSlots) {
          if (isHotspotAlreadyPlanned(slot.hotspotId)) {
            continue;
          }

          const strictSource = slot.sourceCandidate || strictPassHotspots.find((s) => Number((s as any).hotspot_ID || 0) === slot.hotspotId);
          if (!strictSource) {
            continue;
          }

          const hotspotData = hotspotMap.get(slot.hotspotId);
          if (!hotspotData) {
            continue;
          }

          const hotspotLocationName = String((hotspotData as any).hotspot_location || currentLocationName);
          const destCoords = {
            lat: Number((hotspotData as any).hotspot_latitude ?? 0),
            lon: Number((hotspotData as any).hotspot_longitude ?? 0),
          };

          const strictSlotRoadLeg = roadLeg?.(currentCoords, destCoords);
          const travelTime = strictSlotRoadLeg?.travelTime ?? await this.calculateTravelTimeWithCoords(
            tx, currentLocationName, hotspotLocationName, currentCoords, destCoords,
          );
          const travelSeconds = timeToSeconds(travelTime);
          const currentAbsSeconds = this.toAbsoluteSecondsForRoute(currentTime, routeStartSeconds);
          const lunchSafeTravelStart = reserveLunch && overlapsLunch(currentAbsSeconds, currentAbsSeconds + travelSeconds)
            ? LUNCH_END_SECONDS : currentAbsSeconds;
          const arrivalSeconds = lunchSafeTravelStart + travelSeconds;

          if ((reserveLunch && overlapsLunch(slot.startSeconds, slot.endSeconds)) || arrivalSeconds > slot.startSeconds || slot.endSeconds > routeEndSeconds) {
            continue;
          }
          if (!(await canFinishLunchHotelTransfer(slot.endSeconds, hotspotLocationName, destCoords))) {
            this.logBookingRule({ rule: 'LUNCH_FINAL_TRANSFER_RESERVATION_REJECTED', planId,
              routeId: route.itinerary_route_ID, hotspotId: slot.hotspotId, branch: 'protected_strict_slot_repair' });
            continue;
          }

          if (
            rejectDuplicatePlanHotspot(slot.hotspotId, {
              routeId: Number(route.itinerary_route_ID || 0),
              routeDay: Number((route as any).no_of_days || routeIndex || 0),
              sourceCity,
              destinationCity,
              branch: 'protected_strict_slot_repair',
              selection: strictSource,
              hotspotName: String((hotspotData as any)?.hotspot_name || ''),
            })
          ) {
            continue;
          }

          const currentOrder = order;
          const isEarlyArrivalHotelDeparture =
            (isHotelPreferenceEarlyArrival || isVehicleHotelRestEarlyArrival) &&
            lastAddedHotspotId === null;
          let travelStartTime = reserveLunch ? secondsToTime(wrapToDay(lunchSafeTravelStart)) : currentTime;
          let alignedDepartureFromHotel = false;

          if (isEarlyArrivalHotelDeparture) {
            const desiredDepartureSeconds = slot.startSeconds - travelSeconds;
            if (desiredDepartureSeconds > lunchSafeTravelStart &&
                (!reserveLunch || !overlapsLunch(desiredDepartureSeconds, slot.startSeconds))) {
              travelStartTime = secondsToTime(wrapToDay(desiredDepartureSeconds));
              alignedDepartureFromHotel = true;

              const hotelWaitSeconds = desiredDepartureSeconds - currentAbsSeconds;
              if (hotelWaitSeconds >= FREE_TIME_THRESHOLD_SECONDS) {
                const hotelWaitRow = this.buildFreeTimeBreakRow({
                  planId,
                  routeId: route.itinerary_route_ID,
                  order: currentOrder,
                  startTime: currentTime,
                  endTime: travelStartTime,
                  userId: createdByUserId,
                });
                hotelWaitRow.via_location_name =
                  `Wait at ${currentLocationName} before ${hotspotLocationName} opens`;
                hotspotRows.push(hotelWaitRow);
              }
            }
          }
          const travelLocationType = this.getTravelLocationType(currentLocationName, hotspotLocationName);
          const { row: routeTravelRow } = await this.travelBuilder.buildTravelSegment(tx, {
            planId,
            routeId: route.itinerary_route_ID,
            order: currentOrder,
            item_type: 3,
            travelLocationType,
            startTime: travelStartTime,
            userId: createdByUserId,
            sourceLocationName: currentLocationName,
            destinationLocationName: hotspotLocationName,
            hotspotId: slot.hotspotId,
            scheduledRoadLeg: strictSlotRoadLeg,
            fromHotspotId: lastAddedHotspotId ?? undefined,
            sourceCoords: currentCoords,
            destCoords,
          });
          hotspotRows.push(routeTravelRow);

          const alignStartTime = secondsToTime(slot.startSeconds);
          if (!alignedDepartureFromHotel && arrivalSeconds < slot.startSeconds) {
            const travelEnd = secondsToTime(arrivalSeconds);
            const waitGapSeconds = slot.startSeconds - arrivalSeconds;
            if (waitGapSeconds >= FREE_TIME_THRESHOLD_SECONDS) {
              hotspotRows.push(
                this.buildFreeTimeBreakRow({
                  planId,
                  routeId: route.itinerary_route_ID,
                  order: currentOrder,
                  startTime: travelEnd,
                  endTime: alignStartTime,
                  userId: createdByUserId,
                }),
              );
            }
          }

          currentTime = alignStartTime;

          const { row: strictRow } = await this.hotspotBuilder.build(tx, {
            planId,
            routeId: route.itinerary_route_ID,
            order: currentOrder,
            hotspotId: slot.hotspotId,
            selection: selectedHotspots.find(h => Number(h.hotspot_ID) === slot.hotspotId) as any,
            startTime: alignStartTime,
            userId: createdByUserId,
            totalAdult: plan.total_adult,
            totalChildren: plan.total_children,
            totalInfants: plan.total_infants,
            nationality: plan.nationality,
            itineraryPreference: plan.itinerary_preference,
            isConflict: false,
            conflictReason: '',
          });

          hotspotRows.push(strictRow);
          markHotspotAsPlanned(slot.hotspotId);
          lastAddedHotspotId = slot.hotspotId;
          order = currentOrder + 1;
          currentTime = secondsToTime(slot.endSeconds);
          currentLocationName = hotspotLocationName;
          currentCoords = destCoords;
          addedInCurrentCycle = true;

          const protectedSlotParkingRows = await this.parkingBuilder.buildForHotspot(tx, {
            planId,
            routeId: route.itinerary_route_ID,
            hotspotId: slot.hotspotId,
            userId: createdByUserId,
          });
          if (protectedSlotParkingRows && protectedSlotParkingRows.length > 0) {
            parkingRows.push(...protectedSlotParkingRows);
            this.logBookingRule({
              rule: 'PROTECTED_STRICT_SLOT_PARKING_ADDED',
              quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
              planId,
              routeId: route.itinerary_route_ID,
              hotspotId: slot.hotspotId,
              parkingRowCount: protectedSlotParkingRows.length,
            });
          }

          options?.acceptedVisits?.set(route.itinerary_route_ID + '/' + slot.hotspotId,
            'DVi reserved this time for a priority visit before filling the remaining gaps.');
          this.logBookingRule({
            rule: 'PROTECTED_STRICT_SLOT_INSERTED',
            quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
            planId,
            routeId: route.itinerary_route_ID,
            hotspotId: slot.hotspotId,
            slotStartSeconds: slot.startSeconds,
            slotEndSeconds: slot.endSeconds,
            mode: 'protected_slot_inserted_cycle2',
          });
        }
      }

      const unscheduledStrictIds = Array.from(strictHotspotIdSet.values()).filter((id) =>
        !isHotspotAlreadyPlanned(id) && !directionRejectedIds.has(id));
      const remainingFillerHotspotIds = (fillerHotspots as Array<SelectedHotspot>)
        .map((h) => Number((h as any).hotspot_ID || 0))
        .filter((id) => id > 0 && !isHotspotAlreadyPlanned(id));

      if (viaSelectedIds.length === 0 && isCycle4GapFillRoute && optimizationCycle === MAX_SCHEDULER_OPTIMIZATION_CYCLES) {
        const jsDayForGapFill = route.itinerary_route_date
          ? new Date(route.itinerary_route_date).getDay()
          : 0;
        const dayOfWeekForGapFill = (jsDayForGapFill + 6) % 7;

        const blockedGapFillCandidates = findIneligibleSameCityGapFillCandidates({
          routeId: route.itinerary_route_ID,
          candidates: selectedHotspots,
          allHotspots,
          contexts: sameCityRoutePolicyContexts,
          config: sameCityHotspotPolicyConfig,
          protectedHotspotIds: protectedScopedHotspotIds,
          routeOnlyHotspotIdsByRoute,
          priorityLimitsByRoute,
          hotspotLocationMatchesCity: (location, cityKey) =>
            this.hotspotLocationMatchesCity(location, cityKey),
        });

        const persistedRouteRows = await (tx as any).dvi_itinerary_route_hotspot_details.findMany({
          where: {
            itinerary_plan_ID: planId,
            itinerary_route_ID: route.itinerary_route_ID,
            item_type: 4,
            status: 1,
            deleted: 0,
          },
          select: { hotspot_ID: true },
        });

        const persistedRouteHotspotIds = new Set<number>(
          persistedRouteRows
            .map((row: any) => Number(row.hotspot_ID || 0))
            .filter((id: number) => id > 0),
        );

        const generatedRouteHotspotIds = new Set<number>();
        for (const row of hotspotRows as Array<any>) {
          if (Number(row?.itinerary_route_ID || 0) !== Number(route.itinerary_route_ID || 0)) continue;
          if (Number(row?.item_type || 0) !== 4) continue;
          const id = Number(row?.hotspot_ID || 0);
          if (id > 0) {
            generatedRouteHotspotIds.add(id);
          }
        }

        const routePlannedHotspotIds = new Set([...persistedRouteHotspotIds, ...generatedRouteHotspotIds]);
        const fallbackRouteHotspotIds = freshScopedRebuild ? generatedRouteHotspotIds : routePlannedHotspotIds;
        const cycle4PrefilterRejects: Array<{ hotspotId: number; reason: string }> = [];

        const normalCandidateIds = new Set(selectedHotspots.map(({ hotspot_ID }) => Number(hotspot_ID)));
        // The priority band can be empty when its first choice is already assigned to another day.
        const fallbackCandidates = canTrySameCityFallback && !fallbackRouteHotspotIds.size
          ? [...sameCityFallback.values()].filter(({ hotspot_ID }) => {
            const id = Number(hotspot_ID);
            return !normalCandidateIds.has(id) && !savedHotspotIds.has(id) && !reservedHotspotIds.has(id) &&
              !unavailableSameCityHotspotIds.has(id) && !findReviewedSightseeingAlias(id, savedHotspotIds) &&
              !options?.omitOptionalHotspotsByRoute?.get(route.itinerary_route_ID)?.has(id);
          }).sort((a, b) => Number(a.hotspot_priority) - Number(b.hotspot_priority) || a.hotspot_ID - b.hotspot_ID)
          : [];
        const fallbackSet = new Set(fallbackCandidates);
        const primaryGapFillCandidates = [...selectedHotspots].sort((a, b) => {
          const ap = Number(a.hotspot_priority ?? 0);
          const bp = Number(b.hotspot_priority ?? 0);
          if (ap !== bp) return bp - ap;
          const ad = Number((a as any).hotspot_distance ?? Number.POSITIVE_INFINITY);
          const bd = Number((b as any).hotspot_distance ?? Number.POSITIVE_INFINITY);
          if (ad !== bd) return ad - bd;
          return a.hotspot_ID - b.hotspot_ID;
        });
        const cycle4Candidates = [...primaryGapFillCandidates, ...fallbackCandidates]
          .filter((h) => {
            const hotspotId = Number((h as any).hotspot_ID || 0);
            if (hotspotId <= 0) return false;
            const planned = fallbackSet.has(h) ? fallbackRouteHotspotIds : routePlannedHotspotIds;
            if (planned.has(hotspotId)) {
              cycle4PrefilterRejects.push({ hotspotId, reason: 'already_persisted_or_planned_on_route' });
              return false;
            }
            if (previousDaySameCityHotspotIds.has(hotspotId)) {
              cycle4PrefilterRejects.push({ hotspotId, reason: 'exists_on_previous_day_same_city' });
              return false;
            }
            if (permanentlyClosedHotspotIds.has(hotspotId)) {
              cycle4PrefilterRejects.push({ hotspotId, reason: 'closed_all_days' });
              return false;
            }
            if (this.isHotspotClosedOnDay(timingMap, hotspotId, dayOfWeekForGapFill)) {
              cycle4PrefilterRejects.push({ hotspotId, reason: 'closed_on_visit_day' });
              return false;
            }
            if (blockedGapFillCandidates.has(h)) {
              cycle4PrefilterRejects.push({ hotspotId, reason: 'outside_same_city_priority_range' });
              return false;
            }
            return true;
          });

        this.logBookingRule({
          rule: 'CYCLE4_SAME_CITY_GAP_FILL_START',
          quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
          planId,
          routeId: route.itinerary_route_ID,
          cycle: optimizationCycle,
          previousDayExcludedIds: Array.from(previousDaySameCityHotspotIds.values()).slice(0, 30),
          persistedRouteHotspotCount: persistedRouteHotspotIds.size,
          prefilterRejectedCount: cycle4PrefilterRejects.length,
          prefilterRejectedSample: cycle4PrefilterRejects.slice(0, 40),
          candidateCount: cycle4Candidates.length,
        });

        let fallbackRoads: typeof roadLeg;
        for (const sh of cycle4Candidates) {
          const isFallback = fallbackSet.has(sh);
          if (isFallback && fallbackRouteHotspotIds.size) break;
          if (automaticVenueConflict(Number(sh.hotspot_ID), sh) !== undefined) continue;
          let cycle4CurrentSeconds = timeToSeconds(currentTime);
          if (cycle4CurrentSeconds < routeStartSeconds) {
            cycle4CurrentSeconds += 86400;
          }
          if (cycle4CurrentSeconds >= routeEndSeconds) {
            this.logBookingRule({
                rule: 'ANCHOR_APPEND_GATE_REJECTED',
              quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
              planId,
              routeId: route.itinerary_route_ID,
              hotspotId: Number((sh as any).hotspot_ID || 0),
              reason: 'route_time_window_exhausted_before_candidate',
            });

            this.logBookingRule({
              rule: 'CYCLE4_RELAXED_FILL_REJECTED',
              quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
              planId,
              routeId: route.itinerary_route_ID,
              hotspotId: Number((sh as any).hotspot_ID || 0),
              reason: 'route_time_window_exhausted_before_candidate',
              currentTime,
              routeEndTime,
            });
            break;
          }

          const hotspotData = hotspotMap.get((sh as any).hotspot_ID);
          if (!hotspotData) {
            this.logBookingRule({
              rule: 'CYCLE4_RELAXED_FILL_REJECTED',
              quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
              planId,
              routeId: route.itinerary_route_ID,
              hotspotId: Number((sh as any).hotspot_ID || 0),
              reason: 'missing_hotspot_metadata',
            });
            continue;
          }

          const hotspotLocationName =
            (hotspotData.hotspot_location as string) ||
            currentLocationName;

          const hotspotDuration =
            hotspotData.hotspot_duration || '01:00:00';

          const hotspotType = String(
            hotspotData.hotspot_type ||
            hotspotData.hotspotType ||
            '',
          ).trim().toLowerCase();

          const destCoords = {
            lat: Number(hotspotData.hotspot_latitude ?? 0),
            lon: Number(hotspotData.hotspot_longitude ?? 0),
          };

          const cycle4ShoppingDayWindow =
            resolveShoppingDayWindow(
              hotspotType,
              currentTime,
              isLastRoute
                ? lastRouteArrivalDeadlineSeconds
                : latestNonHotelEndSeconds,
            );

          if (
            cycle4ShoppingDayWindow.applies &&
            !cycle4ShoppingDayWindow.allowed
          ) {
            this.logBookingRule({
              rule: 'SHOPPING_DAY_WINDOW_REJECTED',
              quoteId:
                (plan as any).quote_id ??
                (plan as any).quoteId ??
                (plan as any).quote_ID ??
                null,
              planId,
              routeId: route.itinerary_route_ID,
              hotspotId: Number(
                (sh as any).hotspot_ID || 0,
              ),
              hotspotType,
              isArrivalDay: isArrivalDayRoute,
              isDepartureDay: isLastRoute,
              arrivalTimeSeconds:
                shoppingArrivalTimeSeconds,
              departureTimeSeconds:
                shoppingDepartureTimeSeconds,
              availableFreeTimeSeconds:
                cycle4ShoppingDayWindow
                  .availableFreeTimeSeconds,
              reason:
                cycle4ShoppingDayWindow.reason,
              branch: 'cycle4_same_city_gap_fill',
            });

            continue;
          }

          const cycle4ShoppingSchedulingStartTime =
            cycle4ShoppingDayWindow.applies
              ? secondsToTime(
                  wrapToDay(
                    cycle4ShoppingDayWindow
                      .schedulingStartSeconds,
                  ),
                )
              : currentTime;

          if (isFallback && !fallbackRoads) {
            fallbackRoads = await loadSightseeingLegs([currentCoords, ...fallbackCandidates.map(directionCoords),
              automaticHotelPoint ?? destCityCoords]);
          }
 const cycle4RoadLeg = (isFallback ? fallbackRoads : roadLeg)?.(currentCoords, destCoords);
          if (isFallback && (!cycle4RoadLeg || !fallbackRoads?.(destCoords, automaticHotelPoint ?? destCityCoords))) continue;
 const sharedCycle4Feasibility =
  await this.evaluateCandidateInsertion({
    scheduledTravelTime: cycle4RoadLeg?.travelTime,
    reserveLunch,
    canFinishLunchHotelTransfer,
    tx,
    route,
    isLastRoute,
    routeStartSeconds,
    routeEndSeconds: getTransportDay1CandidateEndSeconds(
      Boolean((sh as any).isManualSelection),
    ),
    currentTime:
      cycle4ShoppingSchedulingStartTime,
    currentLocationName,
    currentCoords,
    destinationCoords: destCityCoords,
    dayOfWeek: dayOfWeekForGapFill,
              hotspotId: Number(
                (sh as any).hotspot_ID || 0,
              ),
              hotspotLocationName,
              hotspotDuration,
              hotspotCoords: destCoords,
              hotspotPriority: Number(
                (sh as any).hotspot_priority ?? 0,
              ),
              timingMap,
              plan,
              destinationCity,
              lastRouteArrivalDeadlineSeconds,
              allowWaitUntilOpen:
                Number(
                  (sh as any).hotspot_priority ?? 0,
                ) > 0,
              rejectIfOutsideOperatingWindow: true,
              hotspotType,
            });
if (
  enforceTransportDay1LocalSightseeingCutoff &&
  !(sh as any).isManualSelection &&
  sharedCycle4Feasibility.feasible &&
  (
    sharedCycle4Feasibility.endSeconds === undefined ||
    sharedCycle4Feasibility.endSeconds > transportDay1AutoSightseeingEndSeconds
  )
) {
  this.logBookingRule({
    rule: 'TRANSPORT_DAY1_AUTO_SIGHTSEEING_5PM_REJECTED',
    planId,
    routeId: route.itinerary_route_ID,
    hotspotId: Number((sh as any).hotspot_ID || 0),
    hotspotName: String(
      hotspotData.hotspot_name || (sh as any).hotspot_name || '',
    ),
    calculatedVisitEndSeconds:
      sharedCycle4Feasibility.endSeconds ?? null,
    cutoffSeconds: transportDay1AutoSightseeingEndSeconds,
    branch: 'cycle4_gap_fill',
    reason: 'Automatically selected Day 1 sightseeing must finish by 5 PM.',
  });

  continue;
}

if (!sharedCycle4Feasibility.feasible) {
            if (sharedCycle4Feasibility.rejectedByDayEndReturnCheck) {
              this.logBookingRule({
                rule: 'DAY_END_RETURN_CHECK_FAILED',
                quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
                planId,
                routeId: route.itinerary_route_ID,
                hotspotId: Number((sh as any).hotspot_ID || 0),
                reason: sharedCycle4Feasibility.reason,
              });

              this.logBookingRule({
                rule: 'ANCHOR_APPEND_GATE_RETURN_CHECK_FAILED',
                quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
                planId,
                routeId: route.itinerary_route_ID,
                hotspotId: Number((sh as any).hotspot_ID || 0),
                reason: sharedCycle4Feasibility.reason,
              });
            }

            this.logBookingRule({
              rule: 'CYCLE4_RELAXED_FILL_REJECTED',
              quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
              planId,
              routeId: route.itinerary_route_ID,
              hotspotId: Number((sh as any).hotspot_ID || 0),
              reason: sharedCycle4Feasibility.reason || 'shared_feasibility_rejected',
            });
            continue;
          }

                    const timeAfterTravel =
            sharedCycle4Feasibility.timeAfterTravel ||
            cycle4ShoppingSchedulingStartTime;

          const timeAfterSightseeing =
            sharedCycle4Feasibility.timeAfterSightseeing ||
            cycle4ShoppingSchedulingStartTime;
          const cycle4AnchorGapFeasibility = await this.evaluateAnchorGapInsertion(
            tx,
            hotspotRows,
            hotspotMap,
            Number(route.itinerary_route_ID || 0),
            routeStartSeconds,
            routeEndSeconds,
            cycle4ShoppingSchedulingStartTime,
            hotspotLocationName,
            destCoords,
            Number(sharedCycle4Feasibility.endSeconds || timeToSeconds(timeAfterSightseeing)),
            enableProtectedStrictSlots ? protectedStrictSlots : undefined,
          );

          if (!cycle4AnchorGapFeasibility.feasible) {
            if (cycle4AnchorGapFeasibility.reason === 'next_anchor_timing_broken') {
              this.logBookingRule({
                rule: 'ANCHOR_APPEND_GATE_NEXT_POINT_BROKEN',
                quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
                planId,
                routeId: route.itinerary_route_ID,
                hotspotId: Number((sh as any).hotspot_ID || 0),
                nextAnchorHotspotId: cycle4AnchorGapFeasibility.nextAnchorHotspotId,
                nextAnchorStartTime: cycle4AnchorGapFeasibility.nextAnchorStartSeconds !== undefined
                  ? secondsToTime(wrapToDay(cycle4AnchorGapFeasibility.nextAnchorStartSeconds))
                  : null,
                projectedArrivalAtNextAnchor: cycle4AnchorGapFeasibility.arrivalAtNextAnchorSeconds !== undefined
                  ? secondsToTime(wrapToDay(cycle4AnchorGapFeasibility.arrivalAtNextAnchorSeconds))
                  : null,
              });
            }

            this.logBookingRule({
              rule: 'ANCHOR_APPEND_GATE_REJECTED',
              quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
              planId,
              routeId: route.itinerary_route_ID,
              hotspotId: Number((sh as any).hotspot_ID || 0),
              reason: cycle4AnchorGapFeasibility.reason || 'anchor_append_gate_rejected',
            });

            this.logBookingRule({
              rule: 'CYCLE4_RELAXED_FILL_REJECTED',
              quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
              planId,
              routeId: route.itinerary_route_ID,
              hotspotId: Number((sh as any).hotspot_ID || 0),
              reason: cycle4AnchorGapFeasibility.reason || 'anchor_append_gate_rejected',
            });
            continue;
          }

                    const currentOrder = order;

          const cycle4CurrentTimeBeforeShoppingStart =
            this.toAbsoluteSecondsForRoute(
              currentTime,
              routeStartSeconds,
            );

          const cycle4ShoppingPreStartGapSeconds =
            cycle4ShoppingDayWindow.applies
              ? Math.max(
                  0,
                  cycle4ShoppingDayWindow
                    .schedulingStartSeconds -
                    cycle4CurrentTimeBeforeShoppingStart,
                )
              : 0;

          if (
            cycle4ShoppingPreStartGapSeconds >=
            FREE_TIME_THRESHOLD_SECONDS
          ) {
            const shoppingWaitRow =
              this.buildFreeTimeBreakRow({
                planId,
                routeId: route.itinerary_route_ID,
                order: currentOrder,
                startTime: currentTime,
                endTime:
                  cycle4ShoppingSchedulingStartTime,
                userId: createdByUserId,
              });

            shoppingWaitRow.via_location_name =
              'Free time before shopping';

            hotspotRows.push(shoppingWaitRow);
          }

          const travelLocationType =
            this.getTravelLocationType(
              currentLocationName,
              hotspotLocationName,
            );
          if (
            rejectDuplicatePlanHotspot((sh as any).hotspot_ID, {
              routeId: Number(route.itinerary_route_ID || 0),
              routeDay: Number((route as any).no_of_days || routeIndex || 0),
              sourceCity,
              destinationCity,
              branch: 'empty_intercity_emergency_fill',
              selection: sh,
              hotspotName: String((hotspotData as any)?.hotspot_name || (sh as any)?.hotspot_name || ''),
            })
          ) {
            continue;
          }

          const { row: travelRow, nextTime: tToHotspot } =
            await this.travelBuilder.buildTravelSegment(tx, {
              planId,
              routeId: route.itinerary_route_ID,
              order: currentOrder,
              item_type: 3,
              travelLocationType,
              startTime: sharedCycle4Feasibility.lunchTravelStartTime || cycle4ShoppingSchedulingStartTime,
              scheduledRoadLeg: cycle4RoadLeg,
              userId: createdByUserId,
              sourceLocationName: currentLocationName,
              destinationLocationName: hotspotLocationName,
              hotspotId: (sh as any).hotspot_ID,
              fromHotspotId: lastAddedHotspotId ?? undefined,
              sourceCoords: currentCoords,
              destCoords,
            });

          hotspotRows.push(
            this.dataAccessService.normalizeTravelRowDistance(
              travelRow,
              currentLocationName,
              hotspotLocationName,
            ),
          );
          currentTime = tToHotspot;

          const gapBeforeVisitSeconds = Math.max(0, timeToSeconds(timeAfterTravel) - timeToSeconds(currentTime));
          if (gapBeforeVisitSeconds >= FREE_TIME_THRESHOLD_SECONDS) {
            hotspotRows.push(
              this.buildFreeTimeBreakRow({
                planId,
                routeId: route.itinerary_route_ID,
                order: currentOrder,
                startTime: currentTime,
                endTime: timeAfterTravel,
                userId: createdByUserId,
              }),
            );
            currentTime = timeAfterTravel;
          }

          if (timeToSeconds(timeAfterTravel) > timeToSeconds(currentTime)) {
            currentTime = timeAfterTravel;
          }

          currentLocationName = hotspotLocationName;
          currentCoords = destCoords;

          const { row: hotspotRow, nextTime: tAfterHotspot } =
            await this.hotspotBuilder.build(tx, {
              planId,
              routeId: route.itinerary_route_ID,
              order: currentOrder,
              hotspotId: (sh as any).hotspot_ID,
            selection: sh as any,
              startTime: currentTime,
              userId: createdByUserId,
              totalAdult: plan.total_adult,
              totalChildren: plan.total_children,
              totalInfants: plan.total_infants,
              nationality: plan.nationality,
              itineraryPreference: plan.itinerary_preference,
              isConflict: false,
              conflictReason: '',
            });

          hotspotRows.push(hotspotRow);
          routePlannedHotspotIds.add(Number((sh as any).hotspot_ID || 0));
          generatedRouteHotspotIds.add(Number((sh as any).hotspot_ID || 0));
          markHotspotAsPlanned((sh as any).hotspot_ID);
          if (carryForwardHotspots.some((h) => Number((h as any).hotspot_ID || 0) === Number((sh as any).hotspot_ID || 0))) {
            carryForwardHotspots = carryForwardHotspots.filter(
              (h) => Number((h as any).hotspot_ID || 0) !== Number((sh as any).hotspot_ID || 0),
            );
            this.logBookingRule({
              rule: 'STRICT_CARRY_FORWARD_CONSUMED',
              quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
              planId,
              routeId: route.itinerary_route_ID,
              consumedHotspotIds: [Number((sh as any).hotspot_ID || 0)],
              reason: 'Carried strict hotspot scheduled during cycle-4 relaxed fill and removed from queue.',
            });
          }
          lastAddedHotspotId = (sh as any).hotspot_ID;
          order++;
          currentTime = tAfterHotspot;
          addedInCurrentCycle = true;

          const parkingRowsForHotspot = await this.parkingBuilder.buildForHotspot(tx, {
            planId,
            routeId: route.itinerary_route_ID,
            hotspotId: (sh as any).hotspot_ID,
            userId: createdByUserId,
          });

          if (parkingRowsForHotspot && parkingRowsForHotspot.length > 0) {
            parkingRows.push(...parkingRowsForHotspot);
          }

          options?.acceptedVisits?.set(route.itinerary_route_ID + '/' + sh.hotspot_ID, isFallback ?
            'The higher-priority options could not fill this gap. This alternative fit the remaining time.' :
            'This extra visit fit the time left after the main sightseeing stops.');
          this.logBookingRule({
            rule: 'ANCHOR_APPEND_GATE_ACCEPTED',
            quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
            planId,
            routeId: route.itinerary_route_ID,
            hotspotId: Number((sh as any).hotspot_ID || 0),
            startTime: timeAfterTravel,
            endTime: timeAfterSightseeing,
          });

          this.logBookingRule({
            rule: 'CYCLE4_RELAXED_FILL_ACCEPTED',
            quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
            planId,
            routeId: route.itinerary_route_ID,
            hotspotId: Number((sh as any).hotspot_ID || 0),
            visitTime: `${timeAfterTravel} - ${timeAfterSightseeing}`,
          });
          if (isFallback) {
            fallbackHotspotByRoute.set(route.itinerary_route_ID, Number(sh.hotspot_ID));
            roadLeg = fallbackRoads;
            this.logBookingRule({ rule: 'SAME_CITY_PRIORITY_FIT_FALLBACK', planId,
              routeId: route.itinerary_route_ID, hotspotId: sh.hotspot_ID, priority: sh.hotspot_priority });
            break;
          }
        }
      } else if (optimizationCycle === MAX_SCHEDULER_OPTIMIZATION_CYCLES) {
        this.logBookingRule({
          rule: 'CYCLE4_RELAXED_FILL_SKIPPED_SCOPE',
          quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
          planId,
          routeId: route.itinerary_route_ID,
          cycle: optimizationCycle,
          reason: 'Cycle4 relaxed fill is scoped to same-city routes only.',
          sourceCity: String(sourceCity || currentLocationName),
          destinationCity: String(destinationCity || route.next_visiting_location || currentLocationName),
        });
      }
      const stateHash = buildSchedulingStateHash();
      const cycleMadeProgress = addedInCurrentCycle || stateHash !== previousCycleStateHash;

      this.logBookingRule({
        rule: 'SCHEDULER_CYCLE_SUMMARY',
        quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
        planId,
        routeId: route.itinerary_route_ID,
        cycle: optimizationCycle,
        addedInCurrentCycle,
        cycleMadeProgress,
        previousCycleStateHash,
        stateHash,
        strictTotal: strictHotspotIdSet.size,
        strictUnscheduled: unscheduledStrictIds.length,
        fillerRemaining: remainingFillerHotspotIds.length,
        fillerRemainingSample: remainingFillerHotspotIds.slice(0, 10),
      });

      if (unscheduledStrictIds.length === 0) {
        const pendingPositiveCorridorIds = (corridorHotspots as Array<SelectedHotspot>)
          .filter((hs: any) => {
            const id = Number((hs as any).hotspot_ID || 0);
            const p = Number((hs as any).hotspot_priority ?? 0);
            return id > 0 && p >= 1 && p < 9999 && !isHotspotAlreadyPlanned(id) && !directionRejectedIds.has(id);
          })
          .map((hs: any) => Number((hs as any).hotspot_ID || 0));
        if (isIntercityNonDirectRoute && pendingPositiveCorridorIds.length > 0) {
          this.logBookingRule({
            rule: 'FILLER_BLOCKED_CORRIDOR_PENDING',
            quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
            planId,
            routeId: route.itinerary_route_ID,
            cycle: optimizationCycle,
            pendingPositiveCorridorIds,
            reason: 'positive_priority_corridor_pending_before_filler',
          });
        }
        const hasPendingNonStrictCandidates =
          remainingFillerHotspotIds.length > 0 ||
          deferredPriorityHotspotIds.size > 0 ||
          rejectedRetryHotspotIds.size > 0;

        if (
          hasPendingNonStrictCandidates &&
          optimizationCycle < MAX_SCHEDULER_OPTIMIZATION_CYCLES
        ) {
          this.logBookingRule({
            rule: 'SCHEDULER_CONTINUE_NON_STRICT_CYCLES',
            quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
            planId,
            routeId: route.itinerary_route_ID,
            cycle: optimizationCycle,
            reason: 'Strict hotspots are satisfied, but filler/deferred/retry candidates remain; continue bounded optimization cycles.',
            fillerRemaining: remainingFillerHotspotIds.length,
            deferredRemaining: deferredPriorityHotspotIds.size,
            rejectedRetryRemaining: rejectedRetryHotspotIds.size,
          });
          previousCycleStateHash = stateHash;
          optimizationCycle++;
          continue;
        }

        if (isCycle4GapFillRoute && optimizationCycle < MAX_SCHEDULER_OPTIMIZATION_CYCLES) {
          this.logBookingRule({
            rule: 'SCHEDULER_CONTINUE_TO_CYCLE4_GAP_FILL',
            quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
            planId,
            routeId: route.itinerary_route_ID,
            cycle: optimizationCycle,
            reason: 'Strict hotspots are satisfied; continue until cycle 4 to run isolated same-city gap fill pass.',
          });
          previousCycleStateHash = stateHash;
          optimizationCycle++;
          continue;
        }

        this.logBookingRule({
          rule: 'SCHEDULER_EXIT_NO_STRICT_PENDING',
          quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
          planId,
          routeId: route.itinerary_route_ID,
          cycle: optimizationCycle,
          reason: 'No strict hotspots pending; optimization loop exits by design even when filler hotspots remain.',
          fillerRemaining: remainingFillerHotspotIds.length,
          fillerRemainingSample: remainingFillerHotspotIds.slice(0, 10),
        });
        this.logBookingRule({
          rule: 'MUST_VISIT_GUARANTEE_SATISFIED',
          quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
          planId,
          routeId: route.itinerary_route_ID,
          cycle: optimizationCycle,
        });
        break;
      }

      if (!cycleMadeProgress && mustVisitRepairAttempts < MAX_MUST_VISIT_REPAIR_ATTEMPTS) {
        const repairQueued: number[] = [];
        for (const hotspotId of unscheduledStrictIds) {
          const hotspot = strictPassHotspots.find((h) => Number((h as any).hotspot_ID || 0) === hotspotId);
          if (!hotspot) continue;
          if (isHotspotAlreadyPlanned(hotspotId)) continue;
          if (deferredPriorityHotspotIds.has(hotspotId) || rejectedRetryHotspotIds.has(hotspotId)) continue;
          deferredPriorityHotspots.push(hotspot);
          deferredPriorityHotspotIds.add(hotspotId);
          rejectedRetryHotspots.push(hotspot);
          rejectedRetryHotspotIds.add(hotspotId);
          repairQueued.push(hotspotId);
        }

        if (repairQueued.length > 0) {
          mustVisitRepairAttempts++;
          this.logBookingRule({
            rule: 'MUST_VISIT_REPAIR_CYCLE_QUEUED',
            quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
            planId,
            routeId: route.itinerary_route_ID,
            cycle: optimizationCycle,
            repairAttempt: mustVisitRepairAttempts,
            unscheduledStrictIds,
            queuedForRepair: repairQueued,
            reason: 'No further scheduling progress; forcing must-visit retry queues for repair cycle.',
          });
        }
      } else if (!cycleMadeProgress || optimizationCycle >= MAX_SCHEDULER_OPTIMIZATION_CYCLES) {
                if (viaSelectedIds.length === 0 && !skipAutomaticHillStationSightseeing && nextRouteSameCityContinuation && unscheduledStrictIds.length > 0) {
          const carryQueuedIds: number[] = [];
          const carryExistingIds = new Set<number>(
            carryForwardHotspots
              .map((h) => Number((h as any).hotspot_ID || 0))
              .filter((id) => id > 0),
          );

          for (const hotspotId of unscheduledStrictIds) {
            if (carryExistingIds.has(hotspotId) || isHotspotAlreadyPlanned(hotspotId)) continue;
            const strictHotspot = strictPassHotspots.find((h) => Number((h as any).hotspot_ID || 0) === hotspotId);
            if (!strictHotspot) continue;
            const master = hotspotMap.get(hotspotId) as any;
            const protectedSlot = protectedStrictSlots.find(
              (slot) => slot.routeId === Number(route.itinerary_route_ID || 0) && slot.hotspotId === hotspotId,
            );

            const carryCandidate: CarryForwardHotspot = {
              ...(strictHotspot as any),
              hotspot_name: String((strictHotspot as any).hotspot_name || master?.hotspot_name || ''),
              hotspot_location: String((strictHotspot as any).hotspot_location || master?.hotspot_location || ''),
              hotspot_to_location: String(
                (strictHotspot as any).hotspot_to_location ||
                  master?.hotspot_to_location ||
                  master?.hotspot_location ||
                  '',
              ),
              carryOrder: carryForwardOrder,
              carriedFromRouteId: Number(route.itinerary_route_ID || 0),
              carriedFromDate: String((route as any).itinerary_route_date || ''),
              carriedFromRouteDay: Number((route as any).no_of_days || routeIndex || 0),
              carriedFromRouteSourceCity: sourceCity,
              carriedFromRouteDestinationCity: destinationCity,
            };

            const nextRouteContext: CarryForwardRouteContext | null = nextRoute
              ? {
                  routeId: Number((nextRoute as any).itinerary_route_ID || 0),
                  routeDay: Number((nextRoute as any).no_of_days || 0),
                  sourceCity: String((nextRoute as any).location_name || ''),
                  destinationCity: String((nextRoute as any).next_visiting_location || ''),
                }
              : null;

            if (nextRouteContext) {
              const compatibility = this.isCarryForwardHotspotCompatibleWithRoute(carryCandidate as any, nextRouteContext);
              if (!compatibility.compatible) {
                this.logBookingRule({
                  rule: 'CARRY_FORWARD_QUEUE_REJECTED_ROUTE_MISMATCH',
                  quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
                  planId,
                  routeId: route.itinerary_route_ID,
                  nextRouteId: nextRouteContext.routeId,
                  nextRouteDay: nextRouteContext.routeDay,
                  nextRouteSource: nextRouteContext.sourceCity,
                  nextRouteDestination: nextRouteContext.destinationCity,
                  hotspotId,
                  hotspotName: carryCandidate.hotspot_name,
                  hotspotLocation: compatibility.hotspotLocation,
                  hotspotToLocation: compatibility.hotspotToLocation,
                  reason: compatibility.reason,
                });
                continue;
              }
            }

            carryForwardHotspots.push({
              ...carryCandidate,
              carryOrder: carryForwardOrder++,
              carriedProtectedSlotStartSeconds: protectedSlot?.startSeconds,
              carriedProtectedSlotEndSeconds: protectedSlot?.endSeconds,
            });
            carryQueuedIds.push(hotspotId);
            carryExistingIds.add(hotspotId);
          }

          if (carryQueuedIds.length > 0) {
            this.logBookingRule({
              rule: 'STRICT_CARRY_FORWARD_QUEUED',
              quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
              planId,
              routeId: route.itinerary_route_ID,
              nextRouteId: Number((nextRoute as any)?.itinerary_route_ID || 0),
              queuedHotspotIds: carryQueuedIds,
              reason: 'Queued unresolved strict hotspots for immediate next same-city continuation route.',
            });
          }
        } else {
          if (carryForwardHotspots.length > 0) {
            this.logBookingRule({
              rule: 'STRICT_CARRY_FORWARD_EXPIRED',
              quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
              planId,
              routeId: route.itinerary_route_ID,
              pendingHotspotIds: carryForwardHotspots.map((h) => Number((h as any).hotspot_ID || 0)).filter((id) => id > 0),
              reason: 'Same-city continuation unavailable while strict carry-forward remained unresolved.',
            });
            carryForwardHotspots = [];
          }

          this.logBookingRule({
            rule: 'MUST_VISIT_GUARANTEE_UNRESOLVED',
            quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
            planId,
            routeId: route.itinerary_route_ID,
            unscheduledStrictIds,
            repairAttempts: mustVisitRepairAttempts,
            maxCycles: MAX_SCHEDULER_OPTIMIZATION_CYCLES,
            reason: 'Must-visit hotspots remain unscheduled after bounded optimization/repair cycles.',
          });
        }

        break;
      }

      previousCycleStateHash = stateHash;
      optimizationCycle++;
 } // End of optimization cycles

 // ================================================================
 // CYCLE 5: MANUAL_HOTSPOT_FORCE_INSERT
 // ================================================================
 // Force-insert any remaining manual hotspots by removing lower-priority auto hotspots if needed
 // Explicit Via Route selections must never enter this destructive fallback.
      if (viaSelectedIds.length === 0) {
        if (this.verboseTimelineProofLogs) {
          this.logBookingRule({
            rule: 'CYCLE5_MANUAL_HOTSPOT_FORCE_INSERT_START',
            quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
            planId,
            routeId: route.itinerary_route_ID,
            cycle: 5,
          });
        }

 // Find manual hotspots that haven't been added yet
        const manualHotspotsOnRoute = (selectedHotspots as Array<SelectedHotspot>)
          .filter((h) => (h as any).isManualSelection === true)
          .filter((h) => !isHotspotAlreadyPlanned(Number((h as any).hotspot_ID || 0)));

        for (const manualHotspot of manualHotspotsOnRoute) {
          const manualHotspotId = Number((manualHotspot as any).hotspot_ID || 0);
          if (manualHotspotId <= 0) continue;

          if (this.verboseTimelineProofLogs) {
            this.logBookingRule({
              rule: 'CYCLE5_ATTEMPTING_MANUAL_HOTSPOT_INSERT',
              quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
              planId,
              routeId: route.itinerary_route_ID,
              manualHotspotId,
              currentTime,
            });
          }

          const hotspotData = hotspotMap.get(manualHotspotId);
          if (!hotspotData) {
            this.logBookingRule({
              rule: 'CYCLE5_MANUAL_HOTSPOT_REJECTED',
              quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
              planId,
              routeId: route.itinerary_route_ID,
              manualHotspotId,
              reason: 'missing_hotspot_metadata',
            });
            continue;
          }

          const hotspotLocationName =
            (hotspotData.hotspot_location as string) ||
            currentLocationName;

          const hotspotDuration =
            hotspotData.hotspot_duration || '01:00:00';

          const hotspotType = String(
            hotspotData.hotspot_type ||
            hotspotData.hotspotType ||
            '',
          ).trim().toLowerCase();

                    const destCoords = {
            lat: Number(
              hotspotData.hotspot_latitude ?? 0,
            ),
            lon: Number(
              hotspotData.hotspot_longitude ?? 0,
            ),
          };

          let sharedManualFeasibility =
            await this.evaluateCandidateInsertion({
              reserveLunch,
              canFinishLunchHotelTransfer,
              tx,
              route,
              isLastRoute,
              routeStartSeconds,
              routeEndSeconds,
              currentTime,
              currentLocationName,
              currentCoords,
              destinationCoords: destCityCoords,
              dayOfWeek: (
                (
                  route.itinerary_route_date
                    ? new Date(
                        route.itinerary_route_date,
                      ).getDay()
                    : 0
                ) + 6
              ) % 7,
              hotspotId: manualHotspotId,
              hotspotLocationName,
              hotspotDuration,
              hotspotCoords: destCoords,
              hotspotPriority: Number(
                (hotspotData as any)
                  .hotspot_priority ?? 0,
              ),
              timingMap,
              plan,
              destinationCity,
              lastRouteArrivalDeadlineSeconds,
              allowWaitUntilOpen: true,
              rejectIfOutsideOperatingWindow: false, // Very permissive for manual
              hotspotType,
            });

          let canInsert =
            sharedManualFeasibility.feasible;

  // If direct insert failed, try removing lower-priority auto hotspots
          if (!canInsert && !skipAutomaticHillStationSightseeing) {
            this.logBookingRule({
              rule: 'CYCLE5_DIRECT_INSERT_FAILED_ATTEMPTING_EVICTION',
              quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
              planId,
              routeId: route.itinerary_route_ID,
              manualHotspotId,
              reason: sharedManualFeasibility.reason || 'shared_feasibility_rejected',
            });

 // Collect all auto-hotspots on this route (not manual, prefer removing lower priority first)
            const autoHotspotsOnRoute: Array<{ hotspotId: number; rowIndex: number; priority: number; hotspotRow: any }> = [];
            for (let i = 0; i < hotspotRows.length; i++) {
              const row = hotspotRows[i];
              if (
                Number((row as any).itinerary_route_ID || 0) === Number(route.itinerary_route_ID || 0) &&
 Number((row as any).item_type || 0) === 4 // Only hotspot segments
              ) {
                const rowHotspotId = Number((row as any).hotspot_ID || 0);
                if (rowHotspotId > 0 && rowHotspotId !== manualHotspotId && !viaSelectedIds.includes(rowHotspotId)) {
                  const rowHotspotData = hotspotMap.get(rowHotspotId);
                  const priority = Number((rowHotspotData as any)?.hotspot_priority ?? 0);
                  autoHotspotsOnRoute.push({
                    hotspotId: rowHotspotId,
                    rowIndex: i,
                    priority,
                    hotspotRow: row,
                  });
                }
              }
            }

 // Sort by priority (lowest first) so we remove the least important ones
            autoHotspotsOnRoute.sort((a, b) => a.priority - b.priority);

 // Try removing hotspots until we have space
            for (const autoHotspot of autoHotspotsOnRoute) {
 // Remove the travel segment before this hotspot (item_type = 3)
              let travelRowIndex = -1;
              for (let i = autoHotspot.rowIndex - 1; i >= 0; i--) {
                const row = hotspotRows[i];
 if (!row) continue; // indices may be stale after a prior splice
                if (
                  Number((row as any).itinerary_route_ID || 0) === Number(route.itinerary_route_ID || 0) &&
 Number((row as any).item_type || 0) === 3 // Travel segment
                ) {
                  travelRowIndex = i;
                  break;
                }
              }

 // Remove the hotspot and its travel segment
              if (travelRowIndex >= 0) {
 hotspotRows.splice(travelRowIndex, 2); // Remove travel + hotspot
              } else {
 hotspotRows.splice(autoHotspot.rowIndex, 1); // Just remove hotspot
              }

              addedHotspotIds.delete(autoHotspot.hotspotId);

              this.logBookingRule({
                rule: 'CYCLE5_EVICTED_AUTO_HOTSPOT_FOR_MANUAL',
                quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
                planId,
                routeId: route.itinerary_route_ID,
                evictedHotspotId: autoHotspot.hotspotId,
                evictedPriority: autoHotspot.priority,
                manualHotspotId,
              });

 // Recalculate timing for manual hotspot after eviction
              const reevaluatedManualFeasibility = await this.evaluateCandidateInsertion({
                reserveLunch,
                canFinishLunchHotelTransfer,
                tx,
                route,
                isLastRoute,
                routeStartSeconds,
                routeEndSeconds,
                currentTime,
                currentLocationName,
                currentCoords,
                destinationCoords: destCityCoords,
                dayOfWeek: (route.itinerary_route_date
                  ? new Date(route.itinerary_route_date).getDay()
                  : 0 + 6) % 7,
                hotspotId: manualHotspotId,
                hotspotLocationName,
                hotspotDuration,
                hotspotCoords: destCoords,
                hotspotPriority: Number((hotspotData as any).hotspot_priority ?? 0),
                timingMap,
                plan,
                destinationCity,
                lastRouteArrivalDeadlineSeconds,
                allowWaitUntilOpen: true,
                rejectIfOutsideOperatingWindow: false,
                hotspotType,
              });

              if (reevaluatedManualFeasibility.feasible) {
                if (reserveLunch) sharedManualFeasibility = reevaluatedManualFeasibility;
                canInsert = true;
                break;
              }
            }
          }

 // Now insert the manual hotspot if we have space
          if (canInsert) {
            if (
              rejectDuplicatePlanHotspot(manualHotspotId, {
                routeId: Number(route.itinerary_route_ID || 0),
                routeDay: Number((route as any).no_of_days || routeIndex || 0),
                sourceCity,
                destinationCity,
                branch: 'manual_hotspot_force_insert',
                selection: manualHotspot,
                hotspotName: String((hotspotData as any)?.hotspot_name || ''),
              })
            ) {
              continue;
            }

            const timeAfterTravel = sharedManualFeasibility.timeAfterTravel || currentTime;
            const timeAfterSightseeing = sharedManualFeasibility.timeAfterSightseeing || timeAfterTravel;
            const currentOrder = order;

 // Recalculate current state after any evictions
            let cycle5CurrentSeconds = timeToSeconds(currentTime);
            if (cycle5CurrentSeconds < routeStartSeconds) {
              cycle5CurrentSeconds += 86400;
            }

            const travelLocationType = this.getTravelLocationType(currentLocationName, hotspotLocationName);
            const { row: travelRow, nextTime: tToHotspot } =
              await this.travelBuilder.buildTravelSegment(tx, {
                planId,
                routeId: route.itinerary_route_ID,
                order: currentOrder,
                item_type: 3,
                travelLocationType,
                startTime: sharedManualFeasibility.lunchTravelStartTime || currentTime,
                userId: createdByUserId,
                sourceLocationName: currentLocationName,
                destinationLocationName: hotspotLocationName,
                hotspotId: manualHotspotId,
                fromHotspotId: lastAddedHotspotId ?? undefined,
                sourceCoords: currentCoords,
                destCoords,
              });

            hotspotRows.push(
              this.dataAccessService.normalizeTravelRowDistance(
                travelRow,
                currentLocationName,
                hotspotLocationName,
              ),
            );
            currentTime = tToHotspot;

            const gapBeforeVisitSeconds = Math.max(0, timeToSeconds(timeAfterTravel) - timeToSeconds(currentTime));
            if (gapBeforeVisitSeconds >= FREE_TIME_THRESHOLD_SECONDS) {
              hotspotRows.push(
                this.buildFreeTimeBreakRow({
                  planId,
                  routeId: route.itinerary_route_ID,
                  order: currentOrder,
                  startTime: currentTime,
                  endTime: timeAfterTravel,
                  userId: createdByUserId,
                }),
              );
              currentTime = timeAfterTravel;
            }

            if (timeToSeconds(timeAfterTravel) > timeToSeconds(currentTime)) {
              currentTime = timeAfterTravel;
            }

            currentLocationName = hotspotLocationName;
            currentCoords = destCoords;

            const { row: hotspotRow, nextTime: tAfterHotspot } =
              await this.hotspotBuilder.build(tx, {
                planId,
                routeId: route.itinerary_route_ID,
                order: currentOrder,
                hotspotId: manualHotspotId,
                startTime: currentTime,
                userId: createdByUserId,
                totalAdult: plan.total_adult,
                totalChildren: plan.total_children,
                totalInfants: plan.total_infants,
                nationality: plan.nationality,
                itineraryPreference: plan.itinerary_preference,
                hotspotPlanOwnWay: 1,
                isManual: true,
                isConflict: false,
                conflictReason: '',
              });

            hotspotRows.push(hotspotRow);
            markHotspotAsPlanned(manualHotspotId);
            lastAddedHotspotId = manualHotspotId;
            order++;
            currentTime = tAfterHotspot;

            const parkingRowsForManual = await this.parkingBuilder.buildForHotspot(tx, {
              planId,
              routeId: route.itinerary_route_ID,
              hotspotId: manualHotspotId,
              userId: createdByUserId,
            });

            if (parkingRowsForManual && parkingRowsForManual.length > 0) {
              parkingRows.push(...parkingRowsForManual);
            }

            this.logBookingRule({
              rule: 'CYCLE5_MANUAL_HOTSPOT_FORCE_INSERTED',
              quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
              planId,
              routeId: route.itinerary_route_ID,
              manualHotspotId,
              startTime: timeAfterTravel,
              endTime: timeAfterSightseeing,
            });
          } else {
            this.logBookingRule({
              rule: 'CYCLE5_MANUAL_HOTSPOT_FORCE_INSERT_FAILED',
              quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
              planId,
              routeId: route.itinerary_route_ID,
              manualHotspotId,
              reason: 'Could not insert even after removing lower-priority auto hotspots',
              currentTime,
            });
          }
        }
      }

      {
        let currentSeconds = timeToSeconds(currentTime);
        if (currentSeconds < routeStartSeconds) {
          currentSeconds += 86400;
        }

        const hasScheduledVisitOnRoute = hotspotRows.some(
          (row) =>
            Number((row as any).itinerary_route_ID || 0) === Number(route.itinerary_route_ID || 0) &&
            Number((row as any).item_type || 0) === 4,
        );
        let trailingGapEndSeconds = routeEndSeconds;

        if (!isLastRoute) {
          const trailingSourceCity = currentLocationName.split('|')[0].trim();
          const trailingDestinationCity = String(
            (route.next_visiting_location as string) || currentLocationName,
          ).split('|')[0].trim();
          const trailingHotelTravel = await this.distanceHelper.fromSourceAndDestination(
            tx,
            trailingSourceCity,
            trailingDestinationCity,
            2,
            addedHotspotIds.size > 0 ? currentCoords : undefined,
            addedHotspotIds.size > 0 ? destCityCoords : undefined,
          );
          const trailingHotelTravelSeconds =
            timeToSeconds(trailingHotelTravel.travelTime) +
            timeToSeconds(trailingHotelTravel.bufferTime);

          trailingGapEndSeconds = Math.max(
            currentSeconds,
            routeEndSeconds - trailingHotelTravelSeconds,
          );
        }

const trailingRemainingGapSeconds =
  trailingGapEndSeconds - currentSeconds;

const canAddTrailingLeisure =
  !isLastRoute &&
  !isIntercityRoute &&
  !forceNoSightseeingOnThisRoute &&
  !isVehicleHotelRestEarlyArrival &&
  (!didHotelFirstCheckin || shouldHotelLastByDistance) &&
  (hasScheduledVisitOnRoute || (selectedHotspots.length > 0 && !(hasExplicitViaRouteOnCurrentRoute && viaSelectedIds.length === 0)));


const trailingLeisureShoppingWindow =
  resolveShoppingDayWindow(
    'shopping_mall',
    currentTime,
    trailingGapEndSeconds,
  );

const canInsertTrailingLeisure =
  trailingLeisureShoppingWindow.applies
    ? trailingLeisureShoppingWindow.allowed
    : trailingRemainingGapSeconds >= FREE_TIME_THRESHOLD_SECONDS;

const trailingLeisureStartTime =
  trailingLeisureShoppingWindow.applies
    ? secondsToTime(
        wrapToDay(
          trailingLeisureShoppingWindow.schedulingStartSeconds,
        ),
      )
    : currentTime;

if (
  canInsertTrailingLeisure &&
  canAddTrailingLeisure
) {
  const leisureEndTime =
    secondsToTime(wrapToDay(trailingGapEndSeconds));

  const leisureRow = this.buildFreeTimeBreakRow({
    planId,
    routeId: route.itinerary_route_ID,
    order: order++,
    startTime: trailingLeisureStartTime,
    endTime: leisureEndTime,
    userId: createdByUserId,
  });

  leisureRow.via_location_name = 'Leisure / Shopping Time';
  hotspotRows.push(leisureRow);
  if (Number(plan.itinerary_preference) === 2 && automaticSelections && sameCityRoutePolicyContext?.eligible &&
      sameCityHotspotPolicyConfig.enabled && sameCityHotspotPolicyConfig.distributionMode === 'BALANCED' &&
      (!options?.scopeToRouteId || freshScopedRebuild) && !options?.sameCityAllocationPlan && !options?.protectedHotspotIds?.length &&
      !enforceTransportDay1LocalSightseeingCutoff && !didHotelFirstCheckin) {
    trailingSightseeingWindows.set(route.itinerary_route_ID, routeIndex);
  }
  currentTime = leisureEndTime;

  this.logBookingRule({
    rule: 'FREE_TIME_INSERTED_BEFORE_HOTEL',
    quoteId:
      (plan as any).quote_id ??
      (plan as any).quoteId ??
      (plan as any).quote_ID ??
      null,
    planId,
    routeId: route.itinerary_route_ID,
    gapStart: leisureRow.hotspot_start_time,
    gapEnd: leisureRow.hotspot_end_time,
    gapMinutes: Math.floor(
      (
        trailingGapEndSeconds -
        trailingLeisureShoppingWindow.schedulingStartSeconds
      ) / 60,
    ),
    routeEndTime,
  });
}
      }

      this.logTimeline('[TIMELINE] Other days loop stats - Queries:', hotspotQueryCount, '| Distance calcs:', distanceCalcCount, '| Operating hours:', operatingHoursCount, '| Time:', Date.now() - routeLoopStart, 'ms');
 } // End of else (OTHER DAYS)

 // RULE 2 + 3: TRAVEL TO HOTEL & FIX TIME BUG (item_type = 5)
 // BUSINESS RULE: Hotel check-in must be before 10 PM (22:00)
 // Last route SKIPS hotel rows
      if (!isLastRoute) {
        if (suppressHotelInsertionUntilEndOfDay) {
          this.logBookingRule({
            rule: 'HOTEL_SEGMENT_ALLOWED_AT_END_OF_DAY',
            quoteId:
              (plan as any).quote_id ??
              (plan as any).quoteId ??
              (plan as any).quote_ID ??
              null,
            planId,
            routeId: route.itinerary_route_ID,
            reason:
              'Arrival policy requires sightseeing first: hotel insertion deferred until end-of-day block.',
            currentTime,
          });
        }

        if (didHotelFirstCheckin && !shouldHotelLastByDistance) {
 // Hotel-first already done; skip duplicate end-of-route hotel check-in rows.
          continue;
        }

 const hotelOrder = order;
const hotelInfo =
  hotelInfoForRoute ??
  (await this.getHotelDetailsForRoute(
    tx,
    planId,
    route.itinerary_route_ID,
  ));

const rawDestinationCity =
  (route.next_visiting_location as string) || currentLocationName;

const destinationCity = rawDestinationCity.split('|')[0].trim();
const sourceCity = currentLocationName.split('|')[0].trim();

// Transport Only carries a guest-provided overnight *location*, not a hotel
// booking. On Day 1, use its name as the destination of the final travel leg.
// When absent, retain the existing route destination for legacy itineraries.
const transportOvernightDestination =
  Number(plan.itinerary_preference || 0) === 2 && isFirstRoute
    ? String((plan as any).transport_overnight_location_name ?? '').trim()
    : '';
const finalTravelDestinationName = transportOvernightDestination || destinationCity;

// IMPORTANT:
// The final "Travel to Hotel" leg must use the selected hotel's coordinates
// when they are available. Using destination-city coordinates here can create
// a false long-distance hotel leg in Fit Here / Auto-Preview.
const hotelDestinationCoords =
  hotelInfo?.coords &&
  Number.isFinite(Number(hotelInfo.coords.lat)) &&
  Number.isFinite(Number(hotelInfo.coords.lon)) &&
  (Number(hotelInfo.coords.lat) !== 0 ||
    Number(hotelInfo.coords.lon) !== 0)
    ? {
        lat: Number(hotelInfo.coords.lat),
        lon: Number(hotelInfo.coords.lon),
      }
    : undefined;

// Resolve a specific overnight location independently of the city-centre.
// Do not pretend a city-coordinate fallback identifies an actual hotel.
const overnightDestinationCoords =
  transportOvernightDestination &&
  this.normalizePlaceLookupKey(transportOvernightDestination) !==
    this.normalizePlaceLookupKey(destinationCity)
    ? await this.resolvePlaceCoords(tx, transportOvernightDestination, 'destination')
    : undefined;

 // RULE 2: Always show final travel segment to destination (outstation type=2).
 // Start from the end of the actual preceding timeline item. The travel
 // duration must determine the hotel arrival; anchoring the start backwards
 // from route_end_time creates an artificial wait and makes every arrival look
 // like the route cutoff (for example, 02:28 PM + 5h32m = 08:00 PM).
        let hotelStartTime = currentTime;

        // Intercity Transport Only Day 1 and local-stay deferred-check-in
        // flows both use the same rule here: travel starts after the actual
        // preceding timeline item, with no invisible wait to route_end_time.
const hasValidCurrentCoords =
  currentCoords &&
  Number.isFinite(Number(currentCoords.lat)) &&
  Number.isFinite(Number(currentCoords.lon)) &&
  (Number(currentCoords.lat) !== 0 ||
    Number(currentCoords.lon) !== 0);

const hasValidHotelCoords =
  hotelDestinationCoords &&
  Number.isFinite(Number(hotelDestinationCoords.lat)) &&
  Number.isFinite(Number(hotelDestinationCoords.lon)) &&
  (Number(hotelDestinationCoords.lat) !== 0 ||
    Number(hotelDestinationCoords.lon) !== 0);

const hasValidDestinationCityCoords =
  destCityCoords &&
  Number.isFinite(Number(destCityCoords.lat)) &&
  Number.isFinite(Number(destCityCoords.lon)) &&
  (Number(destCityCoords.lat) !== 0 ||
    Number(destCityCoords.lon) !== 0);

const hasAttractionOnCurrentRoute = hotspotRows.some(
  (row: any) =>
    Number(row.itinerary_route_ID || 0) === Number(route.itinerary_route_ID || 0) &&
    Number(row.item_type || 0) === 4 &&
    Number(row.hotspot_ID || 0) > 0,
);

const preferTransportRoute =
  Number(plan.itinerary_preference || 0) === 2 &&
  !hotelInfo &&
  !transportOvernightDestination &&
  !hasAttractionOnCurrentRoute &&
  this.normalizePlaceLookupKey(currentLocationName) ===
    this.normalizePlaceLookupKey(sourceCity) &&
  this.normalizePlaceLookupKey(finalTravelDestinationName) ===
    this.normalizePlaceLookupKey(destinationCity);

// Compute the final destination once and use the same coordinates for verification and persistence.
const finalHotelCoords = automaticHotelPoint ?? (hasValidHotelCoords
  ? {lat:Number(hotelDestinationCoords!.lat),lon:Number(hotelDestinationCoords!.lon)}
  : this.hasUsableCoords(overnightDestinationCoords) ? overnightDestinationCoords
  : hasValidDestinationCityCoords ? {lat:Number(destCityCoords!.lat),lon:Number(destCityCoords!.lon)} : undefined);
const finalOriginCoords = hasValidCurrentCoords ? {lat:Number(currentCoords!.lat),lon:Number(currentCoords!.lon)} : undefined;
// Use a same-city master journey only before any actual movement or visit
// and only at the original city endpoints.
const isSameCityMasterJourney =
  sourceCity.trim().toLowerCase() === finalTravelDestinationName.trim().toLowerCase();
const atOriginalCityEndpoints =
  !isHouseboatDay && !didHotelFirstCheckin &&
  !automaticHotelPoint && !hasValidHotelCoords &&
  viaSelectedIds.length === 0 &&
  !!routeSourceCity && !!routeDestinationCity &&
  sourceCity.trim().toLowerCase() === routeSourceCity.trim().toLowerCase() &&
  finalTravelDestinationName.trim().toLowerCase() === routeDestinationCity.trim().toLowerCase() &&
  !hotspotRows.some(row =>
    Number(row.itinerary_route_ID) === Number(route.itinerary_route_ID) &&
    ([4, 5, 6, 7].includes(Number(row.item_type)) ||
      (Number(row.item_type) === 3 &&
        (Number(row.allow_break_hours) !== 1 || Number(row.allow_via_route) === 1)))
  ) &&
  !!routeStartCoords && !!finalOriginCoords && !!finalHotelCoords &&
  Math.abs(routeStartCoords.lat - finalOriginCoords.lat) < 0.000001 &&
  Math.abs(routeStartCoords.lon - finalOriginCoords.lon) < 0.000001 &&
  !!destCityCoords &&
  Math.abs(destCityCoords.lat - finalHotelCoords.lat) < 0.000001 &&
  Math.abs(destCityCoords.lon - finalHotelCoords.lon) < 0.000001;
const atUnmovedCityEndpoints =
  atOriginalCityEndpoints &&
  !!finalOriginCoords && !!finalHotelCoords &&
  Math.abs(finalOriginCoords.lat - finalHotelCoords.lat) < 0.000001 &&
  Math.abs(finalOriginCoords.lon - finalHotelCoords.lon) < 0.000001;
const canUseSameCityMaster = atUnmovedCityEndpoints && !hasExplicitViaRouteOnCurrentRoute;
// A via location is a route waypoint even when no sightseeing visit is selected.
// Only this proven empty, city-anchor loop may use the complete stored via journey.
const needsEmptyViaRoad = (Number(plan.itinerary_preference) === 2 || Number(plan.itinerary_preference) === 3) &&
  isSameCityMasterJourney && atUnmovedCityEndpoints && hasExplicitViaRouteOnCurrentRoute &&
  !hotelInfo && !transportOvernightDestination &&
  Number((plan as any).selected_hotel_group_type ?? 0) === 0;
const emptyViaRoad = needsEmptyViaRoad ? await resolveEmptySameCityViaRoad(tx, {
  locationId: route.location_id, city: routeSourceCity, origin: finalOriginCoords!, destination: finalHotelCoords!,
  vias: currentRouteViaRows, bufferTime: await this.distanceHelper.getBufferTime(tx, 2),
}) : null;
if (needsEmptyViaRoad && !emptyViaRoad) {
  throw new BadRequestException(`Day ${routeIndex}: Cannot verify the full Via Route journey. Check the selected via location and both road distances.`);
}
const preferUnselectedHotelSameCityMaster =
  Number(plan.itinerary_preference) === 3 &&
  Number((plan as any).selected_hotel_group_type ?? 0) === 0 &&
  !hotelInfo &&
  !transportOvernightDestination &&
  isSameCityMasterJourney &&
  canUseSameCityMaster;

// The timeline starts from the route's selected location_id. Resolve that same
// active master rather than a potentially newer duplicate with the same names.
// Distinct city anchor points are valid when both match the exact selected row.
// A hotel without a usable point qualifies only when both endpoints are the same city point.
const eligibleSelectedSameCityRoad =
  isSameCityMasterJourney && atOriginalCityEndpoints &&
  !hasExplicitViaRouteOnCurrentRoute && !transportOvernightDestination &&
  ((!hotelInfo && Number(plan.itinerary_preference) === 2) ||
    (Number(plan.itinerary_preference) === 3 &&
      (hotelInfo ? atUnmovedCityEndpoints : Number((plan as any).selected_hotel_group_type ?? 0) === 0)));
const selectedSameCityRoad = eligibleSelectedSameCityRoad
  ? await resolveSelectedSameCityRoad(tx, {
      locationId: route.location_id, source: routeSourceCity, destination: routeDestinationCity,
      origin: finalOriginCoords!, destinationPoint: finalHotelCoords!,
      bufferTime: await this.distanceHelper.getBufferTime(tx, 2),
    })
  : null;
if (eligibleSelectedSameCityRoad && !selectedSameCityRoad) {
  // No invented KM or blanket same-city bypass. Keep the existing distance
  // resolution/strict daily validation and record the exact master to inspect.
  console.warn('[SAME_CITY_SELECTED_MASTER_UNRESOLVED]', {
    planId, routeId: route.itinerary_route_ID, locationId: route.location_id,
    day: routeIndex, source: routeSourceCity, destination: routeDestinationCity,
  });
}
const preferStoredRouteDistance =
  preferUnselectedHotelSameCityMaster ||
  (preferTransportRoute && (!isSameCityMasterJourney || canUseSameCityMaster)) || (
  Number(plan.itinerary_preference) === 3 && !isHouseboatDay && !didHotelFirstCheckin &&
  isDirectCityTransfer({
    routeSource: routeSourceCity,
    source: sourceCity,
    destination: finalTravelDestinationName,
    routeStart: routeStartCoords,
    origin: finalOriginCoords,
    hasHotelPoint: !!automaticHotelPoint || !!hasValidHotelCoords,
    hasSightseeing: hasAttractionOnCurrentRoute,
    hasVia: hasExplicitViaRouteOnCurrentRoute || viaSelectedIds.length > 0,
  })
);
let mandatoryFinalRoad = undefined as Awaited<ReturnType<MandatoryRoadTransferResolver['resolve']>> | undefined;
if (useMandatoryRoad && this.canonicalCityKey(sourceCity) !== this.canonicalCityKey(finalTravelDestinationName)) {
  mandatoryFinalRoad = await mandatoryRoadResolver!.resolve(finalOriginCoords, finalHotelCoords,
    await this.distanceHelper.getBufferTime(tx,2), false);
  if (!mandatoryFinalRoad) {
    const message = `Day ${routeIndex}: verified mandatory road transfer unavailable for ${sourceCity} to ${finalTravelDestinationName}. Recalculate with an available routing provider.`;
    if (!skipOptionalSightseeingForTransfer && !options?.scopeToRouteId && !hasExplicitViaRouteOnCurrentRoute && viaSelectedIds.length === 0 && hasAttractionOnCurrentRoute) {
      throw new OptionalDirectTransferRetry(Number(route.itinerary_route_ID),message);
    }
    throw new ItineraryLunchConflict(message);
  }
  this.logBookingRule({rule:'MANDATORY_ROAD_TRANSFER_VERIFIED',planId,routeId:route.itinerary_route_ID,day:routeIndex,
    sourceCity,destination:finalTravelDestinationName,distanceKm:mandatoryFinalRoad.distanceKm,travelTime:mandatoryFinalRoad.travelTime,bufferTime:mandatoryFinalRoad.bufferTime});
}

const { row: toHotelRow, nextTime: tAfterHotel } =
  await this.hotelBuilder.buildToHotel(tx, {
    planId,
    routeId: route.itinerary_route_ID,
    order: hotelOrder,
    startTime: hotelStartTime,
    travelLocationType: 2,
    userId: createdByUserId,
    sourceLocationName: sourceCity,
    destinationLocationName: finalTravelDestinationName,

    // Use the actual current position whenever it is valid.
    // Do not depend on addedHotspotIds because Fit Here preview can rebuild
    // a scoped route while still having a valid current coordinate.
    sourceCoords: hasValidCurrentCoords
      ? {
          lat: Number(currentCoords!.lat),
          lon: Number(currentCoords!.lon),
        }
      : undefined,

    // Prefer actual selected-hotel coordinates, then a resolvable guest
    // overnight location. City coordinates are the legacy fallback.
    scheduledRoadLeg: emptyViaRoad ?? selectedSameCityRoad ?? mandatoryFinalRoad ?? (automaticHotelPoint ? roadLeg?.(currentCoords, automaticHotelPoint, hotelRoadBuffer) : undefined),
    destCoords: finalHotelCoords,
    preferStoredRouteDistance,
  });

 // RULE 3: Fix "06:58 AM" time bug using proper UTC date conversion
 // FIX: Hotel end time should be the actual arrival time from travel calculation,
 // NOT route_end_time. Route-end should only be a cutoff if we exceed it.
        let adjustedHotelRow = { ...toHotelRow };

 // Extract the computed hotel arrival time from the builder result
 // The builder's nextTime is the arrival at destination
        let hotelArrivalTimeWrapped = tAfterHotel;
        let hotelArrivalTimeSeconds = timeToSeconds(hotelArrivalTimeWrapped);
        const hotelStartTimeSeconds = timeToSeconds(hotelStartTime);

 // If wrapped arrival is earlier than start, treat it as next-day arrival.
        let hotelArrivalAbsoluteSeconds = hotelArrivalTimeSeconds;
        if (hotelArrivalAbsoluteSeconds < hotelStartTimeSeconds) {
          hotelArrivalAbsoluteSeconds += 86400;
        }

        let splitFinalTransfer: ReturnType<typeof splitLunchFinalTransfer> = null;
        // The final hotel transfer is not evaluated by the hotspot lunch gate.
        // Reserve lunch before committing this row, preserving its full travel
        // time, road buffer and distance. Do not shift visits or fixed anchors.
        if (reserveLunch) {
          const absoluteStart = this.toAbsoluteSecondsForRoute(hotelStartTime, routeStartSeconds);
          const absoluteEnd = absoluteStart + (hotelArrivalAbsoluteSeconds - hotelStartTimeSeconds);
          const deadline = lunchHotelDeadline;
          if (overlapsLunch(absoluteStart, absoluteEnd) || ((reserveInteriorHotelTravel || emptyViaRoad) && absoluteEnd > deadline)) {
            const travelSeconds = timeToSeconds(TimeConverter.toTimeString(adjustedHotelRow.hotspot_traveling_time));
            const bufferSeconds = adjustedHotelRow.itinerary_travel_type_buffer_time == null ? 0 :
              timeToSeconds(TimeConverter.toTimeString(adjustedHotelRow.itinerary_travel_type_buffer_time));
            const allowSplit = !isFirstRoute && !isLastRoute &&
              this.canonicalCityKey(sourceCity) !== this.canonicalCityKey(destinationCity);
            // Use the same feasibility calculation as candidate admission, with
            // the final row's measured travel and buffer; reject inconsistent timing.
            const durationMatches = absoluteEnd - absoluteStart === travelSeconds + bufferSeconds;
            const measuredKm = Number(adjustedHotelRow.hotspot_travelling_distance);
            let scheduled = durationMatches
              ? planLunchFinalTransfer(absoluteStart, deadline, travelSeconds, bufferSeconds,
                  measuredKm, allowSplit)
              : null;
            // Reuse the final row's measured metrics, not an independent route
            // projection. Only recover artificial idle time if it is enough.
            if (!scheduled && durationMatches && allowSplit &&
                Number.isFinite(measuredKm) && measuredKm > 0) {
              const earlier = recoverableSourcePhaseDeparture(hotelStartTime);
              if (earlier !== null) {
                const recovered = planLunchFinalTransfer(earlier, deadline, travelSeconds,
                  bufferSeconds, measuredKm, allowSplit);
                if (recovered) {
                  scheduled = recovered;
                  this.logBookingRule({ rule: 'SOURCE_PHASE_CLOCK_RECOVERED_FOR_LUNCH',
                    planId, routeId: route.itinerary_route_ID, day: routeIndex,
                    originalStart: hotelStartTime,
                    recoveredStart: secondsToTime(wrapToDay(recovered.start)),
                    recoveredEnd: secondsToTime(wrapToDay(recovered.end)),
                    recoveredIdleSeconds: absoluteStart - earlier,
                    travelSeconds, bufferSeconds, measuredKm });
                }
              }
            }
            splitFinalTransfer = scheduled?.parts ?? null;
            if (!scheduled) {
              console.warn('[RouteLunch] FINAL_TRANSFER_CANNOT_FIT', {
                planId, routeId: route.itinerary_route_ID, day: routeIndex,
                sourceCity, destination: finalTravelDestinationName,
                start: hotelStartTime, end: hotelArrivalTimeWrapped,
                deadline: secondsToTime(wrapToDay(deadline)),
                travelSeconds, bufferSeconds, measuredKm, durationMatches,
                routeStartSeconds, availableSeconds: deadline - absoluteStart,
                currentLocationName, preferStoredRouteDistance,
                scheduledVisitCount: hotspotRows.filter(row => Number(row.itinerary_route_ID) === Number(route.itinerary_route_ID) && Number(row.item_type) === 4).length,
                optionalRetry: skipOptionalSightseeingForTransfer,
                recoverableDepartureSeconds: recoverableSourcePhaseDeparture(hotelStartTime),
              });
              const message = `Day ${routeIndex}: ${sourceCity} to ${finalTravelDestinationName} cannot fit the full measured final transfer and fixed lunch break before ${secondsToTime(wrapToDay(deadline))} (travel ${Math.ceil(travelSeconds / 60)} min, buffer ${Math.ceil(bufferSeconds / 60)} min, distance ${measuredKm} km). ${skipOptionalSightseeingForTransfer ? 'Even without optional sightseeing, adjust the mandatory journey or route timing.' : 'Review route timing and mandatory travel.'}`;
              if (durationMatches && Number.isFinite(measuredKm) && measuredKm > 0 &&
                  Number.isSafeInteger(travelSeconds) && travelSeconds > 0 &&
                  Number.isSafeInteger(bufferSeconds) && bufferSeconds >= 0 &&
                  reserveInteriorHotelTravel && !skipOptionalSightseeingForTransfer &&
                  !options?.scopeToRouteId && !hasExplicitViaRouteOnCurrentRoute &&
                  viaSelectedIds.length === 0) {
                // A fresh build recalculates travel from the real remaining location.
                // Retry even when a logical clock advance, not a visit, caused the failure.
                throw new OptionalDirectTransferRetry(Number(route.itinerary_route_ID), message);
              }
              throw new ItineraryLunchConflict(message);
            }
            const start = scheduled.start;
            const end = scheduled.end;
            hotelStartTime = secondsToTime(wrapToDay(start));
            hotelArrivalAbsoluteSeconds = end;
            hotelArrivalTimeWrapped = secondsToTime(wrapToDay(end));
            hotelArrivalTimeSeconds = timeToSeconds(hotelArrivalTimeWrapped);
            this.logBookingRule({ rule: splitFinalTransfer ? 'LUNCH_SPLIT_FINAL_TRANSFER' : 'LUNCH_SAFE_FINAL_TRANSFER', planId,
              routeId: route.itinerary_route_ID, day: routeIndex,
              start: hotelStartTime, end: hotelArrivalTimeWrapped,
              durationSeconds: absoluteEnd - absoluteStart });
          }
        }

 // Log the calculation for proof
        if (this.verboseTimelineProofLogs) {
          const routeEndSeconds_local = timeToSeconds(routeEndTime);
 console.log('[TimelineBuilder][PROOF] Hotel travel and checkin calculation', {
            planId,
            routeId: route.itinerary_route_ID,
            hotelTravelStart: hotelStartTime,
            hotelTravelEnd: hotelArrivalTimeWrapped,
            hotelArrivalSeconds: hotelArrivalTimeSeconds,
            hotelArrivalAbsoluteSeconds,
            routeEndSeconds: routeEndSeconds_local,
            exceeds: hotelArrivalAbsoluteSeconds > routeEndSeconds_local,
            excessMinutes: hotelArrivalAbsoluteSeconds > routeEndSeconds_local ?
              Math.floor((hotelArrivalAbsoluteSeconds - routeEndSeconds_local) / 60) : 0,
          });
        }

 // Latest allowed arrival is the route's configured end time (route_end_time).
        const hotelCutoffSeconds = routeEndSeconds;

 // Use the actual arrival time, but respect the route cutoff
        if (
          (
            reserveInteriorHotelTravel ||
            emptyViaRoad ||
            (
              options?.scopeToRouteId === route.itinerary_route_ID &&
              routeEndSeconds > routeStartSeconds
            )
          ) &&
          hotelArrivalAbsoluteSeconds > hotelCutoffSeconds
        ) {
          throw new BadRequestException(`Day ${routeIndex}: full measured final transfer exceeds the route deadline. Adjust mandatory travel timing.`);
        }
        const finalHotelEndSeconds = Math.min(hotelArrivalAbsoluteSeconds, hotelCutoffSeconds);
        const finalHotelEndTime = secondsToTime(wrapToDay(finalHotelEndSeconds));

 // Ensure start time uses proper UTC conversion
        adjustedHotelRow.hotspot_start_time = TimeConverter.toDate(hotelStartTime);
        adjustedHotelRow.hotspot_end_time = TimeConverter.toDate(finalHotelEndTime);

        if (splitFinalTransfer) {
          // Retain item_type 5 for both parts so running KM/time stay in the
          // same pricing category. The existing lunch pass inserts the break.
          for (const part of splitFinalTransfer) {
            hotspotRows.push({
              ...adjustedHotelRow,
              hotspot_start_time: TimeConverter.toDate(secondsToTime(wrapToDay(part.start))),
              hotspot_end_time: TimeConverter.toDate(secondsToTime(wrapToDay(part.end))),
              hotspot_traveling_time: TimeConverter.toDate(secondsToTime(part.travelSeconds)),
              itinerary_travel_type_buffer_time: TimeConverter.toDate(secondsToTime(part.bufferSeconds)),
              hotspot_travelling_distance: part.distanceKm,
            });
          }
        } else {
          hotspotRows.push(adjustedHotelRow);
        }
        const adjustedHotelEndTime = finalHotelEndTime;
        currentTime = adjustedHotelEndTime;
        currentLocationName = "Hotel";
        if (hotelInfo?.coords) {
          currentCoords = hotelInfo.coords;
        }

 // 4) RETURN / CLOSING ROW FOR HOTEL (item_type = 6)
 // FIX: Checkin time should be the hotel arrival time, not route_end_time
        const { row: closeHotelRow, nextTime: tClose } =
          await this.hotelBuilder.buildReturnToHotel(tx, {
            planId,
            routeId: route.itinerary_route_ID,
            order: hotelOrder,
 startTime: adjustedHotelEndTime, // Use the actual arrival time
            userId: createdByUserId,
          });

 // Log checkin for proof
        if (this.verboseTimelineProofLogs) {
 console.log('[TimelineBuilder][PROOF] Hotel checkin anchoring', {
            planId,
            routeId: route.itinerary_route_ID,
            hotelArrivalWrapped: adjustedHotelEndTime,
            checkinTime: closeHotelRow.hotspot_start_time,
            checkinEndTime: closeHotelRow.hotspot_end_time,
            anchoredToArrival: true,
            previouslyWronglyAnchoredToRouteEnd: false,
          });
        }

        hotspotRows.push(closeHotelRow);
        order++;
        currentTime = tClose;

        this.logBookingRule({
          rule: 'DAY2_VALARA_RCA_SUMMARY',
          quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
          planId,
          routeId: route.itinerary_route_ID,
          acceptedOrder: hotspotRows
            .filter((r: any) => Number((r as any).itinerary_route_ID || 0) === Number(route.itinerary_route_ID || 0) && Number((r as any).item_type || 0) === 4)
            .map((r: any) => Number((r as any).hotspot_ID || 0)),
          cheeyapparaAdded: isHotspotAlreadyPlanned(228),
          valaraAdded: isHotspotAlreadyPlanned(357),
          valaraInsertedBy: null,
          cheeyapparaRejectedReasons: [],
          conclusion: 'diagnostics_only_rca_trace',
        });
      }

 // 5.a) LAST ROUTE EMPTY-DAY RESCUE
 //
 // Case-06 pattern:
 // Last route Mahabalipuram -> Chennai has a large free gap before final
 // transfer, and runner proves timing-fit candidates exist, but normal
 // scheduling inserted no hotspots.
 //
 // This rescue is intentionally narrow:
 // - last route only
 // - only when this route has zero attraction rows
 // - only candidates already selected/classified for this route
 // - still respects duplicate guard, operating hours, route end, and
 // final departure/arrival deadline.
      if (isLastRoute && !isHouseboatDay && !useOrderedIntercitySightseeing) {
        const currentRouteId = Number(route.itinerary_route_ID || 0);

        const hasAttractionOnCurrentRoute = hotspotRows.some(
          (row: any) =>
            Number((row as any).itinerary_route_ID || 0) === currentRouteId &&
            Number((row as any).item_type || 0) === 4 &&
            Number((row as any).hotspot_ID || 0) > 0,
        );

        if (!hasAttractionOnCurrentRoute && Array.isArray(selectedHotspots) && selectedHotspots.length > 0) {
          const departureCityNameForRescue = String(
            (plan.departure_location as string) ||
              destinationCity ||
              currentLocationName ||
              '',
          )
            .split('|')[0]
            .trim();

          const routeContextForRescue: CarryForwardRouteContext = {
            routeId: currentRouteId,
            routeDay: Number((route as any).no_of_days || routeIndex || 0),
            sourceCity,
            destinationCity,
          };

          const bucketRank = (bucketValue: any): number => {
            const bucket = String(bucketValue || '').toLowerCase();

            if (bucket === 'source' || bucket === 'source_fallback') return 1;
            if (
              bucket === 'via' ||
              bucket === 'en_route' ||
              bucket === 'corridor' ||
              bucket === 'matrix' ||
              bucket === 'source_to_destination'
            ) {
              return 2;
            }
            if (bucket === 'destination' || bucket === 'dest') return 3;
            return 4;
          };

          const rescueCandidates = [...(selectedHotspots as any[])]
            .filter((hs: any) => {
              const hotspotId = Number((hs as any).hotspot_ID || 0);
              if (!hotspotId) return false;
              if (isHotspotAlreadyPlanned(hotspotId)) return false;

              const master = hotspotMap.get(hotspotId) as any;
              const enriched = {
                ...hs,
                hotspot_location:
                  (hs as any).hotspot_location ||
                  master?.hotspot_location ||
                  '',
                hotspot_to_location:
                  (hs as any).hotspot_to_location ||
                  master?.hotspot_to_location ||
                  master?.hotspot_location ||
                  '',
              };

              const compatibility = this.isCarryForwardHotspotCompatibleWithRoute(
                enriched as any,
                routeContextForRescue,
              );

              return compatibility.compatible;
            })
            .sort((a: any, b: any) => {
              const bucketDiff =
                bucketRank((a as any).matched_bucket || (a as any).__bucket) -
                bucketRank((b as any).matched_bucket || (b as any).__bucket);
              if (bucketDiff !== 0) return bucketDiff;

              const ap = Number((a as any).hotspot_priority ?? 9999);
              const bp = Number((b as any).hotspot_priority ?? 9999);
              if (ap !== bp) return ap - bp;

              const ad = Number((a as any).hotspot_distance ?? 9999);
              const bd = Number((b as any).hotspot_distance ?? 9999);
              return ad - bd;
            });

          const rescueLimit = Math.max(
            1,
            Math.min(3, this.estimateRouteHotspotCapacity(route as any)),
          );

          let rescuedCount = 0;

          for (const sh of rescueCandidates) {
            if (rescuedCount >= rescueLimit) break;

            const hotspotId = Number((sh as any).hotspot_ID || 0);
            if (!hotspotId) continue;

            const hotspotData = hotspotMap.get(hotspotId) as any;
            if (!hotspotData) continue;

            if (
              rejectDuplicatePlanHotspot(hotspotId, {
                routeId: currentRouteId,
                routeDay: Number((route as any).no_of_days || routeIndex || 0),
                sourceCity,
                destinationCity,
                branch: 'last_route_empty_day_rescue',
                selection: sh,
                hotspotName: String(
                  hotspotData?.hotspot_name ||
                    (sh as any)?.hotspot_name ||
                    '',
                ),
              })
            ) {
              continue;
            }

            const hotspotLocationName = String(
              hotspotData.hotspot_location ||
                (sh as any).hotspot_location ||
                destinationCity ||
                currentLocationName,
            );

            // Prisma TIME values must reach timeToSeconds as UTC Dates. A
            // locale date string loses the hour when checking the last visit.
            const hotspotDuration = hotspotData.hotspot_duration || '01:00:00';

            const hotspotType = String(
              hotspotData.hotspot_type ||
              hotspotData.hotspotType ||
              '',
            ).trim().toLowerCase();

            const hotspotCoords = {
              lat: Number(
                hotspotData.hotspot_latitude ?? 0,
              ),
              lon: Number(
                hotspotData.hotspot_longitude ?? 0,
              ),
            };

            const rescueShoppingDayWindow =
              resolveShoppingDayWindow(
                hotspotType,
                currentTime,
                lastRouteArrivalDeadlineSeconds,
              );

            if (
              rescueShoppingDayWindow.applies &&
              !rescueShoppingDayWindow.allowed
            ) {
              this.logBookingRule({
                rule: 'SHOPPING_DAY_WINDOW_REJECTED',
                quoteId:
                  (plan as any).quote_id ??
                  (plan as any).quoteId ??
                  (plan as any).quote_ID ??
                  null,
                planId,
                routeId: currentRouteId,
                hotspotId,
                hotspotType,
                isArrivalDay: isArrivalDayRoute,
                isDepartureDay: true,
                arrivalTimeSeconds:
                  shoppingArrivalTimeSeconds,
                departureTimeSeconds:
                  shoppingDepartureTimeSeconds,
                availableFreeTimeSeconds:
                  rescueShoppingDayWindow
                    .availableFreeTimeSeconds,
                reason:
                  rescueShoppingDayWindow.reason,
                branch:
                  'last_route_empty_day_rescue',
              });

              continue;
            }

            const rescueShoppingSchedulingStartTime =
              rescueShoppingDayWindow.applies
                ? secondsToTime(
                    wrapToDay(
                      rescueShoppingDayWindow
                        .schedulingStartSeconds,
                    ),
                  )
                : currentTime;

            let currentAbsoluteSeconds =
              timeToSeconds(
                rescueShoppingSchedulingStartTime,
              );

            if (
              currentAbsoluteSeconds <
              routeStartSeconds
            ) {
              currentAbsoluteSeconds += 86400;
            }

            const travelToHotspotTime = await this.calculateTravelTimeWithCoords(
              tx,
              currentLocationName,
              hotspotLocationName,
              currentCoords,
              hotspotCoords,
            );

            const travelToHotspotSeconds = timeToSeconds(travelToHotspotTime);
            const hotspotDurationSeconds = timeToSeconds(hotspotDuration);

            let visitStartSeconds = currentAbsoluteSeconds + travelToHotspotSeconds;
            let visitEndSeconds = visitStartSeconds + hotspotDurationSeconds;

            if (visitEndSeconds > routeEndSeconds) {
              this.logHotspotCandidateEvaluation({
                routeId: currentRouteId,
                hotspotId,
                name: String(hotspotData.hotspot_name || `hotspot_${hotspotId}`),
                matchedBucket: (sh as any).matched_bucket ?? null,
                priority: Number((sh as any).hotspot_priority ?? 0),
                isMustVisit: Number((sh as any).hotspot_priority ?? 0) > 0,
                distanceFromRoute: Number.isFinite(Number((sh as any).hotspot_distance))
                  ? Number((sh as any).hotspot_distance)
                  : null,
                openingTime: null,
                closingTime: null,
                visitTime: `${secondsToTime(wrapToDay(visitStartSeconds))} - ${secondsToTime(wrapToDay(visitEndSeconds))}`,
                isOpenAtVisitTime: false,
                selected: false,
                rejectedReasons: [
                  'Rejected: last_route_empty_day_rescue visit exceeds route end',
                ],
              });
              continue;
            }

            const jsDay = route.itinerary_route_date
              ? new Date(route.itinerary_route_date).getDay()
              : 0;
            const dayOfWeek = (jsDay + 6) % 7;

            const timingSummary = this.getTimingWindowSummary(
              timingMap,
              hotspotId,
              dayOfWeek,
            );

            let operatingCheck = this.checkHotspotOperatingHoursFromMap(
              timingMap,
              hotspotId,
              dayOfWeek,
              visitStartSeconds,
              visitEndSeconds,
            );
            let openingWindowStartSeconds: number | null = null;

            if (
              !operatingCheck.canVisitNow &&
              operatingCheck.nextWindowStart &&
              this.shouldAllowWaitUntilOpenForCandidate(Number((sh as any).hotspot_priority ?? 0), hotspotType)
            ) {
              let nextWindowStartSeconds = timeToSeconds(operatingCheck.nextWindowStart);
              while (nextWindowStartSeconds < visitStartSeconds) {
                nextWindowStartSeconds += 86400;
              }

              const waitedVisitEndSeconds = nextWindowStartSeconds + hotspotDurationSeconds;

              if (waitedVisitEndSeconds <= routeEndSeconds) {
                const waitedCheck = this.checkHotspotOperatingHoursFromMap(
                  timingMap,
                  hotspotId,
                  dayOfWeek,
                  nextWindowStartSeconds,
                  waitedVisitEndSeconds,
                );

                if (waitedCheck.canVisitNow) {
                  visitStartSeconds = nextWindowStartSeconds;
                  visitEndSeconds = waitedVisitEndSeconds;
                  openingWindowStartSeconds = nextWindowStartSeconds;
                  operatingCheck = {
                    canVisitNow: true,
                    nextWindowStart: null,
                    isClosedForDay: false,
                  };
                }
              }
            }

            if (!operatingCheck.canVisitNow) {
              this.logHotspotCandidateEvaluation({
                routeId: currentRouteId,
                hotspotId,
                name: String(hotspotData.hotspot_name || `hotspot_${hotspotId}`),
                matchedBucket: (sh as any).matched_bucket ?? null,
                priority: Number((sh as any).hotspot_priority ?? 0),
                isMustVisit: Number((sh as any).hotspot_priority ?? 0) > 0,
                distanceFromRoute: Number.isFinite(Number((sh as any).hotspot_distance))
                  ? Number((sh as any).hotspot_distance)
                  : null,
                openingTime: timingSummary.openingTime,
                closingTime: timingSummary.closingTime,
                visitTime: `${secondsToTime(wrapToDay(visitStartSeconds))} - ${secondsToTime(wrapToDay(visitEndSeconds))}`,
                isOpenAtVisitTime: false,
                selected: false,
                rejectedReasons: [
                  operatingCheck.isClosedForDay
                    ? 'Rejected: last_route_empty_day_rescue closed on this day'
                    : (
                        !this.shouldAllowWaitUntilOpenForCandidate(Number((sh as any).hotspot_priority ?? 0), hotspotType)
                          ? `Rejected: wait-to-open disabled for priority ${Number((sh as any).hotspot_priority ?? 0)} hotspot`
                          : 'Rejected: last_route_empty_day_rescue outside operating hours'
                      ),
                ],
              });
              continue;
            }

            const candidateCity = hotspotLocationName.split('|')[0].trim();
            const travelToDepartureType = this.getTravelLocationType(
              candidateCity,
              departureCityNameForRescue,
            );

            const travelToDeparture = await this.distanceHelper.fromSourceAndDestination(
              tx,
              candidateCity,
              departureCityNameForRescue,
              travelToDepartureType,
              hotspotCoords,
              destCityCoords,
            );

            const travelToDepartureSeconds =
              timeToSeconds(travelToDeparture.travelTime) +
              timeToSeconds(travelToDeparture.bufferTime);

            const projectedArrivalAtDeparture =
              visitEndSeconds + travelToDepartureSeconds;

            if (projectedArrivalAtDeparture > lastRouteArrivalDeadlineSeconds) {
              this.logHotspotCandidateEvaluation({
                routeId: currentRouteId,
                hotspotId,
                name: String(hotspotData.hotspot_name || `hotspot_${hotspotId}`),
                matchedBucket: (sh as any).matched_bucket ?? null,
                priority: Number((sh as any).hotspot_priority ?? 0),
                isMustVisit: Number((sh as any).hotspot_priority ?? 0) > 0,
                distanceFromRoute: Number.isFinite(Number((sh as any).hotspot_distance))
                  ? Number((sh as any).hotspot_distance)
                  : null,
                openingTime: timingSummary.openingTime,
                closingTime: timingSummary.closingTime,
                visitTime: `${secondsToTime(wrapToDay(visitStartSeconds))} - ${secondsToTime(wrapToDay(visitEndSeconds))}`,
                isOpenAtVisitTime: false,
                selected: false,
                rejectedReasons: [
                  `Rejected: last_route_empty_day_rescue transfer to departure would end at ${secondsToTime(wrapToDay(projectedArrivalAtDeparture))}, beyond deadline ${secondsToTime(wrapToDay(lastRouteArrivalDeadlineSeconds))}`,
                ],
              });
              continue;
            }

            const isEarlyArrivalHotelDeparture =
              isHotelPreferenceEarlyArrival ||
              isVehicleHotelRestEarlyArrival;
                        const currentOrder = order;

            let travelStartTime =
              rescueShoppingSchedulingStartTime;

            let alignedDepartureFromHotel = false;

            const rescueCurrentTimeBeforeShoppingStart =
              this.toAbsoluteSecondsForRoute(
                currentTime,
                routeStartSeconds,
              );

            const rescueShoppingPreStartGapSeconds =
              rescueShoppingDayWindow.applies
                ? Math.max(
                    0,
                    rescueShoppingDayWindow
                      .schedulingStartSeconds -
                      rescueCurrentTimeBeforeShoppingStart,
                  )
                : 0;

            if (
              rescueShoppingPreStartGapSeconds >=
              FREE_TIME_THRESHOLD_SECONDS
            ) {
              const shoppingWaitRow =
                this.buildFreeTimeBreakRow({
                  planId,
                  routeId: currentRouteId,
                  order: currentOrder,
                  startTime: currentTime,
                  endTime:
                    rescueShoppingSchedulingStartTime,
                  userId: createdByUserId,
                });

              shoppingWaitRow.via_location_name =
                'Free time before shopping';

              hotspotRows.push(shoppingWaitRow);
            }

            if (
              isEarlyArrivalHotelDeparture &&
              openingWindowStartSeconds !== null
            ) {
              const desiredDepartureSeconds = openingWindowStartSeconds - travelToHotspotSeconds;
              if (desiredDepartureSeconds > currentAbsoluteSeconds) {
                travelStartTime = secondsToTime(wrapToDay(desiredDepartureSeconds));
                alignedDepartureFromHotel = true;

                const hotelWaitSeconds = desiredDepartureSeconds - currentAbsoluteSeconds;
                if (hotelWaitSeconds >= FREE_TIME_THRESHOLD_SECONDS) {
                  const hotelWaitRow = this.buildFreeTimeBreakRow({
                    planId,
                    routeId: currentRouteId,
                    order: currentOrder,
                    startTime: currentTime,
                    endTime: travelStartTime,
                    userId: createdByUserId,
                  });
                  hotelWaitRow.via_location_name =
                    `Wait at ${currentLocationName} before ${hotspotLocationName} opens`;
                  hotspotRows.push(hotelWaitRow);

                  this.logBookingRule({
                    rule: 'EARLY_ARRIVAL_HOTEL_DEPARTURE_ALIGNED_TO_OPENING',
                    quoteId:
                      (plan as any).quote_id ??
                      (plan as any).quoteId ??
                      (plan as any).quote_ID ??
                      null,
                    planId,
                    routeId: currentRouteId,
                    hotspotId,
                    sourceLocationName: currentLocationName,
                    destinationLocationName: hotspotLocationName,
                    departureTime: travelStartTime,
                    arrivalTime: secondsToTime(wrapToDay(visitStartSeconds)),
                    waitMinutes: Math.floor(hotelWaitSeconds / 60),
                  });
                }
              }
            }

            const travelLocationType = this.getTravelLocationType(
              currentLocationName,
              hotspotLocationName,
            );

            const { row: travelRow, nextTime: tToHotspot } =
              await this.travelBuilder.buildTravelSegment(tx, {
                planId,
                routeId: currentRouteId,
                order: currentOrder,
                item_type: 3,
                travelLocationType,
                startTime: travelStartTime,
                userId: createdByUserId,
                sourceLocationName: currentLocationName,
                destinationLocationName: hotspotLocationName,
                hotspotId,
                fromHotspotId: lastAddedHotspotId ?? undefined,
                sourceCoords: currentCoords,
                destCoords: hotspotCoords,
              });

            hotspotRows.push(
              this.dataAccessService.normalizeTravelRowDistance(
                travelRow,
                currentLocationName,
                hotspotLocationName,
              ),
            );
            currentTime = tToHotspot;

            const visitStartTime = secondsToTime(wrapToDay(visitStartSeconds));
            const visitEndTime = secondsToTime(wrapToDay(visitEndSeconds));

            const travelArrivalSeconds = timeToSeconds(tToHotspot);
            const visitStartWrappedSeconds = timeToSeconds(visitStartTime);

            if (!alignedDepartureFromHotel && visitStartWrappedSeconds > travelArrivalSeconds) {
              const waitGapSeconds = visitStartWrappedSeconds - travelArrivalSeconds;

              if (waitGapSeconds >= FREE_TIME_THRESHOLD_SECONDS) {
                hotspotRows.push(
                  this.buildFreeTimeBreakRow({
                    planId,
                    routeId: currentRouteId,
                    order: currentOrder,
                    startTime: tToHotspot,
                    endTime: visitStartTime,
                    userId: createdByUserId,
                  }),
                );
              }

              currentTime = visitStartTime;
            }

            currentLocationName = hotspotLocationName;
            currentCoords = hotspotCoords;

            const { row: hotspotRow, nextTime: tAfterHotspot } =
              await this.hotspotBuilder.build(tx, {
                planId,
                routeId: currentRouteId,
                order: currentOrder,
                hotspotId,
                startTime: currentTime,
                userId: createdByUserId,
                totalAdult: plan.total_adult,
                totalChildren: plan.total_children,
                totalInfants: plan.total_infants,
                nationality: plan.nationality,
                itineraryPreference: plan.itinerary_preference,
                isConflict: false,
                conflictReason: '',
              });

            hotspotRows.push(hotspotRow);
            options?.acceptedVisits?.set(currentRouteId + '/' + hotspotId,
              'The departure day had no sightseeing. This visit fit before the transfer.');

            markHotspotAsPlanned(hotspotId);
            lastAddedHotspotId = hotspotId;
            order++;
            rescuedCount++;

            currentTime = tAfterHotspot;

            this.logBookingRule({
              rule: 'LAST_ROUTE_EMPTY_DAY_RESCUE_INSERTED',
              quoteId:
                (plan as any).quote_id ??
                (plan as any).quoteId ??
                (plan as any).quote_ID ??
                null,
              planId,
              routeId: currentRouteId,
              routeDay: Number((route as any).no_of_days || routeIndex || 0),
              sourceCity,
              destinationCity,
              departureCityName: departureCityNameForRescue,
              hotspotId,
              hotspotName: String(hotspotData.hotspot_name || ''),
              visitStartTime,
              visitEndTime,
              projectedArrivalAtDeparture: secondsToTime(
                wrapToDay(projectedArrivalAtDeparture),
              ),
              deadline: secondsToTime(wrapToDay(lastRouteArrivalDeadlineSeconds)),
              reason:
                'Last route had no attractions despite valid candidates. Inserted safe candidate before final transfer.',
            });

            const parkingRowsForHotspot = await this.parkingBuilder.buildForHotspot(tx, {
              planId,
              routeId: currentRouteId,
              hotspotId,
              userId: createdByUserId,
            });

            if (parkingRowsForHotspot && parkingRowsForHotspot.length > 0) {
              parkingRows.push(...parkingRowsForHotspot);
            }
          }

          if (rescuedCount === 0) {
            this.logBookingRule({
              rule: 'LAST_ROUTE_EMPTY_DAY_RESCUE_NO_FIT',
              quoteId:
                (plan as any).quote_id ??
                (plan as any).quoteId ??
                (plan as any).quote_ID ??
                null,
              planId,
              routeId: currentRouteId,
              routeDay: Number((route as any).no_of_days || routeIndex || 0),
              sourceCity,
              destinationCity,
              departureCityName: departureCityNameForRescue,
              candidateCount: rescueCandidates.length,
              deadline: secondsToTime(wrapToDay(lastRouteArrivalDeadlineSeconds)),
              reason:
                'Last-route rescue found candidates but none fit before final departure deadline.',
            });
          }
        }
      }

 // 5) LAST ROUTE ONLY RETURN TO DEPARTURE LOCATION (item_type = 7)

      if (isLastRoute) {
        const departureCityName = String((plan.departure_location as string) || destinationCity || currentLocationName)
          .split('|')[0]
          .trim();

        const pickupSeconds = readMorningRouteClock(route.route_start_time);
        const previousRoute = previousRouteByRouteId.get(Number(route.itinerary_route_ID));
        const finalRouteRows = hotspotRows.filter(row => Number(row.itinerary_route_ID) === route.itinerary_route_ID);
        const dayHasMovement = finalRouteRows.some(row =>
          [4, 5, 7].includes(row.item_type) || row.item_type === 3 && !row.allow_break_hours);
        // Give Auto Add the first chance to use the window. Keep the verified
        // direct pickup and leisure block when no visit or other movement fits.
        if (freshScopedRebuild && !dayHasMovement) {
          // Candidate evaluation can advance currentTime without adding a timeline row.
          const endOfScheduledBlocks = Math.max(0, ...finalRouteRows.map(row =>
            timeToSeconds(TimeConverter.toTimeString(row.hotspot_end_time))));
          if (await addDirectAirportWindow(endOfScheduledBlocks)) continue;
        }
        const verifiedHotelTransferOnly = !isFirstRoute && !isHouseboatDay && Number(plan.itinerary_preference) === 3 &&
          isTransferOnlyLastRouteByReportDeadline && !dayHasMovement &&
          (!options?.scopeToRouteId || options.preserveExistingHotspots === false);
        if (
          pickupSeconds !== null && previousRoute && isPlanAirportDepartureRoute(route, plan) &&
          isMorningAirportReportWindow(pickupSeconds, lastRouteArrivalDeadlineSeconds,
            this.extractPlanTimeOfDaySeconds(plan.trip_end_date_and_time)) &&
          this.isSameCity(previousRoute.next_visiting_location || '', sourceCity) &&
          !viaSelectedIds.length &&
          (verifiedHotelTransferOnly || (!this.isSameCity(sourceCity, departureCityName) &&
            !hotspotRows.some(row => Number(row.itinerary_route_ID) === route.itinerary_route_ID)))
        ) {
          const hasVia = await tx.dvi_itinerary_via_route_details.count({
            where: { itinerary_route_ID: route.itinerary_route_ID, itinerary_plan_ID: planId, deleted: 0, status: 1 },
          });
          const pickupHotel = hasVia ? null : await this.getHotelDetailsForRoute(tx, planId, previousRoute.itinerary_route_ID);
          const supplierPickup = !hasVia && verifiedHotelTransferOnly && !pickupHotel?.hotelId
            ? await this.verifiedRouteHotelPoint(tx, planId, previousRoute.itinerary_route_ID, sourceCity) : undefined;
          if (pickupHotel?.hotelId || supplierPickup) {
            const { adjustedAirportPickupTime, ...transfer } = await buildDirectAirportTransfer(tx, {
              planId,
              routeId: route.itinerary_route_ID,
              locationId: route.location_id,
              hotelId: pickupHotel?.hotelId ?? null,
              verifiedSupplierPickup: supplierPickup,
              allowAirportPickupWarnings: options?.allowAirportPickupWarnings,
              earliestAdjustedPickupSeconds: options?.adjustLateAirportPickup
                ? Math.max(0, ...finalRouteRows.map(row => timeToSeconds(TimeConverter.toTimeString(row.hotspot_end_time))))
                : undefined,
              reserveLeisure: verifiedHotelTransferOnly,
              minimumReportingMarginSeconds: verifiedHotelTransferOnly ? timeToSeconds(await this.distanceHelper.getBufferTime(tx, 2)) : undefined,
              source: sourceCity,
              destination: departureCityName,
              pickupSeconds,
              reportDeadlineSeconds: Math.min(lastRouteArrivalDeadlineSeconds, timeToSeconds(routeEndTime)),
              order,
              userId: createdByUserId,
            });
            if (adjustedAirportPickupTime) {
              adjustedAirportPickup = { routeId: route.itinerary_route_ID, time: adjustedAirportPickupTime };
            }
            const transferStart = timeToSeconds(TimeConverter.toTimeString(transfer.hotspot_start_time));
            if (verifiedHotelTransferOnly && !transfer.airportPickupWarning) {
              verifiedAirportRouteId = Number(route.itinerary_route_ID);
            }
            if (verifiedHotelTransferOnly && !transfer.airportPickupWarning && transferStart > timeToSeconds(currentTime)) {
              const leisure = this.buildFreeTimeBreakRow({ planId, routeId: route.itinerary_route_ID, order: order++,
                startTime: currentTime, endTime: secondsToTime(transferStart), userId: createdByUserId });
              leisure.via_location_name = 'Leisure / Shopping Time';
              hotspotRows.push(leisure);
              transfer.hotspot_order = order;
            }
            hotspotRows.push(transfer);
            continue;
          }
        }

        let returnTrimGuard = 0;
        while (returnTrimGuard < 12) {
          const currentTimeSecondsForReturn = timeToSeconds(currentTime);
          const normalizedCurrentTimeSeconds =
            currentTimeSecondsForReturn < routeStartSeconds
              ? currentTimeSecondsForReturn + 86400
              : currentTimeSecondsForReturn;

          const estimatedReturnForFit = await this.distanceHelper.fromSourceAndDestination(
            tx,
            currentLocationName,
            departureCityName,
            this.getTravelLocationType(currentLocationName, departureCityName),
            currentCoords,
            destCityCoords,
          );
          const estimatedReturnSecondsForFit =
            timeToSeconds(estimatedReturnForFit.travelTime) +
            timeToSeconds(estimatedReturnForFit.bufferTime);

          if (normalizedCurrentTimeSeconds + estimatedReturnSecondsForFit <= lastRouteArrivalDeadlineSeconds) {
            break;
          }

          const lastAttractionIndex = [...hotspotRows]
            .map((row, idx) => ({ row, idx }))
            .filter(
              ({ row }) =>
                Number(row.item_type ?? 0) === 4 &&
                Number((row as any).itinerary_route_ID || 0) === Number(route.itinerary_route_ID || 0),
            )
            .map(({ idx }) => idx)
            .pop();

          if (lastAttractionIndex == null) {
            break;
          }

          let removalStartIndex = lastAttractionIndex;
          while (removalStartIndex > 0) {
            const previousRow = hotspotRows[removalStartIndex - 1];
            if (
              Number(previousRow.item_type ?? 0) === 3 &&
              Number((previousRow as any).itinerary_route_ID || 0) === Number(route.itinerary_route_ID || 0)
            ) {
              removalStartIndex -= 1;
              continue;
            }
            break;
          }

          // Preserve the return deadline. Explicit Via choices are preferences;
          // a visit which no longer fits may be omitted without blocking save.
          const selectedVisitsToTrim = hotspotRows.slice(removalStartIndex)
            .filter((row: any) =>
              Number(row?.itinerary_route_ID || 0) === Number(route.itinerary_route_ID || 0) &&
              Number(row?.item_type || 0) === 4 &&
              viaSelectedIds.includes(Number(row?.hotspot_ID || 0))
            ).map((row: any) => Number(row.hotspot_ID));
          if (selectedVisitsToTrim.length > 0) {
            this.logBookingRule({ rule: 'VIA_SELECTED_RETURN_TRIMMED', planId,
              routeId: route.itinerary_route_ID, skippedHotspotIds: selectedVisitsToTrim });
            // Do not retain parking charges for omitted selected visits.
            for (let i = parkingRows.length - 1; i >= 0; i--) {
              const parking = parkingRows[i] as any;
              if (Number(parking.itinerary_route_ID) === Number(route.itinerary_route_ID) &&
                  selectedVisitsToTrim.includes(Number(parking.hotspot_ID))) parkingRows.splice(i, 1);
            }
          }
          const removedRows = hotspotRows.splice(removalStartIndex);
          for (const removedRow of removedRows) {
            if (Number(removedRow.item_type ?? 0) === 4 && Number(removedRow.hotspot_ID ?? 0) > 0) {
              addedHotspotIds.delete(Number(removedRow.hotspot_ID));
            }
          }

          currentTime = effectiveRouteStartTime;
          currentLocationName = routeStartLocationName;
          currentCoords = routeStartCoords
            ? { lat: routeStartCoords.lat, lon: routeStartCoords.lon }
            : currentCoords;

          for (const row of hotspotRows) {
            const rowEndTime = this.toStoredTimeString((row as any).hotspot_end_time);
            if (rowEndTime) {
              currentTime = rowEndTime;
            }

            if (Number(row.item_type ?? 0) === 4 && Number(row.hotspot_ID ?? 0) > 0) {
              const rowHotspotData = hotspotMap.get(Number(row.hotspot_ID));
              if (rowHotspotData) {
                currentLocationName = String(rowHotspotData.hotspot_location || currentLocationName)
                  .split('|')[0]
                  .trim();
                currentCoords = {
                  lat: Number(rowHotspotData.hotspot_latitude ?? 0),
                  lon: Number(rowHotspotData.hotspot_longitude ?? 0),
                };
              }
            }
          }

          returnTrimGuard += 1;
        }

        const returnTravelLocationType = this.getTravelLocationType(currentLocationName, departureCityName);
        const selectedDepartureRoad =
          currentCoords && destCityCoords
            ? await resolveSelectedSameCityRoad(tx, {
                locationId: route.location_id,
                source: currentLocationName,
                destination: departureCityName,
                origin: currentCoords,
                destinationPoint: destCityCoords,
                bufferTime: await this.distanceHelper.getBufferTime(
                  tx, returnTravelLocationType,
                ),
              })
            : null;

        const estimatedReturn =
          selectedDepartureRoad ??
          await this.distanceHelper.fromSourceAndDestination(
            tx,
            currentLocationName,
            departureCityName,
            returnTravelLocationType,
            currentCoords,
            destCityCoords,
          );
        const estimatedReturnSeconds =
          timeToSeconds(estimatedReturn.travelTime) +
          timeToSeconds(estimatedReturn.bufferTime);
        const anchoredReturnStartSeconds = Math.max(
  timeToSeconds(currentTime),
  lastRouteArrivalDeadlineSeconds - estimatedReturnSeconds,
);

const returnStartTime =
  secondsToTime(wrapToDay(anchoredReturnStartSeconds));

const departureLeisureShoppingWindow =
  resolveShoppingDayWindow(
    'shopping_mall',
    currentTime,
    anchoredReturnStartSeconds,
  );

if (
  departureLeisureShoppingWindow.applies &&
  departureLeisureShoppingWindow.allowed
) {
  const departureLeisureStartTime =
    secondsToTime(
      wrapToDay(
        departureLeisureShoppingWindow.schedulingStartSeconds,
      ),
    );

  const leisureRow = this.buildFreeTimeBreakRow({
    planId,
    routeId: route.itinerary_route_ID,
    order: order++,
    startTime: departureLeisureStartTime,
    endTime: returnStartTime,
    userId: createdByUserId,
  });

  leisureRow.via_location_name = 'Leisure / Shopping Time';
  hotspotRows.push(leisureRow);

  this.logBookingRule({
    rule: 'DEPARTURE_LEISURE_SHOPPING_INSERTED',
    quoteId:
      (plan as any).quote_id ??
      (plan as any).quoteId ??
      (plan as any).quote_ID ??
      null,
    planId,
    routeId: route.itinerary_route_ID,
    gapStart: departureLeisureStartTime,
    gapEnd: returnStartTime,
    availableFreeTimeSeconds:
      departureLeisureShoppingWindow.availableFreeTimeSeconds,
  });
} else {
  this.logBookingRule({
    rule: 'DEPARTURE_LEISURE_SHOPPING_REJECTED',
    quoteId:
      (plan as any).quote_id ??
      (plan as any).quoteId ??
      (plan as any).quote_ID ??
      null,
    planId,
    routeId: route.itinerary_route_ID,
    currentTime,
    returnStartTime,
    departureTimeSeconds: shoppingDepartureTimeSeconds,
    availableFreeTimeSeconds:
      departureLeisureShoppingWindow.availableFreeTimeSeconds,
    reason: departureLeisureShoppingWindow.reason,
  });
}

        const { row: returnRow, nextTime: tAfterReturn } =
          await this.returnBuilder.buildReturnToDeparture(tx, {
            planId,
            routeId: route.itinerary_route_ID,
            order: order++,
            startTime: returnStartTime,
            travelLocationType: returnTravelLocationType,
            userId: createdByUserId,
            currentLocationName,
 // PHP PARITY: Only use coordinates (Haversine) if we actually visited hotspots.
            sourceCoords: currentCoords,
            destCoords: destCityCoords,
            scheduledRoadLeg: selectedDepartureRoad ?? undefined,
          });

        hotspotRows.push(returnRow);
        currentTime = tAfterReturn;
        currentLocationName = plan.departure_location as string;
      }
    }

    // Materialise only surviving, unchanged split candidates. Existing visit
    // removal still operates on a single incoming travel row during scheduling.
    for (const [row, parts] of lunchSplitSightseeingRows) {
      const index = hotspotRows.indexOf(row);
      if (index < 0) continue;
      const read = (value: any) => timeToSeconds(TimeConverter.toTimeString(value));
      const visit = hotspotRows.find(candidate => Number(candidate.itinerary_route_ID) === Number(row.itinerary_route_ID) &&
        Number(candidate.item_type) === 4 && Number(candidate.hotspot_ID) === Number(row.hotspot_ID));
      if (!visit || read(row.hotspot_start_time) !== parts[0].start ||
          read(row.hotspot_end_time) !== parts[1].end || read(visit.hotspot_start_time) < parts[1].end ||
          read(row.hotspot_traveling_time) !== parts[0].travelSeconds + parts[1].travelSeconds ||
          Math.round(Number(row.hotspot_travelling_distance) * 100) !==
            Math.round(Number(parts[0].distanceKm) * 100) + Math.round(Number(parts[1].distanceKm) * 100)) {
        throw new ItineraryLunchConflict(`Lunch-split sightseeing travel changed during optimisation on route ${row.itinerary_route_ID}. Rebuild the route.`);
      }
      hotspotRows.splice(index, 1, ...parts.map(part => ({
        ...row,
        hotspot_start_time: TimeConverter.toDate(secondsToTime(part.start)),
        hotspot_end_time: TimeConverter.toDate(secondsToTime(part.end)),
        hotspot_traveling_time: TimeConverter.toDate(secondsToTime(part.travelSeconds)),
        itinerary_travel_type_buffer_time: TimeConverter.toDate(secondsToTime(part.bufferSeconds)),
        hotspot_travelling_distance: part.distanceKm,
      })));
      this.logBookingRule({ rule: 'LUNCH_SPLIT_SIGHTSEEING_TRAVEL', planId,
        routeId: row.itinerary_route_ID, hotspotId: row.hotspot_ID, parts });
    }

    // Persist one fixed lunch row per eligible route. Do not hide conflicting visits
    // or create a break on top of an actual drive. Existing flexible waits are split.
    for (const routeId of lunchRouteIds) {
      const rows = hotspotRows.filter(row => Number(row.itinerary_route_ID) === routeId);
      if (!rows.length) continue;
      const readSeconds = (value: any) => timeToSeconds(TimeConverter.toTimeString(value));
      const flexible = (row: HotspotDetailRow) => Number(row.item_type) === 3 && Number(row.allow_break_hours) === 1 && Number(row.allow_via_route) !== 1;
      const overlapping = rows.filter(row => overlapsLunch(readSeconds(row.hotspot_start_time), readSeconds(row.hotspot_end_time)));
      const blocking = overlapping.find(row => !flexible(row));
      if (blocking) {
        const blockedRoute = routes.find(route => Number(route.itinerary_route_ID) === routeId);
        console.warn('[RouteLunch] FIXED_ACTIVITY_CONFLICT', {
          planId, routeId,
          day: routes.findIndex(route => Number(route.itinerary_route_ID) === routeId) + 1,
          source: blockedRoute?.location_name,
          destination: blockedRoute?.next_visiting_location,
          rows: overlapping.filter(row => !flexible(row)).map(row => ({
            itemType: row.item_type, hotspotId: row.hotspot_ID,
            label: row.via_location_name, order: row.hotspot_order,
            start: TimeConverter.toTimeString(row.hotspot_start_time),
            end: TimeConverter.toTimeString(row.hotspot_end_time),
          })),
        });
        const day = routes.findIndex(route => Number(route.itinerary_route_ID) === routeId) + 1;
        throw new ItineraryLunchConflict(`${day ? 'Day ' + day + '. ' : ''}The 1:00–1:45 PM lunch break overlaps with scheduled travel or a visit. Adjust the day's timing before saving.`);
      }
      const lunchOrder = overlapping[0]?.hotspot_order ?? rows.find(row => readSeconds(row.hotspot_start_time) >= LUNCH_END_SECONDS)?.hotspot_order ?? Math.max(...rows.map(row => Number(row.hotspot_order))) + 1;
      for (const row of overlapping) {
        const index = hotspotRows.indexOf(row);
        const parts = outsideLunch(readSeconds(row.hotspot_start_time), readSeconds(row.hotspot_end_time));
        const replacements = parts.map(([start, end]) => {
          const part = this.buildFreeTimeBreakRow({ planId, routeId, order: row.hotspot_order,
            startTime: secondsToTime(start), endTime: secondsToTime(end), userId: createdByUserId });
          part.via_location_name = row.via_location_name;
          return part as HotspotDetailRow;
        });
        hotspotRows.splice(index, 1, ...replacements);
      }
      const lunch = this.buildFreeTimeBreakRow({ planId, routeId, order: Number(lunchOrder),
        startTime: '13:00:00', endTime: '13:45:00', userId: createdByUserId });
      lunch.via_location_name = LUNCH_LABEL;
      const insertAt = hotspotRows.findIndex(row => Number(row.itinerary_route_ID) === routeId && readSeconds(row.hotspot_start_time) >= LUNCH_END_SECONDS);
      if (insertAt >= 0) hotspotRows.splice(insertAt, 0, lunch);
      else {
        const lastIndex = hotspotRows.reduce((last, row, index) => Number(row.itinerary_route_ID) === routeId ? index : last, -1);
        hotspotRows.splice(lastIndex + 1, 0, lunch);
      }
    }

    const verifiedGapHotspotsByRoute = await fillAutomaticSightseeingGaps(tx, plan, routes, trailingSightseeingWindows,
      hotspotRows, parkingRows, dailyKmLimit(globalSettingsForBuilder?.itinerary_distance_limit)).catch(error => {
      console.warn('[AutomaticSightseeing] Gap context unavailable', { planId,
        message: error instanceof Error ? error.message : String(error) });
      return undefined;
    });

    if (lunchRouteIds.size) {
      const activities = await tx.dvi_itinerary_route_activity_details.findMany({
        where: { itinerary_plan_ID: planId, itinerary_route_ID: { in: [...lunchRouteIds] }, status: 1, deleted: 0 },
        select: { itinerary_route_ID: true, hotspot_ID: true },
      });
      for (const routeId of lunchRouteIds) {
        const route = routes.find(item => Number(item.itinerary_route_ID) === routeId);
        if (!route) continue;
        const day = (new Date(route.itinerary_route_date).getUTCDay() + 6) % 7;
        const rows = hotspotRows.filter(row => Number(row.itinerary_route_ID) === routeId);
        const fixed = new Set(activities.filter(item => item.itinerary_route_ID === routeId).map(item => item.hotspot_ID));
        const openingLunch = fitLunchBeforeOpening(rows, (id, arrived, visitStart, visitEnd) => {
          const opening = this.checkHotspotOperatingHoursFromMap(timingMap, id, day, arrived, arrived).nextWindowStart;
          return opening !== null && timeToSeconds(opening) === visitStart &&
            this.checkHotspotOperatingHoursFromMap(timingMap, id, day, visitStart, visitEnd).canVisitNow;
        });
        const flexibleRows = openingLunch?.rows ?? await planFlexibleRouteLunch(rows, {
          point: id => {
            const place = hotspotMap.get(id);
            return tripPoint(place?.hotspot_latitude, place?.hotspot_longitude);
          },
          canAdvance: (id, start, end) => !isScopedProtectedHotspot(id) && !fixed.has(id) &&
            this.checkHotspotOperatingHoursFromMap(timingMap, id, day, start, end).canVisitNow,
          distanceLimit: dailyKmLimit(globalSettingsForBuilder?.itinerary_distance_limit),
        });
        if (!flexibleRows) continue;
        const index = hotspotRows.findIndex(row => Number(row.itinerary_route_ID) === routeId);
        for (let i = hotspotRows.length - 1; i >= index; i--) {
          if (Number(hotspotRows[i].itinerary_route_ID) === routeId) hotspotRows.splice(i, 1);
        }
        hotspotRows.splice(index, 0, ...flexibleRows);
      }
    }

 // FINAL VALIDATION: Enforce route_end_time constraints before returning
 // Check each row to ensure it doesn't exceed its route's end time
    const routeEndTimesMap = new Map<number, number>();
 const routeStartTimesMap = new Map<number, number>(); // NEW: Track start times too
    for (const route of routes) {
      const routeId = route.itinerary_route_ID;
      const routeStartSeconds = timeToSeconds(
        typeof route.route_start_time === 'string'
          ? route.route_start_time
          : `${String((route.route_start_time as any).getUTCHours()).padStart(2, '0')}:${String((route.route_start_time as any).getUTCMinutes()).padStart(2, '0')}:${String((route.route_start_time as any).getUTCSeconds()).padStart(2, '0')}`
      );
      let routeEndSeconds = timeToSeconds(
        typeof route.route_end_time === 'string'
          ? route.route_end_time
          : `${String((route.route_end_time as any).getUTCHours()).padStart(2, '0')}:${String((route.route_end_time as any).getUTCMinutes()).padStart(2, '0')}:${String((route.route_end_time as any).getUTCSeconds()).padStart(2, '0')}`
      );
      if (routeEndSeconds < routeStartSeconds) {
        routeEndSeconds += 86400;
      }
      routeStartTimesMap.set(routeId, routeStartSeconds);
      routeEndTimesMap.set(routeId, routeEndSeconds);
    }

    const validationCount = { violations: 0, marked: 0, hotelPreStart: 0 };
    for (const row of hotspotRows) {
      const routeId = row.itinerary_route_ID;
      const routeStartSeconds = routeStartTimesMap.get(routeId);
      const routeEndSeconds = routeEndTimesMap.get(routeId) || 86400;

 // NEW VALIDATION: Hotel rows before route start (day-boundary bug check)
 // Mark hotel rows (item_type=5 TRAVEL_TO_HOTEL, item_type=6 CHECKIN) that appear
 // before the current route's start time. These are previous-day hotel checkout rows
 // incorrectly attached to the current day.
      if ((row.item_type === 5 || row.item_type === 6) && routeStartSeconds != null) {
        const startTimeVal = row.hotspot_start_time;
        let rowStartSeconds = 0;
        if (startTimeVal instanceof Date) {
          rowStartSeconds = startTimeVal.getUTCHours() * 3600 +
                            startTimeVal.getUTCMinutes() * 60 +
                            startTimeVal.getUTCSeconds();
        } else {
          rowStartSeconds = timeToSeconds(String(startTimeVal || '00:00:00'));
        }

 // Check if hotel row starts before route start time
        if (rowStartSeconds < routeStartSeconds) {
          validationCount.hotelPreStart++;

          const rowStartString = secondsToTime(rowStartSeconds);
          if (this.verboseTimelineProofLogs) {
 console.log('[HotelDayBoundary][PROOF] Hotel row before route start - parity mode keeps row', {
              planId,
              routeId,
              itemType: row.item_type,
              itemTypeName: row.item_type === 5 ? 'TRAVEL_TO_HOTEL' : 'CHECKIN',
              rowStartString,
              rowStartSeconds,
              routeStartSeconds,
              gapSeconds: routeStartSeconds - rowStartSeconds,
              gapMinutes: Math.floor((routeStartSeconds - rowStartSeconds) / 60),
              action: 'No conflict mutation in PHP parity mode',
            });
          }
        }
      }

 // Get row's end time in seconds (handle Date objects)
      const endTimeVal = row.hotspot_end_time;
      let rowEndSeconds = 0;
      if (endTimeVal instanceof Date) {
        rowEndSeconds = endTimeVal.getUTCHours() * 3600 +
                        endTimeVal.getUTCMinutes() * 60 +
                        endTimeVal.getUTCSeconds();
      } else {
        rowEndSeconds = timeToSeconds(String(endTimeVal || '00:00:00'));
      }

 // Check if row end exceeds route end (allowing for overnight routes)
      if (rowEndSeconds > routeEndSeconds && rowEndSeconds < 86400 - routeEndSeconds) {
 // This is a violation (end time is past route end, accounting for wrapping)
        validationCount.violations++;

        if (this.verboseTimelineProofLogs) {
 console.log('[TimelineBuilder][PROOF] Route-end violation observed - parity mode keeps row', {
            planId,
            routeId,
            itemType: row.item_type,
            rowEndSeconds,
            routeEndSeconds,
            excessSeconds: rowEndSeconds - routeEndSeconds,
            excessMinutes: Math.floor((rowEndSeconds - routeEndSeconds) / 60),
          });
        }
      }
    }

    if (this.verboseTimelineProofLogs && validationCount.violations > 0) {
 console.log('[TimelineBuilder][PROOF] Route-end validation complete', {
        planId,
        totalViolations: validationCount.violations,
        markedAsConflict: validationCount.marked,
      });
    }

    const routeRejectionSummaryByRoute = this.rejectionPolicyService.getSummaryByRoute();

    if (sameCityHotspotPolicyConfig.enabled) {
      const sameCityPolicyViolations = findSameCityPolicyViolations({
        rows: hotspotRows.filter(row => {
          const day = scopedRoutes.find(r => Number(r.itinerary_route_ID) === Number(row.itinerary_route_ID));
          return !day || !normaliseViaSelectedHotspotIds((day as any).via_selected_hotspot_ids).includes(Number(row.hotspot_ID));
        }) as any,
        allHotspots: allHotspots as any,
        contexts: sameCityRoutePolicyContexts,
        config: sameCityHotspotPolicyConfig,
        protectedHotspotIds: protectedScopedHotspotIds,
        routeOnlyHotspotIdsByRoute,
        priorityLimitsByRoute,
        fallbackHotspotByRoute,
        verifiedGapHotspotsByRoute,
        hotspotLocationMatchesCity: (location: string, cityKey: string) =>
          this.hotspotLocationMatchesCity(location, cityKey),
      });

      this.logBookingRule({
        rule: 'SAME_CITY_POLICY_FINAL_VALIDATION',
        planId,
        scopeToRouteId: options?.scopeToRouteId ?? null,
        violationCount: sameCityPolicyViolations.length,
        violations: sameCityPolicyViolations,
      });

      if (sameCityPolicyViolations.length > 0) {
        throw new Error(
          `Same-city hotspot policy validation failed for ${sameCityPolicyViolations.length} automatic hotspot row(s).`,
        );
      }
    }

    for (const inspectedRoute of scopedRoutes as any[]) {
      const requested = normaliseViaSelectedHotspotIds(inspectedRoute.via_selected_hotspot_ids);
      if (!requested.length) continue;
      const built = (hotspotRows as any[])
        .filter(row => Number(row?.itinerary_route_ID) === Number(inspectedRoute.itinerary_route_ID) && Number(row?.item_type) === 4)
        .map(row => Number(row.hotspot_ID));
      const missing = requested.filter(id => !built.includes(id));
      const schedulingReasons = viaSelectedPreflightFailures.get(Number(inspectedRoute.itinerary_route_ID || 0));
      if (missing.length > 0) {
        this.logBookingRule({
          rule: 'VIA_SELECTED_PARTIAL_SCHEDULE', planId,
          routeId: Number(inspectedRoute.itinerary_route_ID),
          routeDay: Number(inspectedRoute.no_of_days || 1),
          requestedHotspotIds: requested, scheduledHotspotIds: built,
          skippedHotspotIds: missing, reasons: schedulingReasons ?? [],
        });
      }
    }
    return { hotspotRows, parkingRows, routeRejectionSummaryByRoute, sameCityPriorityDecisions, fallbackHotspotByRoute, verifiedAirportRouteId, adjustedAirportPickup };
  }

 /**
   * Decide if this is the last route of the plan (used for item_type = 7).
 */
  private async isLastRouteOfPlan(
    tx: Tx,
    planId: number,
    routeId: number,
  ): Promise<boolean> {
    const last = await (tx as any).dvi_itinerary_route_details.findFirst({
      where: { itinerary_plan_ID: planId, deleted: 0 },
      orderBy: [
        { itinerary_route_date: "desc" },
        { itinerary_route_ID: "desc" },
      ],
    });

    if (!last) return false;
    return last.itinerary_route_ID === routeId;
  }

 /**
   * Day-1 special: Fetch top 3 priority hotspots from source city only.
   * Enforces:
   * - hotspot_priority > 0 (priority hotspots only)
   * - normalized location matches source city
   * - sorted by priority asc, then distance asc
   * - limited to 3 hotspots
 */
  private async fetchDay1TopPrioritySourceHotspots(
    tx: Tx,
    planId: number,
    routeId: number,
    sourceCity: string,
    destinationCity: string,
    excludedHotspotIds?: Set<number>,
    maxResults: number = 3,
    includeZeroPriority: boolean = false,
  ): Promise<SelectedHotspot[]> {
    return (await this.day1SourceFallbackService.fetch(
      tx,
      planId,
      routeId,
      sourceCity,
      destinationCity,
      excludedHotspotIds,
      maxResults,
      includeZeroPriority,
    )) as SelectedHotspot[];
  }

 /**
   * Fetch available hotspots for a given route location.
   *
   * In PHP: the `includeHotspotInItinerary()` function is called for each hotspot
   * that is available at the route's location, in priority order.
   *
   * We replicate this by:
   * 1. Get the route's location_name or next_visiting_location
   * 2. Query dvi_hotspot_place for hotspots matching that location (by name)
   * 3. Return them sorted by priority
   *
   * NOTE: In the schema, dvi_hotspot_place doesn't have a location_id field.
   * Instead, it has hotspot_location (text) which must be matched against
   * the route's location_name or next_visiting_location.
   *
   * @param allHotspots - Pre-fetched array of all active hotspots (performance optimization)
   * @param maxSourceHotspots - Optional limit for source location hotspots (for Day 1 arrival city)
 */
  private async fetchSelectedHotspotsForRoute(
    tx: Tx,
    planId: number,
    routeId: number,
    allHotspots: any[],
    maxSourceHotspots?: number,
    skipDestinationHotspots?: boolean,
    forceDirectDestination?: boolean,
  ): Promise<SelectedHotspot[]> {
    return (await this.routeHotspotSelectionService.fetch(
      tx,
      planId,
      routeId,
      allHotspots,
      maxSourceHotspots,
      skipDestinationHotspots,
      forceDirectDestination,
    )) as SelectedHotspot[];
  }

  private async getHotspotLocationName(
    tx: Tx,
    hotspotId: number,
  ): Promise<string | null> {
    return this.travelDataService.getHotspotLocationName(tx, hotspotId);
  }

 /**
   * Get the hotel city/location used for travel-to-hotel segment for a route.
   *
   * In PHP, this comes from your big hotel-selection query joining:
   *   dvi_itinerary_route_details + dvi_stored_locations + dvi_hotel + dvi_hotel_rooms
   *
   * TODO: Replace this placeholder with the real query and returned city field.
 */
  private async getHotelLocationNameForRoute(
    tx: Tx,
    planId: number,
    routeId: number,
  ): Promise<string | null> {
    return this.travelDataService.getHotelLocationNameForRoute(tx, planId, routeId);
  }

  private async verifiedRouteHotelPoint(tx: Prisma.TransactionClient, planId: number, routeId: number, city: string) {
    const local = await this.getHotelDetailsForRoute(tx, planId, routeId);
    if (local?.isHouseboat) return undefined;
    if (local?.hotelId) return await matchingHotelPoint(tx, local.hotelId, city) ?? undefined;
    try {
      // The airport pickup resolver verifies the selected supplier code and coordinates in the TBO master.
      return (await resolveSupplierAirportPickup(tx, planId, routeId)).point;
    } catch (error) {
      if (!isUnresolvedSupplierPickup(error)) throw error;
      return undefined;
    }
  }

  private async getHotelDetailsForRoute(
    tx: Tx,
    planId: number,
    routeId: number,
  ): Promise<{ hotelId: number; hotelName: string | null; hotelCity: string | null; isHouseboat?: boolean; coords?: { lat: number; lon: number } } | null> {
    return this.travelDataService.getHotelDetailsForRoute(tx, planId, routeId);
  }

 /**
   * Calculate travel time between two locations (matching PHP logic).
   * Returns HH:MM:SS format string.
 */
  private async calculateTravelTime(
    tx: Tx,
    sourceLocationName: string,
    destinationLocationName: string,
  ): Promise<string> {
    return this.travelDataService.calculateTravelTime(tx, sourceLocationName, destinationLocationName);
  }

  private hasUsableCoords(
    coords?: { lat: number; lon: number } | null,
  ): coords is { lat: number; lon: number } {
    return this.travelDataService.hasUsableCoords(coords);
  }

  private normalizePlaceLookupKey(value: string | null | undefined): string {
    return this.travelDataService.normalizePlaceLookupKey(value);
  }

  private async resolvePlaceCoords(
    tx: Tx,
    cityName: string | null | undefined,
    preferredSide: 'source' | 'destination' = 'source',
  ): Promise<{ lat: number; lon: number } | undefined> {
    return this.travelDataService.resolvePlaceCoords(tx, cityName, preferredSide);
  }

  private async resolveCityCoords(
    tx: Tx,
    cityName: string | null | undefined,
    preferredSide: 'source' | 'destination' = 'source',
  ): Promise<{ lat: number; lon: number } | undefined> {
    return this.travelDataService.resolveCityCoords(tx, cityName, preferredSide);
  }

  private async calculateTravelTimeWithCoords(
    tx: Tx,
    sourceLocationName: string,
    destinationLocationName: string,
    sourceCoords?: { lat: number; lon: number },
    destCoords?: { lat: number; lon: number },
  ): Promise<string> {
    return this.travelDataService.calculateTravelTimeWithCoords(
      tx,
      sourceLocationName,
      destinationLocationName,
      sourceCoords,
      destCoords,
    );
  }

  private async calculateProjectedArrivalToRouteDestination(
    tx: Tx,
    route: RouteRow,
    hotspotLocationName: string,
    visitEndSeconds: number,
    hotspotCoords?: { lat: number; lon: number },
    destCityCoords?: { lat: number; lon: number },
  ): Promise<{ projectedArrivalSeconds: number; travelToDestSeconds: number }> {
    return this.travelDataService.calculateProjectedArrivalToRouteDestination(
      tx,
      route,
      hotspotLocationName,
      visitEndSeconds,
      hotspotCoords,
      destCityCoords,
    );
  }

  private toAbsoluteSecondsForRoute(timeValue: string, routeStartSeconds: number): number {
    return this.anchorPolicyService.toAbsoluteSecondsForRoute(timeValue, routeStartSeconds);
  }

  private buildFixedTimelineAnchors(
    hotspotRows: HotspotDetailRow[],
    routeId: number,
    routeStartSeconds: number,
    routeEndSeconds: number,
    currentTime: string,
  ): FixedTimelineAnchor[] {
    return this.anchorPolicyService.buildFixedTimelineAnchors(
      hotspotRows,
      routeId,
      routeStartSeconds,
      routeEndSeconds,
      currentTime,
    );
  }

  private buildRealGapIntervals(anchors: FixedTimelineAnchor[]): RealGapInterval[] {
    return this.anchorPolicyService.buildRealGapIntervals(anchors);
  }

  private buildSameCityContinuationContext(
    route: RouteRow,
    previousRoute: RouteRow | undefined,
    hotspotRows: HotspotDetailRow[],
  ): SameCityContinuationContext {
    return this.anchorPolicyService.buildSameCityContinuationContext(route, previousRoute, hotspotRows);
  }

  private async evaluateCandidateInsertion(
    input: CandidateFeasibilityInput,
  ): Promise<CandidateFeasibilityResult> {
    const traceTiming = (phase: string) => input.reserveLunch
      ? (details: Record<string, unknown>) => this.logBookingRule({
          rule: 'LUNCH_CANDIDATE_TIMING_DETAIL', phase, planId: input.route.itinerary_plan_ID,
          routeId: input.route.itinerary_route_ID, hotspotId: input.hotspotId,
          from: input.currentLocationName, to: input.hotspotLocationName,
          destination: input.destinationCity, ...details,
        })
      : undefined;
    const initial = await this.candidateFeasibilityService.evaluateCandidateInsertion({
      ...input, onLunchTimingRejection: traceTiming('initial'),
    });
    if (!input.reserveLunch || !initial.feasible || initial.startSeconds == null || initial.endSeconds == null || !initial.travelTimeToHotspot) return initial;
    const current = this.toAbsoluteSecondsForRoute(input.currentTime, input.routeStartSeconds);
    const travel = timeToSeconds(initial.travelTimeToHotspot);
    const shifted = lunchSafeDeparture(current, travel, initial.startSeconds, initial.endSeconds);
    const checkFinalTransfer = async (result: CandidateFeasibilityResult): Promise<CandidateFeasibilityResult> => {
      if (result.feasible && result.endSeconds != null && input.canFinishLunchHotelTransfer &&
          !(await input.canFinishLunchHotelTransfer(result.endSeconds, input.hotspotLocationName, input.hotspotCoords))) {
        return { feasible: false, reason: 'lunch_final_transfer_reservation_failed', rejectedByDayEndReturnCheck: true };
      }
      return result;
    };
    if (!shifted) return checkFinalTransfer(initial);
    const evaluated = await this.candidateFeasibilityService.evaluateCandidateInsertion({
      ...input,
      rejectIfOutsideOperatingWindow: true,
      currentTime: secondsToTime(wrapToDay(shifted.evaluationDeparture)),
      onLunchTimingRejection: traceTiming('after_lunch_shift'),
    });
    if (!evaluated.feasible) {
      traceTiming('shift_rejected')?.({ reason: evaluated.reason, originalDepartureSeconds: current,
        originalVisitStartSeconds: initial.startSeconds, originalVisitEndSeconds: initial.endSeconds,
        travelDurationSeconds: travel, shiftedDepartureSeconds: shifted.departure,
        evaluationDepartureSeconds: shifted.evaluationDeparture });
    }
    const normalResult: CandidateFeasibilityResult = !evaluated.feasible ||
      evaluated.startSeconds == null || evaluated.endSeconds == null ||
      overlapsLunch(evaluated.startSeconds, evaluated.endSeconds)
      ? { feasible: false, reason: 'lunch_window_visit_does_not_fit' }
      : await checkFinalTransfer({ ...evaluated,
          lunchTravelStartTime: secondsToTime(wrapToDay(shifted.departure)) });
    if (normalResult.feasible || !input.allowSplitSightseeingTravel || input.isLastRoute ||
        !input.canFinishLunchHotelTransfer || !this.hasUsableCoords(input.currentCoords) ||
        !this.hasUsableCoords(input.hotspotCoords) ||
        !Number.isSafeInteger(current) || !Number.isSafeInteger(travel) ||
        current < input.routeStartSeconds || current >= LUNCH_START_SECONDS ||
        current + travel <= LUNCH_START_SECONDS || input.routeEndSeconds >= 86400 ||
        this.canonicalCityKey(input.currentLocationName) === this.canonicalCityKey(input.hotspotLocationName)) {
      return normalResult;
    }
    // Virtual departure shifts arrival by exactly 45 minutes; actual driving
    // starts at current, is interrupted by lunch, and resumes at 13:45.
    const splitArrival = current + travel + LUNCH_END_SECONDS - LUNCH_START_SECONDS;
    const splitEvaluation = await this.candidateFeasibilityService.evaluateCandidateInsertion({
      ...input, rejectIfOutsideOperatingWindow: true,
      currentTime: secondsToTime(current + LUNCH_END_SECONDS - LUNCH_START_SECONDS),
      onLunchTimingRejection: traceTiming('split_sightseeing_travel'),
    });
    if (!splitEvaluation.feasible || splitEvaluation.startSeconds == null || splitEvaluation.endSeconds == null ||
        splitEvaluation.startSeconds < splitArrival || splitEvaluation.endSeconds > input.routeEndSeconds ||
        timeToSeconds(splitEvaluation.travelTimeToHotspot || '') !== travel ||
        overlapsLunch(splitEvaluation.startSeconds, splitEvaluation.endSeconds)) return normalResult;
    const checked = await checkFinalTransfer(splitEvaluation);
    if (!checked.feasible) return checked;
    return { ...checked, lunchTravelStartTime: secondsToTime(current),
      lunchSplitTravel: { start: current, travel } };
  }

  private async evaluateAnchorGapInsertion(
    tx: Tx,
    hotspotRows: HotspotDetailRow[],
    hotspotMap: Map<number, any>,
    routeId: number,
    routeStartSeconds: number,
    routeEndSeconds: number,
    currentTime: string,
    candidateLocationName: string,
    candidateCoords: { lat: number; lon: number },
    candidateEndSeconds: number,
    protectedStrictSlots?: ProtectedStrictSlot[],
  ): Promise<AnchorGapFeasibilityResult> {
    return this.candidateFeasibilityService.evaluateAnchorGapInsertion(
      tx,
      hotspotRows,
      hotspotMap,
      routeId,
      routeStartSeconds,
      routeEndSeconds,
      currentTime,
      candidateLocationName,
      candidateCoords,
      candidateEndSeconds,
      protectedStrictSlots,
    );
  }

  private parsePlanDateTime(value: unknown): Date | null {
    return this.anchorPolicyService.parsePlanDateTime(value);
  }

  private extractPlanTimeOfDaySeconds(value: unknown): number | null {
    return this.anchorPolicyService.extractPlanTimeOfDaySeconds(value);
  }

  private toStoredTimeString(value: unknown): string | null {
    return this.anchorPolicyService.toStoredTimeString(value);
  }

 /**
   * Determine travel location type (matches PHP getTravelLocationType)
   * @param startLocation - Starting location name (can contain pipe-separated values)
   * @param endLocation - Ending location name (can contain pipe-separated values)
   * @returns 1 if same location (local), 2 if different location (outstation)
 */
  private getTravelLocationType(
    startLocation: string,
    endLocation: string,
  ): 1 | 2 {
    return this.anchorPolicyService.getTravelLocationType(startLocation, endLocation);
  }
}

// --- RECENT EDITS BELOW --- //
