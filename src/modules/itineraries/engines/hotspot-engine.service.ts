// REPLACE-WHOLE-FILE
// FILE: src/modules/itineraries/engines/hotspot-engine.service.ts

import { Injectable, Logger } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { normaliseViaSelectedHotspotIds, assertSelectedOnlyVisits } from "../utils/via-selected-hotspot-mode";
import { BadRequestException } from "@nestjs/common";
import { PrismaService } from "../../../prisma.service";
import { TimelineBuilder, OptionalDirectTransferRetry } from "./helpers/timeline.builder";
import { ParkingChargeBuilder } from "./helpers/parking-charge.builder";
import { rebuildWithOptionalDirectTransferRetry } from "./helpers/optional-direct-transfer-retry.helper";
import { dailyKmLimit, dailyViolations, dailyLimitMessage, matchingMasterDistance, chooseOptionalKmRemoval, type DailyViolation } from './helpers/strict-daily-km.helper';
import type { TimelineOsrmRouteCache } from "./helpers/timeline-osrm-route-cache";
import { TimelineEnricher } from "./helpers/timeline.enricher";
import { OperatingHoursChecker } from "./helpers/timeline.operating-hours";
import { TimeConverter } from "./helpers/time-converter";
import { normalizeCityName } from "../utils/city-normalization.util";
import {
  RebuildSummary,
  RouteRejectionSummary,
  RebuildWarning,
  RebuildWarningSeverity,
} from "./helpers/types";
import { buildRebuildReport } from "./helpers/rebuild-report.helper";
import { findTerminalTravelAndOvernightRows } from "./helpers/terminal-route-pair.helper";
import { repairStaleManualTerminalTravel } from './helpers/manual-terminal-travel-repair.helper';
import { HotelTravelBuilder } from './helpers/hotel-travel.builder';
import { TimelineTravelDataService } from './helpers/timeline-travel-data.service';
import type { SameCityAllocationPlan } from "../services/same-city-cross-day-optimizer.service";
import { deleteExistingRebuildRows, lockItineraryForRebuild, withRebuildTransactionRetry } from '../utils/rebuild-transaction.util';
import { persistApprovedHotspotRebuild, type PlannedRebuild } from './helpers/approved-hotspot-rebuild';

type Tx = Prisma.TransactionClient;

@Injectable()
export class HotspotEngineService {
  private readonly logger = new Logger(HotspotEngineService.name);

 // We don't use Nest DI for helpers so you don't have to touch the module.
  private readonly operatingHoursChecker = new OperatingHoursChecker();

  constructor(private readonly prisma: PrismaService) {}

  /** Apply an already validated allocation under the caller's plan transaction. */
  rebuildApprovedHotspots(tx: Tx, planId: number, routeIds: number[], rows: PlannedRebuild) {
    return persistApprovedHotspotRebuild(tx, planId, routeIds, rows);
  }

 /**
   * Main entry called from ItinerariesService inside a prisma.$transaction.
   * Mirrors PHP: wipes old hotspot timeline & parking charges and rebuilds them.
 */
  async rebuildRouteHotspots(
    tx: Tx,
    planId: number,
    existingHotspotsFromService?: any[],
    options?: {
      protectedRouteHotspotIds?: number[];
      protectedHotspotIds?: number[];
      acceptedVisits?: Map<string, string>;
      /** Preserve the current selected sightseeing set during a scoped rebuild. */
      preserveExistingHotspots?: boolean;
      anchorOrderByRoute?: Record<number, number>;
      preferredManualPlacementByRoute?: Record<number, {
        hotspotOrder?: number;
        hotspotStartTime?: Date | string | null;
        hotspotEndTime?: Date | string | null;
        replacedHotspotId?: number;
      }>;
      sameCityAllocationPlan?: SameCityAllocationPlan | null;
      osrmRouteCache?: TimelineOsrmRouteCache;
 /** Scope delete + rebuild to a single route. Used by preview simulations to avoid rebuilding every day. */
      scopeToRouteId?: number;
      allowScopedSameCityFallback?: boolean;
      prepareAirportSightseeingWindow?: boolean;
      allowAirportPickupWarnings?: boolean;
      adjustLateAirportPickup?: boolean;
      /** A generic return leg is not proof of a verified hotel pickup. */
      requireVerifiedAirportPickup?: boolean;
 /** Skip parking charge rebuild (safe for preview since it rolls back). */
      skipParking?: boolean;
    },
  ): Promise<{
    shiftedItems: any[];
    droppedItems: any[];
    rebuildSummary: RebuildSummary;
    warnings: RebuildWarning[];
    routeRejectionSummaryByRoute: Record<number, RouteRejectionSummary>;
    adjustedAirportPickupRouteId?: number;
  }> {
    await lockItineraryForRebuild(tx, planId);
    // Source of truth: server-side master route and configured hard ceiling, never the browser's submitted KM.
    const kmSettings = await tx.dvi_global_settings.findFirst({ where: { status: 1, deleted: 0 }, select: { itinerary_distance_limit: true } });
    const maxDailyKm = dailyKmLimit(kmSettings?.itinerary_distance_limit);
    const dailyKmRoutes = await tx.dvi_itinerary_route_details.findMany({
      where: { itinerary_plan_ID: planId, status: 1, deleted: 0 },
      select: { itinerary_route_ID: true, no_of_days: true, location_name: true, next_visiting_location: true, location_id: true, vehicle_usage: true },
    });
    const kmScopeDays = new Set(dailyKmRoutes.filter(r => !options?.scopeToRouteId || Number(r.itinerary_route_ID) === Number(options.scopeToRouteId)).map(r => Number(r.no_of_days)));
    const kmCheckedRoutes = dailyKmRoutes.filter(r => kmScopeDays.has(Number(r.no_of_days)));
    const baseKmTotals = new Map<number, {cents:number;ids:number[]}>();
    for (const r of kmCheckedRoutes) {
      if (r.vehicle_usage === 'STANDBY' || !r.location_id) continue;
      const master = await tx.dvi_stored_locations.findFirst({ where: { location_ID: BigInt(r.location_id), status: 1, deleted: 0 }, select: { source_location: true, destination_location: true, distance: true } });
      const cents = matchingMasterDistance(r, master);
      if (cents === null) continue; // actual built roads are always checked below
      const day = Number(r.no_of_days), total = baseKmTotals.get(day) ?? {cents:0,ids:[]};
      total.cents += cents; total.ids.push(Number(r.itinerary_route_ID)); baseKmTotals.set(day,total);
    }
    const baseKmViolations: DailyViolation[] = [...baseKmTotals].filter(([,v]) => v.cents > Math.round(maxDailyKm * 100)).map(([day,v])=>({day,km:v.cents/100,limit:maxDailyKm,routeIds:v.ids}));
    if (baseKmViolations.length) throw new BadRequestException(dailyLimitMessage(baseKmViolations) + ' Stored mandatory base route distance exceeds the limit.');
    const checkDailyKm = (rows: Parameters<typeof dailyViolations>[1]) => {
      try { return dailyViolations(kmCheckedRoutes, rows, maxDailyKm); }
      catch (error: any) { throw new BadRequestException(String(error?.message || error)); }
    };
 // 1) Fetch current hotspots for the rebuild context. Full route reset callers
 // may intentionally provide active-only rows so cleared user exclusions can
 // be reconsidered by the automatic candidate selector.
    const noVehicleRoutes = await tx.dvi_itinerary_route_details.findMany({ where: { itinerary_plan_ID: planId, vehicle_usage: 'STANDBY', deleted: 0 }, select: { itinerary_route_ID: true } });
    const noVehicleIds = new Set(noVehicleRoutes.map(route => Number(route.itinerary_route_ID)));
    let existingHotspots = existingHotspotsFromService;

    if (!existingHotspots) {
      existingHotspots = await (tx as any).dvi_itinerary_route_hotspot_details.findMany({
        where: {
          itinerary_plan_ID: planId,
 item_type: 4, // Only actual hotspot visits
        },
      });
    }

    existingHotspots = existingHotspots.filter((row: any) => !noVehicleIds.has(Number(row.itinerary_route_ID)));
// 1.5) EXTRACT MANUAL HOTSPOTS BEFORE DELETION
// During a route-scoped rebuild, only manual hotspots from that route
// must participate. Other days must remain untouched.
const houseboatRoutes =
  await tx.dvi_itinerary_route_details.findMany({
    where: {
      itinerary_plan_ID: planId,
      prefer_houseboats: true,
      deleted: 0,
      status: 1,
    },
    select: {
      itinerary_route_ID: true,
    },
  });

const houseboatRouteIds = new Set(
  houseboatRoutes.map(
    route => Number(route.itinerary_route_ID),
  ),
);

// Houseboat days must not restore previous manual attractions after the builder skips sightseeing.
const houseboatManualRouteIds = new Set<number>();
const manualCandidateRouteIds = [...new Set<number>(existingHotspots
  .filter((h: any) => Number(h.hotspot_plan_own_way || 0) === 1 && Number(h.deleted || 0) === 0)
  .map((h: any) => Number(h.itinerary_route_ID || 0))
  .filter((id: number) => id > 0 && (!options?.scopeToRouteId || id === Number(options.scopeToRouteId))))];
if (manualCandidateRouteIds.length > 0) {
  const travelData = new TimelineTravelDataService();
  const manualRoutes = await tx.dvi_itinerary_route_details.findMany({
    where: { itinerary_plan_ID: planId, itinerary_route_ID: { in: manualCandidateRouteIds }, deleted: 0, status: 1 },
    select: { itinerary_route_ID: true, prefer_houseboats: true },
  });
  for (const route of manualRoutes) {
    const hotel = route.prefer_houseboats === true ? null : await travelData.getHotelDetailsForRoute(tx, planId, route.itinerary_route_ID);
    if (route.prefer_houseboats === true || hotel?.isHouseboat === true) {
      houseboatManualRouteIds.add(Number(route.itinerary_route_ID));
    }
  }
}
    const strictDays = await (tx as any).dvi_itinerary_route_details.findMany({
      where: { itinerary_plan_ID: planId, status: 1, deleted: 0 },
      select: { itinerary_route_ID: true, no_of_days: true, via_selected_hotspot_ids: true },
    });
    const explicitViaRouteIds = new Set<number>(strictDays
      .filter((day: any) => normaliseViaSelectedHotspotIds(day.via_selected_hotspot_ids).length > 0)
      .map((day: any) => Number(day.itinerary_route_ID)));
const manualHotspots = existingHotspots.filter((h: any) => {
  // Selected-only routes are rebuilt by the feasibility scheduler, not by
  // the legacy manual-force-insertion path (which could restore skipped visits).
  if (explicitViaRouteIds.has(Number(h.itinerary_route_ID || 0))) return false;
  if (houseboatManualRouteIds.has(Number(h.itinerary_route_ID || 0))) return false;
  if (
    houseboatRouteIds.has(
      Number(h.itinerary_route_ID),
    )
  ) {
    return false;
  }

  const isActiveManual =
    Number(h.hotspot_plan_own_way || 0) === 1 &&
    Number(h.deleted || 0) === 0;

  if (!isActiveManual) {
    return false;
  }

  if (options?.scopeToRouteId) {
    return (
      Number(h.itinerary_route_ID || 0) ===
      Number(options.scopeToRouteId)
    );
  }

  return true;
});
    manualHotspots.sort((a: any, b: any) => {
      const routeDiff = Number(a?.itinerary_route_ID || 0) - Number(b?.itinerary_route_ID || 0);
      if (routeDiff !== 0) return routeDiff;

      const orderDiff = Number(a?.hotspot_order || 0) - Number(b?.hotspot_order || 0);
      if (orderDiff !== 0) return orderDiff;

      return Number(a?.route_hotspot_ID || 0) - Number(b?.route_hotspot_ID || 0);
    });
    const manualHotspotIds = new Set(manualHotspots.map((h: any) => Number(h.hotspot_ID || 0)));

 console.log('[ManualHotspot][rebuildRouteHotspots] extracted manual hotspots', {
      planId,
      manualHotspotCount: manualHotspots.length,
      manualHotspotIds: Array.from(manualHotspotIds),
    });

    const debugRebuildPersistence =
      String(process.env.DEBUG_REBUILD_PERSISTENCE ?? "true").toLowerCase() !== "false";
    const scopeRouteId = Number(options?.scopeToRouteId || 0) > 0
      ? Number(options?.scopeToRouteId)
      : null;
    const focusRouteId = Number(options?.scopeToRouteId || 0) > 0
      ? Number(options?.scopeToRouteId)
      : null;

    const logPersistence = (stage: string, details: Record<string, unknown> = {}) => {
      if (!debugRebuildPersistence) return;
 console.log("[RebuildPersist][RouteHotspotDetails]", {
        planId,
        scopeRouteId,
        focusRouteId,
        stage,
        ...details,
      });
    };

    const countActiveRows = async (itemType?: number, routeId?: number | null) => {
      const where: any = {
        itinerary_plan_ID: planId,
        deleted: 0,
      };
      if (itemType) {
        where.item_type = itemType;
      }
      if (routeId && routeId > 0) {
        where.itinerary_route_ID = Number(routeId);
      }
      return (tx as any).dvi_itinerary_route_hotspot_details.count({ where });
    };

    const preDeletePlanRows = await countActiveRows();
    const preDeletePlanVisitRows = await countActiveRows(4);
    const preDeleteScopeRows = scopeRouteId ? await countActiveRows(undefined, scopeRouteId) : null;
    const preDeleteScopeVisitRows = scopeRouteId ? await countActiveRows(4, scopeRouteId) : null;
    const preDeleteFocusVisitRows = focusRouteId ? await countActiveRows(4, focusRouteId) : null;
    logPersistence("pre_delete_snapshot", {
      preDeletePlanRows,
      preDeletePlanVisitRows,
      preDeleteScopeRows,
      preDeleteScopeVisitRows,
      preDeleteFocusVisitRows,
    });

 // 2) Delete ONLY active hotspot details before rebuilding.
 // We keep deleted: 1 records as "tombstones" to prevent auto-selection.
 // When scoped to a single route (preview), only delete rows for that route to avoid
 // wiping other days that are not being simulated.
    const deleteWhere: any = { itinerary_plan_ID: planId, deleted: 0 };
    if (options?.scopeToRouteId) {
      deleteWhere.itinerary_route_ID = options.scopeToRouteId;
    }
    const deleteResult = await deleteExistingRebuildRows(
      tx.dvi_itinerary_route_hotspot_details, deleteWhere, 'route_hotspot_ID',
    );
    logPersistence("delete_many_result", {
      deletedCount: Number(deleteResult?.count || 0),
      deleteWhere,
    });

    const postDeletePlanRows = await countActiveRows();
    const postDeletePlanVisitRows = await countActiveRows(4);
    const postDeleteScopeRows = scopeRouteId ? await countActiveRows(undefined, scopeRouteId) : null;
    const postDeleteScopeVisitRows = scopeRouteId ? await countActiveRows(4, scopeRouteId) : null;
    const postDeleteFocusVisitRows = focusRouteId ? await countActiveRows(4, focusRouteId) : null;
    logPersistence("post_delete_snapshot", {
      postDeletePlanRows,
      postDeletePlanVisitRows,
      postDeleteScopeRows,
      postDeleteScopeVisitRows,
      postDeleteFocusVisitRows,
    });

    if (!options?.skipParking) {
      const parkingWhere: any = { itinerary_plan_ID: planId };
      if (options?.scopeToRouteId) {
        parkingWhere.itinerary_route_ID = options.scopeToRouteId;
      }
      await deleteExistingRebuildRows(
        tx.dvi_itinerary_route_hotspot_parking_charge, parkingWhere, 'itinerary_hotspot_parking_charge_ID',
      );
    }

 // 3) Build new timeline rows in memory (WITHOUT manual hotspots)
 // Pass existing hotspots (including deleted ones) to the builder
 // The builder/selector will filter out deleted:1 hotspots so they are NOT re-added
    const manualPlacementByRoute: Record<number, { hotspotOrder?: number }> = {};
    for (const manualHotspot of manualHotspots) {
      const routeId = Number((manualHotspot as any)?.itinerary_route_ID || 0);
      if (!routeId) continue;

      const preferredPlacement = (options?.preferredManualPlacementByRoute as any)?.[routeId] || null;
      const preferredOrder = Number(preferredPlacement?.hotspotOrder || 0);
      const anchorOrder = Number((options?.anchorOrderByRoute as any)?.[routeId] || 0);
      const manualOrder = preferredOrder > 0
        ? preferredOrder
        : anchorOrder;

      // A route override is explicit. Otherwise each saved manual keeps its own
      // order in TimelineManualPlacementOrderingService, rather than the last
      // manual row overwriting every other manual's position on this route.
      if (manualOrder > 0) {
        manualPlacementByRoute[routeId] = { hotspotOrder: manualOrder };
      }
    }

    // Rebuild rather than deleting rows: every accepted result has freshly calculated travel and parking.
    const omittedKmVisits = new Map<number, Set<number>>();
    const skipSameCityFallbackRouteIds = new Set<number>();
    const fixedKmRows = options?.scopeToRouteId ? await tx.dvi_itinerary_route_hotspot_details.findMany({
      where: { itinerary_plan_ID: planId, itinerary_route_ID: { in: kmCheckedRoutes.filter(r=>Number(r.itinerary_route_ID)!==Number(options.scopeToRouteId)).map(r=>r.itinerary_route_ID) }, status: 1, deleted: 0 },
      select: { itinerary_route_ID:true,item_type:true,hotspot_ID:true,allow_break_hours:true,allow_via_route:true,hotspot_travelling_distance:true,hotspot_traveling_time:true },
    }) : [];
    // A fresh scoped selection still needs manual placements and sibling visits for deduplication.
    const timelineExistingHotspots = options?.scopeToRouteId && options.preserveExistingHotspots === false && options.allowScopedSameCityFallback
      ? existingHotspots.filter(row => Number(row.itinerary_route_ID) !== options.scopeToRouteId || Number(row.hotspot_plan_own_way) === 1)
      : existingHotspots;
    const buildWithinTiming = () => rebuildWithOptionalDirectTransferRetry({
      build: suppressOptionalSightseeingRouteIds => new TimelineBuilder().buildTimelineForPlan(tx, planId, timelineExistingHotspots, {
        manualPlacementByRoute,
        sameCityAllocationPlan: options?.sameCityAllocationPlan || null,
        osrmRouteCache: options?.osrmRouteCache,
        scopeToRouteId: options?.scopeToRouteId,
        acceptedVisits: options?.acceptedVisits,
        allowScopedSameCityFallback: options?.allowScopedSameCityFallback === true &&
          !options.skipParking && !options.protectedRouteHotspotIds?.length,
        prepareAirportSightseeingWindow: options?.prepareAirportSightseeingWindow,
        allowAirportPickupWarnings: options?.allowAirportPickupWarnings,
        adjustLateAirportPickup: options?.adjustLateAirportPickup,
        preserveExistingHotspots: options?.preserveExistingHotspots !== false,
        protectedHotspotIds: options?.protectedHotspotIds || [],
        suppressOptionalSightseeingRouteIds,
          omitOptionalHotspotsByRoute: omittedKmVisits,
          skipSameCityFallbackRouteIds,
      }),
      retryRouteId: error => error instanceof OptionalDirectTransferRetry ? error.routeId : null,
      canSuppress: async routeId => {
        if (options?.scopeToRouteId || options?.protectedHotspotIds?.length ||
            options?.protectedRouteHotspotIds?.length || options?.sameCityAllocationPlan ||
            options?.skipParking || explicitViaRouteIds.has(routeId) ||
            manualHotspots.some(h => Number(h.itinerary_route_ID) === routeId)) return false;
        const mandatoryViaCount = await tx.dvi_itinerary_via_route_details.count({
          where: { itinerary_plan_ID: planId, itinerary_route_ID: routeId, deleted: 0, status: 1 },
        });
        return mandatoryViaCount === 0;
      },
      onRetry: (routeId, attempt) => console.warn('[RouteLunch] RETRY_DIRECT_ROUTE_WITHOUT_OPTIONAL_VISITS', { planId, routeId, attempt }),
    });
    let built = await buildWithinTiming();
    if (options?.requireVerifiedAirportPickup &&
        (!scopeRouteId || built.result.verifiedAirportRouteId !== scopeRouteId)) {
      throw new BadRequestException('The selected hotel pickup could not be verified.');
    }
    for (let attempt=0;;attempt++) {
      const violations=checkDailyKm([...built.result.hotspotRows,...fixedKmRows]);
      if (!violations.length) break;
      // Never drop manually inserted or protected visits, or change another day in a scoped rebuild.
      if (options?.protectedHotspotIds?.length || options?.protectedRouteHotspotIds?.length || options?.sameCityAllocationPlan || options?.skipParking || attempt>=9) throw new BadRequestException(dailyLimitMessage(violations));
      const badIds=new Set(violations.flatMap(v=>v.routeIds));
      const fallbacks = [...built.result.fallbackHotspotByRoute].filter(([routeId, id]) => badIds.has(routeId) &&
        built.result.hotspotRows.some(row => Number(row.item_type) === 4 &&
          Number(row.itinerary_route_ID) === routeId && Number(row.hotspot_ID) === id));
      if (fallbacks.length) {
        for (const [routeId, id] of fallbacks) {
          if (attempt === 8) skipSameCityFallbackRouteIds.add(routeId);
          const omitted = omittedKmVisits.get(routeId) ?? new Set<number>();
          omitted.add(id);
          omittedKmVisits.set(routeId, omitted);
        }
        console.warn('[DailyKm] SAME_CITY_FALLBACK_VISITS_SKIPPED', { planId, fallbacks, violations });
        built = await buildWithinTiming();
        continue;
      }
      if (options?.scopeToRouteId) throw new BadRequestException(dailyLimitMessage(violations));
      const eligibleDays=(strictDays as {itinerary_route_ID:number;via_selected_hotspot_ids:unknown}[]).filter(d=>badIds.has(Number(d.itinerary_route_ID)) && normaliseViaSelectedHotspotIds(d.via_selected_hotspot_ids).length &&
        !(existingHotspots ?? []).some((h:any)=>Number(h.itinerary_route_ID)===Number(d.itinerary_route_ID)&&Number(h.hotspot_plan_own_way||0)===1&&Number(h.deleted||0)===0));
      const allowed=new Map<number,Set<number>>(eligibleDays.map(d=>[Number(d.itinerary_route_ID),new Set(normaliseViaSelectedHotspotIds(d.via_selected_hotspot_ids))] as const));
      const visits=built.result.hotspotRows.filter(r=>Number(r.item_type)===4&&allowed.get(Number(r.itinerary_route_ID))?.has(Number(r.hotspot_ID)));
      const ids=[...new Set(visits.map(r=>Number(r.hotspot_ID)))];
      if(!ids.length) throw new BadRequestException(dailyLimitMessage(violations));
      const masters=await tx.dvi_hotspot_place.findMany({where:{hotspot_ID:{in:ids}},select:{hotspot_ID:true,hotspot_priority:true}});
      const priority=new Map(masters.map(m=>[Number(m.hotspot_ID),Number(m.hotspot_priority)]));
      const eligible=visits.map(r=>({routeId:Number(r.itinerary_route_ID),id:Number(r.hotspot_ID),priority:priority.get(Number(r.hotspot_ID))??0}));
      const remove=chooseOptionalKmRemoval(eligible,omittedKmVisits);
      if(!remove) throw new BadRequestException(dailyLimitMessage(violations));
      // At the retry budget boundary, test a mandatory-only day rather than force a partial invalid result.
      const removals=attempt===8 ? [...allowed].flatMap(([routeId,ids])=>[...ids].map(id=>({routeId,id}))) : [remove];
      for(const {routeId,id} of removals){const set=omittedKmVisits.get(routeId)??new Set<number>();set.add(id);omittedKmVisits.set(routeId,set);}
      console.warn('[DailyKm] OPTIONAL_VIA_VISITS_SKIPPED',{planId,removals,violations});
      built=await buildWithinTiming();
      if(built.result.hotspotRows.some(r=>Number(r.item_type)===4&&omittedKmVisits.get(Number(r.itinerary_route_ID))?.has(Number(r.hotspot_ID)))) throw new BadRequestException('Daily Travel Limit Exceeded. Optional sightseeing could not be safely removed. Adjust the affected route.');
    }
    const {result:rebuiltTimeline,suppressedRouteIds}=built;
    const { hotspotRows, parkingRows, routeRejectionSummaryByRoute, sameCityPriorityDecisions, adjustedAirportPickup } = rebuiltTimeline;
    // No persisted manual/selected visit may be force-restored for a suppressed day.
    if (hotspotRows.some(row => suppressedRouteIds.includes(Number(row.itinerary_route_ID)) && Number(row.item_type) === 4) ||
        parkingRows.some(row => suppressedRouteIds.includes(Number(row.itinerary_route_ID)))) {
      throw new Error('Optional transfer recovery unexpectedly generated sightseeing or parking charges.');
    }

 console.log('[ManualHotspot][rebuildRouteHotspots] start', {
      planId,
      hotspotRowCount: Array.isArray(hotspotRows) ? hotspotRows.length : 0,
      protectedHotspotIdsCount: Array.isArray(options?.protectedHotspotIds) ? options!.protectedHotspotIds!.length : 0,
      protectedRouteHotspotIdsCount: Array.isArray(options?.protectedRouteHotspotIds) ? options!.protectedRouteHotspotIds!.length : 0,
    });

 // Initialize tracking arrays
    const shiftedItems: any[] = [];
    const droppedItems: any[] = [];

 // 4) Safety filter for final persisted timeline:
 // - Drop unschedulable AUTO hotspots from rebuild output.
 // - Preserve manual hotspots for manual-confirmed flows.
    const protectedRouteHotspotIds = new Set(
      (options?.protectedRouteHotspotIds || [])
        .map((id) => Number(id || 0))
        .filter((id) => id > 0),
    );
    const protectedHotspotIds = new Set(
      (options?.protectedHotspotIds || [])
        .map((id) => Number(id || 0))
        .filter((id) => id > 0),
    );

 // ADD MANUAL HOTSPOTS TO PROTECTION SET SO THEY ARE NOT FILTERED OUT
    for (const manualId of manualHotspotIds) {
      protectedHotspotIds.add(manualId);
    }

    const anchorOrderByRoute = options?.anchorOrderByRoute || {};
    const preferredManualPlacementByRoute = options?.preferredManualPlacementByRoute || {};

    const manualRouteHotspotKeys = new Set<string>(
      manualHotspots.map((row: any) => `${Number(row?.itinerary_route_ID || 0)}|${Number(row?.hotspot_ID || 0)}`),
    );

    for (const row of hotspotRows as any[]) {
      const rowRouteId = Number((row as any).itinerary_route_ID || 0);
      const rowHotspotId = Number((row as any).hotspot_ID || 0);
      if (Number((row as any).item_type || 0) === 4 && manualRouteHotspotKeys.has(`${rowRouteId}|${rowHotspotId}`)) {
        (row as any).hotspot_plan_own_way = 1;
        (row as any).isManual = true;
      }
    }

    const droppedAutoConflicts = new Set<string>();
    for (const row of hotspotRows as any[]) {
      const isHotspotVisit = Number((row as any).item_type || 0) === 4;
      if (!isHotspotVisit) continue;

      const rowRouteHotspotId = Number((row as any).route_hotspot_ID || 0);
      const rowHotspotId = Number((row as any).hotspot_ID || 0);
      const isProtected =
        protectedRouteHotspotIds.has(rowRouteHotspotId) ||
        protectedHotspotIds.has(rowHotspotId);
      if (isProtected) {
        continue;
      }

      const isConflict = (row as any).isConflict === true;
      const isManual =
        Number((row as any).hotspot_plan_own_way || 0) === 1 ||
        (row as any).isManual === true;

      if (isConflict && !isManual) {
        droppedAutoConflicts.add(
          `${Number((row as any).itinerary_route_ID || 0)}|${Number((row as any).hotspot_order || 0)}|${Number((row as any).hotspot_ID || 0)}`,
        );
      }
    }

 // 4.1) Enforce one occurrence per hotspot_ID per route.
 // Keep the anchored/protected occurrence and drop duplicate auto-selected ghosts.
    const visitRows = (hotspotRows as any[]).filter(
      (row) => Number((row as any).item_type || 0) === 4 && Number((row as any).hotspot_ID || 0) > 0,
    );
    const grouped = new Map<string, any[]>();
    for (const row of visitRows) {
      const routeId = Number((row as any).itinerary_route_ID || 0);
      const hotspotId = Number((row as any).hotspot_ID || 0);
      const key = `${routeId}|${hotspotId}`;
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key)!.push(row);
    }

