import { BadRequestException, Injectable } from '@nestjs/common';
import { SameCityOptimizerMoveRejectedError } from './same-city-optimizer-move-rejected.error';
import { normaliseViaSelectedHotspotIds, removeSelectedVisitFromGroups } from '../utils/via-selected-hotspot-mode';
import { PrismaService } from '../../../prisma.service';
import { HotspotEngineService } from '../engines/hotspot-engine.service';

/** Owns route-scoped hotspot deletion and dependent itinerary rebuilds. */
@Injectable()
export class ItineraryHotspotDeletionService {
  private forceRebuildVehiclePricingCallback: ((planId: number, routeId?: number) => Promise<any>) | null = null;
  private applySameCityCrossDayOptimizerCallback: ((planId: number) => Promise<any>) | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly hotspotEngine: HotspotEngineService,
  ) {}

  setForceRebuildVehiclePricingCallback(callback: (planId: number, routeId?: number) => Promise<any>): void {
    this.forceRebuildVehiclePricingCallback = callback;
  }

  setApplySameCityCrossDayOptimizerCallback(callback: (planId: number) => Promise<any>): void {
    this.applySameCityCrossDayOptimizerCallback = callback;
  }

  private forceRebuildVehiclePricingAfterHotspotChange(planId: number, routeId?: number) {
    if (!this.forceRebuildVehiclePricingCallback) {
      throw new Error('Hotspot deletion pricing callback is not configured');
    }
    return this.forceRebuildVehiclePricingCallback(planId, routeId);
  }

  private async applySameCityCrossDayOptimizerAfterHotspotChange(planId: number) {
    const protectedDays = await this.prisma.dvi_itinerary_route_details.findMany({
      where: { itinerary_plan_ID: planId, deleted: 0, status: 1 },
      select: { via_selected_hotspot_ids: true },
    });
    if (protectedDays.some(day => normaliseViaSelectedHotspotIds(day.via_selected_hotspot_ids).length > 0)) return;
    return this.applySameCityCrossDayOptimizerCallback?.(planId);
  }
  async deleteHotspot(planId: number, routeId: number, hotspotId: number) {
    const userId = 1;
    const normalizedPlanId = Number(planId || 0);
    const normalizedRouteId = Number(routeId || 0);
    const normalizedHotspotParam = Number(hotspotId || 0);

    const deletionResult = await this.prisma.$transaction(async (tx) => {
 // Accept either route_hotspot_ID or hotspot_ID from caller and resolve to master hotspot_ID.
      let hotspotRecord = await (tx as any).dvi_itinerary_route_hotspot_details.findFirst({
        where: {
          itinerary_plan_ID: normalizedPlanId,
          itinerary_route_ID: normalizedRouteId,
          route_hotspot_ID: normalizedHotspotParam,
          deleted: 0,
        },
      });

      if (!hotspotRecord) {
        hotspotRecord = await (tx as any).dvi_itinerary_route_hotspot_details.findFirst({
          where: {
            itinerary_plan_ID: normalizedPlanId,
            itinerary_route_ID: normalizedRouteId,
            hotspot_ID: normalizedHotspotParam,
            item_type: 4,
            deleted: 0,
          },
          orderBy: [{ hotspot_order: 'asc' }, { route_hotspot_ID: 'asc' }],
        });
      }

      if (!hotspotRecord) {
        throw new BadRequestException('Hotspot not found');
      }

      const actualHotspotId = Number(hotspotRecord.hotspot_ID || 0);
      const deletedHotspotWasManual = Number(hotspotRecord.hotspot_plan_own_way || 0) === 1;

      

      const displacementRows = actualHotspotId > 0
        ? await (tx as any).dvi_itinerary_manual_hotspot_displacement.findMany({
            where: {
              itinerary_plan_ID: normalizedPlanId,
              itinerary_route_ID: normalizedRouteId,
              manual_hotspot_ID: actualHotspotId,
              deleted: 0,
              status: 1,
            },
            select: { displaced_hotspot_ID: true },
          })
        : [];
      const restoredHotspotIds = Array.from(new Set(
        displacementRows
          .map((row: any) => Number(row?.displaced_hotspot_ID || 0))
          .filter((id: number) => Number.isFinite(id) && id > 0),
      ));

 // Delete all timeline rows tied to this hotspot in the route so it cannot survive via pair rows.
      const routeRowsForHotspot = actualHotspotId > 0
        ? await (tx as any).dvi_itinerary_route_hotspot_details.findMany({
            where: {
              itinerary_plan_ID: normalizedPlanId,
              itinerary_route_ID: normalizedRouteId,
              hotspot_ID: actualHotspotId,
              deleted: 0,
            },
            select: { route_hotspot_ID: true },
          })
        : [];

      const routeHotspotIdsToDelete = routeRowsForHotspot
        .map((r: any) => Number(r.route_hotspot_ID || 0))
        .filter((id: number) => Number.isFinite(id) && id > 0);

    if (routeHotspotIdsToDelete.length > 0) {
  await (tx as any).dvi_itinerary_route_activity_details.updateMany({
    where: {
      itinerary_plan_ID: normalizedPlanId,
      itinerary_route_ID: normalizedRouteId,
      route_hotspot_ID: { in: routeHotspotIdsToDelete },
      deleted: 0,
    },
    data: {
      deleted: 1,
      status: 0,
      updatedon: new Date(),
    },
  });
}

const deleted = await (tx as any).dvi_itinerary_route_hotspot_details.updateMany({
  where: routeHotspotIdsToDelete.length > 0
    ? {
        itinerary_plan_ID: normalizedPlanId,
        itinerary_route_ID: normalizedRouteId,
        route_hotspot_ID: { in: routeHotspotIdsToDelete },
        deleted: 0,
      }
    : {
        itinerary_plan_ID: normalizedPlanId,
        itinerary_route_ID: normalizedRouteId,
        route_hotspot_ID: normalizedHotspotParam,
        deleted: 0,
      },
  data: {
    deleted: 1,
    status: 0,
    updatedon: new Date(),
  },
});

      if (deleted.count === 0) {
        throw new BadRequestException('Hotspot not found');
      }
      // Keep the saved checkbox contract in sync with the deleted visit.
      // Updating the same transaction prevents a rebuild from resurrecting it.
      let removedExplicitVia = false;
      const selectedDay = await tx.dvi_itinerary_route_details.findFirst({
        where: { itinerary_plan_ID: normalizedPlanId, itinerary_route_ID: normalizedRouteId, deleted: 0 },
        select: { itinerary_route_ID: true, via_selected_hotspot_ids: true, via_selected_hotspot_groups: true },
      });
      if (selectedDay && normaliseViaSelectedHotspotIds(selectedDay.via_selected_hotspot_ids).includes(actualHotspotId)) {
        removedExplicitVia = true;
        const selectedViaRows = await tx.dvi_itinerary_via_route_details.findMany({
          where: { itinerary_plan_ID: normalizedPlanId, itinerary_route_ID: normalizedRouteId, deleted: 0, status: 1 },
          select: { itinerary_via_location_ID: true, itinerary_via_location_name: true },
        });
        const next = removeSelectedVisitFromGroups(selectedDay.via_selected_hotspot_ids,
          selectedDay.via_selected_hotspot_groups, actualHotspotId, selectedViaRows);
        await tx.dvi_itinerary_route_details.update({ where: { itinerary_route_ID: selectedDay.itinerary_route_ID },
          data: { via_selected_hotspot_ids: next.ids, ...(next.groups ? { via_selected_hotspot_groups: next.groups } : {}), updatedon: new Date() } });
      }

      if (actualHotspotId > 0 && (removedExplicitVia || (!deletedHotspotWasManual && restoredHotspotIds.length === 0))) {
 console.log(`[deleteHotspot] Excluding hotspotId ${actualHotspotId} only for route ${normalizedRouteId}`);

        const targetRoute = await (tx as any).dvi_itinerary_route_details.findFirst({
          where: {
            itinerary_plan_ID: normalizedPlanId,
            itinerary_route_ID: normalizedRouteId,
            deleted: 0,
          },
          select: {
            itinerary_route_ID: true,
            excluded_hotspot_ids: true,
          },
        });

        if (targetRoute) {
          const current = Array.isArray(targetRoute.excluded_hotspot_ids)
            ? targetRoute.excluded_hotspot_ids
                .map((id: any) => Number(id))
                .filter((id: number) => Number.isFinite(id) && id > 0)
            : [];

          if (!current.includes(actualHotspotId)) {
            await (tx as any).dvi_itinerary_route_details.update({
              where: {
                itinerary_route_ID: Number(targetRoute.itinerary_route_ID),
              },
   data: {
  excluded_hotspot_ids: [...current, actualHotspotId],
  updatedon: new Date(),
},
            });
          }
        }
      }

      if (restoredHotspotIds.length > 0) {
        const targetRoute = await (tx as any).dvi_itinerary_route_details.findFirst({
          where: {
            itinerary_plan_ID: normalizedPlanId,
            itinerary_route_ID: normalizedRouteId,
            deleted: 0,
          },
          select: { itinerary_route_ID: true, excluded_hotspot_ids: true },
        });
        if (targetRoute) {
          const remainingDisplacements = await (tx as any).dvi_itinerary_manual_hotspot_displacement.findMany({
            where: {
              itinerary_plan_ID: normalizedPlanId,
              itinerary_route_ID: normalizedRouteId,
              manual_hotspot_ID: { not: actualHotspotId },
              displaced_hotspot_ID: { in: restoredHotspotIds },
              deleted: 0,
              status: 1,
            },
            select: { displaced_hotspot_ID: true },
          });
          const stillDisplaced = new Set(remainingDisplacements.map((row: any) => Number(row.displaced_hotspot_ID || 0)));
          const current = Array.isArray(targetRoute.excluded_hotspot_ids)
            ? targetRoute.excluded_hotspot_ids.map((id: any) => Number(id)).filter((id: number) => Number.isFinite(id) && id > 0)
            : [];
          await (tx as any).dvi_itinerary_route_details.update({
            where: { itinerary_route_ID: Number(targetRoute.itinerary_route_ID) },
            data: {
              excluded_hotspot_ids: current.filter((id: number) => !restoredHotspotIds.includes(id) || stillDisplaced.has(id)),
              updatedon: new Date(),
            },
          });
        }
        await (tx as any).dvi_itinerary_manual_hotspot_displacement.updateMany({
          where: {
            itinerary_plan_ID: normalizedPlanId,
            itinerary_route_ID: normalizedRouteId,
            manual_hotspot_ID: actualHotspotId,
            deleted: 0,
          },
          data: { deleted: 1, status: 0, updatedon: new Date() },
        });
      }

      const remainingManualHotspotCount = deletedHotspotWasManual
        ? await (tx as any).dvi_itinerary_route_hotspot_details.count({
            where: {
              itinerary_plan_ID: normalizedPlanId,
              itinerary_route_ID: normalizedRouteId,
              hotspot_plan_own_way: 1,
              item_type: 4,
              deleted: 0,
              status: 1,
            },
          })
        : 0;
      const shouldFreshSelectAutomaticHotspots = deletedHotspotWasManual && remainingManualHotspotCount === 0;

 // Trigger a full rebuild of the hotspots for this plan
 // This ensures travel times and hotel arrival are recalculated after deletion
 const existingHotspotsForRebuild: any[] =
  await (tx as any).dvi_itinerary_route_hotspot_details.findMany({
    where: {
      itinerary_plan_ID: normalizedPlanId,
      item_type: 4,
    },
    orderBy: [
      { itinerary_route_ID: 'asc' },
      { hotspot_order: 'asc' },
      { route_hotspot_ID: 'asc' },
    ],
  });

const protectedExistingHotspotIds: number[] = Array.from(
  new Set<number>(
    existingHotspotsForRebuild
      .filter(
        (row: any) =>
          Number(row?.itinerary_route_ID || 0) === normalizedRouteId &&
          Number(row?.item_type || 0) === 4 &&
          Number(row?.deleted || 0) === 0 &&
          Number(row?.status || 0) === 1 &&
          Number(row?.hotspot_ID || 0) > 0,
      )
      .map((row: any) => Number(row.hotspot_ID)),
  ),
);

const rebuildExistingHotspots = shouldFreshSelectAutomaticHotspots
  ? existingHotspotsForRebuild.filter(
      (row: any) => Number(row?.itinerary_route_ID || 0) !== normalizedRouteId,
    )
  : existingHotspotsForRebuild;

const rebuildOptions: any = {
  scopeToRouteId: normalizedRouteId,
};
if (shouldFreshSelectAutomaticHotspots) {
  // Once the final manual row is gone, rebuild the route's automatic set
  // from scratch. Keep route exclusions in the database so explicit user
  // removals remain excluded, unlike the explicit Reset/Rebuild action.
  rebuildOptions.preserveExistingHotspots = false;
} else {
  rebuildOptions.protectedHotspotIds = protectedExistingHotspotIds;
}

console.log('[deleteHotspot][REBUILD_CONTEXT]', {
  planId: normalizedPlanId,
  routeId: normalizedRouteId,
  deletedHotspotId: actualHotspotId,
  deletedHotspotWasManual,
  remainingManualHotspotCount,
  shouldFreshSelectAutomaticHotspots,
  protectedExistingHotspotIds,
});

const rebuildResult = await this.hotspotEngine.rebuildRouteHotspots(
  tx,
  normalizedPlanId,
  rebuildExistingHotspots,
  rebuildOptions,
);

return {
  rebuildResult,
  restoredHotspotIds,
  deletedHotspotWasFitManual: restoredHotspotIds.length > 0,
};
   }, {
  timeout: 180000,
  maxWait: 30000,
});

 // Rebuild parking charges after deletion
    // Route rebuild runs the same-city cross-day optimizer before pricing.
    // Deletion must use the same ordering, otherwise the vehicle route can
    // remain priced from the pre-optimizer timeline until the user clicks
    // Rebuild Route again.
    try {
      await this.applySameCityCrossDayOptimizerAfterHotspotChange(normalizedPlanId);
    } catch (error) {
      // The optimizer has its own transaction. A rejected optional move has rolled back;
      // the earlier deletion remains committed and still requires parking/vehicle repricing.
      if (!(error instanceof SameCityOptimizerMoveRejectedError)) throw error;
      console.warn('[HotspotDeletion][OPTIONAL_OPTIMIZER_MOVE_ROLLED_BACK]', {
        planId: normalizedPlanId,
        routeId: normalizedRouteId,
        reason: error.message,
      });
    }
    await this.hotspotEngine.rebuildParkingCharges(normalizedPlanId, userId);

 // Force full vehicle pricing rebuild from current rebuilt hotspot timeline.
    await this.forceRebuildVehiclePricingAfterHotspotChange(normalizedPlanId, normalizedRouteId);

    return {
      success: true,
      message: 'Hotspot deleted and vehicle pricing rebuilt from updated route timeline',
      parkingChargesRebuilt: true,
      vehiclePricingRebuilt: true,
      rebuildSummary: deletionResult.rebuildResult.rebuildSummary,
      warnings: deletionResult.rebuildResult.warnings,
      restoredHotspotIds: deletionResult.restoredHotspotIds,
      deletedHotspotWasFitManual: deletionResult.deletedHotspotWasFitManual,
    };
  }

 /**
   * Get available activities for a hotspot location
 */
}
