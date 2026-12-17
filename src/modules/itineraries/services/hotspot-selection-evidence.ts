import type { Prisma } from '@prisma/client';
import { approvedWallClock, type RebuildRows } from '../engines/helpers/approved-hotspot-rebuild';
import { approvalHash } from './itinerary-approval-state';
import { savedRouteStops } from './learn-route-map';
import { TripAdvisorContextService } from './trip-advisor-context';

type Tx = Prisma.TransactionClient;
type Row = RebuildRows['timeline'][number];
type Decision = { id: number; reason: string; source?: string; score?: number; locked?: boolean; evidence?: Record<string, unknown> };
export type SelectionInput = {
  source: string; version: string; actor: number;
  days: { day: number; selected: Decision[]; rejected: { id: number; name: string; reason: string }[] }[];
};
const active = { deleted: 0, status: 1 };
const time = (value: Date | null) => value == null ? null : Math.floor(approvedWallClock(value));

export function selectionMetrics(rows: Row[], deadline: number | null) {
  const drives = rows.filter(r => !r.allow_break_hours && [3, 5, 7].includes(r.item_type));
  const distances = drives.map(r => Number.parseFloat(r.hotspot_travelling_distance ?? ''));
  const km = distances.length && distances.every(Number.isFinite)
    ? Math.round(distances.reduce((a,b) => a + b, 0) * 100) / 100 : null;
  const duration = (row: Row) => (time(row.hotspot_end_time)! - time(row.hotspot_start_time)! + 1440) % 1440;
  const driveMinutes = drives.length ? drives.reduce((sum, r) => sum + duration(r), 0) : null;
  const waitingMinutes = rows.filter(r => r.allow_break_hours && (!r.via_location_name || /wait/i.test(r.via_location_name)))
    .reduce((sum,r) => sum + duration(r), 0);
  const end = rows.filter(r => [5,6,7].includes(r.item_type) && !r.allow_break_hours).at(-1);
  const arrival = end ? time(end.hotspot_end_time) : null;
  return { km, driveMinutes, waitingMinutes, arrival, marginMinutes: arrival != null && deadline != null ? deadline - arrival : null };
}

function timelineKey(rows: Row[]) {
  return approvalHash(rows.map(r => [r.item_type, r.hotspot_ID, r.allow_via_route, r.allow_break_hours,
    r.via_location_name, time(r.hotspot_start_time), time(r.hotspot_end_time), Number(r.hotspot_travelling_distance)]));
}

export type SelectionRoute = { day: number; routeId: number; timelineKey: string; lockedIds?: number[];
  metrics: ReturnType<typeof selectionMetrics>; stops: ReturnType<typeof savedRouteStops> };
export type SelectionSnapshot = { quote: string; planId: number; days: SelectionRoute[] };
type Selected = Omit<Decision, 'score'> & { name: string; score: number | null; source: string; locked: boolean };
export type SelectionDay = { day: number; previous?: SelectionRoute; current: SelectionRoute; selected: Selected[];
  rejected: SelectionInput['days'][number]['rejected'] };
export type SelectionResult = { source: string; version: string; days: SelectionDay[] };

export function routeChanged(previous: SelectionRoute | undefined, current: SelectionRoute) {
  if (!previous || previous.stops.length < 2 || current.stops.length < 2) return false;
  // Retiming a visit updates the displayed metrics without creating a second identical map.
  const identity = (day: SelectionRoute) => day.stops.map(s => [s.kind, s.hotspotId ?? s.name, s.point?.lat, s.point?.lon]);
  return approvalHash(identity(previous)) !== approvalHash(identity(current));
}

async function savedRows(tx: Tx, planId: number, routeId?: number) {
  return tx.dvi_itinerary_route_hotspot_details.findMany({
    where: { ...active, itinerary_plan_ID: planId, itinerary_route_ID: routeId },
    orderBy: [{ itinerary_route_ID: 'asc' }, { hotspot_order: 'asc' }, { route_hotspot_ID: 'asc' }] });
}

