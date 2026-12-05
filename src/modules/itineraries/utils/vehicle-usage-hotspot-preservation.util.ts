import type { Prisma } from '@prisma/client';

type HotspotReader = Pick<Prisma.TransactionClient, 'dvi_itinerary_route_hotspot_details'>;
type HotspotIdentity = { itinerary_route_ID: number; hotspot_ID: number; hotspot_plan_own_way: number };

/** The route IDs stay stable on a vehicle-usage edit. Full geometry rebuilds
 * retain the legacy generated-only snapshot policy. */
export function loadBasicInfoHotspotSnapshot(
  tx: HotspotReader,
  planId: number,
  preserveManualRouteIds: readonly number[],
) {
  const generated = { hotspot_plan_own_way: { not: 1 } };
  return tx.dvi_itinerary_route_hotspot_details.findMany({
    where: {
      itinerary_plan_ID: planId,
      item_type: 4,
      deleted: 0,
      status: 1,
      ...(preserveManualRouteIds.length ? {
        OR: [generated, {
          hotspot_plan_own_way: 1,
          itinerary_route_ID: { in: [...preserveManualRouteIds] },
        }],
      } : generated),
    },
  });
}

/** Match manual stops by day/route and hotspot, not the regenerated row ID. */
export function manualHotspotKeys(rows: readonly HotspotIdentity[], routeIds: readonly number[]): string[] {
  const active = new Set(routeIds);
  return [...new Set(rows.filter(row => row.hotspot_plan_own_way === 1 && active.has(row.itinerary_route_ID))
    .map(row => row.itinerary_route_ID + ':' + row.hotspot_ID))];
}

/** Called inside the same save transaction, after the actual timeline rebuild.
 * A failed manual reinsert must roll back instead of silently losing a stop. */
export async function assertManualHotspotsPreserved(
  tx: HotspotReader,
  planId: number,
  routeIds: readonly number[],
  expectedKeys: readonly string[],
): Promise<void> {
  if (!expectedKeys.length) return;
  const rows = await tx.dvi_itinerary_route_hotspot_details.findMany({
    where: {
      itinerary_plan_ID: planId, item_type: 4, deleted: 0, status: 1,
      hotspot_plan_own_way: 1, itinerary_route_ID: { in: [...routeIds] },
    },
    select: { itinerary_route_ID: true, hotspot_ID: true, hotspot_plan_own_way: true },
  });
  const actual = new Set(manualHotspotKeys(rows, routeIds));
  const missing = expectedKeys.filter(key => !actual.has(key));
  if (missing.length) {
    throw new Error('Manual sightseeing could not be preserved on an Active day. Itinerary changes were not saved. Missing route/hotspot: ' + missing.join(', '));
  }
}
