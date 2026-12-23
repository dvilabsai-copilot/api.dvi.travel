import { savedSelectionRun } from './saved-selection-run';
import { learnVenueNames } from './sightseeing-venue-identity';
import { NotFoundException } from '@nestjs/common';
import type { PrismaService } from '../../../prisma.service';
import { approvedWallClock, type RebuildRows } from '../engines/helpers/approved-hotspot-rebuild';
import type { DailyOptimizationContextService } from './daily-optimization-context';
import type { DraftRoadContext, SavedDay } from './daily-optimization.types';
import type { ApprovalDraft } from './itinerary-approval.service';
import { approvalSmartAddEnabled, loadAppliedItineraryDays, matchingAppliedDay } from './itinerary-approval-state';
import { savedRoadShapes, tripPoint, type RoutedLeg } from './trip-advisor-road';
import type { SelectionResult } from './hotspot-selection-evidence';
import { findTerminalTravelAndOvernightRows } from '../engines/helpers/terminal-route-pair.helper';
import { hotelDriveAfterWait } from '../engines/helpers/timeline-hotel-wait-display';
import { isFullLunch, LUNCH_LABEL } from '../engines/helpers/timeline-lunch-policy';
import { savedLunchVenue } from './en-route-lunch';

type Row = RebuildRows['timeline'][number];
type Stop = { kind: 'start' | 'end' | 'visit' | 'via' | 'lunch'; name: string; point: SavedDay['points'][number]['point'];
  hotspotId: number | null; start: number | null; end: number | null; manual?: boolean;
  incoming: { start: number | null; end: number | null; km: number | null } | null };
const minutes = (value: Date | string | null | undefined) => value == null ? null : Math.floor(approvedWallClock(value));

