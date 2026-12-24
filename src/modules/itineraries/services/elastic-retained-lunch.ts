import { approvedWallClock, type RebuildRows } from '../engines/helpers/approved-hotspot-rebuild';
import { fitLunchBeforeOpening, planFlexibleRouteLunch } from '../engines/helpers/timeline-flexible-lunch';
import { LUNCH_LABEL } from '../engines/helpers/timeline-lunch-policy';
import type { HotspotDetailRow } from '../engines/helpers/types';
import { admissionUnconfirmed, arrivalPolicy, scheduleMetrics } from './daily-optimization-scheduler';
import { END, START, venueRef } from './daily-optimization.types';
import type { ElasticDraft, ElasticPreviewInput } from './elastic-contract';
import type { ElasticPart } from './elastic-policy';
import { savedLunchVenue } from './en-route-lunch';
import { savedRouteStops } from './learn-route-map';
import type { prepareStay } from './smart-stay';
import { proposedSmartAddRoadShapes, type RoutedLeg } from './trip-advisor-road';
import { tripDay } from './whole-trip-policy';

type Stay = Awaited<ReturnType<typeof prepareStay>>;
type Row = RebuildRows['timeline'][number];
type Stop = NonNullable<ElasticPart['validation']['proposed']>['stops'][number];

export function canCheckRetainedLunch(draft: ElasticDraft, input: ElasticPreviewInput, routeId: number) {
  const confirmed = new Set(draft.confirmed);
  return input.mode === 'day' && draft.requests.length === confirmed.size &&
    draft.requests.every(request => confirmed.has(request.venueId)) && !draft.hours?.length &&
    !draft.order?.length && !Object.keys(draft.placements ?? {}).length &&
    !draft.timeline?.some(edit => edit.routeId === routeId);
}

