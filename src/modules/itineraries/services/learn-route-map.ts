import { learnVenueNames } from './sightseeing-venue-identity';
import { NotFoundException } from '@nestjs/common';
import type { PrismaService } from '../../../prisma.service';
import { approvedWallClock, type RebuildRows } from '../engines/helpers/approved-hotspot-rebuild';
import type { DailyOptimizationContextService } from './daily-optimization-context';
import type { DraftRoadContext, SavedDay } from './daily-optimization.types';
import type { ApprovalDraft } from './itinerary-approval.service';
import { loadAppliedItineraryDays, matchingAppliedDay, smartAddEnabled } from './itinerary-approval-state';
import { proposedRoadShapes, proposedSmartAddRoadShapes, type RoutedLeg } from './trip-advisor-road';
import type { SelectionResult } from './hotspot-selection-evidence';
import { findTerminalTravelAndOvernightRows } from '../engines/helpers/terminal-route-pair.helper';

type Row = RebuildRows['timeline'][number];
type Stop = { kind: 'start' | 'end' | 'visit' | 'via'; name: string; point: SavedDay['points'][number]['point'];
  hotspotId: number | null; start: number | null; end: number | null; manual?: boolean;
  incoming: { start: number | null; end: number | null; km: number | null } | null };
const minutes = (value: Date | string | null) => value == null ? null : Math.floor(approvedWallClock(value));

