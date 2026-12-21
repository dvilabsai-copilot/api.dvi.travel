import { savedSelectionRun } from './saved-selection-run';
import type { SkipDecision } from './sightseeing-skip-evidence';
import type { Prisma } from '@prisma/client';
import { approvedWallClock, type RebuildRows } from '../engines/helpers/approved-hotspot-rebuild';
import { approvalHash } from './itinerary-approval-state';
import { sightseeingOperatingWindows } from './sightseeing-operating-windows';
import { reviewedSightseeingVenue } from './sightseeing-venue-identity';
import { savedRouteStops } from './learn-route-map';
import { TripAdvisorContextService } from './trip-advisor-context';
import { automaticVisit } from './hotspot-selection-source';
import { savedNightVisitDecision, savedVisitAdmissionPending } from './saved-visit-admission';
export { automaticVisit } from './hotspot-selection-source';

type Tx = Prisma.TransactionClient;
type Row = RebuildRows['timeline'][number];
type Decision = { id: number; reason: string; source?: string; score?: number; locked?: boolean; evidence?: Record<string, unknown> };
export type SelectionInput = {
  source: string; version: string; actor: number;
  regeneratedDays?: number[];
  days: { day: number; selected: Decision[]; rejected: SkipDecision[] }[];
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
export type SelectionSnapshot = { quote: string; planId: number; days: SelectionRoute[]; priorReasons?: Map<string,string> };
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

type Trip = Awaited<ReturnType<TripAdvisorContextService['load']>>;
function snapshotDays(trip: Trip, rows: Row[]) {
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
    const lockedIds = routeRows.filter(r => r.item_type === 4 && r.hotspot_ID > 0 &&
      !automaticVisit(r)).map(r => r.hotspot_ID);
    return [{ day: facts.day, routeId, lockedIds, timelineKey: timelineKey(routeRows), metrics: selectionMetrics(routeRows, deadline), stops }];
  });
  return days;
}

// Resolve the same pre-rebuild locks for Edit and the read-only whole-trip preview.
// A missing origin is only recoverable from an exact, unlocked parent selection.
export async function protectedSelectionDays(tx: Tx, trip: Trip, rows: Row[]) {
  const days = snapshotDays(trip, rows);
  for (const current of days) {
    const date = trip.context.travelDays.find(d => d.day === current.day)?.date;
    if (!date || !current.lockedIds.length) continue;
    const dayRows = rows.filter(r => r.itinerary_route_ID === current.routeId);
    const visits = dayRows.filter(r => r.item_type === 4 && r.hotspot_ID > 0);
    if (visits.some(v => v.selection_run_id || v.selection_source)) continue;
    const prior = await inheritedDecisions(tx,trip.planId,current.day,new Date(date),dayRows,current);
    if (!prior || prior.source !== 'whole-trip') continue;
    current.lockedIds = visits.filter(row => {
      const matches = prior.saved.selected.filter(s => s.id === row.hotspot_ID);
      return matches.length !== 1 || matches[0].locked !== false ||
        !automaticVisit({...row,selection_source:matches[0].source}) ||
        !prior.automatic.has(row.hotspot_ID);
    }).map(row => row.hotspot_ID);
  }
  return days;
}

