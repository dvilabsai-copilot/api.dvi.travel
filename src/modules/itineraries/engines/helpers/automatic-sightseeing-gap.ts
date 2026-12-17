import type { Prisma, dvi_itinerary_plan_details } from '@prisma/client';
import { DailyOptimizationContextService } from '../../services/daily-optimization-context';
import { loadDailyRoadContext } from '../../services/daily-optimization-scheduler';
import { END, START, venueRef } from '../../services/daily-optimization.types';
import { validateMappedFit } from '../../services/mapped-sightseeing-fit';
import { reviewedSightseeingVenue } from '../../services/sightseeing-venue-identity';
import { exactAdditions, planSmart, smartChoices } from '../../services/smart-add-planner';
import { TripAdvisorContextService } from '../../services/trip-advisor-context';
import { proposedRoadShapes } from '../../services/trip-advisor-road';
import { planApprovedHotspotRebuild } from './approved-hotspot-rebuild';
import type { ParkingChargeRow } from './parking-charge.builder';
import { dailyViolations, type DailyRoute } from './strict-daily-km.helper';
import { TimeConverter } from './time-converter';
import { timeToSeconds } from './time.helper';
import type { HotspotDetailRow } from './types';

const toMinutes = (time: Date | string) => timeToSeconds(TimeConverter.toTimeString(time)) / 60;
const batchSize = 4;

