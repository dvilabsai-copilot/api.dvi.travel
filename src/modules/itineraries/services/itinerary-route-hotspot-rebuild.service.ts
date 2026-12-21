import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../../../prisma.service';
import { HotspotEngineService } from '../engines/hotspot-engine.service';
import { RouteVehicleRestrictionService } from '../../route-vehicle-restrictions/route-vehicle-restriction.service';
import { TimelineRouteDirectionService, type RoadPoint } from '../engines/helpers/timeline-route-direction.service';
import { lockItineraryForRebuild } from '../utils/rebuild-transaction.util';
import { assertRevisionEditable } from './itinerary-revision.service';
import { transportEarlyArrivalCutoffMinutes } from '../transport-early-arrival';

type RebuildCallbacks = {
  applySameCityCrossDayOptimizerAfterSave: (...args: any[]) => Promise<any>;
  forceRebuildVehiclePricingAfterHotspotChange: (...args: any[]) => Promise<any>;
};

@Injectable()
export class ItineraryRouteHotspotRebuildService {
  private callbacks: RebuildCallbacks = {
    applySameCityCrossDayOptimizerAfterSave: async () => undefined,
    forceRebuildVehiclePricingAfterHotspotChange: async () => undefined,
  };

  constructor(
    private readonly prisma: PrismaService,
    private readonly hotspotEngine: HotspotEngineService,
    private readonly routeVehicleRestrictions: RouteVehicleRestrictionService,
  ) {}

