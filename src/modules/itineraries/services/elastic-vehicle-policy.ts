import { ConflictException } from '@nestjs/common';
import type { ElasticPart } from './elastic-policy';
import type { protectedItineraryState } from './itinerary-approval-state';

/**
 * The current scoped pricing service updates parking and its vendor totals.
 * Mileage and time-sensitive vendor tariffs are owned by the full fleet rebuild.
 * Do not save a measured distance/timing change against stale vendor prices.
 */
export function assertElasticScopedVehiclePricing(state: Awaited<ReturnType<typeof protectedItineraryState>>, parts: ElasticPart[]) {
  const relevant = new Set(state.fleet.vehicleDays.filter(day => day.status === 1 && day.deleted === 0)
    .map(day => day.itinerary_route_id));
  for (const part of parts) {
    const { context: { day }, validation } = part;
    if (!relevant.has(day.routeId)) continue;
    const priorKm = Number(state.routes.find(route => route.itinerary_route_ID === day.routeId)?.no_of_km);
    const proposedKm = validation.proposed?.road?.km;
    if (!Number.isFinite(priorKm) || proposedKm === undefined || Math.round(priorKm * 100) !== Math.round(proposedKm * 100) ||
      day.start !== part.originalStart || day.deadline !== part.originalCutoff ||
      day.saved.arrival === null || (day.saved.arrival > 1200) !== (validation.proposed!.arrival > 1200)) {
      throw new ConflictException('This route changes a distance or time used in vehicle tariffs. Reprice the vehicle before applying this change.');
    }
  }
}