    const keptVisitRowKeys = new Set<string>();
    for (const [key, rows] of grouped.entries()) {
      if (rows.length <= 1) continue;

      const [routeIdStr] = key.split('|');
      const routeId = Number(routeIdStr || 0);
      const preferredOrder = Number((anchorOrderByRoute as any)[routeId] || 0);

      let keep = rows.find((r: any) =>
        protectedRouteHotspotIds.has(Number((r as any).route_hotspot_ID || 0)),
      );

      if (!keep && preferredOrder > 0) {
        keep = [...rows].sort((a: any, b: any) => {
          const da = Math.abs(Number((a as any).hotspot_order || 0) - preferredOrder);
          const db = Math.abs(Number((b as any).hotspot_order || 0) - preferredOrder);
          return da - db;
        })[0];
      }

      if (!keep) {
        keep = rows[0];
      }

      keptVisitRowKeys.add(
        `${Number((keep as any).itinerary_route_ID || 0)}|${Number((keep as any).hotspot_order || 0)}|${Number((keep as any).hotspot_ID || 0)}`,
      );

      for (const row of rows) {
        if (row === keep) continue;
        droppedAutoConflicts.add(
          `${Number((row as any).itinerary_route_ID || 0)}|${Number((row as any).hotspot_order || 0)}|${Number((row as any).hotspot_ID || 0)}`,
        );
      }
    }

    const filteredHotspotRows = (hotspotRows as any[]).filter((row) => {
      const itemType = Number((row as any).item_type || 0);
      const key = `${Number((row as any).itinerary_route_ID || 0)}|${Number((row as any).hotspot_order || 0)}|${Number((row as any).hotspot_ID || 0)}`;
      if (itemType === 3) {
        if (droppedAutoConflicts.has(key) && !keptVisitRowKeys.has(key)) return false;
      } else if (droppedAutoConflicts.has(key)) {
        return false;
      }

 // Some travel rows may not carry hotspot_ID; drop by route+order fallback.
      if (itemType === 3) {
        const fallbackKey = `${Number((row as any).itinerary_route_ID || 0)}|${Number((row as any).hotspot_order || 0)}|0`;
        if (droppedAutoConflicts.has(fallbackKey)) return false;
      }

      return true;
    });

 // Populate droppedItems from all dropped/conflict auto-hotspot entries
    const droppedHotspotIdList: number[] = [];
    for (const key of droppedAutoConflicts) {
      const parts = key.split('|');
      const hId = Number(parts[2] || 0);
      if (hId > 0 && !droppedHotspotIdList.includes(hId)) droppedHotspotIdList.push(hId);
    }
    if (droppedHotspotIdList.length > 0) {
      const droppedMasters = await (tx as any).dvi_hotspot_place.findMany({
        where: { hotspot_ID: { in: droppedHotspotIdList } },
        select: { hotspot_ID: true, hotspot_name: true, hotspot_priority: true },
      });
      const droppedNameMap = new Map<number, any>(
        droppedMasters.map((m: any) => [Number(m.hotspot_ID), m]),
      );
      for (const key of droppedAutoConflicts) {
        const [rIdStr, ordStr, hIdStr] = key.split('|');
        const hId = Number(hIdStr || 0);
        const rId = Number(rIdStr || 0);
        const ord = Number(ordStr || 0);
        if (hId <= 0) continue;
        const master = droppedNameMap.get(hId);
        const origRow = (hotspotRows as any[]).find(
          (r: any) =>
            Number(r.itinerary_route_ID) === rId &&
            Number(r.hotspot_order) === ord &&
            Number(r.hotspot_ID) === hId,
        );
        droppedItems.push({
          itineraryRouteId: rId,
          hotspotId: hId,
          routeHotspotId: Number(origRow?.route_hotspot_ID || 0),
          name: String(master?.hotspot_name || `Hotspot #${hId}`),
          hotspotOrder: ord,
          priority: Number(master?.hotspot_priority || 0),
          reason: 'Removed lower-priority hotspot to fit fixed manual hotspot',
        });
      }

 // Persist omitted auto hotspots per route so customization can target skipped items.
      const omittedByRoute = new Map<number, Set<number>>();
      for (const item of droppedItems) {
        const routeId = Number((item as any)?.itineraryRouteId || 0);
        const hotspotId = Number((item as any)?.hotspotId || 0);
        if (!routeId || !hotspotId) continue;
        if (!omittedByRoute.has(routeId)) {
          omittedByRoute.set(routeId, new Set<number>());
        }
        omittedByRoute.get(routeId)!.add(hotspotId);
      }

      for (const [routeId, omittedSet] of omittedByRoute.entries()) {
        const routeRow = await (tx as any).dvi_itinerary_route_details.findUnique({
          where: { itinerary_route_ID: Number(routeId) },
          select: { excluded_hotspot_ids: true },
        });

        const existingExcluded = Array.isArray(routeRow?.excluded_hotspot_ids)
          ? (routeRow!.excluded_hotspot_ids as any[])
              .map((id: any) => Number(id))
              .filter((id: number) => Number.isFinite(id) && id > 0)
          : [];

        const merged = Array.from(new Set([...existingExcluded, ...Array.from(omittedSet)]));

        await (tx as any).dvi_itinerary_route_details.update({
          where: { itinerary_route_ID: Number(routeId) },
          data: {
            excluded_hotspot_ids: merged,
            updatedon: new Date(),
          },
        });
      }
    }

    const droppedRouteHotspotPairs = new Set<string>();
    for (const key of droppedAutoConflicts) {
      const [routeId, _order, hotspotId] = key.split('|');
      droppedRouteHotspotPairs.add(`${routeId}|${hotspotId}`);
    }

    const filteredParkingRows = parkingRows.filter((row: any) => {
      const pair = `${Number((row as any).itinerary_route_ID || 0)}|${Number((row as any).hotspot_ID || 0)}`;
      return !droppedRouteHotspotPairs.has(pair);
    });

