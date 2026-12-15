import type { PrismaService } from '../../../prisma.service';
import type { HotspotEngineService } from '../engines/hotspot-engine.service';

// The first timeline uses provisional hotels. Retry a standalone departure only
// after supplier selection, rolling back to the original estimate on failure.
export async function retryAirportPickupAfterHotelSelection(
  db: PrismaService,
  engine: Pick<HotspotEngineService, 'rebuildRouteHotspots'>,
  planId: number,
  warning: string,
): Promise<number | null> {
  try {
    return await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT itinerary_plan_ID FROM dvi_itinerary_plan_details WHERE itinerary_plan_ID = ${planId} FOR UPDATE`;
      const route = await tx.dvi_itinerary_route_details.findFirst({
        where: { itinerary_plan_ID: planId, status: 1, deleted: 0 },
        orderBy: [{ no_of_days: 'desc' }, { itinerary_route_ID: 'desc' }],
        select: { itinerary_route_ID: true, no_of_days: true, vehicle_usage: true, prefer_houseboats: true },
      });
      if (!route || route.no_of_days < 2 || route.vehicle_usage !== 'ACTIVE' || route.prefer_houseboats) return null;
      const routeId = route.itinerary_route_ID;
      const where = { itinerary_plan_ID: planId, itinerary_route_ID: routeId, status: 1, deleted: 0 };
      const rows = await tx.dvi_itinerary_route_hotspot_details.findMany({
        where, take: 2,
        select: { item_type: true, hotspot_plan_own_way: true, is_conflict: true, conflict_reason: true },
      });
      const transfer = rows[0];
      if (rows.length !== 1 || transfer.item_type !== 7 || transfer.hotspot_plan_own_way ||
          !transfer.is_conflict || !transfer.conflict_reason ||
          warning !== `Day ${route.no_of_days}. ${transfer.conflict_reason}`) return null;
      if (await tx.dvi_itinerary_via_route_details.count({ where })) return null;

      await engine.rebuildRouteHotspots(tx, planId, undefined, {
        scopeToRouteId: routeId, preserveExistingHotspots: false, requireVerifiedAirportPickup: true,
      });
      const verified = await tx.dvi_itinerary_route_hotspot_details.findFirst({
        where: { ...where, item_type: 7, is_conflict: 0 },
        select: { hotspot_travelling_distance: true },
      });
      if (!(Number(verified?.hotspot_travelling_distance) > 0)) throw new Error('Missing verified airport leg');
      return routeId;
    }, { timeout: 30000 });
  } catch (error) {
    console.warn('[AirportPickup] Keeping the original pickup warning', { planId, reason: (error as Error)?.message });
    return null;
  }
}