export function savedRouteStops(day: Pick<SavedDay, 'routeId' | 'points' | 'vias' | 'route'>, timeline: Row[], alignHotelPickup = false): Stop[] {
  const rows = timeline.filter(row => row.itinerary_route_ID === day.routeId && row.status === 1 && row.deleted === 0)
    .sort((a, b) => (minutes(a.hotspot_start_time) ?? Infinity) - (minutes(b.hotspot_start_time) ?? Infinity)
      || (minutes(a.hotspot_end_time) ?? Infinity) - (minutes(b.hotspot_end_time) ?? Infinity)
      || a.route_hotspot_ID - b.route_hotspot_ID);
  if (!rows.length) return [];
  // A single terminal drive interrupted by lunch has one arrival, not two destinations.
  const terminal = rows.filter(r => r.item_type === 5);
  if (terminal.length === 2 && findTerminalTravelAndOvernightRows(rows, 0)) {
    const [first, last] = terminal;
    rows[rows.indexOf(last)] = { ...last, hotspot_start_time: first.hotspot_start_time,
      hotspot_travelling_distance: (Number(first.hotspot_travelling_distance) + Number(last.hotspot_travelling_distance)).toFixed(2) };
    rows.splice(rows.indexOf(first), 1);
  } else if (terminal.length === 2) {
    // A legacy insert could leave the superseded hotel leg immediately
    // before an identical drive to the new visit. Keep the actual check-in.
    const [old, last] = terminal;
    const i = rows.indexOf(old);
    const drive = rows[i + 1], visit = rows[i + 2];
    if (!old.allow_via_route && !old.allow_break_hours && drive?.item_type === 3 &&
        !drive.allow_break_hours && !drive.allow_via_route && visit?.item_type === 4 &&
        visit.hotspot_ID > 0 && (drive.hotspot_ID === 0 || drive.hotspot_ID === visit.hotspot_ID) &&
        Number(old.hotspot_travelling_distance) > 0 &&
        Number(old.hotspot_travelling_distance) === Number(drive.hotspot_travelling_distance) &&
        minutes(old.hotspot_end_time) === minutes(drive.hotspot_start_time) &&
        minutes(drive.hotspot_end_time) === minutes(visit.hotspot_start_time) &&
        minutes(visit.hotspot_end_time) === minutes(last.hotspot_start_time) &&
        !rows.slice(0, i).some(r => r.item_type === 6) &&
        findTerminalTravelAndOvernightRows(rows.slice(i + 2), 0)) rows.splice(i, 1);
  }
  const points = new Map(day.points.map(p => [p.ref, p]));
  const pickup = minutes(rows[0].hotspot_start_time);
  const stops: Stop[] = [{ kind: 'start', name: points.get('start')?.name || day.route.from,
    point: points.get('start')?.point ?? null, hotspotId: null, start: pickup, end: pickup, incoming: null }];
  let drive: Row | undefined;
  const incoming = (r?: Row) => r ? { start: minutes(r.hotspot_start_time), end: minutes(r.hotspot_end_time),
    km: r.hotspot_travelling_distance == null ? null : Number(r.hotspot_travelling_distance) } : null;
  for (const [index, row] of rows.entries()) {
    const end = minutes(row.hotspot_end_time);
    if (row.allow_via_route && !row.allow_break_hours) {
      const via = day.vias.find(p => p.name.toLowerCase() === row.via_location_name?.trim().toLowerCase());
      const venue = !via && savedLunchVenue(row.via_location_name);
      const following = rows[index + 1];
      const meal = following?.allow_break_hours === 1 && !following.via_location_name ? rows[index + 2] : following;
      const lunchStart = minutes(meal?.hotspot_start_time), lunchEnd = minutes(meal?.hotspot_end_time);
      const lunch = venue && meal?.allow_break_hours === 1 && meal.via_location_name === LUNCH_LABEL &&
        lunchStart !== null && lunchEnd !== null && isFullLunch(lunchStart, lunchEnd);
      stops.push(lunch && venue ? { kind: 'lunch', name: venue.name, point: venue.point,
        hotspotId: null, start: lunchStart, end: lunchEnd, incoming: incoming(row) } :
        { kind: 'via', name: row.via_location_name || 'Via', point: via?.point ?? null,
          hotspotId: null, start: end, end, incoming: incoming(row) });
      drive = undefined;
    } else if (row.item_type === 3 && !row.allow_break_hours) {
      drive = row;
    } else if (row.item_type === 4 && row.hotspot_ID > 0) {
      const place = points.get('h' + row.hotspot_ID);
      const start = minutes(row.hotspot_start_time);
      let travel = drive && (!drive.hotspot_ID || drive.hotspot_ID === row.hotspot_ID) ? incoming(drive) : null;
      const wait = rows[index - 1];
      // Match the itinerary's hotel wait display for an unapproved saved pickup only.
      if (alignHotelPickup && stops.length === 1 && travel && rows[index - 2] === drive &&
          wait?.item_type === 3 && wait.allow_break_hours === 1 && !wait.allow_via_route &&
          wait.via_location_name !== LUNCH_LABEL && (!wait.hotspot_ID || wait.hotspot_ID === row.hotspot_ID) &&
          (!wait.via_location_name?.trim() || wait.hotspot_ID ||
            wait.via_location_name.trim().toLowerCase() === place?.name.trim().toLowerCase()) &&
          rows.slice(0, index - 2).every(item => item.item_type === 1 || (item.item_type === 3 && item.allow_break_hours === 1)) &&
          start !== null && minutes(wait.hotspot_end_time) === start) {
        const shifted = hotelDriveAfterWait(travel.start, travel.end, minutes(wait.hotspot_start_time), start);
        if (shifted) travel = { ...travel, ...shifted };
      }
      stops.push({ kind: 'visit', name: place?.name || 'Hotspot #' + row.hotspot_ID, point: place?.point ?? null,
        hotspotId: row.hotspot_ID, manual: row.hotspot_plan_own_way === 1, start, end, incoming: travel });
      drive = undefined;
    } else if ([5, 7].includes(row.item_type) && !row.allow_break_hours) {
      stops.push({ kind: 'end', name: points.get('end')?.name || day.route.to, point: points.get('end')?.point ?? null,
        hotspotId: null, start: end, end, incoming: incoming(row) });
      drive = undefined;
    } else if (row.item_type === 6 && stops.at(-1)?.kind !== 'end') {
      stops.push({ kind: 'end', name: points.get('end')?.name || day.route.to, point: points.get('end')?.point ?? null,
        hotspotId: null, start: end, end, incoming: null });
    }
  }
  return stops;
}