 // ============================================================================
 // 4.5) INJECT MANUAL HOTSPOTS INTO FILTERED TIMELINE
 // Manual hotspots with order=999 must be inserted with proper order and timing
 // ============================================================================
    if (manualHotspots.length > 0) {
 console.log('[ManualHotspot][rebuildRouteHotspots] injecting manual hotspots', {
        planId,
        manualCount: manualHotspots.length,
      });

 // Group filteredHotspotRows by route for easier insertion
      const rowsByRoute = new Map<number, any[]>();
      for (const row of filteredHotspotRows as any[]) {
        const routeId = Number((row as any).itinerary_route_ID || 0);
        if (!rowsByRoute.has(routeId)) rowsByRoute.set(routeId, []);
        rowsByRoute.get(routeId)!.push(row);
      }

      const placeholderEpoch = new Date('1970-01-01T00:00:00Z').getTime();

 // Process each manual hotspot
      for (const manualHotspot of manualHotspots) {
        const routeId = Number(manualHotspot.itinerary_route_ID || 0);
        const hotspotId = Number(manualHotspot.hotspot_ID || 0);
        const routeRows = rowsByRoute.get(routeId) || [];

        if (routeRows.some((r: any) => Number(r?.item_type || 0) === 4 && Number(r?.hotspot_ID || 0) === hotspotId)) {
          continue;
        }

        const route = await (tx as any).dvi_itinerary_route_details.findUnique({
          where: { itinerary_route_ID: routeId },
          select: { route_start_time: true, itinerary_route_date: true },
        });

        const hotspotMaster = await (tx as any).dvi_hotspot_place.findUnique({
          where: { hotspot_ID: hotspotId },
          select: {
            hotspot_ID: true,
            hotspot_name: true,
            hotspot_duration: true,
            hotspot_priority: true,
            hotspot_type: true,
          },
        });

        const durationMinutes = this.parseHotspotDurationMinutes(
          hotspotMaster?.hotspot_duration,
        );

        const computeEndTime = (start: Date): Date => {
          return new Date(start.getTime() + durationMinutes * 60 * 1000);
        };

        if (routeRows.length === 0) {
 console.warn('[ManualHotspot] No auto hotspots found for route, cannot inject manual hotspot', {
            routeId,
            hotspotId,
          });
          const start = route?.route_start_time ? new Date(route.route_start_time) : new Date();
          manualHotspot.hotspot_order = 1;
          manualHotspot.hotspot_start_time = start;
          manualHotspot.hotspot_end_time = computeEndTime(start);
          if (!rowsByRoute.has(routeId)) rowsByRoute.set(routeId, []);
          rowsByRoute.get(routeId)!.push(manualHotspot);
          continue;
        }

 // Find all hotspot visit rows for this route (item_type = 4)
        const visitRows = routeRows.filter((r: any) => Number(r.item_type || 0) === 4);

        if (visitRows.length === 0) {
 console.warn('[ManualHotspot][PROOF] No visit rows found - using first position', {
            routeId,
            hotspotId,
          });
          manualHotspot.hotspot_order = 1;
          const start = route?.route_start_time ? new Date(route.route_start_time) : new Date();
          manualHotspot.hotspot_start_time = start;
          manualHotspot.hotspot_end_time = computeEndTime(start);
          rowsByRoute.get(routeId)!.push(manualHotspot);
          continue;
        }

        const sortedVisitRows = [...visitRows].sort((a: any, b: any) => {
          const orderDiff = Number(a?.hotspot_order || 0) - Number(b?.hotspot_order || 0);
          if (orderDiff !== 0) return orderDiff;
          const aStart = a?.hotspot_start_time ? new Date(a.hotspot_start_time).getTime() : Number.MAX_SAFE_INTEGER;
          const bStart = b?.hotspot_start_time ? new Date(b.hotspot_start_time).getTime() : Number.MAX_SAFE_INTEGER;
          return aStart - bStart;
        });

     const preferredPlacement =
  (preferredManualPlacementByRoute as any)[routeId] || null;

const preferredPlacementOrder = Number(
  preferredPlacement?.hotspotOrder ||
  manualHotspot?.hotspot_order ||
  0
);

const preferredPlacementStartValue =
  preferredPlacement?.hotspotStartTime ||
  manualHotspot?.hotspot_start_time ||
  null;

const preferredPlacementEndValue =
  preferredPlacement?.hotspotEndTime ||
  manualHotspot?.hotspot_end_time ||
  null;

const preferredPlacementStart = preferredPlacementStartValue
  ? new Date(preferredPlacementStartValue)
  : null;

const preferredPlacementEnd = preferredPlacementEndValue
  ? new Date(preferredPlacementEndValue)
  : null;
        const preferredPlacementHasValidStart =
          !!preferredPlacementStart && Number.isFinite(preferredPlacementStart.getTime()) && preferredPlacementStart.getTime() !== placeholderEpoch;
        const preferredPlacementHasValidEnd =
          !!preferredPlacementEnd && Number.isFinite(preferredPlacementEnd.getTime()) && preferredPlacementEnd.getTime() !== placeholderEpoch;
        const preferredOrder = preferredPlacementOrder > 0
          ? preferredPlacementOrder
          : Number((anchorOrderByRoute as any)[routeId] || 0);
        const anchorVisit = preferredOrder > 0
          ? sortedVisitRows.find((r: any) => Number(r?.hotspot_order || 0) >= preferredOrder) || null
          : null;
        const anchorVisitIndex = anchorVisit
          ? rowsByRoute.get(routeId)!.indexOf(anchorVisit)
          : -1;

        const lastVisitIndex = Math.max(
          ...visitRows.map((r: any) => rowsByRoute.get(routeId)!.indexOf(r))
        );
        const insertionPoint = anchorVisitIndex >= 0 ? anchorVisitIndex : (lastVisitIndex + 1);

        const anchorTravelRow = preferredOrder > 0
          ? [...routeRows]
              .filter((row: any) => Number(row?.item_type || 0) === 3 && Number(row?.hotspot_order || 0) === preferredOrder)
              .sort((a: any, b: any) => {
                const ai = rowsByRoute.get(routeId)!.indexOf(a);
                const bi = rowsByRoute.get(routeId)!.indexOf(b);

                if (anchorVisitIndex >= 0) {
                  const ad = ai >= 0 ? Math.abs(anchorVisitIndex - ai) : Number.MAX_SAFE_INTEGER;
                  const bd = bi >= 0 ? Math.abs(anchorVisitIndex - bi) : Number.MAX_SAFE_INTEGER;
                  if (ad !== bd) return ad - bd;
                }

                return ai - bi;
              })[0] || null
          : null;

 //
 // PROOF: Log last visit row details
 //
        const previousVisitRow = preferredOrder > 0
          ? [...sortedVisitRows]
              .reverse()
              .find((r: any) => Number(r?.hotspot_order || 0) < preferredOrder) || null
          : null;
        const lastVisitRow = sortedVisitRows[sortedVisitRows.length - 1];
        const timingReferenceRow = anchorTravelRow || previousVisitRow || (preferredOrder > 0 ? null : lastVisitRow);
 console.log(`\n[ManualHotspot][PROOF][${hotspotId}] LAST VISIT ROW DETAILS:`, {
          routeId,
          hotspotId: hotspotId,
          preferredOrder,
          insertionPoint,
          preferredPlacement_replacedHotspotId: preferredPlacement?.replacedHotspotId,
          preferredPlacement_hotspotOrder: preferredPlacement?.hotspotOrder,
          preferredPlacement_hotspotStartTime: preferredPlacement?.hotspotStartTime,
          preferredPlacement_hotspotEndTime: preferredPlacement?.hotspotEndTime,
          anchorTravel_route_hotspot_ID: anchorTravelRow?.route_hotspot_ID,
          anchorTravel_hotspot_ID: anchorTravelRow?.hotspot_ID,
          anchorTravel_item_type: anchorTravelRow?.item_type,
          anchorTravel_hotspot_order: anchorTravelRow?.hotspot_order,
          anchorTravel_hotspot_start_time: anchorTravelRow?.hotspot_start_time,
          anchorTravel_hotspot_end_time: anchorTravelRow?.hotspot_end_time,
          timingReference_route_hotspot_ID: timingReferenceRow?.route_hotspot_ID,
          timingReference_hotspot_ID: timingReferenceRow?.hotspot_ID,
          timingReference_item_type: timingReferenceRow?.item_type,
          timingReference_hotspot_order: timingReferenceRow?.hotspot_order,
          timingReference_hotspot_start_time: timingReferenceRow?.hotspot_start_time,
          timingReference_hotspot_end_time: timingReferenceRow?.hotspot_end_time,
          timingReference_hotspot_plan_own_way: timingReferenceRow?.hotspot_plan_own_way,
        });

        const anchorTravelEndTime = anchorTravelRow?.hotspot_end_time || anchorTravelRow?.hotspot_start_time;
        const lastVisitEndTime = timingReferenceRow?.hotspot_end_time || timingReferenceRow?.hotspot_start_time;
 console.log(`[ManualHotspot][PROOF] Extracted lastVisitEndTime:`, {
          value: lastVisitEndTime,
          source: anchorTravelEndTime
            ? 'anchorTravel.hotspot_end_time'
            : (timingReferenceRow?.hotspot_end_time
              ? 'hotspot_end_time'
              : (timingReferenceRow?.hotspot_start_time ? 'hotspot_start_time' : 'route_start_time')),
        });

 //
 // PROOF: Log manualStartTime decision tree
 //
        const normalizedAnchorTravelEnd = anchorTravelEndTime ? new Date(anchorTravelEndTime) : null;
        const hasValidAnchorTravelEnd =
          !!normalizedAnchorTravelEnd && Number.isFinite(normalizedAnchorTravelEnd.getTime()) &&
          normalizedAnchorTravelEnd.getTime() !== placeholderEpoch;
        const normalizedLastVisitEnd = lastVisitEndTime ? new Date(lastVisitEndTime) : null;
        const hasValidLastVisitEnd =
          !!normalizedLastVisitEnd && Number.isFinite(normalizedLastVisitEnd.getTime()) &&
          normalizedLastVisitEnd.getTime() !== placeholderEpoch;
        const anchorVisitStartTime = anchorVisit?.hotspot_start_time ? new Date(anchorVisit.hotspot_start_time) : null;
        const hasValidAnchorVisitStart =
          !!anchorVisitStartTime && Number.isFinite(anchorVisitStartTime.getTime()) &&
          anchorVisitStartTime.getTime() !== placeholderEpoch;
        const manualStartTime = preferredPlacementHasValidStart
          ? preferredPlacementStart!
          : hasValidAnchorTravelEnd
            ? normalizedAnchorTravelEnd!
            : hasValidLastVisitEnd
            ? normalizedLastVisitEnd!
            : hasValidAnchorVisitStart
              ? new Date(anchorVisitStartTime!.getTime() - durationMinutes * 60 * 1000)
              : (route?.route_start_time ? new Date(route.route_start_time) : new Date());
        const routeStartTime = route?.route_start_time ? new Date(route.route_start_time) : null;
        if (
          routeStartTime &&
          Number.isFinite(routeStartTime.getTime()) &&
          Number.isFinite(manualStartTime.getTime()) &&
          manualStartTime < routeStartTime
        ) {
          manualStartTime.setTime(routeStartTime.getTime());
        }
 console.log(`[ManualHotspot][PROOF] Calculated manualStartTime:`, {
          value: manualStartTime,
          source: preferredPlacementHasValidStart
            ? 'preferredPlacement.hotspotStartTime'
            : (hasValidAnchorTravelEnd
                ? 'anchorTravel.hotspot_end_time'
                : (hasValidLastVisitEnd
                ? 'lastVisitEndTime'
                : (hasValidAnchorVisitStart
                    ? 'anchorVisit.hotspot_start_time - hotspot_duration'
                    : (route?.route_start_time ? 'route_start_time' : 'new Date()')))),
          lastVisitEndTime_exists: !!lastVisitEndTime,
          anchorTravelEndTime_exists: !!anchorTravelEndTime,
          anchorVisitStartTime_exists: !!anchorVisitStartTime,
          route_start_time: route?.route_start_time,
        });
 console.log(`[ManualHotspot][PROOF] Hotspot master data:`, {
          hotspot_ID: hotspotMaster?.hotspot_ID,
          hotspot_name: hotspotMaster?.hotspot_name,
          hotspot_duration: hotspotMaster?.hotspot_duration,
          hotspot_priority: hotspotMaster?.hotspot_priority,
        });

 //
 // CURRENT BEHAVIOR: manualEndTime = manualStartTime (NO DURATION)
 //
        const manualEndTime = preferredPlacementHasValidEnd
          ? preferredPlacementEnd!
          : computeEndTime(manualStartTime);
 console.log(`[ManualHotspot][PROOF] Set manualEndTime to manualStartTime (NO DURATION APPLIED):`, {
          manualStartTime,
          manualEndTime,
          sameValue: manualStartTime.getTime() === manualEndTime.getTime(),
          durationMinutes,
          note: preferredPlacementHasValidEnd
            ? 'END TIME FROM preferredManualPlacementByRoute.hotspotEndTime'
            : 'END TIME NOW APPLIES HOTSPOT DURATION',
        });

 // Update manual hotspot with real order and timing
        manualHotspot.hotspot_order = preferredOrder > 0
          ? preferredOrder
          : (Math.max(...visitRows.map((r: any) => Number(r.hotspot_order || 0))) + 1);
        manualHotspot.hotspot_start_time = manualStartTime;
        manualHotspot.hotspot_end_time = manualEndTime;

 //
 // OPERATING HOURS CHECK: mark conflict if slot is outside open windows
 //
        try {
          const routeDate = route?.itinerary_route_date ? new Date(route.itinerary_route_date) : null;
          const hotspotTimingRows = await (tx as any).dvi_hotspot_timing.findMany({
            where: {
              hotspot_ID: hotspotId,
              deleted: 0,
              status: 1,
            },
            select: {
              hotspot_timing_ID: true,
              hotspot_timing_day: true,
              hotspot_start_time: true,
              hotspot_end_time: true,
              hotspot_closed: true,
              hotspot_open_all_time: true,
            },
          });

          if (!routeDate || hotspotTimingRows.length === 0) {
 // No route date or no timing data: preserve legacy permissive behavior.
          } else {
            const timingMap = new Map<number, Map<number, any[]>>();
            const byDay = new Map<number, any[]>();
            for (const timingRow of hotspotTimingRows) {
              const dayKey = Number(timingRow?.hotspot_timing_day);
              if (!byDay.has(dayKey)) byDay.set(dayKey, []);
              byDay.get(dayKey)!.push(timingRow);
            }
            timingMap.set(Number(hotspotId), byDay);

            const isTempleHotspot =
              String((hotspotMaster as any)?.hotspot_type || '')
                .trim()
                .toLowerCase() === 'temple';

            const isClosedAllDay = hotspotTimingRows.some((t: any) => Number(t.hotspot_closed || 0) === 1)
              && hotspotTimingRows.every((t: any) => Number(t.hotspot_closed || 0) === 1);

            if (isClosedAllDay) {
              if (!isTempleHotspot) {
                manualHotspot.is_conflict = 1;
                manualHotspot.conflict_reason = 'Closed on this day';
              } else {
                manualHotspot.is_conflict = 0;
                manualHotspot.conflict_reason = null;
 console.log('[MANUAL TEMPLE HOTSPOT TIMING OVERRIDE]', {
                  routeId,
                  hotspotId,
                  hotspotName: hotspotMaster?.hotspot_name,
                  hotspotType: hotspotMaster?.hotspot_type,
                  isTempleHotspot,
                  reason: 'Manual temple hotspot allowed even if closed/outside operating hours',
                });
              }
            } else {
              const operatingHours = this.operatingHoursChecker.check(
                timingMap,
                Number(hotspotId),
                routeDate,
                TimeConverter.toTimeString(manualStartTime),
                TimeConverter.toTimeString(manualEndTime),
              );

              if (operatingHours.canVisitNow && operatingHours.adjustedStartTime) {
                const shiftedStart = TimeConverter.stringToDate(operatingHours.adjustedStartTime);
                const shiftedEnd = computeEndTime(shiftedStart);
                manualHotspot.hotspot_start_time = shiftedStart;
                manualHotspot.hotspot_end_time = shiftedEnd;
              } else if (!operatingHours.canVisitNow) {
                if (!isTempleHotspot) {
                  manualHotspot.is_conflict = 1;
                  manualHotspot.conflict_reason = operatingHours.operatingHours
                    ? `Outside operating hours: ${operatingHours.operatingHours}`
                    : (operatingHours.reason || 'Outside operating hours');
                } else {
                  manualHotspot.is_conflict = 0;
                  manualHotspot.conflict_reason = null;
 console.log('[MANUAL TEMPLE HOTSPOT TIMING OVERRIDE]', {
                    routeId,
                    hotspotId,
                    hotspotName: hotspotMaster?.hotspot_name,
                    hotspotType: hotspotMaster?.hotspot_type,
                    isTempleHotspot,
                    reason: 'Manual temple hotspot allowed even if closed/outside operating hours',
                  });
                }
 console.warn('[ManualHotspot][rebuildRouteHotspots] operating hours conflict', {
                  planId,
                  routeId,
                  hotspotId,
                  proposedStart: manualHotspot.hotspot_start_time,
                  proposedEnd: manualHotspot.hotspot_end_time,
                  operatingWindows: operatingHours.operatingHours || null,
                  reason: manualHotspot.conflict_reason,
                });
              }
            }
          }
        } catch (timingCheckErr: any) {
 // Non-fatal: if timing lookup fails, allow insertion without conflict flag
 console.error('[ManualHotspot][rebuildRouteHotspots] operating hours check failed', {
            hotspotId,
            error: timingCheckErr?.message,
          });
        }

 console.log('[ManualHotspot][rebuildRouteHotspots] injected manual hotspot', {
          planId,
          routeId,
          hotspotId,
          assignedOrder: manualHotspot.hotspot_order,
          startTime: manualStartTime,
        });

 // Insert the manual hotspot at the injection point
        rowsByRoute.get(routeId)!.splice(insertionPoint, 0, manualHotspot);
      }

 // Rebuild filteredHotspotRows from updated rowsByRoute
      const rebuiltRows: any[] = [];
      for (const [routeId, routes] of rowsByRoute.entries()) {
        rebuiltRows.push(...routes);
      }

 // Re-assign sequential order numbers for all hotspot visits in each route
      const routed = new Map<number, any[]>();
      for (const row of rebuiltRows) {
        const routeId = Number(row.itinerary_route_ID || 0);
        if (!routed.has(routeId)) routed.set(routeId, []);
        routed.get(routeId)!.push(row);
      }

      for (const [routeId, rows] of routed.entries()) {
        let orderIndex = 1;
        for (const row of rows) {
          if (Number(row.item_type || 0) === 4) {
            row.hotspot_order = orderIndex;
            orderIndex++;
          }
        }
      }

 // Replace filteredHotspotRows with rebuilt version
      filteredHotspotRows.length = 0;
      filteredHotspotRows.push(...rebuiltRows);
    }

// 5) CRITICAL: Delete old manual rows for the route being rebuilt
// before persisting the rebuilt timeline.
//
// Route-scoped rebuild must never delete manual hotspots from sibling days.
// Also remove the previous soft-deleted row on the scoped route so reusing
// its route_hotspot_ID cannot cause a duplicate-primary-key failure.
if (manualHotspotIds.size > 0) {
  const manualIdArray = Array.from(manualHotspotIds);

  const manualDeleteWhere: any = {
    itinerary_plan_ID: planId,
    hotspot_ID: { in: manualIdArray },
    hotspot_plan_own_way: 1,
  };

  if (scopeRouteId) {
    manualDeleteWhere.itinerary_route_ID = Number(scopeRouteId);
  } else {
    // Preserve existing full-rebuild behaviour.
    manualDeleteWhere.deleted = 0;
  }

  await deleteExistingRebuildRows(
    tx.dvi_itinerary_route_hotspot_details, manualDeleteWhere, 'route_hotspot_ID',
  );

  console.log(
    '[ManualHotspot][rebuildRouteHotspots] deleted old manual placeholder rows',
    {
      planId,
      scopeRouteId,
      manualHotspotIds: manualIdArray,
    },
  );
}