/** Replace trailing leisure and the old arrival leg only after a complete suffix is verified. */
export async function fillAutomaticSightseeingGaps(tx: Prisma.TransactionClient, plan: dvi_itinerary_plan_details,
  routes: DailyRoute[], windows: ReadonlyMap<number, number>, rows: HotspotDetailRow[], parking: ParkingChargeRow[],
  maxDailyKm: number) {
  const accepted = new Map<number, ReadonlySet<number>>();
  const quote = plan.itinerary_quote_ID;
  if (!quote || !windows.size) return accepted;
  const advisor = new TripAdvisorContextService(tx);
  const contexts = new DailyOptimizationContextService(tx, advisor);
  const trip = await advisor.load(quote);
  if (trip.planId !== plan.itinerary_plan_ID) return accepted;

  for (const [routeId, dayNumber] of windows) {
    const routeRows = rows.filter(row => row.itinerary_route_ID === routeId);
    const [anchor, leisure, transfer, checkIn] = routeRows.slice(-4);
    if (anchor?.item_type !== 4 || !anchor.hotspot_ID || leisure?.via_location_name !== 'Leisure / Shopping Time' ||
        transfer?.item_type !== 5 || checkIn?.item_type !== 6 || toMinutes(leisure.hotspot_start_time) !== toMinutes(anchor.hotspot_end_time) ||
        toMinutes(leisure.hotspot_end_time) - toMinutes(leisure.hotspot_start_time) < 60) continue;
    const fact = trip.context.travelDays[dayNumber - 1];
    if (!fact || fact.savedActivities.length || fact.pickupHotel || fact.selectedHotel || fact.departureDay) continue;

    try {
      const { day } = await contexts.load(quote, dayNumber, undefined, [],
        { trip, days: new Set() }, undefined, true);
      const start = day.points.find(point => point.ref === venueRef(anchor.hotspot_ID!));
      const end = day.points.find(point => point.ref === END);
      if (day.routeId !== routeId || !start?.point || !end?.point || day.vias.length || day.fixed.length || !day.sightseeingAllowed) continue;

      const occupied = new Set(rows.filter(row => row.item_type === 4).map(row => Number(row.hotspot_ID)));
      const venues = new Set([...occupied].flatMap(id => reviewedSightseeingVenue(id) ?? []));
      const candidates = day.candidates.filter(candidate => !occupied.has(candidate.id) &&
        !venues.has(candidate.physicalVenueId) && !candidate.venueScheduledElsewhere);
      if (!candidates.length) continue;
      const refs = new Set(candidates.map(candidate => venueRef(candidate.id)));
      const suffix = { ...day, start: Math.ceil(toMinutes(anchor.hotspot_end_time)), candidates,
        points: [{ ...start, ref: START }, ...day.points.filter(point => refs.has(point.ref)), end],
        saved: { ...day.saved, stops: [], arrival: toMinutes(checkIn.hotspot_end_time) } };
      const context = await loadDailyRoadContext(suffix);
      const ids = smartChoices(context).available.map(candidate => candidate.id);
      if (!ids.length) continue;

      const removed = new Set([leisure, transfer, checkIn]);
      const prefixAndSiblings = rows.filter(row => !removed.has(row));
      const dayRoute = routes.find(route => route.itinerary_route_ID === routeId);
      if (!dayRoute) continue;
      const sameDayRoutes = routes.filter(route => route.no_of_days === dayRoute.no_of_days);
      const unbuiltSiblings = sameDayRoutes.filter(route => route.itinerary_route_ID !== routeId &&
        !rows.some(row => row.itinerary_route_ID === route.itinerary_route_ID));
      const savedSameDayRows = unbuiltSiblings.length ? await tx.dvi_itinerary_route_hotspot_details.findMany({
        where: { itinerary_plan_ID: plan.itinerary_plan_ID, itinerary_route_ID: { in: unbuiltSiblings.map(route => route.itinerary_route_ID) },
          status: 1, deleted: 0 },
      }) : [];
      const proposedPoints = new Map(suffix.points.map(point => [point.ref, point.point]));
      const maxNew = Math.min(batchSize, ids.length);
      for (let target = maxNew; target > 0;) {
        const { validation, selected } = planSmart(context, ids, target);
        if (!selected.length || !validation.proposed) break;
        target = selected.length - 1;
        const legs = await proposedRoadShapes([start.point, ...validation.proposed.stops.map(stop => proposedPoints.get(stop.ref) ?? null)]);
        if (!legs) break;
        let verified;
        try {
          verified = validateMappedFit(context, validation, legs, true);
        } catch {
          continue;
        }
        if (!exactAdditions(suffix, verified, selected) || !verified.proposed) continue;
        const planned = await planApprovedHotspotRebuild(tx, plan, anchor.createdby,
          [{ day: suffix, proposed: verified.proposed, policy: verified.policy, warnings: verified.warnings }],
          { timeline: [], parking: [], entries: [] });
        const replacement: HotspotDetailRow[] = planned.timeline.map((row, i) => ({
          ...row, itinerary_plan_ID: plan.itinerary_plan_ID, itinerary_route_ID: routeId, createdby: anchor.createdby,
          createdon: row.createdon instanceof Date ? row.createdon : undefined, updatedon: null,
          item_type: row.item_type, hotspot_start_time: row.hotspot_start_time, hotspot_end_time: row.hotspot_end_time,
          hotspot_order: leisure.hotspot_order + i, hotspot_traveling_time: row.hotspot_traveling_time ??
            TimeConverter.secondsToDate(row.item_type === 4
              ? Math.round((toMinutes(row.hotspot_end_time) - toMinutes(row.hotspot_start_time)) * 60) : 0),
          allow_break_hours: row.allow_break_hours === 1 ? 1 : 0, allow_via_route: row.allow_via_route === 1 ? 1 : 0,
          hotspot_plan_own_way: 0, status: 1, deleted: 0,
        }));
        const charges: ParkingChargeRow[] = planned.parking.map(row => {
          const { hotspot_ID, vehicle_type, vehicle_qty, parking_charges_amt, createdon } = row;
          if (!hotspot_ID || vehicle_type == null || vehicle_qty == null || parking_charges_amt == null || !(createdon instanceof Date)) {
            throw new Error('A proposed parking charge is incomplete.');
          }
          return { itinerary_plan_ID: plan.itinerary_plan_ID, itinerary_route_ID: routeId, hotspot_ID,
            vehicle_type, vehicle_qty, parking_charges_amt, createdon, updatedon: null, createdby: anchor.createdby, status: 1, deleted: 0 };
        });
        if (dailyViolations(sameDayRoutes, [...prefixAndSiblings, ...savedSameDayRows, ...replacement], maxDailyKm).length) continue;

        const insertAt = rows.indexOf(leisure);
        rows.splice(0, rows.length, ...prefixAndSiblings.slice(0, insertAt), ...replacement, ...prefixAndSiblings.slice(insertAt));
        parking.push(...charges);
        accepted.set(routeId, new Set(selected));
        break;
      }
    } catch (error) {
      // Additional sightseeing is optional. Keep the verified transfer and original rows intact on failure.
      console.warn('[AutomaticSightseeing] Gap check failed', { planId: plan.itinerary_plan_ID, routeId,
        message: error instanceof Error ? error.message : String(error) });
    }
  }
  return accepted;
}