  setCallbacks(callbacks: Partial<RebuildCallbacks>) {
    this.callbacks = { ...this.callbacks, ...callbacks };
  }

async rebuildRouteHotspotsForDay(planId: number, routeId: number, userId: number) {
    const normalizedPlanId = Number(planId);
    const normalizedRouteId = Number(routeId);
    let planQuoteId = '';
    let sameCityPolicyEnabled = false;
    let siblingHotspotSnapshot = '';
    let siblingSnapshotCaptured = false;

    let rebuildResult;
    try {
      await this.routeVehicleRestrictions.assertPersistedPlan(normalizedPlanId);
      rebuildResult = await this.prisma.$transaction(async (tx: any) => {
        const route = await tx.dvi_itinerary_route_details.findFirst({
          where: {
            itinerary_route_ID: normalizedRouteId,
            itinerary_plan_ID: normalizedPlanId,
            deleted: 0,
            status: 1,
          },
          select: { itinerary_route_ID: true, excluded_hotspot_ids: true },
        });

        if (!route) {
          throw new BadRequestException(
            `Route ${normalizedRouteId} does not belong to plan ${normalizedPlanId} or is no longer active`,
          );
        }

        const oldRoutes = await tx.dvi_itinerary_route_details.findMany({
          where: { itinerary_plan_ID: normalizedPlanId, deleted: 0, status: 1 },
          select: { itinerary_route_ID: true, itinerary_route_date: true },
        });
        const oldRouteDateMap = new Map(
          oldRoutes.map((row: any) => [Number(row.itinerary_route_ID || 0), row.itinerary_route_date]),
        );
    const oldHotspots = await tx.dvi_itinerary_route_hotspot_details.findMany({
  where: {
    itinerary_plan_ID: normalizedPlanId,
    item_type: 4,
    deleted: 0,
    status: 1,
            // This endpoint is the explicit route reset flow. Manual
            // hotspots are removed below and must not be passed to the
            // engine, which preserves manual hotspots for insertion flows.
            hotspot_plan_own_way: { not: 1 },
  },
});

        const sameCitySettings = await tx.dvi_global_settings?.findFirst({
          where: { status: 1, deleted: 0 },
          select: { same_city_hotspot_rank_enabled: true },
        });
        sameCityPolicyEnabled = Number(sameCitySettings?.same_city_hotspot_rank_enabled || 0) === 1;

        if (sameCityPolicyEnabled) {
          siblingSnapshotCaptured = true;
          const siblingRows = await tx.dvi_itinerary_route_hotspot_details.findMany({
            where: {
              itinerary_plan_ID: normalizedPlanId,
              itinerary_route_ID: { not: normalizedRouteId },
              deleted: 0,
              status: 1,
            },
            select: {
              itinerary_route_ID: true,
              item_type: true,
              hotspot_ID: true,
              hotspot_order: true,
              hotspot_plan_own_way: true,
              hotspot_traveling_time: true,
              itinerary_travel_type_buffer_time: true,
              hotspot_start_time: true,
              hotspot_end_time: true,
              allow_break_hours: true,
              allow_via_route: true,
              via_location_name: true,
              hotspot_travelling_distance: true,
            },
          });
          siblingHotspotSnapshot = this.serializeSiblingHotspotSnapshot(siblingRows);
        }
// Explicit "Rebuild Route" is a fresh automatic selection. Do not pass the
// target route's previous automatic rows back to the scoped builder: those
// rows are used by the builder as the route's allowed/preserved set and would
// prevent a deleted hotspot from becoming eligible again. Keep sibling-route
// rows so plan-wide duplicate and same-city protections still apply.
const existingHotspotsWithDates = oldHotspots
  .filter((row: any) => Number(row.itinerary_route_ID || 0) !== normalizedRouteId)
  .map((row: any) => ({
    ...row,
    route_date: oldRouteDateMap.get(
      Number(row.itinerary_route_ID || 0),
    ),
  }));

const planRow = await tx.dvi_itinerary_plan_details.findFirst({
          where: { itinerary_plan_ID: normalizedPlanId, deleted: 0 },
          select: { itinerary_quote_ID: true },
        });
        planQuoteId = String(planRow?.itinerary_quote_ID || '');

        const manualHotspotRows = await tx.dvi_itinerary_route_hotspot_details.findMany({
          where: {
            itinerary_plan_ID: normalizedPlanId,
            itinerary_route_ID: normalizedRouteId,
            hotspot_plan_own_way: 1,
            item_type: 4,
            deleted: 0,
          },
          select: { route_hotspot_ID: true },
        });

        const existingExcludedHotspotIds = Array.isArray(route?.excluded_hotspot_ids)
          ? route.excluded_hotspot_ids.map((id: any) => Number(id)).filter((id: number) => Number.isFinite(id) && id > 0)
          : [];

        const manualRouteHotspotIds = manualHotspotRows
          .map((row: any) => Number(row.route_hotspot_ID || 0))
          .filter((id: number) => Number.isFinite(id) && id > 0);

        if (manualRouteHotspotIds.length > 0) {
          await tx.dvi_itinerary_route_activity_details.updateMany({
            where: {
              itinerary_plan_ID: normalizedPlanId,
              itinerary_route_ID: normalizedRouteId,
              route_hotspot_ID: { in: manualRouteHotspotIds },
              deleted: 0,
            },
            data: { deleted: 1, status: 0, updatedon: new Date() },
          });
        }

        await tx.dvi_itinerary_route_hotspot_details.updateMany({
          where: {
            itinerary_plan_ID: normalizedPlanId,
            itinerary_route_ID: normalizedRouteId,
            hotspot_plan_own_way: 1,
            item_type: 4,
            deleted: 0,
          },
          data: { deleted: 1, status: 0, updatedon: new Date() },
        });

        await tx.dvi_itinerary_route_details.update({
          where: { itinerary_route_ID: normalizedRouteId },
          data: { excluded_hotspot_ids: [], updatedon: new Date() },
        });
        const preRouteVisitCount = await tx.dvi_itinerary_route_hotspot_details.count({
          where: {
            itinerary_plan_ID: normalizedPlanId,
            itinerary_route_ID: normalizedRouteId,
            item_type: 4,
            deleted: 0,
          },
        });
 console.log('[RouteRebuild][TRACE] before hotspot-engine rebuild', {
          planId: normalizedPlanId,
          routeId: normalizedRouteId,
          preRouteVisitCount,
        });
const engineResult = await this.hotspotEngine.rebuildRouteHotspots(
  tx,
  normalizedPlanId,
  existingHotspotsWithDates,
  {
    scopeToRouteId: normalizedRouteId,
    // Explicit Rebuild Route is a fresh automatic rebuild. The DELETE flow
    // supplies protection separately because it must preserve other current
    // hotspots while recalculating the affected route.
    preserveExistingHotspots: false,
    allowScopedSameCityFallback: true,
  },
);
        await this.routeVehicleRestrictions.assertPersistedPlan(
          normalizedPlanId,
          `hotspot-rebuild:${normalizedPlanId}:${normalizedRouteId}`,
          tx,
        );
        const postRouteVisitCount = await tx.dvi_itinerary_route_hotspot_details.count({
          where: {
            itinerary_plan_ID: normalizedPlanId,
            itinerary_route_ID: normalizedRouteId,
            item_type: 4,
            deleted: 0,
          },
        });
 console.log('[RouteRebuild][TRACE] after hotspot-engine rebuild', {
          planId: normalizedPlanId,
          routeId: normalizedRouteId,
          postRouteVisitCount,
          rebuildSummaryScheduledCount: Number(engineResult?.rebuildSummary?.totalHotspotsScheduled || 0),
        });

        // Validate inside the transaction so an engine-side sibling mutation
        // is rolled back instead of merely reported after commit.
        if (siblingSnapshotCaptured) {
          const siblingRowsAfterEngine = await tx.dvi_itinerary_route_hotspot_details.findMany({
            where: {
              itinerary_plan_ID: normalizedPlanId,
              itinerary_route_ID: { not: normalizedRouteId },
              deleted: 0,
              status: 1,
            },
            select: {
              itinerary_route_ID: true,
              item_type: true,
              hotspot_ID: true,
              hotspot_order: true,
              hotspot_plan_own_way: true,
              hotspot_traveling_time: true,
              itinerary_travel_type_buffer_time: true,
              hotspot_start_time: true,
              hotspot_end_time: true,
              allow_break_hours: true,
              allow_via_route: true,
              via_location_name: true,
              hotspot_travelling_distance: true,
            },
          });
          const afterEngineSnapshot = this.serializeSiblingHotspotSnapshot(siblingRowsAfterEngine);
          if (afterEngineSnapshot !== siblingHotspotSnapshot) {
            throw new BadRequestException(
              'Same-city scoped rebuild changed a sibling route hotspot, order, or timing; the rebuild was rolled back.',
            );
          }
        }

        return {
          success: true,
          planId: normalizedPlanId,
          routeId: normalizedRouteId,
          message: 'Day hotspots rebuilt successfully',
          rebuildSummary: engineResult.rebuildSummary,
          warnings: engineResult.warnings,
          routeRejectionSummaryByRoute: engineResult.routeRejectionSummaryByRoute,
        };
      }, { timeout: 180000, maxWait: 30000 });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err || '');
      console.error('[RouteRebuild][ERROR]', {
        planId: normalizedPlanId,
        routeId: normalizedRouteId,
        message,
        stack: err instanceof Error ? err.stack : undefined,
      });
      const detail = /connection|timeout|ECONN|ETIMEDOUT/i.test(message)
        ? 'Rebuild timed out or lost its database connection while processing this day. Please try again.'
        : `Rebuild failed for this day. ${message}`;
      throw new BadRequestException(detail);
    }