/** Capture the committed schedule once before regeneration. Do not capture search trials. */
export async function captureSelection(tx: Tx, planId: number): Promise<SelectionSnapshot | null> {
  const plan = await tx.dvi_itinerary_plan_details.findUnique({ where: { itinerary_plan_ID: planId }, select: { itinerary_quote_ID: true } });
  const quote = plan?.itinerary_quote_ID;
  if (!quote) return null;
  const rows = await savedRows(tx, planId);
  if (!rows.length) return null;
  const trip = await new TripAdvisorContextService(tx).load(quote, planId);
  const days = trip.context.travelDays.flatMap((facts,i) => {
    const endpoints = trip.endpointSources[i];
    const routeId = endpoints.routeId;
    const routeRows = rows.filter(r => r.itinerary_route_ID === routeId);
    if (!routeRows.length) return [];
    const start = { ref: 'start', name: facts.start.name ?? facts.from,
      point: facts.pickupHotel ? endpoints.pickupHotelPoint : facts.start.point };
    const end = { ref: 'end', name: facts.end.name ?? facts.to,
      point: facts.selectedHotel && !facts.departureDay ? endpoints.overnightHotelPoint : facts.end.point };
    const points = [start, ...facts.hotspots.map(c => ({ ref: 'h' + c.id, name: c.name, point: c.point })), end];
    const vias = facts.waypoints.map((v,j) => ({ ref: 'via' + (j+1), name: v.name ?? '', point: v.point }));
    const stops = savedRouteStops({ routeId, points, vias, route: { from: facts.from, to: facts.to } }, routeRows);
    const deadline = facts.routeDeadline ? Number(facts.routeDeadline.slice(0,2)) * 60 + Number(facts.routeDeadline.slice(3,5)) : null;
    // An older visit without recorded origin is not safe to redistribute during an edit.
    const lockedIds = routeRows.filter(r => r.item_type === 4 && r.hotspot_ID > 0 &&
      (r.hotspot_plan_own_way || r.selection_locked || !r.selection_source)).map(r => r.hotspot_ID);
    return [{ day: facts.day, routeId, lockedIds, timelineKey: timelineKey(routeRows), metrics: selectionMetrics(routeRows, deadline), stops }];
  });
  return { quote, planId, days };
}

function selectionFor(row: Row, name: string, decision?: Decision, source?: string): Selected {
  const manual = row.hotspot_plan_own_way === 1;
  return { id: row.hotspot_ID, name, locked: manual || !!decision?.locked,
    source: manual ? 'manual' : decision?.source || source || 'saved',
    reason: decision?.reason || (manual ? 'Manually selected on this route.' : 'Saved visit. No selection reason was recorded.'),
    score: Number.isFinite(decision?.score) ? decision!.score! : null, evidence: decision?.evidence };
}

/** Caller owns the transaction. Only final active visit rows receive provenance. */
export async function persistSelection(tx: Tx, planId: number, before: SelectionSnapshot | null, input: SelectionInput,
  allowedDays?: number[]) {
  const after = await captureSelection(tx, planId);
  if (!after) return null;
  const rows = await savedRows(tx, planId);
  const visits: { rowId: number; decision: Selected }[] = [];
  const days: SelectionDay[] = after.days.filter(d => !allowedDays || allowedDays.includes(d.day)).map(current => {
    const previous = before?.days.find(d => d.day === current.day);
    const evidence = input.days.find(d => d.day === current.day);
    const selected = rows.filter(r => r.itinerary_route_ID === current.routeId && r.item_type === 4 && r.hotspot_ID > 0)
      .map(row => {
        const name = current.stops.find(s => s.hotspotId === row.hotspot_ID)?.name ?? 'Hotspot #' + row.hotspot_ID;
        const decision = selectionFor(row, name, evidence?.selected.find(s => s.id === row.hotspot_ID), input.source);
        visits.push({ rowId: row.route_hotspot_ID, decision });
        return decision;
      });
    const rejected = evidence?.rejected.filter(r => !selected.some(s => s.id === r.id)) ?? [];
    return { day: current.day, current, selected, rejected, ...(routeChanged(previous,current) ? { previous } : {}) };
  });
  const result: SelectionResult = { source: input.source, version: input.version, days };
  const run = await tx.dvi_destination_planning_runs.create({ data: { kind: 'selection', scope: after.quote, actor_id: input.actor,
    context_hash: approvalHash(after), request: { planId }, result: JSON.parse(JSON.stringify(result)) }, select: { id: true } });
  for (const { rowId, decision } of visits) {
    await tx.dvi_itinerary_route_hotspot_details.update({ where: { route_hotspot_ID: rowId }, data: {
      selection_run_id: run.id, selection_reason: decision.reason, selection_source: decision.source,
      selection_evidence: decision.evidence ? JSON.stringify(decision.evidence) : null, optimizer_version: input.version,
      selection_score: decision.score, selection_locked: decision.locked } });
  }
  return run.id;
}