/** Capture the committed schedule once before regeneration. Do not capture search trials. */
export async function captureSelection(tx: Tx, planId: number, includeReasons = false): Promise<SelectionSnapshot | null> {
  const plan = await tx.dvi_itinerary_plan_details.findUnique({ where: { itinerary_plan_ID: planId }, select: { itinerary_quote_ID: true } });
  const quote = plan?.itinerary_quote_ID;
  if (!quote) return null;
  const rows = await savedRows(tx, planId);
  if (!rows.length) return null;
  const trip = await new TripAdvisorContextService(tx).load(quote, planId);
  const days = includeReasons ? await protectedSelectionDays(tx,trip,rows) : snapshotDays(trip,rows);
  const snapshot: SelectionSnapshot = { quote, planId, days };
  if (includeReasons) {
    const reasons = new Map<string,string>();
    const missing = new Set<string>();
    for (const row of rows) {
      if (row.item_type !== 4 || !row.selection_run_id || row.hotspot_plan_own_way) continue;
      const key = row.itinerary_route_ID + '/' + row.hotspot_ID;
      const reason = selectionBasis(row.selection_reason, row.selection_evidence);
      if (reason) reasons.set(key,reason);
      else missing.add(key);
    }
    // Older scoped edits overwrote the row with a retention placeholder. Only
    // recover a documented decision from the same quote, plan, route and venue.
    if (missing.size) {
      const history = await tx.dvi_destination_planning_runs.findMany({ where: { kind:'selection',scope:quote,
        request:{path:'$.planId',equals:planId} }, orderBy:{id:'desc'}, take:20, select:{result:true} });
      for (const run of history) {
        for (const d of (run.result as unknown as SelectionResult).days) for (const stop of d.selected) {
          const key = d.current.routeId + '/' + stop.id;
          const reason = typeof stop.evidence?.basis === 'string' ? stop.evidence.basis : selectionBasis(stop.reason);
          if (reason && missing.delete(key)) reasons.set(key,reason);
        }
        if (!missing.size) break;
      }
    }
    snapshot.priorReasons = reasons;
  }
  return snapshot;
}

// Carry the decision, never a previous arrival margin, wait or drive estimate.
function selectionBasis(raw?: string | null, evidence?: string | null) {
  if (evidence) {
    try {
      const basis = JSON.parse(evidence)?.basis;
      if (typeof basis === 'string' && basis.trim()) return basis.replace(' The schedule allows time for the venue to open.', '');
    } catch { /* Earlier rows may only have the human-readable reason. */ }
  }
  if (!raw || raw.startsWith('Retained from the planned itinerary.')) return;
  const basis = raw.split(' Mapped arrival ')[0]
    .replace(' The schedule allows time for the venue to open.', '');
  if (basis === 'Added a destination visit.') return 'Kept the destination visit added by the optimizer to preserve the existing schedule.';
  if (basis === 'Added a visit along the route.') return 'Kept the en-route visit added by the optimizer to preserve the existing schedule.';
  return basis;
}

function selectionFor(row: Row, name: string, decision?: Decision, source?: string): Selected {
  const manual = row.hotspot_plan_own_way === 1;
  return { id: row.hotspot_ID, name, locked: manual || !!decision?.locked,
    source: manual ? 'manual' : decision?.source || source || 'saved',
    reason: manual && source !== 'smart-add' ? 'Manually selected on this route.' : decision?.reason ?? '',
    score: Number.isFinite(decision?.score) ? decision!.score! : null, evidence: decision?.evidence };
}

const venueId = (id: number) => reviewedSightseeingVenue(id) ?? id;

// Describe only a genuine change of day between two saved routes. The base
// generator's intermediate order is not a previously accepted itinerary.
export function recordMoves(before: SelectionSnapshot, days: SelectionDay[]) {
  const prior = before.days.flatMap(day => day.stops.flatMap(stop =>
    stop.kind === 'visit' && stop.hotspotId ? [{venue:venueId(stop.hotspotId),day,stop}] : []));
  const selected = days.flatMap(day => day.selected.map(visit => ({venue:venueId(visit.id),day,visit})));
  for (const {venue,day,visit} of selected) {
    if (visit.locked || selected.filter(v => v.venue === venue).length !== 1) continue;
    const origins = prior.filter(v => v.venue === venue);
    if (origins.length !== 1) continue;
    const {day:origin,stop} = origins[0];
    const from = days.find(d => d.day === origin.day);
    const toBefore = before.days.find(d => d.day === day.day);
    if (!from || from === day || !toBefore || stop.manual ||
        origin.lockedIds?.some(id => venueId(id) === venue)) continue;
    const oldArrival = origin.metrics.arrival, arrival = from.current.metrics.arrival;
    const wait = toBefore.metrics.waitingMinutes, remaining = day.current.metrics.waitingMinutes;
    const target = from.selected[0]?.evidence?.target;
    const facts: string[] = [];
    if (oldArrival != null && arrival != null && arrival < oldArrival) {
      facts.push('Day ' + from.day + ' arrival is ' + (oldArrival-arrival) + ' min earlier (' +
        clock(oldArrival) + ' to ' + clock(arrival) + ').');
      if (typeof target === 'number' && arrival <= target && target < oldArrival)
        facts.push('This restores the arrival margin before the ' + clock(target) + ' target.');
    }
    if (wait > remaining) facts.push('Day ' + day.day + ' waiting time falls from ' + wait + ' to ' + remaining + ' min.');
    const end = day.current.metrics.arrival;
    if (end != null && end === toBefore.metrics.arrival)
      facts.push('Day ' + day.day + ' arrival stays at ' + clock(end) + '.');
    const toTarget = visit.evidence?.target;
    const meetsTargets = typeof target === 'number' && arrival != null && arrival <= target &&
      typeof toTarget === 'number' && end != null && end <= toTarget;
    const basis = 'Moved from Day ' + from.day + ' to Day ' + day.day +
      (meetsTargets ? ' because the visit fits the new day and both routes meet their arrival targets.'
        : ' in the revised schedule.');
    const reason = [basis,...facts].join(' ');
    visit.source = 'moved';
    visit.reason = reason + (visit.evidence?.facts ?? '');
    visit.evidence = {...visit.evidence,basis:'Kept the visit previously moved from Day ' + from.day + '.',
      movement:{from:from.day,to:day.day,oldArrival,arrival,wait,remaining}};
    const omitted = from.rejected.find(r => venueId(r.id) === venue);
    if (omitted) {
      omitted.reason = reason;
      omitted.reasonCode = 'MOVED';
      omitted.evidence = {...omitted.evidence, fromDay:from.day,toDay:day.day};
    }
    else from.rejected.push({id:stop.hotspotId!,name:stop.name,reason,reasonCode:'MOVED',evidence:{fromDay:from.day,toDay:day.day}});
  }
}