/** Keep the saved row identities, including the ones linked to admissions and activities. */
export async function retainedLunch(stay: Stay, routeId: number, exact = false) {
  const route = stay.days.find(item => item.day.routeId === routeId);
  if (!route || route.protectedBy.length) return;
  const day = tripDay(route.day, stay.policy.rules);
  if (!day.lunch || day.lunchStop || day.departureKind || day.vehicle !== 'active') return;
  const original = stay.rows.timeline.filter(row => row.itinerary_route_ID === routeId);
  const active = original.filter(row => row.status === 1 && row.deleted === 0);
  const locked = new Set([
    ...day.fixed.map(visit => visit.id),
    ...stay.policy.controls.filter(control => control.route === routeId && control.locked).map(control => control.id),
  ]);
  const points = new Map(day.points.map(point => [point.ref, point.point]));
  const projectable = active.map(row => ({
    ...row, createdon: row.createdon ?? undefined, isConflict: row.is_conflict === 1,
  })) as HotspotDetailRow[];
  const opening = fitLunchBeforeOpening(projectable, (id, arrived, start, end) => {
    const candidate = day.candidates.find(item => item.id === id);
    return !!candidate && candidate.hours !== 'closed' && !candidate.routingHold &&
      !candidate.windows.some(window => window.start < start / 60 && window.end > arrived / 60) &&
      candidate.windows.some(window => window.start === start / 60 && window.end >= end / 60);
  });
  const proposal = opening?.rows ?? await planFlexibleRouteLunch(projectable, {
    point: id => points.get(venueRef(id)) ?? null,
    distanceLimit: stay.policy.rules.maxKm,
    canAdvance: (id, start, end) => {
      const visit = day.candidates.find(candidate => candidate.id === id);
      return !locked.has(id) && !!visit && visit.hours !== 'closed' && !visit.bookedAdmission && !visit.routingHold &&
        !admissionUnconfirmed(visit) && visit.windows.some(window => start / 60 >= window.start &&
          start / 60 <= (window.lastEntry ?? window.end) && end / 60 <= window.end);
    },
  });
  if (!proposal) return;
  const inbound = proposal.find(row => row.allow_via_route && savedLunchVenue(row.via_location_name));
  const venue = savedLunchVenue(inbound?.via_location_name);
  if (!opening && (!inbound || !venue)) return;
  const formerWait = active[active.findIndex(row => row.via_location_name === LUNCH_LABEL) - 1];
  if (!opening && !formerWait) return;
  const needsNewRow = proposal.length > active.length;
  const byId = new Map(active.map(row => [row.route_hotspot_ID, row]));
  const timeline: Row[] = [];
  for (const row of proposal) {
    const saved = row === inbound ? formerWait :
      'route_hotspot_ID' in row && typeof row.route_hotspot_ID === 'number' ? byId.get(row.route_hotspot_ID) : undefined;
    if (!saved) return;
    timeline.push({
      ...saved,
      route_hotspot_ID: row === inbound && needsNewRow ? 0 : saved.route_hotspot_ID,
      hotspot_order: row.hotspot_order,
      hotspot_ID: row.hotspot_ID ?? 0,
      hotspot_start_time: new Date(row.hotspot_start_time),
      hotspot_end_time: new Date(row.hotspot_end_time),
      hotspot_traveling_time: new Date(row.hotspot_traveling_time),
      itinerary_travel_type_buffer_time: new Date(row.itinerary_travel_type_buffer_time ?? saved.itinerary_travel_type_buffer_time),
      hotspot_travelling_distance: row.hotspot_travelling_distance ?? null,
      allow_break_hours: row.allow_break_hours ?? 0,
      allow_via_route: row.allow_via_route ?? 0,
      via_location_name: row.via_location_name ?? null,
    });
  }
  const checked = savedRouteStops(day, timeline);
  const stops: Stop[] = [];
  for (const stop of checked.slice(1)) {
    const leg = stop.incoming;
    if (leg?.start == null || leg.end == null || leg.km == null || stop.start == null || stop.end == null || !stop.point) return;
    const drive = timeline.find(row => [3, 5].includes(row.item_type) && !row.allow_break_hours &&
      approvedWallClock(row.hotspot_start_time) === leg.start && approvedWallClock(row.hotspot_end_time) === leg.end &&
      Number(row.hotspot_travelling_distance) === leg.km);
    const ref = stop.hotspotId ? venueRef(stop.hotspotId) : stop.kind === 'lunch' ? venue?.ref :
      stop.kind === 'end' ? END : day.vias.find(point => point.name === stop.name)?.ref;
    if (!drive || !ref || stop.kind === 'start') return;
    stops.push({
      ref, name: stop.name, kind: stop.kind, id: stop.hotspotId, km: leg.km,
      start: stop.start, end: stop.end, departPrevious: leg.start, arrive: leg.end,
      roadMinutes: approvedWallClock(drive.hotspot_traveling_time),
      bufferedDriveMinutes: leg.end - leg.start, fallback: false,
    });
  }
  const meal = opening?.lunch ?? stops.find(stop => stop.kind === 'lunch');
  const terminal = stops.at(-1);
  const checkIn = timeline.find(row => row.item_type === 6);
  const policy = arrivalPolicy(day);
  if (!meal || terminal?.ref !== END || !checkIn || terminal.end !== approvedWallClock(checkIn.hotspot_start_time) ||
      (opening ? terminal.end !== day.saved.arrival || terminal.end > day.deadline : terminal.end > policy.target) ||
      checked[0]?.point == null || stops[0]?.departPrevious !== day.start) return;
  const arrival = terminal.end;
  const road = {
    minutes: stops.reduce((sum, stop) => sum + stop.roadMinutes, 0),
    km: Math.round(stops.reduce((sum, stop) => sum + stop.km, 0) * 10) / 10,
  };
  const lunch = { start: meal.start, end: meal.end };
  const part: ElasticPart = {
    context: { day: venue ? { ...day, points: [...day.points, venue], lunchStop: venue } : day, roads: null, eligible: [], ineligible: [] },
    selected: [], manual: [], actual: stops.flatMap(stop => stop.id ? [stop.id] : []),
    originalStart: day.start, originalCutoff: day.deadline,
    validation: {
      status: 'verified', policy, requested: [], placed: [], skipped: [], blockers: [], warnings: day.warnings,
      admission: [], lunchComparison: null, direct: null, saved: { ...day.saved, road: null },
      proposed: { arrival, stops, road, lunch, ...scheduleMetrics(day, stops, arrival, policy.target, lunch) },
    },
  };
  let legs: RoutedLeg[] | null = null;
  if (exact) {
    const request: typeof fetch = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(4500) });
    legs = await proposedSmartAddRoadShapes(checked.map(stop => stop.point), request, route.graph);
    if (!legs || legs.length !== stops.length) return;
    if (!opening) {
      const mealIndex = stops.findIndex(stop => stop.kind === 'lunch');
      if (![mealIndex, mealIndex + 1].every(index =>
        legs?.[index].minutes === stops[index].roadMinutes && legs?.[index].km === stops[index].km)) return;
    }
  }
  return {
    part, legs, lunchInOpeningWait: !!opening,
    planned: {
      timeline: [...original.filter(row => row.status !== 1 || row.deleted !== 0),
        ...timeline.map(row => row.route_hotspot_ID ? row : { ...row, route_hotspot_ID: undefined })],
      parking: stay.rows.parking.filter(row => row.itinerary_route_ID === routeId),
      entries: stay.rows.entries.filter(row => row.itinerary_route_id === routeId),
    },
  };
}