export function matchSavedRoadLegs(stops: Stop[], roads: (RoutedLeg | null)[] | null): (RoutedLeg | null)[] | null {
  if (!roads || roads.length !== stops.length - 1) return null;
  return roads.map((road, index) => road && road.km === stops[index + 1].incoming?.km ? road : null);
}

async function historicalDay(db: PrismaService, quote: string, planId: number, day: number, draft: Pick<ApprovalDraft, 'kind' | 'id'>) {
  if (draft.kind === 'daily') {
    const where = { quote_id: quote, plan_id: planId };
    const row = await db.dvi_daily_optimization_drafts.findFirst({ where: { ...where, id: draft.id }, select: { root_id: true, road_context: true } });
    const root = row?.root_id ? await db.dvi_daily_optimization_drafts.findFirst({ where: { ...where, id: row.root_id }, select: { road_context: true } }) : row;
    return { day: (root?.road_context as unknown as DraftRoadContext | null)?.day };
  }
  const row = await db.dvi_destination_planning_runs.findFirst({ where: { scope: quote, id: draft.id,
    kind: draft.kind === 'manual-fit' ? 'manual-ai-fit' : draft.kind === 'smart-add' ? 'smart-add' : 'stay' }, select: { snapshot: true } });
  const snapshot = row?.snapshot as unknown as { context?: DraftRoadContext; days?: DraftRoadContext[];
    batch?: { parts: { context: DraftRoadContext }[] } } | null;
  // The review stores one leg array per part, in draft order, not day-number order.
  const parts = snapshot?.batch?.parts;
  if (parts) {
    const index = parts.findIndex(part => part.context.day.day === day);
    return { day: parts[index]?.context.day, index };
  }
  return { day: snapshot?.context?.day ?? snapshot?.days?.find(d => d.day.day === day)?.day };
}

async function reviewedLegs(db: PrismaService, quote: string, reviewId: number, index?: number) {
  const review = await db.dvi_destination_planning_runs.findFirst({ where: { id: reviewId, scope: quote, kind: 'apply-review' }, select: { snapshot: true } });
  const mapped = (review?.snapshot as unknown as { mappedLegs?: (RoutedLeg | RoutedLeg[])[] } | null)?.mappedLegs;
  const legs = index == null ? mapped : mapped?.[index];
  if (Array.isArray(legs) && legs.every(leg => leg && !Array.isArray(leg) && Array.isArray(leg.coordinates))) {
    return legs as RoutedLeg[];
  }
}

async function matchingReviewedRoads(db: PrismaService, quote: string, planId: number, day: SavedDay,
  rows: Row[], stops: Stop[], applied: ReturnType<typeof matchingAppliedDay>) {
  const fit = applied?.manualFit;
  if (!fit) return;
  // Venue and hotel coordinates can change without changing the saved timeline.
  const { day: original, index } = await historicalDay(db, quote, planId, day.day, { kind: fit.smart ? 'smart-add' : 'manual-fit', id: fit.draftId });
  if (original?.routeId !== day.routeId) return;
  const prior = savedRouteStops(original, rows);
  if (prior.length !== stops.length || !stops.every(({ point }, i) => point &&
      point.lat === prior[i].point?.lat && point.lon === prior[i].point?.lon)) return;
  const reviewed = await reviewedLegs(db, quote, fit.reviewId, index);
  if (reviewed && matchSavedRoadLegs(stops, reviewed)?.every(Boolean)) return reviewed;
}