/** Read the latest matching save only. A subsequent manual rebuild invalidates its explanations. */
export async function readSelection(tx: Tx, quoteId: string, day: number) {
  const plan = await tx.dvi_itinerary_plan_details.findFirst({ where: { itinerary_quote_ID: quoteId, deleted: 0 },
    orderBy: { itinerary_plan_ID: 'desc' }, select: { itinerary_plan_ID: true, itinerary_quote_ID: true } });
  if (!plan?.itinerary_quote_ID) return;
  const planId = plan.itinerary_plan_ID;
  const route = await tx.dvi_itinerary_route_details.findFirst({
    where: { itinerary_plan_ID: planId, ...active }, skip: day - 1,
    orderBy: [{ itinerary_route_date: 'asc' }, { itinerary_route_ID: 'asc' }],
    select: { itinerary_route_ID: true, route_end_time: true } });
  if (!route) return;
  const rows = await savedRows(tx, planId, route.itinerary_route_ID);
  const visits = rows.filter(r => r.item_type === 4 && r.hotspot_ID > 0);
  const runId = visits[0]?.selection_run_id;
  const run = await tx.dvi_destination_planning_runs.findFirst({ where: { kind: 'selection', scope: plan.itinerary_quote_ID,
      request: { path: '$.planId', equals: planId },
      ...(runId ? { id: runId } : {}) }, orderBy: { id: 'desc' },
      select: { id: true, created_at: true, result: true } });
  const result = run?.result as unknown as SelectionResult | null;
  const saved = result?.days.find(d => d.day === day && d.current.routeId === route.itinerary_route_ID);
  const metrics = selectionMetrics(rows, time(route.route_end_time));
  if (run && result && saved && saved.current.timelineKey === timelineKey(rows) &&
      visits.every(r => r.selection_run_id === run.id)) {
    // Keep the original explanations after a scoped edit on another day, but
    // only show a comparison for the current save, matching the map endpoint.
    const changed = routeChanged(saved.previous, saved.current) &&
      (await tx.dvi_destination_planning_runs.findFirst({ where: { kind: 'selection', scope: plan.itinerary_quote_ID,
        request: { path: '$.planId', equals: planId } }, orderBy: { id: 'desc' }, select: { id:true } }))?.id === run.id;
    return { runId: run.id, source: result.source, version: result.version, selected: saved.selected, rejected: saved.rejected,
      metrics, ...(changed && { previousMetrics: saved.previous!.metrics }),
      history: [{ id: run.id, createdAt: run.created_at.toISOString(), changed }] };
  }
  const names = await tx.dvi_hotspot_place.findMany({ where: { hotspot_ID: { in: visits.map(r => r.hotspot_ID) } },
    select: { hotspot_ID: true, hotspot_name: true } });
  const selected = visits.map(row => selectionFor(row,
    names.find(n => n.hotspot_ID === row.hotspot_ID)?.hotspot_name || 'Hotspot #' + row.hotspot_ID));
  return { runId: null, source: 'saved', version: null, selected, rejected: [], metrics, history: [] };
}