 // 5.5) DEDUPE final timeline rows before persistence
 // Remove exact duplicates: same route + item_type + hotspot_id + same timing
    const dedupeMap = new Map<string, any>();
    const beforeDedupeCount = filteredHotspotRows.length;

    for (const row of filteredHotspotRows as any[]) {
      const routeId = Number(row.itinerary_route_ID || 0);
      const itemType = Number(row.item_type || 0);
      const hotspotId = Number(row.hotspot_ID || 0);
      const startTime = row.hotspot_start_time ? new Date(row.hotspot_start_time).getTime() : 0;
      const endTime = row.hotspot_end_time ? new Date(row.hotspot_end_time).getTime() : 0;

 // Dedup key: route + item_type + hotspot_id + timing
 // Keep the key without the unique row_hotspot_ID so duplicates are caught
      const dedupKey = `${routeId}|${itemType}|${hotspotId}|${startTime}|${endTime}`;

 // Keep first occurrence (prefer protected/manual hotspots if already in map)
      if (!dedupeMap.has(dedupKey)) {
        dedupeMap.set(dedupKey, row);
      } else {
 // If this is a protected/manual hotspot, prefer it over what's already in the map
        const existing = dedupeMap.get(dedupKey)!;
        const rowIsProtected = protectedHotspotIds.has(hotspotId);
        const existingIsProtected = protectedHotspotIds.has(Number(existing.hotspot_ID || 0));
        if (rowIsProtected && !existingIsProtected) {
          dedupeMap.set(dedupKey, row);
        }
      }
    }

    let dedupenedRows = Array.from(dedupeMap.values());
    const afterDedupeCount = dedupenedRows.length;

 console.log('[ManualHotspot][rebuildRouteHotspots] deduped final rows', {
      planId,
      beforeDedupeCount,
      afterDedupeCount,
      duplicatesRemoved: beforeDedupeCount - afterDedupeCount,
    });

 // 5.6) FINAL SAFETY FILTER:
 // Never persist item_type=4 hotspots that are explicitly excluded on that route.
    const normalizePlaceLabel = (value: any): string =>
      String(value ?? '')
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    const isGenericHotelLabel = (value: any): boolean => {
      const normalized = normalizePlaceLabel(value);
      return normalized === 'hotel' || normalized === 'check in hotel' || normalized === 'checkin hotel';
    };
    const isSamePlaceLike = (a: any, b: any): boolean => {
      const na = normalizePlaceLabel(a);
      const nb = normalizePlaceLabel(b);
      return !!na && !!nb && na === nb;
    };

    const routeRows = await (tx as any).dvi_itinerary_route_details.findMany({
      where: { itinerary_plan_ID: planId, deleted: 0 },
      select: {
        itinerary_route_ID: true,
        location_name: true,
        next_visiting_location: true,
        excluded_hotspot_ids: true,
      },
    });
    const routeContextById = new Map<number, {
      routeId: number;
      sourceLocation: string;
      destinationLocation: string;
      viaLocations: string[];
    }>();
    const excludedByRoute = new Map<number, Set<number>>();
    for (const routeRow of routeRows as any[]) {
      const routeId = Number(routeRow?.itinerary_route_ID || 0);
      if (!routeId) continue;

      routeContextById.set(routeId, {
        routeId,
        sourceLocation: String(routeRow?.location_name || ''),
        destinationLocation: String(routeRow?.next_visiting_location || ''),
        viaLocations: [],
      });

      const excluded = Array.isArray(routeRow?.excluded_hotspot_ids)
        ? routeRow.excluded_hotspot_ids
            .map((id: any) => Number(id))
            .filter((id: number) => Number.isFinite(id) && id > 0)
        : [];
      excludedByRoute.set(routeId, new Set<number>(excluded));
    }

    try {
      const viaRouteRows =
        (await (tx as any).dvi_itinerary_via_route_details?.findMany?.({
          where: { itinerary_plan_ID: planId, deleted: 0 },
        })) || [];

      for (const viaRow of viaRouteRows as any[]) {
        const routeId = Number(viaRow?.itinerary_route_ID || 0);
        const routeContext = routeContextById.get(routeId);
        if (!routeContext) continue;

        const viaLocations = [
          viaRow?.itinerary_via_location_name,
          viaRow?.via_location_name,
          viaRow?.via_route_name,
          viaRow?.source_location,
          viaRow?.destination_location,
          viaRow?.location_name,
        ]
          .flatMap((value: any) => String(value || '').split('|'))
          .map((value: string) => String(value || '').trim())
          .filter(Boolean);

        const mergedViaLocations = new Set<string>(routeContext.viaLocations);
        for (const viaLocation of viaLocations) {
          if (!viaLocation) continue;
          mergedViaLocations.add(viaLocation);
        }

        routeContext.viaLocations = Array.from(mergedViaLocations);
      }
    } catch (error: any) {
 console.warn('[HotspotRebuild][via_route_context_unavailable]', {
        planId,
        reason: error?.message || String(error),
      });
    }

    const allExcludedHotspotIds = Array.from(new Set(
      Array.from(excludedByRoute.values())
        .flatMap((set) => Array.from(set.values()))
        .filter((id) => Number.isFinite(id) && id > 0),
    ));
    const excludedHotspotMasters = allExcludedHotspotIds.length
      ? await (tx as any).dvi_hotspot_place.findMany({
          where: { hotspot_ID: { in: allExcludedHotspotIds } },
          select: { hotspot_ID: true, hotspot_name: true },
        })
      : [];
    const excludedNameById = new Map<number, string>(
      (excludedHotspotMasters || []).map((h: any) => [Number(h.hotspot_ID), normalizePlaceLabel(h.hotspot_name)]),
    );
    const referencesExcludedByName = (routeId: number, row: any): boolean => {
      const excludedSet = excludedByRoute.get(routeId);
      if (!excludedSet || excludedSet.size === 0) return false;
      const fields = [
        row?.text, row?.name, row?.from, row?.to, row?.fromName, row?.toName,
        row?.displayFromName, row?.displayToName, row?.hotspot_name, row?.via_location_name,
      ];
      const hay = normalizePlaceLabel(fields.filter(Boolean).join(' '));
      if (!hay) return false;
      for (const hid of excludedSet.values()) {
        const n = excludedNameById.get(Number(hid));
        if (n && n.length > 1 && hay.includes(n)) return true;
      }
      return false;
    };
    const rowReferencesExcludedHotspot = (routeId: number, row: any): boolean => {
      const excludedSet = excludedByRoute.get(routeId);
      if (!excludedSet || excludedSet.size === 0) return false;
      const directIds = [
        row?.hotspot_ID, row?.hotspotId, row?.locationId, row?.toHotspotId, row?.fromHotspotId,
      ]
        .map((v) => Number(v || 0))
        .filter((v) => Number.isFinite(v) && v > 0);
      if (directIds.some((id) => excludedSet.has(id))) return true;
      return referencesExcludedByName(routeId, row);
    };
    const isInvalidNoOpTravel = (row: any): boolean => {
      const itemType = Number(row?.item_type || 0);
      if (itemType !== 3 && itemType !== 5) return false;
      const hotspotId = Number(row?.hotspot_ID || 0);
 if (itemType === 3 && hotspotId === 0) return false; // free-time/leisure, not travel
      const fromLabel = row?.from ?? row?.fromName ?? row?.displayFromName ?? row?.hotspot_name ?? row?.via_location_name ?? '';
      const toLabel = row?.to ?? row?.toName ?? row?.displayToName ?? row?.hotspot_name ?? row?.via_location_name ?? '';
      if (!fromLabel || !toLabel) return false;
      if (isGenericHotelLabel(fromLabel) && isGenericHotelLabel(toLabel)) return true;
      return isSamePlaceLike(fromLabel, toLabel);
    };
    const normalizePersistedTravelDistance = (row: any): any => {
      const itemType = Number(row?.item_type || 0);
      if (itemType !== 3) return row;

      const distanceText = String(row?.hotspot_travelling_distance ?? '').trim();
      const distanceKm = Number(distanceText);
      // Keep an explicit zero from the road calculation. A blank still uses the legacy fallback.
      if ((distanceText && distanceKm === 0) || !Number.isFinite(distanceKm) || distanceKm > 0.01) return row;

      return {
        ...row,
        hotspot_travelling_distance: '0.10',
      };
    };

    const beforeExcludedSafetyCount = dedupenedRows.length;
    dedupenedRows = dedupenedRows.filter((row: any) => {
      const routeId = Number(row?.itinerary_route_ID || 0);
      if (!routeId) return true;
      if (isInvalidNoOpTravel(row)) return false;
      if (rowReferencesExcludedHotspot(routeId, row)) return false;
      return true;
    });

 console.log('[HotspotRebuild][excluded_safety_filter]', {
      planId,
      beforeExcludedSafetyCount,
      afterExcludedSafetyCount: dedupenedRows.length,
      removedCount: beforeExcludedSafetyCount - dedupenedRows.length,
    });

    const beforeCorridorSafetyCount = dedupenedRows.length;
    const corridorCandidateRows = dedupenedRows.filter((row: any) => {
      const itemType = Number(row?.item_type || 0);
      const hotspotId = Number(row?.hotspot_ID || 0);
      return (itemType === 3 || itemType === 4) && hotspotId > 0;
    });
    const corridorHotspotIds = Array.from(
      new Set(
        corridorCandidateRows
          .map((row: any) => Number(row?.hotspot_ID || 0))
          .filter((hotspotId: number) => hotspotId > 0),
      ),
    );
    const hotspotMasters = corridorHotspotIds.length
      ? await (tx as any).dvi_hotspot_place.findMany({
          where: { hotspot_ID: { in: corridorHotspotIds } },
        })
      : [];
    const hotspotMasterById = new Map<number, any>(
      (hotspotMasters || []).map((hotspot: any) => [Number(hotspot?.hotspot_ID || 0), hotspot]),
    );

    const invalidRouteHotspotKeys = new Set<string>();

    for (const row of corridorCandidateRows) {
      const routeId = Number(row?.itinerary_route_ID || 0);
      const hotspotId = Number(row?.hotspot_ID || 0);
      if (!routeId || !hotspotId) continue;

      const routeContext = routeContextById.get(routeId);
      const hotspotMaster = hotspotMasterById.get(hotspotId) || row;
      const routeHotspotId = Number((row as any).route_hotspot_ID || 0);
      const isManual =
        Number((row as any).hotspot_plan_own_way || 0) === 1 ||
        (row as any).isManual === true;
      const isProtected =
        isManual ||
        protectedHotspotIds.has(hotspotId) ||
        (routeHotspotId > 0 && protectedRouteHotspotIds.has(routeHotspotId));

      const compatible = this.isHotspotCompatibleWithRouteContext(
        routeContext,
        hotspotMaster,
        row,
      );

      if (compatible || isProtected) {
        continue;
      }

      const routeHotspotKey = `${routeId}|${hotspotId}`;
      if (!invalidRouteHotspotKeys.has(routeHotspotKey)) {
 console.warn('[OUT_OF_CORRIDOR_HOTSPOT_REJECTED]', {
          planId,
          routeId,
          routeSource: String(routeContext?.sourceLocation || ''),
          routeDestination: String(routeContext?.destinationLocation || ''),
          viaLocations: Array.isArray(routeContext?.viaLocations) ? routeContext!.viaLocations : [],
          hotspotId,
          hotspotName: String(hotspotMaster?.hotspot_name || row?.hotspot_name || ''),
          hotspotLocation: String(hotspotMaster?.hotspot_location || ''),
          hotspotToLocation: String(
            hotspotMaster?.hotspot_to_location ||
              hotspotMaster?.hotspot_location ||
              '',
          ),
          itemType: Number(row?.item_type || 0),
          hotspotOrder: Number(row?.hotspot_order || 0),
          reason:
            'Hotspot location does not match route source, destination, via route, or valid corridor.',
        });
      }
      invalidRouteHotspotKeys.add(routeHotspotKey);
    }

    dedupenedRows = dedupenedRows.filter((row: any) => {
      const itemType = Number(row?.item_type || 0);
      const hotspotId = Number(row?.hotspot_ID || 0);
      const routeId = Number(row?.itinerary_route_ID || 0);
      if ((itemType !== 3 && itemType !== 4) || hotspotId <= 0 || routeId <= 0) {
        return true;
      }
      return !invalidRouteHotspotKeys.has(`${routeId}|${hotspotId}`);
    });

 console.log('[HotspotRebuild][corridor_safety_filter]', {
      planId,
      beforeCorridorSafetyCount,
      afterCorridorSafetyCount: dedupenedRows.length,
      removedCount: beforeCorridorSafetyCount - dedupenedRows.length,
      rejectedRouteHotspotKeys: Array.from(invalidRouteHotspotKeys.values()),
    });

 // 5.7) SORT final timeline rows by hotspot_start_time ASC (chronological)
 // Item type priority when times are equal: 1 (start) < 3 (travel) < 4 (attraction) < 5 (hotel travel) < 6 (hotel)
    const itemTypePriority: Record<number, number> = {
 1: 0, // refreshment/start
 3: 1, // travel
 4: 2, // attraction
 5: 3, // hotel travel
 6: 4, // hotel/checkin
    };

