import type { PrismaService } from '../../../prisma.service';
import type { HotspotEngineService } from '../engines/hotspot-engine.service';
import type { Prisma } from '@prisma/client';
import { isPlanAirportDepartureRoute, readMorningRouteClock } from '../engines/helpers/timeline-arrival-hotel-decision.service';
import { normaliseViaSelectedHotspotIds } from '../utils/via-selected-hotspot-mode';
import { isStandaloneDirectAirportTransfer } from '../utils/departure-fit-here-policy.util';
import { refreshFinalHotelArrival } from './hotel-arrival-reconciliation';

// Run inside the hotel write so the engine reads the new pickup and a failed
// verification cannot commit a different hotel against the old transfer.
export async function refreshAirportPickupAfterHotelEdit(
  tx: Prisma.TransactionClient,
  engine: Pick<HotspotEngineService, 'rebuildRouteHotspots'>,
  planId: number,
  plan: any,
  hotels: { routeId: number; groupType: number }[],
): Promise<number | undefined> {
  if (Number(plan?.itinerary_preference) !== 3 || Number(plan.departure_type) !== 1 ||
      Number(plan.selected_hotel_group_type || 1) !== Number(hotels[0]?.groupType)) return;

  const [last, night] = await tx.dvi_itinerary_route_details.findMany({
    where: { itinerary_plan_ID: planId, status: 1, deleted: 0 },
    orderBy: [{ no_of_days: 'desc' }, { itinerary_route_ID: 'desc' }], take: 2,
    select: { itinerary_route_ID: true, vehicle_usage: true, prefer_houseboats: true,
      next_visiting_location: true, route_start_time: true, via_selected_hotspot_ids: true,
      route_end_time: true, no_of_days: true },
  });
  if (!night || !hotels.some(h => Number(h.routeId) === night.itinerary_route_ID) ||
      last.vehicle_usage !== 'ACTIVE' || last.prefer_houseboats || night.prefer_houseboats ||
      !isPlanAirportDepartureRoute(last, plan) || normaliseViaSelectedHotspotIds(last.via_selected_hotspot_ids).length ||
      (readMorningRouteClock(last.route_start_time) ?? Infinity) > 12 * 3600) return;

  const routeId = last.itinerary_route_ID;
  const where = { itinerary_plan_ID: planId, itinerary_route_ID: routeId, status: 1, deleted: 0 };
  const rows = await tx.dvi_itinerary_route_hotspot_details.findMany({
    where, orderBy: { hotspot_order: 'asc' }, take: 3,
    select: { item_type: true, hotspot_plan_own_way: true, allow_break_hours: true,
      via_location_name: true, is_conflict: true, conflict_reason: true,
      hotspot_traveling_time: true, itinerary_travel_type_buffer_time: true },
  });
  // An adjusted pickup can leave a direct transfer without a leisure interval.
  const transfer = rows[rows.length - 1];
  if (transfer?.item_type !== 7 || rows.some(row => row.hotspot_plan_own_way)) return;
  const generated = rows.length === 2 && rows[0].item_type === 3 && rows[0].allow_break_hours === 1 &&
    rows[0].via_location_name === 'Leisure / Shopping Time';
  const estimate = rows.length === 1 && transfer.is_conflict && /pickup/i.test(transfer.conflict_reason ?? '');
  const direct = !transfer.is_conflict && isStandaloneDirectAirportTransfer(rows);
  if ((!generated && !estimate && !direct) || await tx.dvi_itinerary_via_route_details.count({ where })) return;

  await engine.rebuildRouteHotspots(tx, planId, undefined, {
    scopeToRouteId: routeId, preserveExistingHotspots: false, requireVerifiedAirportPickup: true,
    adjustLateAirportPickup: true,
  });
  await refreshFinalHotelArrival(tx, planId, night);
  return routeId;
}

// A successful retry legitimately changes the deferred optimizer's timeline.
// Capture the new key under the same lock and advance it only after commit.
export type AirportGenerationGuard = {
  assertCurrent: (tx: Prisma.TransactionClient) => Promise<void>;
  capture: (tx: Prisma.TransactionClient) => Promise<() => void>;
};

// The first timeline uses provisional hotels. Retry a standalone departure only
// after supplier selection, rolling back to the original estimate on failure.
export async function retryAirportPickupAfterHotelSelection(
  db: PrismaService,
  engine: Pick<HotspotEngineService, 'rebuildRouteHotspots'>,
  planId: number,
  warning: string,
  guard?: AirportGenerationGuard,
): Promise<number | null> {
  try {
    const result = await db.$transaction(async tx => {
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

      await guard?.assertCurrent(tx);
      await engine.rebuildRouteHotspots(tx, planId, undefined, {
        scopeToRouteId: routeId, preserveExistingHotspots: false, requireVerifiedAirportPickup: true,
        adjustLateAirportPickup: true,
      });
      const verified = await tx.dvi_itinerary_route_hotspot_details.findFirst({
        where: { ...where, item_type: 7, is_conflict: 0 },
        select: { hotspot_travelling_distance: true },
      });
      if (!(Number(verified?.hotspot_travelling_distance) > 0)) throw new Error('Missing verified airport leg');
      return { routeId, advance: await guard?.capture(tx) };
    }, { timeout: 30000 });
    result?.advance?.();
    return result?.routeId ?? null;
  } catch (error) {
    console.warn('[AirportPickup] Keeping the original pickup warning', { planId, reason: (error as Error)?.message });
    return null;
  }
}