    const postProcessErrors: { stage: string; message: string }[] = [];

    const runPostRebuildStep = async (stage: string, step: () => Promise<any>) => {
      try {
        await step();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err || '');
        console.error(`[RouteRebuild][POST-PROCESS][${stage}]`, {
          planId: normalizedPlanId,
          routeId: normalizedRouteId,
          message,
          stack: err instanceof Error ? err.stack : undefined,
        });
        postProcessErrors.push({ stage, message });
      }
    };

    if (!rebuildResult?.skipped) {
      await runPostRebuildStep('sameCityCrossDayOptimizer', () =>
        this.callbacks.applySameCityCrossDayOptimizerAfterSave(normalizedPlanId, planQuoteId, {
          scopeToRouteId: normalizedRouteId,
        }));
      await runPostRebuildStep('parkingCharges', () =>
        this.hotspotEngine.rebuildParkingCharges(normalizedPlanId, Number(userId || 1)));
      await runPostRebuildStep('vehiclePricing', () =>
        this.callbacks.forceRebuildVehiclePricingAfterHotspotChange(normalizedPlanId, normalizedRouteId));
    }

    if (siblingSnapshotCaptured) {
      const siblingRowsAfter = await (this.prisma as any).dvi_itinerary_route_hotspot_details.findMany({
        where: {
          itinerary_plan_ID: normalizedPlanId,
          itinerary_route_ID: { not: normalizedRouteId },
          deleted: 0,
          status: 1,
        },
        select: {
          itinerary_route_ID: true,
          item_type: true,
          hotspot_ID: true,
          hotspot_order: true,
          hotspot_plan_own_way: true,
          hotspot_traveling_time: true,
          itinerary_travel_type_buffer_time: true,
          hotspot_start_time: true,
          hotspot_end_time: true,
          allow_break_hours: true,
          allow_via_route: true,
          via_location_name: true,
          hotspot_travelling_distance: true,
        },
      });
      const afterSnapshot = this.serializeSiblingHotspotSnapshot(siblingRowsAfter);
      if (afterSnapshot !== siblingHotspotSnapshot) {
        throw new BadRequestException(
          'Same-city scoped rebuild changed a sibling route hotspot, order, or timing; the rebuild was rejected as a regression.',
        );
      }
    }

    const failedStages = new Set(postProcessErrors.map((e) => e.stage));

    return {
      ...rebuildResult,
      parkingChargesRebuilt: !rebuildResult?.skipped && !failedStages.has('parkingCharges'),
      vehiclePricingRebuilt: !rebuildResult?.skipped && !failedStages.has('vehiclePricing'),
      postProcessErrors: postProcessErrors.length > 0 ? postProcessErrors : undefined,
    };
  }

  /** Update the selected day's vias without using the destructive Rebuild Route action. */
  async updateDayViaRoutes(
    planId: number,
    routeId: number,
    userId: number,
    rawIds: unknown,
    rawExpectedIds: unknown,
  ) {
    const readIds = (raw: unknown): number[] => {
      if (!Array.isArray(raw) || raw.length > 25) {
        throw new BadRequestException('Select at most 25 Via Routes.');
      }
      const ids = raw.map((value) => {
        if (typeof value !== 'string' && typeof value !== 'number') {
          throw new BadRequestException('Invalid Via Route ID.');
        }
        const text = String(value).trim();
        const id = Number(text);
        if (!/^\d+$/.test(text) || !Number.isSafeInteger(id) || id <= 0 || id > 2147483647) {
          throw new BadRequestException('Invalid Via Route ID.');
        }
        return id;
      });
      if (new Set(ids).size !== ids.length) {
        throw new BadRequestException('Duplicate Via Routes are not allowed.');
      }
      return ids;
    };
    const ids = readIds(rawIds);
    const expectedIds = readIds(rawExpectedIds);
    const normalize = (value: unknown) => String(value ?? '').trim().toLowerCase()
      .replace(/\s*\([^)]*\)\s*$/g, '').replace(/\s+/g, ' ').trim();
    const sameIds = (a: number[], b: number[]) => a.length === b.length && a.every((id, i) => id === b[i]);
    const result = await this.prisma.$transaction(async (tx) => {
      await lockItineraryForRebuild(tx, planId);
      await assertRevisionEditable(tx, planId);
      const plan = await tx.dvi_itinerary_plan_details.findFirst({
        where: { itinerary_plan_ID: planId, deleted: 0 },
      });
      if (!plan || Number(plan.quotation_status) === 1 || ![2, 3].includes(Number(plan.itinerary_preference))) {
        throw new BadRequestException('Only an unconfirmed transport itinerary can be edited.');
      }
      const confirmed = await tx.dvi_confirmed_itinerary_plan_details.findFirst({
        where: { itinerary_plan_ID: planId, deleted: 0, status: 1 },
        select: { confirmed_itinerary_plan_ID: true },
      });
      if (confirmed) throw new BadRequestException('Confirmed itineraries cannot be edited.');
      const todayIST = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
      if (plan.trip_end_date_and_time && plan.trip_end_date_and_time.toISOString().slice(0, 10) < todayIST) {
        throw new BadRequestException('This itinerary has expired.');
      }
      const route = await tx.dvi_itinerary_route_details.findFirst({
        where: { itinerary_plan_ID: planId, itinerary_route_ID: routeId, status: 1, deleted: 0 },
      });
      if (!route?.itinerary_route_date || !route.location_name || !route.next_visiting_location || route.vehicle_usage === 'STANDBY') {
        throw new BadRequestException('This saved route is unavailable for Via Route editing.');
      }
      const source = route.location_name.trim();
      const destination = route.next_visiting_location.trim();
      if (ids.length && Number(route.no_of_days) === 1 && normalize(source) !== normalize(destination)) {
        const start = route.route_start_time ?? plan.trip_start_date_and_time;
        if (!start || start.getUTCHours() * 60 + start.getUTCMinutes() < transportEarlyArrivalCutoffMinutes()) {
          throw new BadRequestException('Day 1 Enroute Visits are unavailable for this early-morning transfer.');
        }
      }
      const currentRows = await tx.dvi_itinerary_via_route_details.findMany({
        where: { itinerary_plan_ID: planId, itinerary_route_ID: routeId, deleted: 0, status: 1 },
        orderBy: { itinerary_via_route_ID: 'asc' },
      });
      if (!sameIds(currentRows.map((row) => Number(row.itinerary_via_location_ID)), expectedIds)) {
        throw new BadRequestException('Via Routes changed after the popup opened. Close it, refresh and try again.');
      }
      if (sameIds(ids, expectedIds)) return { changed: false };

      // A date spanning separate saved legs needs chain-wide locking. Do not
      // silently validate only one leg and accept an over-limit same-day trip.
      const root = String(plan.continuation_root_quote_ID || plan.itinerary_quote_ID || '').trim();
      if (root) {
        const related = await tx.dvi_itinerary_plan_details.findMany({
          where: {
            deleted: 0,
            itinerary_plan_ID: { not: planId },
            OR: [{ continuation_root_quote_ID: root }, { itinerary_quote_ID: root }],
          },
          select: { itinerary_plan_ID: true },
        });
        const relatedIds = related.map((row) => row.itinerary_plan_ID);
        if (relatedIds.length && await tx.dvi_itinerary_route_details.count({
          where: { itinerary_plan_ID: { in: relatedIds }, itinerary_route_date: route.itinerary_route_date, deleted: 0, status: 1 },
        })) {
          throw new BadRequestException('This date spans separate saved routes. Use Modify Itinerary to edit the complete route chain safely.');
        }
      }

      // Use the existing OSRM road helper. Do not accept straight-line KM as driving KM.
      if (!String(process.env.OSRM_BASE_URL ?? '').trim()) {
        throw new BadRequestException('Road distance service is not configured. Via Route was not saved.');
      }
      const roads = new TimelineRouteDirectionService();
      const point = (latitude: unknown, longitude: unknown): RoadPoint => {
        if (latitude == null || longitude == null || !String(latitude).trim() || !String(longitude).trim()) {
          throw new BadRequestException('Road distance coordinates are missing.');
        }
        const p = { lat: Number(latitude), lon: Number(longitude) };
        if (!TimelineRouteDirectionService.usable(p)) throw new BadRequestException('Road distance coordinates are invalid.');
        return p;
      };
      const measure = async (from: string, to: string, viaIds: number[]) => {
        const lookup = (source: string, destination: string) => tx.dvi_stored_locations.findFirst({
          where: { source_location: source, destination_location: destination, deleted: 0, status: 1 },
          orderBy: { location_ID: 'asc' },
        });
        const direct = await lookup(from, to);
        const reverse = viaIds.length && from !== to ? await lookup(to, from) : null;
        const parent = direct ?? (reverse ? { ...reverse,
          source_location_lattitude: reverse.destination_location_lattitude,
          source_location_longitude: reverse.destination_location_longitude,
          destination_location_lattitude: reverse.source_location_lattitude,
          destination_location_longitude: reverse.source_location_longitude } : null);
        const corridorIds = [direct?.location_ID, reverse?.location_ID].filter((id): id is bigint => id != null);
        if (!parent) {
          if (!viaIds.length && normalize(from) === normalize(to)) return { km: 0, selected: [] as Array<{ id: number; name: string }> };
          throw new BadRequestException('The stored Source → Destination route is unavailable.');
        }
        const records = viaIds.length ? await tx.dvi_stored_location_via_routes.findMany({
          where: { location_id: { in: corridorIds }, via_route_location_ID: { in: viaIds.map((id) => BigInt(id)) }, deleted: 0, status: 1 },
        }) : [];
        const ordered = viaIds.map((id) => {
          const row = records.find((item) => item.via_route_location_ID === BigInt(id));
          if (!row?.via_route_location?.trim()) throw new BadRequestException('A selected Via Route does not belong to this Source → Destination route.');
          return row;
        });
        const journey = await roads.journey([
          point(parent.source_location_lattitude, parent.source_location_longitude),
          ...ordered.map((row) => point(row.via_route_location_lattitude, row.via_route_location_longitude)),
          point(parent.destination_location_lattitude, parent.destination_location_longitude),
        ]);
        if (!journey || !Number.isFinite(journey.distanceKm) || journey.distanceKm < 0 ||
            (journey.distanceKm === 0 && (viaIds.length > 0 || normalize(from) !== normalize(to)))) {
          throw new BadRequestException('Actual road distance is unavailable. Via Route was not saved.');
        }
        return { km: journey.distanceKm, selected: ordered.map((row) => ({ id: Number(row.via_route_location_ID), name: row.via_route_location! })) };
      };
      const measured = await measure(source, destination, ids);
      let dayKm = measured.km;
      const otherRoutes = await tx.dvi_itinerary_route_details.findMany({
        where: { itinerary_plan_ID: planId, itinerary_route_ID: { not: routeId }, itinerary_route_date: route.itinerary_route_date, deleted: 0, status: 1 },
      });
      for (const other of otherRoutes) {
        if (other.vehicle_usage === 'STANDBY') continue;
        if (!other.location_name || !other.next_visiting_location) throw new BadRequestException('Another route on this day has incomplete road distance data.');
        const viaRows = await tx.dvi_itinerary_via_route_details.findMany({
          where: { itinerary_plan_ID: planId, itinerary_route_ID: other.itinerary_route_ID, deleted: 0, status: 1 },
          orderBy: { itinerary_via_route_ID: 'asc' },
        });
        const otherIds = readIds(viaRows.map((row) => row.itinerary_via_location_ID));
        dayKm += (await measure(other.location_name, other.next_visiting_location, otherIds)).km;
      }
      const settings = await tx.dvi_global_settings.findFirst({
        where: { deleted: 0, status: 1 }, select: { itinerary_distance_limit: true },
      });
      const configured = Number(settings?.itinerary_distance_limit);
      const limit = Number.isFinite(configured) && configured > 0 ? Math.min(450, configured) : 450;
      if (dayKm > limit) {
        throw new BadRequestException(`Day ${route.no_of_days}: Your selected Via Route increases the total travel distance to ${dayKm.toFixed(1)} km, exceeding the maximum daily limit of ${limit} km. Please select a closer Via Route or remove the selected location to continue.`);
      }

      const existingVisits = await tx.dvi_itinerary_route_hotspot_details.findMany({
        where: { itinerary_plan_ID: planId, item_type: 4 },
      });
      const activeTargetVisits = existingVisits.filter((row) => row.itinerary_route_ID === routeId && row.deleted === 0 && row.status === 1);
      const visitKey = (row: { hotspot_ID: number; hotspot_plan_own_way: unknown }) => `${row.hotspot_ID}:${Number(row.hotspot_plan_own_way || 0)}`;
      const activityWhere = { itinerary_plan_ID: planId, itinerary_route_ID: routeId, deleted: 0, status: 1 };
      const activityKey = (row: { hotspot_ID: number; activity_ID: number }) => `${row.hotspot_ID}:${row.activity_ID}`;
      const beforeActivities = (await tx.dvi_itinerary_route_activity_details.findMany({ where: activityWhere })).map(activityKey).sort();
      const siblingWhere = { itinerary_plan_ID: planId, itinerary_route_ID: { not: routeId }, deleted: 0, status: 1 };
      const siblingSnapshot = async () => {
        const rows = await tx.dvi_itinerary_route_hotspot_details.findMany({ where: siblingWhere });
        return JSON.stringify([this.serializeSiblingHotspotSnapshot(rows), rows.map((row) => row.route_hotspot_ID).sort((a, b) => a - b)]);
      };
      const siblingsBefore = await siblingSnapshot();

      // Replace only this day, and only after every check above succeeds.
      await tx.dvi_itinerary_via_route_details.updateMany({
        where: { itinerary_plan_ID: planId, itinerary_route_ID: routeId, deleted: 0, status: 1 },
        data: { deleted: 1 },
      });
      for (const via of measured.selected) {
        await tx.dvi_itinerary_via_route_details.create({ data: {
          itinerary_plan_ID: planId,
          itinerary_route_ID: routeId,
          itinerary_route_date: route.itinerary_route_date,
          source_location: source,
          destination_location: destination,
          itinerary_via_location_ID: via.id,
          itinerary_via_location_name: via.name,
          createdby: userId,
          createdon: new Date(),
          deleted: 0,
          status: 1,
        } });
      }
      await tx.dvi_itinerary_route_details.update({
        where: { itinerary_route_ID: routeId },
        data: {
          no_of_km: measured.km.toFixed(3),
          ...(ids.length ? { direct_to_next_visiting_place: 0 } : {}),
          updatedon: new Date(),
        },
      });
      await this.hotspotEngine.rebuildRouteHotspots(tx, planId, existingVisits, {
        scopeToRouteId: routeId,
        preserveExistingHotspots: true,
        protectedHotspotIds: activeTargetVisits.map((row) => row.hotspot_ID).filter((id) => id > 0),
      });
      const targetAfter = await tx.dvi_itinerary_route_hotspot_details.findMany({
        where: { itinerary_plan_ID: planId, itinerary_route_ID: routeId, deleted: 0, status: 1, item_type: 4 },
      });
      const remaining = targetAfter.map(visitKey);
      for (const previous of activeTargetVisits) {
        const index = remaining.indexOf(visitKey(previous));
        if (index < 0) throw new BadRequestException('This Via Route would remove an existing hotspot. No changes were saved.');
        remaining.splice(index, 1);
      }
      const activitiesAfter = await tx.dvi_itinerary_route_activity_details.findMany({ where: activityWhere });
      const activeVisitIds = new Set(targetAfter.map((row) => row.route_hotspot_ID));
      if (JSON.stringify(activitiesAfter.map(activityKey).sort()) !== JSON.stringify(beforeActivities) ||
          activitiesAfter.some((row) => !activeVisitIds.has(row.route_hotspot_ID))) {
        throw new BadRequestException('This Via Route would affect an existing activity. No changes were saved.');
      }
      if (siblingsBefore !== await siblingSnapshot()) throw new BadRequestException('Another day would be changed. No changes were saved.');
      await this.routeVehicleRestrictions.assertPersistedPlan(planId, `via-route-edit:${planId}:${routeId}`, tx);
      return { changed: true };
    }, { timeout: 180000, maxWait: 30000 });

    if (!result.changed) return { success: true, changed: false };
    const postProcessErrors: Array<{ stage: string; message: string }> = [];
    const recalculate = async (stage: string, action: () => Promise<unknown>) => {
      try { await action(); }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        postProcessErrors.push({ stage, message });
        console.error('[ViaRouteEdit][POST-PROCESS]', { planId, routeId, stage, message });
      }
    };
    // No same-city cross-day optimizer: the selected day is the only timeline edit.
    await recalculate('parkingCharges', () => this.hotspotEngine.rebuildParkingCharges(planId, userId));
    await recalculate('vehiclePricing', () => this.callbacks.forceRebuildVehiclePricingAfterHotspotChange(planId, routeId));
    return { success: true, changed: true, ...(postProcessErrors.length ? { postProcessErrors } : {}) };
  }

  private serializeSiblingHotspotSnapshot(rows: any[]): string {
    return (rows || [])
      .map((row: any) => [
        Number(row?.itinerary_route_ID || 0),
        Number(row?.item_type || 0),
        Number(row?.hotspot_ID || 0),
        Number(row?.hotspot_order || 0),
        Number(row?.hotspot_plan_own_way || 0),
        this.serializeSnapshotTime(row?.hotspot_traveling_time),
        this.serializeSnapshotTime(row?.itinerary_travel_type_buffer_time),
        this.serializeSnapshotTime(row?.hotspot_start_time),
        this.serializeSnapshotTime(row?.hotspot_end_time),
        Number(row?.allow_break_hours || 0),
        Number(row?.allow_via_route || 0),
        String(row?.via_location_name || ''),
        String(row?.hotspot_travelling_distance || ''),
      ].join(':'))
      .sort()
      .join('|');
  }

  private serializeSnapshotTime(value: unknown): string {
    if (value instanceof Date && !Number.isNaN(value.getTime())) {
      return value.toISOString().slice(11, 19);
    }
    return String(value ?? '').trim();
  }
}