    const sortedRows = [...dedupenedRows].sort((a: any, b: any) => {
      const aTime = a.hotspot_start_time ? new Date(a.hotspot_start_time).getTime() : 0;
      const bTime = b.hotspot_start_time ? new Date(b.hotspot_start_time).getTime() : 0;

      if (aTime !== bTime) {
 return aTime - bTime; // Chronological
      }

 // Same time: sort by item_type priority
      const aPriority = itemTypePriority[Number(a.item_type || 0)] ?? 99;
      const bPriority = itemTypePriority[Number(b.item_type || 0)] ?? 99;

      return aPriority - bPriority;
    });

// 5.8) REPAIR travel legs around preserved manual hotspots.
//
// A manual Fit Here hotspot changes the attraction chain:
//
//   previous -> next
//
// becomes:
//
//   previous -> manual -> next
//
// The normal rebuild can still contain the old previous -> next travel row.
// Rebuild the affected travel legs from hotspot_route_matrix and shift the
// downstream attraction timings sequentially. Routes without manual hotspots
// keep the existing behaviour unchanged.

let travelRepairSourceRows: any[] = [...sortedRows];

const toValidDate = (value: any): Date | null => {
  if (!value) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
};

const durationMinutesBetween = (startValue: any, endValue: any): number => {
  const start = toValidDate(startValue);
  const end = toValidDate(endValue);

  if (!start || !end) return 0;

  return Math.max(
    0,
    Math.round((end.getTime() - start.getTime()) / 60000),
  );
};

const durationDateFromMinutes = (minutes: number): Date => {
  const safeMinutes = Math.max(1, Math.round(Number(minutes || 0)));
  return new Date(Date.UTC(1970, 0, 1, 0, safeMinutes, 0));
};

const getMatrixLeg = async (
  fromHotspotId: number,
  toHotspotId: number,
): Promise<{
  distanceKm: number | null;
  durationMin: number | null;
}> => {
  if (
    !fromHotspotId ||
    !toHotspotId ||
    fromHotspotId === toHotspotId
  ) {
    return {
      distanceKm: null,
      durationMin: null,
    };
  }

  try {
    const rows = await (tx as any).$queryRawUnsafe(
      `
        SELECT
          from_hotspot_id,
          to_hotspot_id,
          osrm_distance_km,
          osrm_duration_min
        FROM hotspot_route_matrix
        WHERE process_status = 'DONE'
          AND (
            (from_hotspot_id = ? AND to_hotspot_id = ?)
            OR
            (from_hotspot_id = ? AND to_hotspot_id = ?)
          )
        ORDER BY
          CASE
            WHEN from_hotspot_id = ? AND to_hotspot_id = ?
            THEN 0
            ELSE 1
          END,
          updated_at DESC
        LIMIT 1
      `,
      Number(fromHotspotId),
      Number(toHotspotId),
      Number(toHotspotId),
      Number(fromHotspotId),
      Number(fromHotspotId),
      Number(toHotspotId),
    );

    const row = Array.isArray(rows) ? rows[0] : null;

    const distanceKm = Number(row?.osrm_distance_km);
    const durationMin = Number(row?.osrm_duration_min);

    return {
      distanceKm:
        Number.isFinite(distanceKm) && distanceKm > 0
          ? distanceKm
          : null,
      durationMin:
        Number.isFinite(durationMin) && durationMin > 0
          ? durationMin
          : null,
    };
  } catch (error: any) {
    console.warn('[HotspotRebuild][manual_travel_matrix_lookup_failed]', {
      planId,
      fromHotspotId,
      toHotspotId,
      message: error?.message || String(error),
    });

    return {
      distanceKm: null,
      durationMin: null,
    };
  }
};

const manualRouteIds = new Set<number>(
  manualHotspots
    .map((row: any) => Number(row?.itinerary_route_ID || 0))
    .filter((routeId: number) => routeId > 0),
);

for (const manualRouteId of manualRouteIds) {
const routeVisits = travelRepairSourceRows
  .filter(
    (row: any) =>
      Number(row?.itinerary_route_ID || 0) === manualRouteId &&
      Number(row?.item_type || 0) === 4,
  )
  .sort((a: any, b: any) => {
    const aStart =
      toValidDate(a?.hotspot_start_time)?.getTime() ??
      Number.MAX_SAFE_INTEGER;

    const bStart =
      toValidDate(b?.hotspot_start_time)?.getTime() ??
      Number.MAX_SAFE_INTEGER;

    // IMPORTANT:
    // At this point hotspot_order may still be temporary.
    // Actual timeline time must decide the attraction sequence.
    if (aStart !== bStart) {
      return aStart - bStart;
    }

    return (
      Number(a?.hotspot_order || 0) -
      Number(b?.hotspot_order || 0)
    );
  });
const isPersistedManualVisit = (row: any): boolean =>
  manualHotspots.some(
    (manual: any) =>
      Number(manual?.itinerary_route_ID || 0) === manualRouteId &&
      Number(manual?.hotspot_ID || 0) === Number(row?.hotspot_ID || 0),
  );

const firstManualVisitIndex = routeVisits.findIndex(
  (row: any) =>
    isPersistedManualVisit(row) ||
    Number(row?.hotspot_plan_own_way || 0) === 1 ||
    row?.isManual === true,
);

// No manual hotspot exists on this route.
if (firstManualVisitIndex < 0) {
  continue;
}

/*
 * If the manual hotspot is the FIRST attraction of the day,
 * there is no previous attraction available for rebuilding the
 * incoming leg.
 *
 * Keep the existing incoming travel row for that first manual
 * hotspot and rebuild the attraction-to-attraction chain AFTER it.
 *
 * Example:
 *   Hotel -> Manual -> A -> B
 *
 * Keep:
 *   Hotel -> Manual
 *
 * Rebuild:
 *   Manual -> A
 *   A -> B
 *
 * When the manual hotspot is not first, preserve the existing
 * behaviour:
 *   Previous -> Manual -> Next...
 */
const rebuildStartIndex =
  firstManualVisitIndex === 0
    ? 1
    : firstManualVisitIndex;

const affectedDestinationIds = new Set<number>(
  routeVisits
    .slice(rebuildStartIndex)
    .map((row: any) =>
      Number(row?.hotspot_ID || 0),
    )
    .filter(
      (hotspotId: number) =>
        hotspotId > 0,
    ),
);

const originalTravelRows =
  travelRepairSourceRows.filter(
    (row: any) =>
      Number(row?.itinerary_route_ID || 0) ===
        manualRouteId &&
      Number(row?.item_type || 0) === 3,
  );

// Remove only stale attraction-to-attraction travel rows
// that are going to be rebuilt below.
//
// IMPORTANT:
// When the manual hotspot is the first visit, its existing
// incoming Hotel/Start -> Manual travel row is intentionally
// preserved.
travelRepairSourceRows =
  travelRepairSourceRows.filter((row: any) => {
    const sameRoute =
      Number(row?.itinerary_route_ID || 0) ===
      manualRouteId;

    const isTravel =
      Number(row?.item_type || 0) === 3;

    const destinationHotspotId =
      Number(row?.hotspot_ID || 0);

    if (!sameRoute || !isTravel) {
      return true;
    }

    if (destinationHotspotId <= 0) {
      return true;
    }

    return !affectedDestinationIds.has(
      destinationHotspotId,
    );
  });

/*
 * For a first-position manual hotspot, the manual visit itself
 * becomes the starting point for rebuilding its downstream legs.
 *
 * Otherwise start from the visit immediately before the manual
 * hotspot, as before.
 */
let previousVisit =
  firstManualVisitIndex === 0
    ? routeVisits[0]
    : routeVisits[firstManualVisitIndex - 1];

for (
  let visitIndex = rebuildStartIndex;
  visitIndex < routeVisits.length;
  visitIndex += 1
) {
    const currentVisit = routeVisits[visitIndex];

    const fromHotspotId = Number(previousVisit?.hotspot_ID || 0);
    const toHotspotId = Number(currentVisit?.hotspot_ID || 0);

    if (!fromHotspotId || !toHotspotId) {
      previousVisit = currentVisit;
      continue;
    }

    const previousVisitEnd = toValidDate(
      previousVisit?.hotspot_end_time,
    );

    if (!previousVisitEnd) {
      previousVisit = currentVisit;
      continue;
    }

    const existingTravelRow =
      originalTravelRows.find(
        (row: any) =>
          Number(row?.hotspot_ID || 0) === toHotspotId,
      ) || null;

    const matrixLeg = await getMatrixLeg(
      fromHotspotId,
      toHotspotId,
    );

    const existingTravelDuration =
      existingTravelRow?.hotspot_traveling_time
        ? (() => {
            const value = new Date(
              existingTravelRow.hotspot_traveling_time,
            );

            if (!Number.isFinite(value.getTime())) return 0;

            return (
              value.getUTCHours() * 60 +
              value.getUTCMinutes() +
              value.getUTCSeconds() / 60
            );
          })()
        : 0;

    const travelDurationMinutes =
      matrixLeg.durationMin &&
      Number.isFinite(matrixLeg.durationMin) &&
      matrixLeg.durationMin > 0
        ? Math.max(1, Math.round(matrixLeg.durationMin))
        : existingTravelDuration > 0
          ? Math.max(1, Math.round(existingTravelDuration))
          : 5;

    const existingVisitDuration = durationMinutesBetween(
      currentVisit?.hotspot_start_time,
      currentVisit?.hotspot_end_time,
    );

    const visitDurationMinutes = Math.max(
      1,
      existingVisitDuration,
    );

const currentIsManual =
  isPersistedManualVisit(currentVisit) ||
  Number(currentVisit?.hotspot_plan_own_way || 0) === 1 ||
  currentVisit?.isManual === true;

    let travelStart = new Date(previousVisitEnd);
    let travelEnd = new Date(
      travelStart.getTime() +
        travelDurationMinutes * 60 * 1000,
    );

 // Rebuild the route continuously from the previous attraction.
// The manual hotspot keeps its selected POSITION,
// but its clock time may shift after route optimization.
currentVisit.hotspot_start_time = new Date(travelEnd);
currentVisit.hotspot_end_time = new Date(
  travelEnd.getTime() +
    visitDurationMinutes * 60 * 1000,
);
    const travelTemplate = existingTravelRow || currentVisit;

    const {
      route_hotspot_ID: _routeHotspotId,
      ...travelWithoutPrimaryKey
    } = travelTemplate as any;

    travelRepairSourceRows.push({
      ...travelWithoutPrimaryKey,

      itinerary_plan_ID: Number(planId),
      itinerary_route_ID: Number(manualRouteId),

      item_type: 3,

      // Travel rows store the destination hotspot.
      hotspot_ID: Number(toHotspotId),

      hotspot_order: Number(currentVisit?.hotspot_order || 0),

      hotspot_start_time: travelStart,
      hotspot_end_time: travelEnd,

      hotspot_traveling_time:
        durationDateFromMinutes(travelDurationMinutes),

      itinerary_travel_type_buffer_time:
        new Date('1970-01-01T00:00:00.000Z'),

      hotspot_travelling_distance:
        matrixLeg.distanceKm != null
          ? Number(matrixLeg.distanceKm).toFixed(2)
          : String(
              existingTravelRow?.hotspot_travelling_distance ||
                '0.10',
            ),

      hotspot_plan_own_way: currentIsManual ? 1 : 0,

      is_conflict: 0,
      conflict_reason: null,
      updatedon: new Date(),
    });

    console.warn(
      '[HotspotRebuild][manual_travel_leg_rebuilt]',
      {
        planId,
        routeId: manualRouteId,
        fromHotspotId,
        toHotspotId,
        travelStart,
        travelEnd,
        distanceKm: matrixLeg.distanceKm,
        durationMin: travelDurationMinutes,
        visitStart: currentVisit.hotspot_start_time,
        visitEnd: currentVisit.hotspot_end_time,
      },
    );

    previousVisit = currentVisit;
  }
}

// Existing missing-leg safety remains for every route.
const travelRepairRows: any[] = [];
const travelRepairKeys = new Set<string>();

for (const row of travelRepairSourceRows as any[]) {
  const itemType = Number(row?.item_type || 0);
  const routeId = Number(row?.itinerary_route_ID || 0);
  const hotspotId = Number(row?.hotspot_ID || 0);

  if (
    itemType !== 4 ||
    routeId <= 0 ||
    hotspotId <= 0
  ) {
    travelRepairRows.push(row);
    continue;
  }

  const hasTravelRow = (
    travelRepairSourceRows as any[]
  ).some(
    (candidate: any) =>
      Number(candidate?.itinerary_route_ID || 0) ===
        routeId &&
      Number(candidate?.item_type || 0) === 3 &&
      Number(candidate?.hotspot_ID || 0) === hotspotId,
  );

  if (hasTravelRow) {
    travelRepairRows.push(row);
    continue;
  }

  const repairKey =
    `${routeId}|${hotspotId}|${Number(
      row?.hotspot_order || 0,
    )}`;

  if (!travelRepairKeys.has(repairKey)) {
    travelRepairKeys.add(repairKey);

   const {
  route_hotspot_ID: _routeHotspotId,

  // Never inherit travel/cost fields from a sightseeing visit row.
  hotspot_travelling_distance: _visitDistance,
  hotspot_traveling_time: _visitTravelTime,
  itinerary_travel_type_buffer_time: _visitBufferTime,

  ...rowWithoutPrimaryKey
} = row as any;

const visitStart = row?.hotspot_start_time
  ? new Date(row.hotspot_start_time)
  : null;

const travelDurationMs = 5 * 60 * 1000;

const fallbackStart =
  visitStart &&
  Number.isFinite(visitStart.getTime())
    ? new Date(
        visitStart.getTime() - travelDurationMs,
      )
    : new Date();

travelRepairRows.push({
  ...rowWithoutPrimaryKey,

  item_type: 3,

  hotspot_start_time: fallbackStart,

  hotspot_end_time:
    visitStart &&
    Number.isFinite(visitStart.getTime())
      ? new Date(visitStart.getTime())
      : new Date(
          fallbackStart.getTime() +
            travelDurationMs,
        ),

  hotspot_traveling_time:
    new Date('1970-01-01T00:05:00.000Z'),

  itinerary_travel_type_buffer_time:
    new Date('1970-01-01T00:00:00.000Z'),

  /*
   * This row exists only to keep timeline continuity.
   * It is NOT a matrix-calculated travel leg.
   *
   * Never copy distance from item_type=4 because the
   * vehicle repricing flow can interpret it as extra KM.
   */
  hotspot_travelling_distance: '0.10',

  hotspot_plan_own_way: Number(
    row?.hotspot_plan_own_way || 0,
  ),

  is_conflict: Number(
    row?.is_conflict || 0,
  ),

  conflict_reason:
    row?.conflict_reason ?? null,
});
    console.warn(
      '[HotspotRebuild][travel_leg_repair]',
      {
        planId,
        routeId,
        hotspotId,
        hotspotOrder: Number(
          row?.hotspot_order || 0,
        ),
      },
    );
  }

  travelRepairRows.push(row);
}
// SCRUM-440: Detect stale terminal rows from the actual rebuilt timeline.
// Manual route flags alone are not sufficient to identify affected routes.
const terminalRepairRouteIds = new Set<number>(
  travelRepairRows
    .map((row: any) => Number(row?.itinerary_route_ID || 0))
    .filter((routeId: number) => routeId > 0),
);

for (const routeId of terminalRepairRouteIds) {
  const rows = travelRepairRows.filter(
    (row: any) =>
      Number(row?.itinerary_route_ID || 0) === routeId,
  );

  const when = (value: any): number =>
    value ? new Date(value).getTime() : NaN;

  if (manualRouteIds.has(routeId)) {
    await repairStaleManualTerminalTravel(rows, async (lastVisit, previousTravel) => {
      const hotspot = await tx.dvi_hotspot_place.findUnique({ where: { hotspot_ID: Number(lastVisit.hotspot_ID) } });
      const route = await tx.dvi_itinerary_route_details.findUnique({ where: { itinerary_route_ID: routeId } });
      const hotel = await new TimelineTravelDataService().getHotelDetailsForRoute(tx, planId, routeId);
      const sourceCoords = { lat: Number(hotspot?.hotspot_latitude), lon: Number(hotspot?.hotspot_longitude) };
      const { row } = await new HotelTravelBuilder().buildToHotel(tx, {
        planId, routeId, order: Number(lastVisit.hotspot_order || 0) + 1,
        startTime: TimeConverter.toTimeString(lastVisit.hotspot_end_time),
        travelLocationType: 2, userId: Number(previousTravel.createdby || 1),
        sourceLocationName: hotspot?.hotspot_name,
        destinationLocationName: hotel?.hotelName || route?.next_visiting_location,
        fromHotspotId: Number(lastVisit.hotspot_ID),
        sourceCoords: sourceCoords.lat && sourceCoords.lon ? sourceCoords : undefined,
        destCoords: hotel?.coords,
      });
      return row;
    });
  }

  const visits = rows.filter(
    (row: any) => Number(row?.item_type) === 4,
  );

  if (!visits.length) continue;

  const lastVisit = [...visits].sort(
    (left: any, right: any) =>
      when(right.hotspot_end_time) - when(left.hotspot_end_time),
  )[0];

  const visitStart = when(lastVisit.hotspot_start_time);
  const visitEnd = when(lastVisit.hotspot_end_time);

  if (!Number.isFinite(visitStart) || !Number.isFinite(visitEnd)) {
    continue;
  }

  const terminalLegs = rows.filter(
    (row: any) => Number(row?.item_type) === 5,
  );

  const markers = rows.filter(
    (row: any) => Number(row?.item_type) === 6,
  );

if (markers.length !== 1) {
  continue;
}

// A route with one final journey can still have a stale overnight marker.
if (terminalLegs.length === 1) {
  const finalLeg = terminalLegs[0];
  const finalStart = when(finalLeg.hotspot_start_time);
  const finalEnd = when(finalLeg.hotspot_end_time);

  if (
    Number.isFinite(finalStart) &&
    Number.isFinite(finalEnd) &&
    finalStart >= visitEnd &&
    finalEnd > finalStart
  ) {
    const marker = markers[0];
    const markerStart = when(marker.hotspot_start_time);
    const markerEnd = when(marker.hotspot_end_time);

    if (
      Number.isFinite(markerStart) &&
      Number.isFinite(markerEnd) &&
      (markerStart !== finalEnd || markerEnd !== finalEnd)
    ) {
      marker.hotspot_start_time = new Date(finalEnd);
      marker.hotspot_end_time = new Date(finalEnd);

      console.warn('[SCRUM-440][single_terminal_arrival_repaired]', {
        planId,
        routeId,
        finalArrival: new Date(finalEnd),
      });
    }
  }

  continue;
}

// Existing two-terminal-leg reconciliation remains below.
if (terminalLegs.length !== 2) {
  continue;
}

  const terminalAfter = terminalLegs.filter((row: any) =>
    Number.isFinite(when(row?.hotspot_start_time)) &&
    Number.isFinite(when(row?.hotspot_end_time)) &&
    when(row.hotspot_start_time) >= visitEnd &&
    when(row.hotspot_end_time) > when(row.hotspot_start_time),
  );

  const obsoleteBefore = terminalLegs.filter((row: any) =>
    Number.isFinite(when(row?.hotspot_start_time)) &&
    Number.isFinite(when(row?.hotspot_end_time)) &&
    when(row.hotspot_start_time) < visitStart &&
    when(row.hotspot_end_time) <= visitStart,
  );

  if (terminalAfter.length !== 1 || obsoleteBefore.length !== 1) {
    continue;
  }

  const finalLeg = terminalAfter[0];
  const obsoleteLeg = obsoleteBefore[0];
  const marker = markers[0];

const finalArrival = when(finalLeg.hotspot_end_time);
const previousArrival = when(marker.hotspot_start_time);
const previousArrivalEnd = when(marker.hotspot_end_time);

if (
  !Number.isFinite(finalArrival) ||
  !Number.isFinite(previousArrival) ||
  !Number.isFinite(previousArrivalEnd) ||
  !Number.isFinite(visitStart) ||
  !Number.isFinite(visitEnd) ||
  previousArrival >= finalArrival ||
  previousArrivalEnd >= finalArrival ||
  previousArrival > visitEnd ||
  when(finalLeg.hotspot_start_time) < visitEnd
) {
  continue;
}

  const obsoleteIndex = travelRepairRows.indexOf(obsoleteLeg);
  if (obsoleteIndex < 0) continue;

  travelRepairRows.splice(obsoleteIndex, 1);

  marker.hotspot_start_time = new Date(finalArrival);
  marker.hotspot_end_time = new Date(finalArrival);

  console.warn('[SCRUM-440][terminal_leg_and_overnight_reconciled]', {
    planId,
    routeId,
    obsoleteTravelStart: obsoleteLeg.hotspot_start_time,
    finalTravelEnd: finalLeg.hotspot_end_time,
    previousArrival: new Date(previousArrival),
  });
}
const sortedRowsAfterTravelRepair = [...travelRepairRows].sort((a: any, b: any) => {
      const aTime = a.hotspot_start_time ? new Date(a.hotspot_start_time).getTime() : 0;
      const bTime = b.hotspot_start_time ? new Date(b.hotspot_start_time).getTime() : 0;

      if (aTime !== bTime) {
        return aTime - bTime;
      }

      const aPriority = itemTypePriority[Number(a.item_type || 0)] ?? 99;
      const bPriority = itemTypePriority[Number(b.item_type || 0)] ?? 99;

      return aPriority - bPriority;
    });