export async function readLearnRouteMap(db: PrismaService, context: DailyOptimizationContextService, quote: string, number: number,
  revision?: { id: number; side: 'before' | 'after' }) {
  const result = await loadLearnRouteMap(db,context,quote,number,revision);
  const name = await learnVenueNames(db,result.stops.flatMap(stop => stop.hotspotId ? [stop.hotspotId] : []));
  const stops = result.stops.map(stop => stop.hotspotId ? {...stop,name:name(stop.hotspotId,stop.name)} : stop);
  const missing = [...new Set(stops.filter(stop => !stop.point).map(stop => stop.name))];
  const notes: string[] = [];
  if ('note' in result && result.note) notes.push(result.note);
  if (missing.length) notes.push('Verify map locations for ' + missing.join(', ') + '.');
  if (result.legs?.some(leg => !leg)) notes.push('Some driving segments are unavailable. Only verified segments are drawn.');
  else if (stops.length > 1 && !result.legs && !notes.length) notes.push('Driving directions could not be verified for this route.');
  if (result.legs?.some((leg, i) => {
    const km = stops[i + 1]?.incoming?.km;
    return leg && km != null && Math.abs(leg.km - km) >= 50;
  })) notes.push('At least one road estimate differs from the saved drive by 50 km or more. Check the route and stop locations.');
  return { stops, legs:result.legs, ...(notes.length && { note: notes.join(' ') }) };
}

// A reviewed locality pin is for the displayed map only. Never add it to a
// planning context, historical review, saved route or confirmation payload.
function displayLocality(stop: Stop, route: SavedDay['route']) {
  if (stop.point || (stop.kind !== 'start' && stop.kind !== 'end')) return null;
  if (stop.name !== (stop.kind === 'start' ? route.from : route.to)) return null;
  const other = stop.kind === 'start' ? route.to : route.from;
  if (!/^(kochi|cochin|cochin international airport)$/i.test(other.trim())) return null;
  const configs = (process.env.DVI_LEARN_LOCALITY_PINS ?? '').split(';')
    .map(entry => entry.split(':')).filter(([name]) => name.trim().toLowerCase() === stop.name.trim().toLowerCase());
  if (configs.length !== 1 || configs[0].length !== 3) return null;
  return tripPoint(configs[0][1], configs[0][2]);
}

