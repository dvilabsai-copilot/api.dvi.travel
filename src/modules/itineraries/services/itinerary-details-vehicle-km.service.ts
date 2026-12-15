export interface ItineraryDetailsVehicleKm {
  runningKm: number;
  sightseeingKm: number;
  totalKm: number;
}

type VendorKmRow = {
  itinerary_route_id: number; itinerary_route_date: Date | string | null;
  total_running_km: string | null; total_siteseeing_km: string | null;
  total_pickup_km: string | null; total_drop_km: string | null;
};

/** Replace only the planned route portion of the vendor breakdown. Garage
 * pickup/drop remain separate, and no quoted price or tariff row is written. */
export function withApprovedRouteKm<T extends VendorKmRow>(row: T, approved: { date: string; roadKm: number } | undefined) {
  if (!approved || !Number.isFinite(approved.roadKm) || approved.roadKm < 0) return row;
  const date = row.itinerary_route_date;
  if ((date instanceof Date ? date.toISOString() : String(date)).slice(0, 10) !== approved.date) return row;
  const running = parseFloat(row.total_running_km ?? '') || 0;
  const sightseeing = parseFloat(row.total_siteseeing_km ?? '') || 0;
  if (Math.round((running + sightseeing) * 100) === Math.round(approved.roadKm * 100)) return row;
  const travel = Math.min(Math.max(0, running), approved.roadKm);
  const pickup = parseFloat(row.total_pickup_km ?? '') || 0;
  const drop = parseFloat(row.total_drop_km ?? '') || 0;
  return { ...row, total_running_km: travel.toFixed(2), total_siteseeing_km: (approved.roadKm - travel).toFixed(2),
    total_travelled_km: (pickup + approved.roadKm + drop).toFixed(2) };
}

/** Loads and aggregates persisted vehicle kilometres by itinerary route. */
export class ItineraryDetailsVehicleKmService {
  async load(prisma: any, planId: number): Promise<Map<number, ItineraryDetailsVehicleKm>> {
    const rows = await prisma.$queryRawUnsafe(`
      SELECT itinerary_route_id, total_running_km, total_siteseeing_km, total_travelled_km
      FROM dvi_itinerary_plan_vendor_vehicle_details
      WHERE itinerary_plan_id = ${planId} AND deleted = 0
    `) as any[];
    const byRouteId = new Map<number, ItineraryDetailsVehicleKm>();
    for (const row of rows) {
      const routeId = Number(row?.itinerary_route_id || 0);
      if (!routeId) continue;
      const current = {
        runningKm: parseFloat(String(row?.total_running_km || 0)) || 0,
        sightseeingKm: parseFloat(String(row?.total_siteseeing_km || 0)) || 0,
        totalKm: parseFloat(String(row?.total_travelled_km || 0)) || 0,
      };
      const existing = byRouteId.get(routeId);
      byRouteId.set(routeId, existing ? {
        runningKm: Math.max(existing.runningKm, current.runningKm),
        sightseeingKm: Math.max(existing.sightseeingKm, current.sightseeingKm),
        totalKm: Math.max(existing.totalKm, current.totalKm),
      } : current);
    }
    return byRouteId;
  }
}