 console.log('[ManualHotspot][rebuildRouteHotspots] sorted final rows by timestamp', {
      planId,
      rowCount: sortedRowsAfterTravelRepair.length,
    });

 // 5.9) REASSIGN hotspot_order sequentially after sort (normalize order numbers)
 // Process per-route to ensure correct order per route
    const routeOrdering = new Map<number, number>();
    for (const row of sortedRowsAfterTravelRepair as any[]) {
      const routeId = Number(row.itinerary_route_ID || 0);
      const itemType = Number(row.item_type || 0);

 if (itemType === 4) { // Only hotspot visits get order
        if (!routeOrdering.has(routeId)) {
          routeOrdering.set(routeId, 1);
        }
        const currentOrder = routeOrdering.get(routeId)!;
        row.hotspot_order = currentOrder;
        routeOrdering.set(routeId, currentOrder + 1);
      }
    }

 console.log('[ManualHotspot][rebuildRouteHotspots] reassigned hotspot_order after sort', {
      planId,
      sortedRowCount: sortedRowsAfterTravelRepair.length,
      routesProcessed: routeOrdering.size,
    });

 // 6) Insert hotspot details (using the final sorted, deduped, normalized rows)
    const airportPickupWarnings: RebuildWarning[] = [];
    const dbHotspotRows = sortedRowsAfterTravelRepair.filter((row: any) => !noVehicleIds.has(Number(row.itinerary_route_ID)) || (Number(row.item_type) === 3 && Number(row.allow_break_hours) === 1 && String(row.via_location_name ?? '').startsWith('No Vehicle'))).map(row => {
      const normalizedRow = normalizePersistedTravelDistance(row);
 // Strip out UI-only fields before saving to DB
      const {
        isConflict,
        conflictReason,
        airportPickupWarning,
        isManual,
        type,
        text,
        timeRange,
        locationId,
        route_date,
        ...dbRow
      } = normalizedRow as any;

      if (airportPickupWarning) {
        const routeId = Number(dbRow.itinerary_route_ID);
        const day = dailyKmRoutes.find(route => Number(route.itinerary_route_ID) === routeId)?.no_of_days;
        airportPickupWarnings.push({
          code: 'AIRPORT_PICKUP_WARNING',
          severity: RebuildWarningSeverity.ORANGE,
          routeId,
          message: day ? `Day ${day}. ${airportPickupWarning}` : airportPickupWarning,
        });
      }

      return {
        ...dbRow,
        is_conflict: isConflict ? 1 : 0,
        conflict_reason: conflictReason || null,
      };
    });

    const payloadVisitRows = dbHotspotRows.filter((row: any) => Number((row as any).item_type || 0) === 4).length;
    const payloadScopeVisitRows = scopeRouteId
      ? dbHotspotRows.filter(
          (row: any) =>
            Number((row as any).item_type || 0) === 4 &&
            Number((row as any).itinerary_route_ID || 0) === Number(scopeRouteId),
        ).length
      : null;
    const payloadFocusVisitRows = focusRouteId
      ? dbHotspotRows.filter(
          (row: any) =>
            Number((row as any).item_type || 0) === 4 &&
            Number((row as any).itinerary_route_ID || 0) === Number(focusRouteId),
        ).length
      : null;
    logPersistence("create_many_payload_summary", {
      payloadRowCount: dbHotspotRows.length,
      payloadVisitRows,
      payloadScopeVisitRows,
      payloadFocusVisitRows,
      filteredParkingRowCount: filteredParkingRows.length,
    });

    const targetIndex = dbHotspotRows.findIndex((row: any) =>
      Number((row as any).itinerary_plan_ID || 0) === 268 &&
      Number((row as any).itinerary_route_ID || 0) === 1238 &&
      Number((row as any).hotspot_ID || 0) === 13 &&
      Number((row as any).item_type || 0) === 4,
    );

    if (targetIndex >= 0) {
      const target = dbHotspotRows[targetIndex] as any;
      const prev = targetIndex > 0 ? (dbHotspotRows[targetIndex - 1] as any) : null;
      const startDate = target.hotspot_start_time ? new Date(target.hotspot_start_time) : null;
      const endDate = target.hotspot_end_time ? new Date(target.hotspot_end_time) : null;
      const startSeconds = startDate
        ? startDate.getUTCHours() * 3600 + startDate.getUTCMinutes() * 60 + startDate.getUTCSeconds()
        : null;
      const endSeconds = endDate
        ? endDate.getUTCHours() * 3600 + endDate.getUTCMinutes() * 60 + endDate.getUTCSeconds()
        : null;

 console.log('[RouteHotspotWrite][PROOF] createMany payload target row', {
        planId,
        routeId: target.itinerary_route_ID,
        hotspotId: target.hotspot_ID,
        routeHotspotId: null,
        previousRowInfo: prev
          ? {
              itemType: prev.item_type,
              hotspotId: prev.hotspot_ID,
              hotspotOrder: prev.hotspot_order,
              start: prev.hotspot_start_time,
              end: prev.hotspot_end_time,
            }
          : null,
        computedStart: target.hotspot_start_time,
        computedEnd: target.hotspot_end_time,
        absoluteSeconds: {
          startSeconds,
          endSeconds,
        },
        wrappedTimes: {
          start: startDate ? `${String(startDate.getUTCHours()).padStart(2, '0')}:${String(startDate.getUTCMinutes()).padStart(2, '0')}:${String(startDate.getUTCSeconds()).padStart(2, '0')}` : null,
          end: endDate ? `${String(endDate.getUTCHours()).padStart(2, '0')}:${String(endDate.getUTCMinutes()).padStart(2, '0')}:${String(endDate.getUTCSeconds()).padStart(2, '0')}` : null,
        },
        endBeforeStart: startSeconds !== null && endSeconds !== null ? endSeconds < startSeconds : null,
        isConflictToPersist: target.is_conflict,
        conflictReasonToPersist: target.conflict_reason,
      });
    }

   // SCRUM-440: Validate rebuilt terminal routes before database persistence.
// Limit strict SCRUM-440 validation to routes involved in a
// manual-hotspot rebuild. Other itinerary flows remain unchanged.
const terminalRouteIds = new Set<number>(
  dbHotspotRows
    .filter(
      (row: any) =>
        Number(row.item_type) === 6 &&
        manualRouteIds.has(Number(row.itinerary_route_ID)),
    )
    .map((row: any) => Number(row.itinerary_route_ID)),
);

for (const routeId of terminalRouteIds) {
  const rows = dbHotspotRows.filter(
    (row: any) => Number(row.itinerary_route_ID) === routeId,
  );

  const visits = rows.filter(
    (row: any) => Number(row.item_type) === 4,
  );

  // Apply strict validation to multi-attraction routes.
  if (visits.length < 2) continue;

  const timestamp = (value: any): number =>
    value ? new Date(value).getTime() : NaN;

  const lastVisitEnd = Math.max(
    ...visits.map((row: any) => timestamp(row.hotspot_end_time)),
  );

  const terminalPair = findTerminalTravelAndOvernightRows(rows, lastVisitEnd);

  if (!terminalPair) {
    throw new Error(
      `[SCRUM-440] Invalid terminal route structure: route ${routeId}`,
    );
  }

  const { finalTravel, overnight } = terminalPair;

  const travelStart = timestamp(finalTravel.hotspot_start_time);
  const travelEnd = timestamp(finalTravel.hotspot_end_time);
  const arrivalStart = timestamp(overnight.hotspot_start_time);
  const arrivalEnd = timestamp(overnight.hotspot_end_time);

  if (
    !Number.isFinite(travelStart) ||
    !Number.isFinite(travelEnd) ||
    travelStart < lastVisitEnd ||
    travelEnd <= travelStart ||
    arrivalStart !== travelEnd ||
    arrivalEnd !== travelEnd
  ) {
    throw new Error(
      `[SCRUM-440] Final travel or overnight timing invalid: route ${routeId}`,
    );
  }

 const rawDistance = finalTravel.hotspot_travelling_distance;
const distance =
  rawDistance == null || String(rawDistance).trim() === ''
    ? NaN
    : Number(rawDistance);

if (!Number.isFinite(distance) || distance <= 0) {
  console.error('[SCRUM-440][terminal_distance_missing]', {
    planId,
    routeId,
    lastHotspotId: visits[visits.length - 1]?.hotspot_ID,
    rawDistance,
  });

  throw new Error(
    `[SCRUM-440] Valid terminal travel distance required for route ${routeId}`,
  );
}
}

const createManyResult =
  await (tx as any).dvi_itinerary_route_hotspot_details.createMany({
    data: dbHotspotRows,
  });
    logPersistence("create_many_result", {
      createdCount: Number(createManyResult?.count || 0),
    });

 // 6.1) Post-persist safety repair:
 // If a visit row survived rebuild but its paired travel row did not, add a
 // lightweight travel segment directly against the persisted DB state.
const persistedVisitRows =
  await (tx as any).dvi_itinerary_route_hotspot_details.findMany({
    where: {
      itinerary_plan_ID: planId,
      item_type: 4,
      deleted: 0,
      status: 1,
      ...(scopeRouteId
        ? {
            itinerary_route_ID: Number(scopeRouteId),
          }
        : {}),
    },
    orderBy: [
      { itinerary_route_ID: "asc" },
      { hotspot_start_time: "asc" },
      { route_hotspot_ID: "asc" },
    ],
  });

const persistedTravelRows =
  await (tx as any).dvi_itinerary_route_hotspot_details.findMany({
    where: {
      itinerary_plan_ID: planId,
      item_type: 3,
      deleted: 0,
      status: 1,
      ...(scopeRouteId
        ? {
            itinerary_route_ID: Number(scopeRouteId),
          }
        : {}),
    },
    select: {
      itinerary_route_ID: true,
      hotspot_ID: true,
    },
  });
    const persistedTravelKeys = new Set(
      (persistedTravelRows as any[]).map(
        (row: any) => `${Number(row.itinerary_route_ID || 0)}|${Number(row.hotspot_ID || 0)}`,
      ),
    );
   const missingTravelLegRows = persistedVisitRows
  .filter((row: any) => {
    const routeId = Number(row?.itinerary_route_ID || 0);
    const hotspotId = Number(row?.hotspot_ID || 0);

    return (
      routeId > 0 &&
      hotspotId > 0 &&
      !persistedTravelKeys.has(`${routeId}|${hotspotId}`)
    );
  })
  .map((row: any) => {
    const {
      route_hotspot_ID: _routeHotspotId,
      hotspot_travelling_distance: _visitDistance,
      hotspot_traveling_time: _visitTravelTime,
      itinerary_travel_type_buffer_time: _visitBufferTime,
      ...rowWithoutPrimaryKey
    } = row as any;

    const visitStart = row?.hotspot_start_time
      ? new Date(row.hotspot_start_time)
      : new Date();

    const travelDurationMs = 5 * 60 * 1000;

    const syntheticStart = new Date(
      visitStart.getTime() - travelDurationMs,
    );

    return {
      ...rowWithoutPrimaryKey,

      item_type: 3,

      hotspot_start_time: syntheticStart,
      hotspot_end_time: visitStart,

      /*
       * IMPORTANT:
       * This is only a timeline safety row.
       *
       * Do NOT copy distance/travel costing values from the
       * sightseeing row because vehicle pricing is rebuilt
       * after hotspot amendments and could treat this synthetic
       * row as additional billable travel.
       */
      hotspot_traveling_time: new Date(
        "1970-01-01T00:05:00.000Z",
      ),

      itinerary_travel_type_buffer_time: new Date(
        "1970-01-01T00:00:00.000Z",
      ),

      /*
       * Synthetic repair rows do not have a verified route/matrix
       * distance. Keep them non-billable instead of copying the
       * sightseeing row's previous distance.
       */
      hotspot_travelling_distance: "0.10",

      hotspot_order: Number(
        row?.hotspot_order || 0,
      ),

      is_conflict: 0,
      conflict_reason: null,

      updatedon: new Date(),
    };
  });

if (missingTravelLegRows.length > 0) {
  console.warn(
    "[HotspotRebuild][post_persist_travel_leg_repair]",
    {
      planId,
      repairedCount: missingTravelLegRows.length,

      repairedRows: missingTravelLegRows.map(
        (row: any) => ({
          routeId: Number(
            row.itinerary_route_ID || 0,
          ),
          hotspotId: Number(
            row.hotspot_ID || 0,
          ),
          distance:
            row.hotspot_travelling_distance,
          travelTime:
            row.hotspot_traveling_time,
        }),
      ),

      note:
        "Synthetic travel rows use non-billable fallback distance and must not inherit sightseeing distance.",
    },
  );

  await (tx as any).dvi_itinerary_route_hotspot_details.createMany({
    data: missingTravelLegRows,
  });
}

    const postCreatePlanRows = await countActiveRows();
    const postCreatePlanVisitRows = await countActiveRows(4);
    const postCreateScopeRows = scopeRouteId ? await countActiveRows(undefined, scopeRouteId) : null;
    const postCreateScopeVisitRows = scopeRouteId ? await countActiveRows(4, scopeRouteId) : null;
    const postCreateFocusVisitRows = focusRouteId ? await countActiveRows(4, focusRouteId) : null;
    logPersistence("post_create_snapshot", {
      postCreatePlanRows,
      postCreatePlanVisitRows,
      postCreateScopeRows,
      postCreateScopeVisitRows,
      postCreateFocusVisitRows,
    });