async function loadLearnRouteMap(db: PrismaService, context: DailyOptimizationContextService, quote: string, number: number,
  revision?: { id: number; side: 'before' | 'after' }) {
  let stops: Stop[];
  let savedRoads: RoutedLeg[] | undefined;
  let estimateBefore = false;
  const locality = new Set<number>();
  if (revision) {
    const plan = await db.dvi_itinerary_plan_details.findFirst({ where: { itinerary_quote_ID: quote, deleted: 0 },
      orderBy: { itinerary_plan_ID: 'desc' }, select: { itinerary_plan_ID: true } });
    if (!plan) throw new NotFoundException();
    const run = await db.dvi_destination_planning_runs.findFirst({ where: { id: revision.id, scope: quote, kind: 'apply',
      request: { path: '$.planId', equals: plan.itinerary_plan_ID } }, select: { request: true, snapshot: true } });
    if (!run) {
      const latest = await savedSelectionRun(db,quote,plan.itinerary_plan_ID);
      const day = (latest?.result as unknown as SelectionResult | null)?.days.find(d => d.day === number);
      if (latest?.id !== revision.id || !day?.previous) throw new NotFoundException('Saved route history unavailable.');
      const stops = (revision.side === 'before' ? day.previous : day.current).stops;
      const legs = await savedRoadShapes(stops.map(stop => stop.point), false);
      return { stops, legs: matchSavedRoadLegs(stops, legs)?.map((leg,i) => leg ?? estimate(legs?.[i])) ?? null };
    }
    const request = run?.request as unknown as { draft?: ApprovalDraft; reviewId?: number } | null;
    const snapshot = run?.snapshot as unknown as { before: RebuildRows; after: RebuildRows } | null;
    const original = request?.draft && await historicalDay(db, quote, plan.itinerary_plan_ID, number, request.draft);
    const day = original?.day;
    if (!day || day.day !== number || !snapshot?.[revision.side]?.timeline) throw new NotFoundException('Saved route history unavailable.');
    estimateBefore = revision.side === 'before' && request.draft.kind === 'smart-add';
    const rows = snapshot[revision.side].timeline.filter(row => row.itinerary_route_ID === day.routeId);
    stops = savedRouteStops(day, rows);
    if (revision.side === 'after' && (request?.draft?.kind === 'manual-fit' || request?.draft?.kind === 'smart-add') && request.reviewId) {
      savedRoads = await reviewedLegs(db, quote, request.reviewId, original.index);
    } else if (revision.side === 'before' && (request?.draft?.kind === 'manual-fit' || request?.draft?.kind === 'smart-add')) {
      // Reconstruct which review was active before this edit, excluding later edits and rollbacks.
      const prior = (await loadAppliedItineraryDays(db, quote, plan.itinerary_plan_ID, revision.id)).get(day.routeId);
      savedRoads = await matchingReviewedRoads(db, quote, plan.itinerary_plan_ID, day, rows, stops, matchingAppliedDay(prior, day.date, rows));
    }
  } else {
    const { planId, day, hotelFreeImport, samePickupAndOvernightHotel } = await context.load(quote, number);
    const rows = await db.dvi_itinerary_route_hotspot_details.findMany({ where: { itinerary_plan_ID: planId, itinerary_route_ID: day.routeId, deleted: 0, status: 1 } });
    if (rows.length && rows.every(row => row.item_type === 3 && row.allow_break_hours && !row.allow_via_route)) {
      return { stops: [] as Stop[], legs: null, note: 'Only breaks are saved for this day. There is no scheduled drive to map.' };
    }
    const current = (await loadAppliedItineraryDays(db, quote, planId)).get(day.routeId);
    const approved = matchingAppliedDay(current, day.date, rows);
    stops = savedRouteStops(day, rows, samePickupAndOvernightHotel && !approved);
    savedRoads = await matchingReviewedRoads(db, quote, planId, day, rows, stops, approved);
    if (hotelFreeImport && !savedRoads && approvalSmartAddEnabled() && process.env.BASE_URL?.replace(/\/$/, '') === 'https://staging.dvi.travel') {
      stops = stops.map((stop,i) => {
        const point = displayLocality(stop, day.route);
        if (!point) return stop;
        locality.add(i);
        return { ...stop, point };
      });
    }
  }
  // Older quotes can store leg totals without polylines. Use only the saved
  // pins, and identify current directions that differ from the saved totals.
  const current = !revision && approvalSmartAddEnabled();
  const points = stops.map(stop => stop.point);
  const unreachable = new Set<string>();
  const legs = savedRoads?.length === stops.length - 1 ? savedRoads :
    await savedRoadShapes(points, current, fetch, i => unreachable.add(stops[i].name));
  const note = [
    locality.size ? 'Locality estimate for ' + [...locality].map(i=>stops[i].name).join(', ') +
      ' (OpenStreetMap). Verify the exact pickup or drop-off separately.' : '',
    unreachable.size ? 'No verified driving access for ' + [...unreachable].join(', ') +
      '. Confirm the road entrance or any required boat transfer separately.' : '',
  ].filter(Boolean).join(' ');
  const matched = matchSavedRoadLegs(stops, legs);
  // Archived Smart Add runs saved stops and distances, but may lack the older road polylines.
  if ((estimateBefore || current) && legs?.length === stops.length - 1 && matched) {
    return { stops, note, legs: matched.map((leg, i) =>
      leg && !locality.has(i) && !locality.has(i + 1) ? leg : estimate(legs[i])) };
  }
  return { stops, note, legs: matched };
}

function estimate(leg?: RoutedLeg | null) {
  return leg ? { ...leg, estimated: true } : null;
}