// A scoped edit does not discover road-corridor candidates on other dates.
// Retain their recorded decisions only for the exact same schedule and run.
async function unchangedDecisions(tx: Tx, rows: Row[], before: SelectionSnapshot | null,
  after: SelectionSnapshot, input: SelectionInput) {
  const keep = new Map<number,{record:SelectionDay; refreshLinks:boolean}>();
  if (!before || !input.regeneratedDays || input.source !== 'whole-trip' ||
      before.quote !== after.quote || before.planId !== after.planId) return keep;
  const untouched = after.days.filter(d => !input.regeneratedDays!.includes(d.day));
  if (!untouched.length) return keep;
  const where = {kind:'selection',scope:after.quote,request:{path:'$.planId',equals:after.planId}};
  const visits = rows.filter(r => r.item_type === 4 && r.hotspot_ID > 0);
  const ids = new Set(visits.flatMap(r => r.selection_run_id ? [r.selection_run_id] : []));
  const runs = await tx.dvi_destination_planning_runs.findMany({where:{...where,id:{in:[...ids]}},select:{id:true,result:true}});
  const latest = untouched.some(d => !visits.some(r => r.itinerary_route_ID === d.routeId))
    ? await savedSelectionRun(tx,after.quote,after.planId) : null;
  for (const current of untouched) {
    const active = visits.filter(r => r.itinerary_route_ID === current.routeId);
    const run = active.length ? runs.find(r => r.id === active[0].selection_run_id) : latest;
    const saved = (run?.result as unknown as SelectionResult | undefined)?.days?.find(d => d.day === current.day);
    if (!saved || saved.current.routeId !== current.routeId || saved.current.timelineKey !== current.timelineKey ||
        saved.current.metrics.marginMinutes !== current.metrics.marginMinutes || routeChanged(saved.current,current) ||
        active.length !== saved.selected.length || active.some((r,i) => r.selection_run_id !== run?.id ||
          r.hotspot_ID !== saved.selected[i].id || r.selection_reason !== saved.selected[i].reason ||
          r.selection_source !== saved.selected[i].source || !!r.selection_locked !== saved.selected[i].locked ||
          placeholder(saved.selected[i]))) continue;
    const elsewhere = (trip: SelectionSnapshot, id: number) => trip.days.find(d =>
      d.stops.some(s => s.kind === 'visit' && s.hotspotId && venueId(s.hotspotId) === venueId(id)))?.day;
    const rejected = saved.rejected.map(r => {
      const scheduled = elsewhere(after,r.id);
      if (scheduled === elsewhere(before,r.id)) return r;
      const refreshed = input.days.find(d => d.day === current.day)?.rejected.find(v => venueId(v.id) === venueId(r.id));
      if (scheduled) return {...r, reason:'Scheduled on Day ' + scheduled + '.', reasonCode:'OTHER_DAY',
        evidence:{day:current.day, scheduledDays:[scheduled]}};
      return refreshed ?? {id:r.id, name:r.name, reasonCode:'NOT_RECALCULATED',
        reason:'The other visit was removed. This date was not recalculated.'};
    });
    keep.set(current.day,{record:{day:current.day,current,selected:saved.selected,rejected},
      refreshLinks:rejected.some((r,i) => r !== saved.rejected[i])});
  }
  return keep;
}