    if (targetIndex >= 0) {
      const target = dbHotspotRows[targetIndex] as any;
      const persistedTarget = await (tx as any).dvi_itinerary_route_hotspot_details.findFirst({
        where: {
          itinerary_plan_ID: Number(target.itinerary_plan_ID || 0),
          itinerary_route_ID: Number(target.itinerary_route_ID || 0),
          hotspot_ID: Number(target.hotspot_ID || 0),
          item_type: Number(target.item_type || 0),
          hotspot_order: Number(target.hotspot_order || 0),
          hotspot_start_time: target.hotspot_start_time,
          hotspot_end_time: target.hotspot_end_time,
          deleted: 0,
        },
        orderBy: { route_hotspot_ID: 'desc' },
        select: {
          route_hotspot_ID: true,
          itinerary_route_ID: true,
          hotspot_ID: true,
          hotspot_start_time: true,
          hotspot_end_time: true,
          is_conflict: true,
        },
      });

 console.log('[RouteHotspotWrite][PROOF] createMany persisted target row lookup', {
        planId,
        routeId: persistedTarget?.itinerary_route_ID ?? target.itinerary_route_ID,
        hotspotId: persistedTarget?.hotspot_ID ?? target.hotspot_ID,
        routeHotspotId: persistedTarget?.route_hotspot_ID ?? null,
        persistedStart: persistedTarget?.hotspot_start_time ?? null,
        persistedEnd: persistedTarget?.hotspot_end_time ?? null,
        persistedIsConflict: persistedTarget?.is_conflict ?? null,
      });
    }

 // 6) Insert parking charge rows (if any)
    if (filteredParkingRows.length) {
      await (tx as any).dvi_itinerary_route_hotspot_parking_charge.createMany({
        data: filteredParkingRows.filter((row: any) => !noVehicleIds.has(Number(row.itinerary_route_ID))),
      });
    }

 // 7) VERIFY manual hotspots were properly persisted with real order and timing
    if (manualHotspotIds.size > 0) {
      const manualIds = Array.from(manualHotspotIds);
     const persistedManualRows = await (tx as any).dvi_itinerary_route_hotspot_details.findMany({
  where: {
    itinerary_plan_ID: planId,
    item_type: 4,
    hotspot_ID: { in: manualIds },
    deleted: 0,
    ...(scopeRouteId
      ? {
          itinerary_route_ID: Number(scopeRouteId),
        }
      : {}),
  },
        select: {
          route_hotspot_ID: true,
          hotspot_ID: true,
          itinerary_route_ID: true,
          hotspot_order: true,
          hotspot_start_time: true,
          hotspot_end_time: true,
          hotspot_plan_own_way: true,
        },
      });

      for (const mRow of persistedManualRows) {
        const order = Number(mRow.hotspot_order || 0);
        const startTime = mRow.hotspot_start_time ? new Date(mRow.hotspot_start_time).getTime() : 0;
        const isPlaceholder = order === 999 || startTime === new Date('1970-01-01T00:00:00Z').getTime();

        if (isPlaceholder) {
 console.error('[ManualHotspot][rebuildRouteHotspots] ERROR: manual hotspot persisted with placeholder values', {
            planId,
            hotspotId: mRow.hotspot_ID,
            routeId: mRow.itinerary_route_ID,
            order,
            startTime: mRow.hotspot_start_time,
          });
 // Do NOT silently accept this - the injection logic failed
          throw new Error(`Manual hotspot ${mRow.hotspot_ID} was not properly integrated: order=${order}, hasPlaceholderTime=${isPlaceholder}`);
        }
      }

 console.log('[ManualHotspot][rebuildRouteHotspots] manual hotspot persistence verification passed', {
        planId,
        manualHotspotIds: manualIds,
        persistedManualCount: persistedManualRows.length,
        details: persistedManualRows.map((r: any) => ({
          hotspotId: r.hotspot_ID,
          routeId: r.itinerary_route_ID,
          order: r.hotspot_order,
          startTime: r.hotspot_start_time,
        })),
      });
    }

    const savedKmRows = await tx.dvi_itinerary_route_hotspot_details.findMany({
      where: { itinerary_plan_ID: planId, itinerary_route_ID: { in: kmCheckedRoutes.map(r=>r.itinerary_route_ID) }, status: 1, deleted: 0 },
      select: { itinerary_route_ID:true,item_type:true,hotspot_ID:true,allow_break_hours:true,allow_via_route:true,hotspot_travelling_distance:true,hotspot_traveling_time:true },
    });
    const savedKmViolations=checkDailyKm(savedKmRows);
    if(savedKmViolations.length) throw new BadRequestException(dailyLimitMessage(savedKmViolations));
    if(savedKmRows.some(r=>Number(r.item_type)===4&&omittedKmVisits.get(Number(r.itinerary_route_ID))?.has(Number(r.hotspot_ID)))) throw new BadRequestException('Daily Travel Limit Exceeded. An omitted optional hotspot was restored. Rebuild rolled back.');
    // Final post-persistence assertion: omitted selected visits are permitted;
    // unexpected or duplicate visits still roll back the transaction.
    for (const strictDay of strictDays) {
      const requested = normaliseViaSelectedHotspotIds(strictDay.via_selected_hotspot_ids);
      if (!requested.length) continue;
      const visits = await (tx as any).dvi_itinerary_route_hotspot_details.findMany({
        where: { itinerary_plan_ID: planId, itinerary_route_ID: strictDay.itinerary_route_ID,
          item_type: 4, status: 1, deleted: 0 },
        select: { hotspot_ID: true },
      });
      try {
        assertSelectedOnlyVisits(Number(strictDay.no_of_days || 0), requested,
          visits.map((v: any) => Number(v.hotspot_ID)), { allowMissing: true });
      } catch (error: any) {
        throw new BadRequestException(String(error?.message || error));
      }
    }

    for (const [routeId, decision] of sameCityPriorityDecisions) {
      await tx.dvi_itinerary_route_details.update({
        where: { itinerary_route_ID: routeId },
        data: { same_city_priority_decision: decision ?? Prisma.DbNull },
      });
    }

    if (adjustedAirportPickup) {
      await tx.dvi_itinerary_route_details.update({
        where: { itinerary_route_ID: adjustedAirportPickup.routeId },
        data: { route_start_time: adjustedAirportPickup.time, updatedon: new Date() },
      });
    }

    const attemptedHotspotRows = (hotspotRows as any[]).filter(
      (row: any) => Number((row as any).item_type || 0) === 4,
    );
    const scheduledHotspotRows = (sortedRows as any[]).filter(
      (row: any) => Number((row as any).item_type || 0) === 4,
    );

    const { rebuildSummary, warnings } = buildRebuildReport({
      planId,
      attemptedHotspotCount: attemptedHotspotRows.length,
      scheduledHotspotCount: scheduledHotspotRows.length,
      shiftedItems,
      droppedItems,
    });