export function savedRouteStops(day: Pick<SavedDay, 'routeId' | 'points' | 'vias' | 'route'>, timeline: Row[]): Stop[] {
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
  }
  const points = new Map(day.points.map(p => [p.ref, p]));
  const pickup = minutes(rows[0].hotspot_start_time);
  const stops: Stop[] = [{ kind: 'start', name: points.get('start')?.name || day.route.from,
    point: points.get('start')?.point ?? null, hotspotId: null, start: pickup, end: pickup, incoming: null }];
  let drive: Row | undefined;
  const incoming = (r?: Row) => r ? { start: minutes(r.hotspot_start_time), end: minutes(r.hotspot_end_time),
    km: r.hotspot_travelling_distance == null ? null : Number(r.hotspot_travelling_distance) } : null;
  for (const row of rows) {
    const end = minutes(row.hotspot_end_time);
    if (row.allow_via_route && !row.allow_break_hours) {
      const via = day.vias.find(p => p.name.toLowerCase() === row.via_location_name?.trim().toLowerCase());
      stops.push({ kind: 'via', name: row.via_location_name || 'Via', point: via?.point ?? null,
        hotspotId: null, start: end, end, incoming: incoming(row) });
      drive = undefined;
    } else if (row.item_type === 3 && !row.allow_break_hours) {
      drive = row;
    } else if (row.item_type === 4 && row.hotspot_ID > 0) {
      const place = points.get('h' + row.hotspot_ID);
      stops.push({ kind: 'visit', name: place?.name || 'Hotspot #' + row.hotspot_ID, point: place?.point ?? null,
        hotspotId: row.hotspot_ID, manual: row.hotspot_plan_own_way === 1, start: minutes(row.hotspot_start_time),
        end, incoming: drive && (!drive.hotspot_ID || drive.hotspot_ID === row.hotspot_ID) ? incoming(drive) : null });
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

export function matchSavedRoadLegs(stops: Stop[], roads: RoutedLeg[] | null): (RoutedLeg | null)[] | null {
  if (!roads || roads.length !== stops.length - 1) return null;
  return roads.map((road, index) => road.km === stops[index + 1].incoming?.km ? road : null);
}

async function historicalDay(db: PrismaService, quote: string, planId: number, day: number, draft: Pick<ApprovalDraft, 'kind' | 'id'>) {
  if (draft.kind === 'daily') {
    const where = { quote_id: quote, plan_id: planId };
    const row = await db.dvi_daily_optimization_drafts.findFirst({ where: { ...where, id: draft.id }, select: { root_id: true, road_context: true } });
    const root = row?.root_id ? await db.dvi_daily_optimization_drafts.findFirst({ where: { ...where, id: row.root_id }, select: { road_context: true } }) : row;
    return (root?.road_context as unknown as DraftRoadContext | null)?.day;
  }
  const row = await db.dvi_destination_planning_runs.findFirst({ where: { scope: quote, id: draft.id,
    kind: draft.kind === 'manual-fit' ? 'manual-ai-fit' : draft.kind === 'smart-add' ? 'smart-add' : 'stay' }, select: { snapshot: true } });
  const snapshot = row?.snapshot as unknown as { context?: DraftRoadContext; days?: DraftRoadContext[] } | null;
  return snapshot?.context?.day ?? snapshot?.days?.find(d => d.day.day === day)?.day;
}

async function reviewedLegs(db: PrismaService, quote: string, reviewId: number) {
  const review = await db.dvi_destination_planning_runs.findFirst({ where: { id: reviewId, scope: quote, kind: 'apply-review' }, select: { snapshot: true } });
  return (review?.snapshot as unknown as { mappedLegs?: RoutedLeg[] } | null)?.mappedLegs;
}

async function matchingReviewedRoads(db: PrismaService, quote: string, planId: number, day: SavedDay,
  rows: Row[], stops: Stop[], beforeId?: number) {
  const applied = (await loadAppliedItineraryDays(db, quote, planId, beforeId)).get(day.routeId);
  const fit = matchingAppliedDay(applied, day.date, rows)?.manualFit;
  if (!fit) return;
  // Venue and hotel coordinates can change without changing the saved timeline.
  const original = await historicalDay(db, quote, planId, day.day, { kind: fit.smart ? 'smart-add' : 'manual-fit', id: fit.draftId });
  if (original?.routeId !== day.routeId) return;
  const prior = savedRouteStops(original, rows);
  if (prior.length !== stops.length || !stops.every(({ point }, i) => point &&
      point.lat === prior[i].point?.lat && point.lon === prior[i].point?.lon)) return;
  const reviewed = await reviewedLegs(db, quote, fit.reviewId);
  if (reviewed && matchSavedRoadLegs(stops, reviewed)?.every(Boolean)) return reviewed;
}

export async function readLearnRouteMap(db: PrismaService, context: DailyOptimizationContextService, quote: string, number: number,
  revision?: { id: number; side: 'before' | 'after' }) {
  const result = await loadLearnRouteMap(db,context,quote,number,revision);
  const name = await learnVenueNames(db,result.stops.flatMap(stop => stop.hotspotId ? [stop.hotspotId] : []));
  return {...result,stops:result.stops.map(stop => stop.hotspotId ? {...stop,name:name(stop.hotspotId,stop.name)} : stop)};
}

async function loadLearnRouteMap(db: PrismaService, context: DailyOptimizationContextService, quote: string, number: number,
  revision?: { id: number; side: 'before' | 'after' }) {
  let stops: Stop[];
  let savedRoads: RoutedLeg[] | undefined;
  let estimateBefore = false;
  if (revision) {
    const plan = await db.dvi_itinerary_plan_details.findFirst({ where: { itinerary_quote_ID: quote, deleted: 0 },
      orderBy: { itinerary_plan_ID: 'desc' }, select: { itinerary_plan_ID: true } });
    if (!plan) throw new NotFoundException();
    const run = await db.dvi_destination_planning_runs.findFirst({ where: { id: revision.id, scope: quote, kind: 'apply',
      request: { path: '$.planId', equals: plan.itinerary_plan_ID } }, select: { request: true, snapshot: true } });
    if (!run) {
      const latest = await db.dvi_destination_planning_runs.findFirst({ where: { scope: quote, kind: 'selection',
        request: { path: '$.planId', equals: plan.itinerary_plan_ID } }, orderBy: { id: 'desc' }, select: { id: true, result: true } });
      const day = (latest?.result as unknown as SelectionResult | null)?.days.find(d => d.day === number);
      if (latest?.id !== revision.id || !day?.previous) throw new NotFoundException('Saved route history unavailable.');
      const stops = (revision.side === 'before' ? day.previous : day.current).stops;
      const legs = await proposedRoadShapes(stops.map(stop => stop.point), undefined, true);
      return { stops, legs: matchSavedRoadLegs(stops, legs)?.map((leg,i) => leg ?? { ...legs![i], estimated: true }) ?? null };
    }
    const request = run?.request as unknown as { draft?: ApprovalDraft; reviewId?: number } | null;
    const snapshot = run?.snapshot as unknown as { before: RebuildRows; after: RebuildRows } | null;
    const day = request?.draft && await historicalDay(db, quote, plan.itinerary_plan_ID, number, request.draft);
    if (!day || day.day !== number || !snapshot?.[revision.side]?.timeline) throw new NotFoundException('Saved route history unavailable.');
    estimateBefore = revision.side === 'before' && request.draft.kind === 'smart-add';
    const rows = snapshot[revision.side].timeline.filter(row => row.itinerary_route_ID === day.routeId);
    stops = savedRouteStops(day, rows);
    if (revision.side === 'after' && (request?.draft?.kind === 'manual-fit' || request?.draft?.kind === 'smart-add') && request.reviewId) {
      savedRoads = await reviewedLegs(db, quote, request.reviewId);
    } else if (revision.side === 'before' && (request?.draft?.kind === 'manual-fit' || request?.draft?.kind === 'smart-add')) {
      // Reconstruct which review was active before this edit, excluding later edits and rollbacks.
      savedRoads = await matchingReviewedRoads(db, quote, plan.itinerary_plan_ID, day, rows, stops, revision.id);
    }
  } else {
    const { planId, day } = await context.load(quote, number);
    const rows = await db.dvi_itinerary_route_hotspot_details.findMany({ where: { itinerary_plan_ID: planId, itinerary_route_ID: day.routeId, deleted: 0, status: 1 } });
    stops = savedRouteStops(day, rows);
    savedRoads = await matchingReviewedRoads(db, quote, planId, day, rows, stops);
  }
  // Older quotes can store leg totals without polylines. Use only the saved
  // pins, and identify current directions that differ from the saved totals.
  const current = !revision && smartAddEnabled();
  const points = stops.map(stop => stop.point);
  const legs = savedRoads?.length === stops.length - 1 ? savedRoads :
    current ? await proposedSmartAddRoadShapes(points) : await proposedRoadShapes(points, undefined, true);
  const matched = matchSavedRoadLegs(stops, legs);
  // Archived Smart Add runs saved stops and distances, but may lack the older road polylines.
  if ((estimateBefore || current) && legs?.length === stops.length - 1 && matched) {
    return { stops, legs: matched.map((leg, i) => leg ?? { ...legs[i], estimated: true }) };
  }
  return { stops, legs: matched };
}