// A local shortlist cannot establish whether a stop was omitted across the
// whole stay. Use only the final accepted placements for that reservation.
export function stayRejections(day: number, rejected: SelectionDay['rejected'],
  placements: {day:number; id:number}[]) {
  return rejected.map(row => {
    const destinations = [...new Set(placements.filter(p => p.day !== day && venueId(p.id) === venueId(row.id))
      .map(p => p.day))];
    if (!destinations.length || row.reason.startsWith('Moved to Day ')) return row;
    return {...row,reasonCode:'OTHER_DAY',evidence:{...row.evidence,scheduledDays:destinations},reason:'Scheduled on ' + destinations.map(n => 'Day ' + n).join(', ') + '.'};
  });
}

// Older V2 approvals used the day shortlist for other-day visits. Project
// only the evidence saved in the same run, never a later itinerary edit.
function savedRejections(saved: SelectionDay, result?: SelectionResult | null) {
  return result?.version === 'stay-v2' ? stayRejections(saved.day, saved.rejected,
    result.days.flatMap(d => d.selected.map(v => ({day:d.day,id:v.id})))) : saved.rejected;
}

/** Caller owns the transaction. Only final active visit rows receive provenance. */
export async function persistSelection(tx: Tx, planId: number, before: SelectionSnapshot | null, input: SelectionInput,
  allowedDays?: number[], acceptedVisits?: ReadonlyMap<string,string>) {
  const after = await captureSelection(tx, planId);
  if (!after) return null;
  const rows = await savedRows(tx, planId);
  const unchanged = await unchangedDecisions(tx,rows,before,after,input);
  const visits: { rowId: number; decision: Selected }[] = [];
  const days: SelectionDay[] = after.days.filter(d => !allowedDays || allowedDays.includes(d.day)).map(current => {
    const previous = before?.days.find(d => d.day === current.day);
    const evidence = input.days.find(d => d.day === current.day);
    const retained = unchanged.get(current.day);
    if (retained) {
      if (retained.refreshLinks) {
        const active = rows.filter(r => r.itinerary_route_ID === current.routeId && r.item_type === 4 && r.hotspot_ID > 0);
        retained.record.selected.forEach((decision,i) => visits.push({rowId:active[i].route_hotspot_ID,decision}));
      }
      return retained.record;
    }
    const selected = rows.filter(r => r.itinerary_route_ID === current.routeId && r.item_type === 4 && r.hotspot_ID > 0)
      .map(row => {
        const name = current.stops.find(s => s.hotspotId === row.hotspot_ID)?.name ?? 'Hotspot #' + row.hotspot_ID;
        const decision = selectionFor(row, name, evidence?.selected.find(s => s.id === row.hotspot_ID), input.source);
        if (decision.source === 'retained' && !decision.locked) {
          const accepted = acceptedVisits?.get(current.routeId + '/' + row.hotspot_ID);
          const prior = previous && before?.priorReasons?.get(previous.routeId + '/' + row.hotspot_ID);
          const basis = accepted ?? prior;
          if (basis) {
            decision.reason = basis + (decision.evidence?.facts ?? '');
            if (decision.evidence) decision.evidence = {...decision.evidence,basis};
          }
        }
        visits.push({ rowId: row.route_hotspot_ID, decision });
        return decision;
      });
    const rejected = evidence?.rejected.filter(r => !selected.some(s => s.id === r.id)).map(r => ({...r})) ?? [];
    return { day: current.day, current, selected, rejected, ...(routeChanged(previous,current) ? { previous } : {}) };
  });
  if (before && input.source === 'whole-trip') recordMoves(before,days);
  if (input.version === 'stay-v2') {
    const placements = after.days.flatMap(d => rows.filter(r => r.itinerary_route_ID === d.routeId &&
      r.item_type === 4 && r.hotspot_ID > 0).map(r => ({day:d.day,id:r.hotspot_ID})));
    for (const d of days) d.rejected = stayRejections(d.day,d.rejected,placements);
  }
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

const clock = (minute: number) => [Math.floor(minute / 60),minute % 60].map(n => String(n).padStart(2,'0')).join(':');

// Replays are separate evidence. Never rewrite a historical run, infer a
// choice from current opening hours or invoke the optimizer on a Learn read.
export function replayKey(runId: number, current: SelectionRoute, date: Date) {
  return approvalHash({runId, date:date.toISOString().slice(0,10), current});
}

const placeholder = (visit: Selected) => visit.reason.startsWith('Retained from the planned itinerary.');
function replayable(visit: Selected) {
  return visit.source === 'retained' && !visit.locked && placeholder(visit);
}

export function matchedReplayReasons(saved: SelectionDay, replay?: SelectionDay) {
  if (!replay || replay.day !== saved.day || replay.current?.timelineKey !== saved.current.timelineKey ||
      !Array.isArray(replay.current.stops) || !Array.isArray(replay.selected) ||
      replay.selected.length !== saved.selected.length ||
      approvalHash(replay.current.stops) !== approvalHash(saved.current.stops)) return;
  const stops = replay.current.stops.filter(s=>s.kind==='visit');
  if (!stops.length || stops.length !== saved.selected.length ||
      stops.some((s,i)=>s.manual || s.hotspotId !== saved.selected[i].id ||
        s.hotspotId !== replay.selected[i]?.id || !replayable(saved.selected[i]))) return;
  const reasons = replay.selected.map(stop=>stop.evidence?.basis);
  if (!reasons.every((basis,i): basis is string => typeof basis === 'string' && !!basis.trim() &&
      replay.selected[i].source === 'retained' && !replay.selected[i].locked &&
      typeof replay.selected[i].reason === 'string' && !placeholder(replay.selected[i]) && replay.selected[i].reason.startsWith(basis))) return;
  return reasons;
}

// Compare saved times with today's catalogue without presenting today's hours as historical evidence.
async function explainVisits(tx: Tx, selected: Selected[], rows: Row[], routeId: number, date: Date | null,
  origin?: {quote: string; runId: number; saved: SelectionDay}) {
  let replay: string[] | undefined;
  if (origin && date && selected.length && selected.every(replayable) &&
      rows.every(row=>row.item_type !== 4 || (!row.hotspot_plan_own_way && !row.selection_locked))) {
    const record = await tx.dvi_destination_planning_runs.findFirst({
      where:{kind:'selection-replay',scope:origin.quote,context_hash:replayKey(origin.runId,origin.saved.current,date)},
      orderBy:{id:'desc'},select:{result:true},
    });
    replay = matchedReplayReasons(origin.saved,record?.result as unknown as SelectionDay | undefined);
  }
  const visits = savedRouteStops({routeId, points: [], vias: [], route: {from:'',to:''}},rows)
    .filter(s => s.kind === 'visit');
  const ids = selected.map(v => v.id);
  const [venues,timings,verified] = date && ids.length ? await Promise.all([
    tx.dvi_hotspot_place.findMany({where:{hotspot_ID:{in:ids}},select:{hotspot_ID:true,hotspot_name:true,
      hotspot_location:true,hotspot_address:true}}),
    tx.dvi_hotspot_timing.findMany({where:{hotspot_ID:{in:ids},...active},
      orderBy:[{hotspot_timing_day:'asc'},{hotspot_start_time:'asc'},{hotspot_timing_ID:'asc'}]}),
    tx.dvi_hotspot_verified_hours.findMany({where:{hotspot_id:{in:ids},recheck_at:{gt:new Date()}}}),
  ]) : [[],[],[]];
  return selected.map((visit,i) => {
    const matches = visits.filter(s => s.hotspotId === visit.id);
    const stop = matches.length === 1 ? matches[0] : visits[i]?.hotspotId === visit.id ? visits[i] : undefined;
    const details: string[] = [];
    let fit: string | undefined;
    if (stop && stop.start != null && stop.end != null) {
      const {start,end} = stop;
      const minutes = (end-start+1440)%1440;
      details.push(clock(start) + '–' + clock(end) + (minutes ? ' (' + minutes + ' min)' : ''));
      const leg = stop.incoming;
      if (leg?.start != null && leg.end != null && leg.end <= start && leg.end >= leg.start) {
        const distance = leg.km != null && Number.isFinite(leg.km) ? ' / ' + leg.km + ' km' : '';
        details.push((leg.end-leg.start) + ' min drive' + distance);
        if (leg.end < start) details.push((start-leg.end) + ' min before the visit');
      }
      const venue = venues.find(v => v.hotspot_ID === visit.id);
      if (venue && date && end > start) {
        const dateKey = date.toISOString().slice(0,10);
        // The whole-trip planner also applies approved destination reviews. Keep the
        // effective windows with the decision so Learn evaluates the same schedule.
        const recorded = visit.evidence?.hours as {date:string; source:string;
          windows:{start:number;end:number;lastEntry?:number}[]} | undefined;
        const hours = recorded?.date === dateKey && Array.isArray(recorded.windows)
          ? {windows:recorded.windows,closed:recorded.source === 'closed'}
          : sightseeingOperatingWindows(venue,timings.filter(t => t.hotspot_ID === visit.id),
            dateKey,verified.find(v => v.hotspot_id === visit.id));
        const window = hours.windows.find(w => start >= w.start && end <= w.end && start <= (w.lastEntry ?? w.end));
        if (hours.closed || (!window && hours.windows.length)) {
          fit = 'The saved visit falls outside the available hours. Check the venue before confirming.';
        } else if (window) {
          const hoursLabel = clock(window.start) + '–' + clock(window.end);
          if (window.start === 0 && window.end === 1440) fit = 'The venue is listed as open all day.';
          else if (start === window.start) fit = 'The visit starts right at opening (' + hoursLabel + ').';
          else if (window.end === end) fit = 'The visit ends exactly at closing (' + hoursLabel + ').';
          else if (window.end - end <= 30) fit = 'The visit ends ' + (window.end-end) + ' min before closing at ' + clock(window.end) + '.';
          else fit = 'Fits the listed opening hours of ' + hoursLabel + '.';
        }
      }
    }
    const priority = visit.evidence?.priority;
    const detour = visit.evidence?.minimumDetour;
    if (typeof priority === 'number' && priority > 0 && priority < 9999) details.push('Priority ' + priority);
    if (typeof detour === 'number' && detour >= 0) details.push('Minimum detour ' + detour + ' min');
    const retained = placeholder(visit);
    const reason = replay?.[i] ?? (retained ? '' : visit.reason);
    const row = stop && rows.find(item => item.item_type === 4 && item.hotspot_ID === visit.id &&
      time(item.hotspot_start_time) === stop.start && time(item.hotspot_end_time) === stop.end);
    const admissionPending = savedVisitAdmissionPending(row?.selection_evidence, date);
    const nightDecision = row && savedNightVisitDecision(row.selection_evidence, date);
    return {...visit, reason, details, fit, originalReasonMissing: retained || !reason,
      ...(replay && {replayed:true}), ...(admissionPending && {admissionPending:true}),
      ...(nightDecision && {nightDecision})};
  });
}

// An older revision could rebuild a day without copying its decision rows. Only reuse
// evidence from the direct parent for the identical date, timeline, pins and manual flags.
async function inheritedDecisions(tx: Tx, planId: number, day: number, date: Date, rows: Row[], snapshot?: SelectionRoute) {
  const revision = await tx.dvi_itinerary_quote_revision.findUnique({where:{plan_id:planId},
    select:{parent_plan_id:true,original_plan_id:true,status:true}});
  if (!revision?.parent_plan_id || revision.status !== 'READY') return;
  const parent = await tx.dvi_itinerary_quote_revision.findUnique({where:{plan_id:revision.parent_plan_id},
    select:{plan_id:true,original_plan_id:true,quote_id:true,status:true}});
  if (!parent || parent.status !== 'READY' || parent.original_plan_id !== revision.original_plan_id) return;
  const previous = await tx.dvi_itinerary_route_details.findFirst({where:{itinerary_plan_ID:parent.plan_id,
    ...active,itinerary_route_date:date,no_of_days:day},select:{itinerary_route_ID:true}});
  if (!previous) return;
  const priorRows = await savedRows(tx,parent.plan_id,previous.itinerary_route_ID);
  const visits = priorRows.filter(r => r.item_type === 4 && r.hotspot_ID > 0);
  const id = visits[0]?.selection_run_id;
  if (!id || !visits.every(v => v.selection_run_id === id) || timelineKey(priorRows) !== timelineKey(rows)) return;
  const run = await tx.dvi_destination_planning_runs.findFirst({where:{id,kind:'selection',scope:parent.quote_id,
    request:{path:'$.planId',equals:parent.plan_id}},select:{result:true}});
  const result = run?.result as unknown as SelectionResult | undefined;
  const saved = result?.days.find(d => d.day === day &&
    d.current.routeId === previous.itinerary_route_ID && d.current.timelineKey === timelineKey(rows));
  if (!saved) return;
  const current = snapshot ?? (await captureSelection(tx,planId))?.days.find(d => d.day === day);
  if (!current || current.stops.length < 2 || routeChanged(saved.current,current) || saved.current.stops.length < 2 ||
      current.stops.some((stop,i) => !!stop.manual !== !!saved.current.stops[i]?.manual)) return;
  return {saved,quote:parent.quote_id,runId:id,source:result?.source,version:result?.version,
    rejected:savedRejections(saved,result),
    automatic:new Set(visits.filter(automaticVisit).map(row => row.hotspot_ID))};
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
    select: { itinerary_route_ID: true, route_end_time: true, itinerary_route_date: true } });
  if (!route) return;
  const rows = await savedRows(tx, planId, route.itinerary_route_ID);
  const visits = rows.filter(r => r.item_type === 4 && r.hotspot_ID > 0);
  const runId = visits[0]?.selection_run_id;
  const run = await savedSelectionRun(tx,plan.itinerary_quote_ID,planId,runId);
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
    return { runId: run.id, source: result.source, version: result.version, selected: await explainVisits(tx,saved.selected,rows,route.itinerary_route_ID,route.itinerary_route_date, {saved,quote:plan.itinerary_quote_ID, runId:run.id}), rejected: savedRejections(saved,result),
      metrics, ...(changed && { previousMetrics: saved.previous!.metrics }),
      history: [{ id: run.id, createdAt: run.created_at.toISOString(), changed }] };
  }
  const inherited = !runId && visits.length && route.itinerary_route_date && visits.every(v => !v.selection_run_id)
    ? await inheritedDecisions(tx,planId,day,route.itinerary_route_date,rows) : undefined;
  if (inherited) return {runId:null, source:'inherited', version:inherited.version ?? null, metrics, history:[], rejected:inherited.rejected,
    selected:await explainVisits(tx,inherited.saved.selected,rows,route.itinerary_route_ID,route.itinerary_route_date,inherited)};
  const names = await tx.dvi_hotspot_place.findMany({ where: { hotspot_ID: { in: visits.map(r => r.hotspot_ID) } },
    select: { hotspot_ID: true, hotspot_name: true } });
  const selected = visits.map(row => selectionFor(row,
    names.find(n => n.hotspot_ID === row.hotspot_ID)?.hotspot_name || 'Hotspot #' + row.hotspot_ID));
  const revision = await tx.dvi_itinerary_quote_revision.findUnique({ where: { plan_id: planId },
    select: { parent_plan_id: true, status: true } });
  const addedNight = revision?.status === 'READY' && revision.parent_plan_id && await tx.dvi_destination_planning_runs.findFirst({
    where: { kind: 'night-applied', scope: String(revision.parent_plan_id),
      AND: [{ result: { path: '$.child', equals: planId } }, { result: { path: '$.addedRoute', equals: route.itinerary_route_ID } }] },
    select: { id: true },
  });
  return { runId: null, source: 'saved', version: null,
    selected: await explainVisits(tx,selected,rows,route.itinerary_route_ID,route.itinerary_route_date), rejected: [], metrics, history: [],
    ...(addedNight && { nightRouteDecision: 'Added a day in the final overnight city before the revised departure.' }) };
}