    return {
      shiftedItems,
      droppedItems,
      rebuildSummary,
      warnings: [...warnings, ...airportPickupWarnings],
      routeRejectionSummaryByRoute,
      ...(adjustedAirportPickup ? { adjustedAirportPickupRouteId: adjustedAirportPickup.routeId } : {}),
    };
  }

 /**
   * Rebuild ONLY parking charges for a plan (called after vendor vehicles are created).
   * This is needed because parking charge builder requires vendor vehicle details.
 */
  async rebuildParkingCharges(planId: number, userId: number, routeIds?: readonly number[]): Promise<void> {
    const scope = routeIds ? { itinerary_route_ID: { in: [...routeIds] } } : {};
    await withRebuildTransactionRetry(() => this.prisma.$transaction(async (tx: Tx) => {
      await lockItineraryForRebuild(tx, planId);
 // Delete existing parking charges
      await deleteExistingRebuildRows(
        tx.dvi_itinerary_route_hotspot_parking_charge, { itinerary_plan_ID: planId, ...scope }, 'itinerary_hotspot_parking_charge_ID',
      );

      const hotspotDetails = await (tx as any).dvi_itinerary_route_hotspot_details.findMany({
        where: {
          itinerary_plan_ID: planId, ...scope,
 item_type: 4, // Only actual hotspot visits (not travel segments)
          deleted: 0,
          status: 1,
        },
        orderBy: { route_hotspot_ID: 'asc' },
      });

      const noVehicleRoutes = await tx.dvi_itinerary_route_details.findMany({ where: { itinerary_plan_ID: planId, vehicle_usage: 'STANDBY', deleted: 0 }, select: { itinerary_route_ID: true } });
      const noVehicleIds = new Set(noVehicleRoutes.map(route => Number(route.itinerary_route_ID)));
      // Vehicle selections and current rates belong to this transaction only.
      // Create can run before vehicle setup, and the service also handles other quotes.
      const parkingBuilder = new ParkingChargeBuilder();
      const parkingRows = [];
      for (const detail of hotspotDetails) {
        if (noVehicleIds.has(Number(detail.itinerary_route_ID))) continue;
        const parkingRowsForHotspot = await parkingBuilder.buildForHotspot(tx, {
          planId,
          routeId: detail.itinerary_route_ID,
          hotspotId: detail.hotspot_ID,
          userId,
        });
        if (parkingRowsForHotspot && parkingRowsForHotspot.length > 0) {
          parkingRows.push(...parkingRowsForHotspot);
        }
      }

 // Insert parking charges
      if (parkingRows.length) {
        await (tx as any).dvi_itinerary_route_hotspot_parking_charge.createMany({
          data: parkingRows,
        });
      }
    }, { timeout: 60000 }));
  }

 /**
   * Preview adding a manual hotspot without saving to DB.
 */
  async previewManualHotspotAdd(
    tx: Tx,
    planId: number,
    routeId: number,
    hotspotId: number,
    options?: {
      droppedItems?: any[];
      shiftedItems?: any[];
      resolution?: any;
      requestedAnchor?: {
        anchorType?: 'after_travel';
        anchorIndex?: number;
      };
      includeConnectedNextDayInPreview?: boolean;
    },
  ): Promise<any> {
 console.log(`\n PREVIEW-ADD: planId=${planId}, routeId=${routeId}, hotspotId=${hotspotId}`);
 console.log('[ManualHotspot][previewManualHotspotAdd] input', {
      planId,
      routeId,
      hotspotId,
      stillUnschedulable: options?.resolution?.stillUnschedulable,
      droppedItemsCount: Array.isArray(options?.droppedItems) ? options!.droppedItems!.length : 0,
    });

 // 1) Fetch the current route details
    const currentRoute = await (tx as any).dvi_itinerary_route_details.findFirst({
      where: { itinerary_route_ID: routeId },
      select: {
        itinerary_route_ID: true,
        location_name: true,
        next_visiting_location: true,
        direct_to_next_visiting_place: true,
        itinerary_route_date: true,
        route_start_time: true,
        route_end_time: true,
      },
    });

    if (!currentRoute) {
      throw new Error(`Route ${routeId} not found`);
    }

 console.log(` Route ${routeId}: ${currentRoute.location_name} ${currentRoute.next_visiting_location}`);
 console.log(` Route timing: ${currentRoute.route_start_time} to ${currentRoute.route_end_time}`);

 // 2) Check if there's a next route that connects to this one
    let nextRoute = null;
    let shouldIncludeNextDay = false;
    const includeConnectedNextDayInPreview = options?.includeConnectedNextDayInPreview === true;

    const currentDestination = (currentRoute.next_visiting_location || "").split("|")[0].trim();

 // Find next route by checking date order
    const allRoutes = await (tx as any).dvi_itinerary_route_details.findMany({
      where: { itinerary_plan_ID: planId },
      orderBy: { itinerary_route_date: 'asc' },
      select: {
        itinerary_route_ID: true,
        location_name: true,
        next_visiting_location: true,
        direct_to_next_visiting_place: true,
        itinerary_route_date: true,
      },
    });

    const currentRouteIndex = allRoutes.findIndex((r: any) => r.itinerary_route_ID === routeId);

    if (includeConnectedNextDayInPreview && currentRouteIndex !== -1 && currentRouteIndex + 1 < allRoutes.length) {
      const potentialNextRoute = allRoutes[currentRouteIndex + 1];
      const nextSource = (potentialNextRoute.location_name || "").split("|")[0].trim();
      const isDirectToNext = Number(potentialNextRoute.direct_to_next_visiting_place || 0) === 1;

 // Check if next route's source matches current route's destination AND it's not direct
      if (nextSource === currentDestination && !isDirectToNext) {
        nextRoute = potentialNextRoute;
        shouldIncludeNextDay = true;
      }
    }

 // 3) Resolve current/next route scope for preview rendering
    const routeIdsToInclude = [routeId];
    if (shouldIncludeNextDay && nextRoute) {
      routeIdsToInclude.push(nextRoute.itinerary_route_ID);
    }

    const shiftedItems: any[] = options?.shiftedItems ?? [];
    const passedDroppedItems: any[] = Array.isArray(options?.droppedItems) ? options!.droppedItems! : [];

 // Branch A: adaptive insertion already succeeded. Read current rebuilt DB state directly.
 // Do NOT re-run a competing timeline builder path here.
    if (options?.resolution?.stillUnschedulable === false) {
 console.log('[ManualHotspot][previewManualHotspotAdd] success branch hit', {
        planId,
        routeId,
        hotspotId,
      });

      const persistedRows = await (tx as any).dvi_itinerary_route_hotspot_details.findMany({
        where: {
          itinerary_plan_ID: planId,
          itinerary_route_ID: { in: routeIdsToInclude },
          deleted: 0,
        },
        orderBy: [
          { itinerary_route_ID: 'asc' },
          { hotspot_order: 'asc' },
          { route_hotspot_ID: 'asc' },
        ],
      });

      const enrichedTimeline = this.sortPreviewTimeline(
        await TimelineEnricher.enrich(tx, planId, persistedRows as any[]),
      );
      const newHotspotRow = enrichedTimeline.find(
        (r) => Number(r.itinerary_route_ID) === Number(routeId) &&
               Number(r.hotspot_ID) === Number(hotspotId) &&
               Number(r.item_type) === 4,
      );

 console.log('[ManualHotspot][previewManualHotspotAdd] success branch timeline snapshot', {
        planId,
        routeId,
        hotspotId,
        persistedRowsCount: persistedRows.length,
        enrichedTimelineCount: enrichedTimeline.length,
        selectedHotspotFound: !!newHotspotRow,
      });

      if (!newHotspotRow) {
 console.error('[ManualHotspot][previewManualHotspotAdd] success branch failed: selected hotspot row missing in rebuilt persisted timeline', {
          planId,
          routeId,
          hotspotId,
          persistedRowsCount: persistedRows.length,
          enrichedTimelineCount: enrichedTimeline.length,
        });
        throw new Error('Resolved preview expected selected hotspot in rebuilt persisted timeline but none was found');
      }

      const removedIds = new Set<number>(
        passedDroppedItems
          .map((d: any) => Number(d?.hotspotId || d?.id || 0))
          .filter((id: number) => Number.isFinite(id) && id > 0),
      );

      const otherConflicts = enrichedTimeline.filter(
        (r: any) =>
          Number(r.item_type) === 4 &&
          r.isConflict === true &&
          !(Number(r.itinerary_route_ID) === Number(routeId) && Number(r.hotspot_ID) === Number(hotspotId)) &&
          !removedIds.has(Number(r.hotspot_ID || 0)),
      );

      const anchorPreference = this.buildAnchorPreferenceOutcome(
        enrichedTimeline,
        routeId,
        hotspotId,
        options?.requestedAnchor,
      );

 // Calculate distance delta for the inserted hotspot
      const distanceDelta = this.calculateInsertionDistanceDelta(
        enrichedTimeline,
        routeId,
        hotspotId,
      );

 // Calculate all possible insertion slots with their distance deltas
      const allInsertionSlots = this.calculateAllInsertionSlotDeltas(
        enrichedTimeline,
        routeId,
        newHotspotRow?.hotspot_name || 'Hotspot',
      );

      return {
        newHotspot: newHotspotRow ? { ...newHotspotRow, distanceDelta } : null,
        allInsertionSlots,
        otherConflicts: otherConflicts.map((c: any) => ({
          hotspotId: c.hotspot_ID,
          reason: c.conflictReason,
        })),
        shiftedItems,
        droppedItems: passedDroppedItems,
        fullTimeline: enrichedTimeline,
        includedRouteIds: routeIdsToInclude,
        nextRouteIncluded: shouldIncludeNextDay,
        resolution: options?.resolution,
        anchorPreference,
      };
    }

 // ========== BRANCH B: FALLBACK - Adaptive insertion failed ==========
 console.log('[ManualHotspot][previewManualHotspotAdd] fallback branch hit', {
      planId,
      routeId,
      hotspotId,
      stillUnschedulable: options?.resolution?.stillUnschedulable,
    });

 // 1) Read persisted hotspot rows from DB directly (no buildTimelineForPlan)
    const hotspotRows = await (tx as any).dvi_itinerary_route_hotspot_details.findMany({
      where: {
        itinerary_plan_ID: planId,
        itinerary_route_ID: { in: routeIdsToInclude },
        deleted: 0,
      },
    });

 // 2) Filter to included routes only
    const filteredRows = hotspotRows.filter(row =>
      routeIdsToInclude.includes(Number(row.itinerary_route_ID))
    );

 // 3) Enrich rows with UI fields
    const enrichedTimeline = this.sortPreviewTimeline(
      await TimelineEnricher.enrich(tx, planId, filteredRows),
    );

 // 4) Find the manual hotspot in persisted data (already inserted by ensureManualHotspotRow)
    const selectedCandidates = enrichedTimeline.filter(
      (r: any) =>
        Number(r?.itinerary_route_ID) === Number(routeId) &&
        Number(r?.hotspot_ID) === Number(hotspotId) &&
        Number(r?.item_type) === 4,
    );
    const preferConflict = options?.resolution?.stillUnschedulable === true;
    const newHotspotRow = selectedCandidates.sort((a: any, b: any) => {
      const aConflict = a?.isConflict === true ? 1 : 0;
      const bConflict = b?.isConflict === true ? 1 : 0;
      if (aConflict !== bConflict) {
        return preferConflict ? (bConflict - aConflict) : (aConflict - bConflict);
      }
      const aStart = a?.hotspot_start_time ? new Date(a.hotspot_start_time).getTime() : Number.MAX_SAFE_INTEGER;
      const bStart = b?.hotspot_start_time ? new Date(b.hotspot_start_time).getTime() : Number.MAX_SAFE_INTEGER;
      return aStart - bStart;
    })[0];

 // 5) Mark the newly added hotspot as conflict (since adaptive insertion failed)
    if (newHotspotRow) {
      (newHotspotRow as any).isConflict = true;
      (newHotspotRow as any).conflictReason = 'Manual insertion could not fit within operating hours for this day after removing eligible lower-priority hotspots (priority > 3). Priorities 1-3 are preserved.';
      (newHotspotRow as any).timeRange = 'Not schedulable';
 console.log(` [FALLBACK] Marked hotspot ${hotspotId} as conflict (adaptive insertion failed)`);
    } else {
 console.warn(` [FALLBACK] Could not find hotspot ${hotspotId} in persisted data`);
    }

 // 6) Check for other conflicts (excluding the manual hotspot itself)
    const otherConflicts = enrichedTimeline.filter(
      (r) => r.item_type === 4 &&
             (r as any).isConflict &&
             !(Number(r.itinerary_route_ID) === Number(routeId) && Number(r.hotspot_ID) === Number(hotspotId))
    );

    const anchorPreference = this.buildAnchorPreferenceOutcome(
      enrichedTimeline,
      routeId,
      hotspotId,
      options?.requestedAnchor,
    );

 console.log(`[ManualHotspot][previewManualHotspotAdd] fallback result:`, {
      foundNewHotspot: !!newHotspotRow,
      otherConflicts: otherConflicts.length,
    });

 // 7) Return result with conflict marking
    const distanceDelta = this.calculateInsertionDistanceDelta(
      enrichedTimeline,
      routeId,
      hotspotId,
    );

 // Calculate all possible insertion slots with their distance deltas
    const allInsertionSlots = this.calculateAllInsertionSlotDeltas(
      enrichedTimeline,
      routeId,
      newHotspotRow?.hotspot_name || 'Hotspot',
    );

    return {
      newHotspot: newHotspotRow ? { ...newHotspotRow, distanceDelta } : null,
      allInsertionSlots,
      otherConflicts: otherConflicts.map(c => ({
        hotspotId: c.hotspot_ID,
        reason: (c as any).conflictReason
      })),
      shiftedItems: [],
      droppedItems: passedDroppedItems,
      fullTimeline: enrichedTimeline,
      includedRouteIds: routeIdsToInclude,
      nextRouteIncluded: shouldIncludeNextDay,
      resolution: options?.resolution,
      anchorPreference,
    };
  }

  private calculateInsertionDistanceDelta(
    fullTimeline: any[],
    routeId: number,
    hotspotId: number,
  ): number | null {
    try {
      const routeRows = (Array.isArray(fullTimeline) ? fullTimeline : []).filter(
        (row: any) => Number(row?.itinerary_route_ID) === Number(routeId),
      );

 // Find the inserted hotspot
      const insertedIdx = routeRows.findIndex(
        (row: any) => Number(row?.item_type) === 4 && Number(row?.hotspot_ID) === Number(hotspotId),
      );

      if (insertedIdx < 0) return null;

 // Find travel segment immediately before inserted hotspot
      let travelBefore: any = null;
      for (let i = insertedIdx - 1; i >= 0; i--) {
        if (Number(routeRows[i]?.item_type) === 3) {
          travelBefore = routeRows[i];
          break;
        }
      }

 // Find travel segment immediately after inserted hotspot
      let travelAfter: any = null;
      for (let i = insertedIdx + 1; i < routeRows.length; i++) {
        if (Number(routeRows[i]?.item_type) === 3) {
          travelAfter = routeRows[i];
          break;
        }
      }

 // Extract distances
      const distBefore = travelBefore ? this.parseDistance(travelBefore.hotspot_travelling_distance) : 0;
      const distAfter = travelAfter ? this.parseDistance(travelAfter.hotspot_travelling_distance) : 0;
      const totalNewDist = distBefore + distAfter;

 // If we don't have both travel segments, can't calculate
      if (!travelBefore && !travelAfter) return null;

 // The logic: if there's only travel before, it means this is inserted at the end
 // If there's only travel after, it means this is inserted at the beginning
 // Ideally we'd have both to compare against original

 // For now, we return the total extra distance added (both before and after the insertion)
 // A positive value means extra distance, negative or zero means no extra distance
      return totalNewDist > 0 ? totalNewDist : 0;
    } catch (error) {
 console.warn('[calculateInsertionDistanceDelta] Error:', error);
      return null;
    }
  }

  private parseDistance(value: any): number {
    if (!value) return 0;

    if (typeof value === 'number') {
      return Number.isFinite(value) ? value : 0;
    }

    if (typeof value === 'string') {
      const parsed = parseFloat(value);
      return Number.isFinite(parsed) ? parsed : 0;
    }

    return 0;
  }

  private normalizeRoutePlaceKey(value: any): string {
 // Use the shared city normalizer so route validation and route resolution
 // agree on aliases such as Tirupathi -> Tirupati.
    return normalizeCityName(
      String(value ?? '')
        .replace(/&amp;/gi, '&')
        .replace(/\([^)]*\)/g, ' ')
        .replace(/\[[^\]]*]/g, ' '),
    );
  }

  private splitRoutePlaceTokens(value: any): string[] {
    const raw = String(value ?? '');
    if (!raw.trim()) return [];

    const tokenSet = new Set<string>();
    const addToken = (tokenValue: any) => {
      const normalized = this.normalizeRoutePlaceKey(tokenValue);
      if (normalized) tokenSet.add(normalized);
    };

    for (const segment of raw.split('|')) {
      const trimmedSegment = String(segment || '').trim();
      if (!trimmedSegment) continue;

      addToken(trimmedSegment);
      addToken(trimmedSegment.split(',')[0]);
      addToken(
        trimmedSegment.replace(
          /\b(international airport|airport|railway station|railway|station|bus stand|bus station)\b.*$/i,
          '',
        ),
      );
    }

    return Array.from(tokenSet.values());
  }

  private placeKeyMatches(left: string, right: string): boolean {
    const normalizedLeft = this.normalizeRoutePlaceKey(left);
    const normalizedRight = this.normalizeRoutePlaceKey(right);
    if (!normalizedLeft || !normalizedRight) return false;
    if (normalizedLeft === normalizedRight) return true;

    const containsWholeToken = (haystack: string, needle: string) =>
      new RegExp(`(^|\\s)${needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\s|$)`).test(
        haystack,
      );

    if (containsWholeToken(normalizedLeft, normalizedRight)) return true;
    if (containsWholeToken(normalizedRight, normalizedLeft)) return true;
    return false;
  }

  private anyPlaceKeyMatches(leftKeys: string[], rightKeys: string[]): boolean {
    if (!Array.isArray(leftKeys) || !Array.isArray(rightKeys)) return false;
    for (const leftKey of leftKeys) {
      for (const rightKey of rightKeys) {
        if (this.placeKeyMatches(leftKey, rightKey)) {
          return true;
        }
      }
    }
    return false;
  }

  private areSameLocationTokenSets(leftKeys: string[], rightKeys: string[]): boolean {
    if (!Array.isArray(leftKeys) || !Array.isArray(rightKeys) || !leftKeys.length || !rightKeys.length) {
      return false;
    }

    return (
      leftKeys.every((leftKey) => rightKeys.some((rightKey) => this.placeKeyMatches(leftKey, rightKey))) &&
      rightKeys.every((rightKey) => leftKeys.some((leftKey) => this.placeKeyMatches(leftKey, rightKey)))
    );
  }

  private isHotspotCompatibleWithRouteContext(
    routeContext:
      | {
          routeId: number;
          sourceLocation: string;
          destinationLocation: string;
          viaLocations: string[];
        }
      | undefined,
    hotspot: any,
    row?: any,
  ): boolean {
    if (!routeContext) return true;

    const sourceKeys = this.splitRoutePlaceTokens(routeContext.sourceLocation);
    const destinationKeys = this.splitRoutePlaceTokens(routeContext.destinationLocation);
    const viaKeys = (Array.isArray(routeContext.viaLocations) ? routeContext.viaLocations : []).flatMap((value) =>
      this.splitRoutePlaceTokens(value),
    );
    const routeKeys = [...sourceKeys, ...destinationKeys, ...viaKeys];
    if (!routeKeys.length) return true;

    const hotspotLocationKeys = this.splitRoutePlaceTokens(
      hotspot?.hotspot_location ?? hotspot?.hotspotLocation ?? row?.hotspot_location ?? '',
    );
    const hotspotToLocationKeys = this.splitRoutePlaceTokens(
      hotspot?.hotspot_to_location ??
        hotspot?.hotspotToLocation ??
        hotspot?.hotspot_location ??
        row?.hotspot_to_location ??
        row?.hotspot_location ??
        '',
    );

    if (!hotspotLocationKeys.length && !hotspotToLocationKeys.length) {
      return true;
    }

    if (
      this.anyPlaceKeyMatches(hotspotLocationKeys, routeKeys) ||
      this.anyPlaceKeyMatches(hotspotToLocationKeys, routeKeys)
    ) {
      return true;
    }

    const isSingleLocationHotspot =
      this.areSameLocationTokenSets(hotspotLocationKeys, hotspotToLocationKeys) ||
      !hotspotToLocationKeys.length;
    if (isSingleLocationHotspot) {
      return false;
    }

    const corridorPairs: Array<{ from: string[]; to: string[] }> = [
      { from: sourceKeys, to: destinationKeys },
      { from: destinationKeys, to: sourceKeys },
    ];

    for (const viaLocation of routeContext.viaLocations || []) {
      const currentViaKeys = this.splitRoutePlaceTokens(viaLocation);
      if (!currentViaKeys.length) continue;

      corridorPairs.push({ from: sourceKeys, to: currentViaKeys });
      corridorPairs.push({ from: currentViaKeys, to: sourceKeys });
      corridorPairs.push({ from: currentViaKeys, to: destinationKeys });
      corridorPairs.push({ from: destinationKeys, to: currentViaKeys });
    }

    return corridorPairs.some(
      (pair) =>
        pair.from.length > 0 &&
        pair.to.length > 0 &&
        this.anyPlaceKeyMatches(hotspotLocationKeys, pair.from) &&
        this.anyPlaceKeyMatches(hotspotToLocationKeys, pair.to),
    );
  }

  private calculateAllInsertionSlotDeltas(
    fullTimeline: any[],
    routeId: number,
    hotspotName: string,
  ): Array<{ position: number; slot: string; distanceDelta: number; isBest: boolean }> {
    try {
      const routeRows = (Array.isArray(fullTimeline) ? fullTimeline : []).filter(
        (row: any) => Number(row?.itinerary_route_ID) === Number(routeId),
      );

      if (routeRows.length === 0) return [];

 // Find all travel segments (item_type === 3)
      const travelSegments: Array<{ index: number; data: any }> = [];
      routeRows.forEach((row: any, idx: number) => {
        if (Number(row?.item_type) === 3) {
          travelSegments.push({ index: idx, data: row });
        }
      });

      if (travelSegments.length === 0) return [];

      const slots: Array<{ position: number; slot: string; distanceDelta: number }> = [];

 // For each travel segment, calculate the cost of inserting AFTER it
      for (let i = 0; i < travelSegments.length; i++) {
        const travelBefore = travelSegments[i].data;
        const travelAfter = i < travelSegments.length - 1 ? travelSegments[i + 1].data : null;

        const distBefore = this.parseDistance(travelBefore?.hotspot_travelling_distance) || 0;
        const distAfter = travelAfter ? this.parseDistance(travelAfter?.hotspot_travelling_distance) : 0;
        const totalDelta = distBefore + distAfter;

 // Get segment names for display
        const beforeName = travelBefore?.hotspot_name || `Segment ${i + 1}`;
        const afterName = travelAfter?.hotspot_name || `Segment ${i + 2}`;

        slots.push({
          position: i,
          slot: `${beforeName} → ${afterName}`,
          distanceDelta: totalDelta,
        });
      }

 // Find the best slot (lowest distance delta)
      const bestDelta = Math.min(...slots.map(s => s.distanceDelta));

 // Mark slots as best if they're within 0.5 km of the best option
      return slots.map(s => ({
        ...s,
        isBest: Math.abs(s.distanceDelta - bestDelta) <= 0.5,
      }));
    } catch (error) {
 console.warn('[calculateAllInsertionSlotDeltas] Error:', error);
      return [];
    }
  }

  private buildAnchorPreferenceOutcome(
    fullTimeline: any[],
    routeId: number,
    hotspotId: number,
    requestedAnchor?: {
      anchorType?: 'after_travel';
      anchorIndex?: number;
    },
  ) {
    const requestedValid =
      requestedAnchor?.anchorType === 'after_travel' &&
      Number.isInteger(Number(requestedAnchor?.anchorIndex));

    if (!requestedValid) {
      return {
        requested: null,
        resolved: null,
        honored: null,
        reason: null,
      };
    }

    const requestedIndex = Number(requestedAnchor!.anchorIndex);
    const routeRows = (Array.isArray(fullTimeline) ? fullTimeline : []).filter(
      (row: any) => Number(row?.itinerary_route_ID) === Number(routeId),
    );

    const selectedIdx = routeRows.findIndex(
      (row: any) => Number(row?.item_type) === 4 && Number(row?.hotspot_ID) === Number(hotspotId),
    );

    const resolvedAnchorIndex = selectedIdx >= 0
      ? routeRows
          .slice(0, selectedIdx)
          .filter((row: any) => Number(row?.item_type) === 3).length - 1
      : null;

    const selectedRow = selectedIdx >= 0 ? routeRows[selectedIdx] : null;
    const honored = resolvedAnchorIndex !== null ? resolvedAnchorIndex === requestedIndex : false;

    return {
      requested: {
        anchorType: 'after_travel' as const,
        anchorIndex: requestedIndex,
      },
      resolved: resolvedAnchorIndex !== null
        ? {
            anchorType: 'after_travel' as const,
            anchorIndex: resolvedAnchorIndex,
            timeRange: selectedRow?.timeRange || null,
          }
        : null,
      honored,
      reason: honored
        ? null
        : (resolvedAnchorIndex === null
          ? 'selected_hotspot_not_found_in_timeline'
          : 'repositioned_by_timing_constraints'),
    };
  }

  private sortPreviewTimeline(rows: any[]): any[] {
    const itemTypePriority: Record<number, number> = {
      1: 0,
      3: 1,
      4: 2,
      5: 3,
      6: 4,
    };

    const toTimestamp = (value: any): number => {
      if (!value) return Number.MAX_SAFE_INTEGER;
      const date = new Date(value);
      return Number.isFinite(date.getTime()) ? date.getTime() : Number.MAX_SAFE_INTEGER;
    };

    return [...(Array.isArray(rows) ? rows : [])].sort((a: any, b: any) => {
      const routeDiff = Number(a?.itinerary_route_ID || 0) - Number(b?.itinerary_route_ID || 0);
      if (routeDiff !== 0) return routeDiff;

      const timeDiff = toTimestamp(a?.hotspot_start_time) - toTimestamp(b?.hotspot_start_time);
      if (timeDiff !== 0) return timeDiff;

      const typeDiff = (itemTypePriority[Number(a?.item_type || 0)] ?? 99) - (itemTypePriority[Number(b?.item_type || 0)] ?? 99);
      if (typeDiff !== 0) return typeDiff;

      return Number(a?.hotspot_order || 0) - Number(b?.hotspot_order || 0);
    });
  }

  private parseHotspotDurationMinutes(rawDuration: any): number {
    if (!rawDuration) return 30;

 // TIME fields frequently arrive as Date (1970-01-01 HH:MM:SS).
    if (rawDuration instanceof Date) {
      const mins =
        rawDuration.getUTCHours() * 60 +
        rawDuration.getUTCMinutes() +
        Math.floor(rawDuration.getUTCSeconds() / 60);
      return Math.max(1, mins || 30);
    }

    if (typeof rawDuration === 'string') {
      const parts = rawDuration.trim().split(':').map((p) => Number(p || 0));
      if (parts.length >= 2 && parts.every((n) => Number.isFinite(n))) {
        const mins = (parts[0] * 60) + parts[1] + Math.floor((parts[2] || 0) / 60);
        return Math.max(1, mins || 30);
      }
      const asNumber = Number(rawDuration);
      if (Number.isFinite(asNumber) && asNumber > 0) {
        return Math.max(1, Math.floor(asNumber));
      }
      return 30;
    }

    if (typeof rawDuration === 'number' && Number.isFinite(rawDuration)) {
 // If a large epoch-like number sneaks in, treat it as invalid and use default.
      if (rawDuration > 24 * 60 * 60) return 30;
      return Math.max(1, Math.floor(rawDuration));
    }

    return 30;
  }
}
