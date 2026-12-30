import { selectedNightInsertion, proposedNightRows } from './elastic-night-insertion';
import { approvedWallClock, type RebuildRows } from '../engines/helpers/approved-hotspot-rebuild';
import { admissionUnconfirmed, arrivalPolicy, dailyRoadEligibility, loadDailyRoadContext, validateDailyDraft } from './daily-optimization-scheduler';
import { bufferedRoadMinutes, sightseeingDriveMinutes } from './arrival-time-policy';
import { END, START, venueRef, type SavedDay } from './daily-optimization.types';
import type { ElasticPreviewDay, NightRoutePlan } from './elastic-contract';
import { cityKey } from './destination-intelligence.service';
import { elasticDayVariant, type ElasticPart } from './elastic-policy';
import { isTerminalLocation } from './same-city-cross-day-optimizer.shared';
import { venueKey } from './smart-add-remaining';
import type { RoadLeg } from './trip-advisor-road';

export const nightDate = (date: Date) => date.toISOString().slice(0, 10);
export const nextNightDate = (date: Date) => new Date(date.getTime() + 86_400_000);

export function nightPendingAdmissions(day: SavedDay, ids: readonly number[]) {
  return day.candidates.filter(place => ids.includes(place.id) && place.hours !== 'closed' &&
    !place.routingHold && admissionUnconfirmed(place))
    .map(place => ({ id: place.id, name: place.name, date: day.date }));
}

function pendingIds(day: SavedDay, ids: readonly number[]) {
  return new Set(nightPendingAdmissions(day, ids).map(place => place.id));
}

export function canMovePlanningDeparture(type: number, ...locations: (string | null)[]) {
  return type !== 2 && locations.every(location =>
    !isTerminalLocation(location) || /\bair\s*port\b/i.test(location ?? ''));
}

export function revisedAirportPickupFloor(day: SavedDay, previousArrival: number, rest: number) {
  const value = process.env.ELASTIC_HOTEL_EARLIEST_MINUTE;
  const floor = value?.trim() ? Number(value) : NaN;
  if (day.departureKind !== 'flight' || day.vehicle !== 'active' || day.fixed.length || day.vias.length || day.lunchStop ||
    !Number.isInteger(floor) || floor < 300 || floor >= day.start || !Number.isInteger(rest) || rest < 480 ||
    rest > 900 || !Number.isFinite(previousArrival)) return;
  const rested = Math.max(floor, previousArrival + rest - 1440);
  if (rested < day.start) return rested;
}

export function extendedRoutePlan(
  plan: Pick<dvi_itinerary_plan_details, 'trip_start_date_and_time' | 'trip_end_date_and_time' | 'no_of_nights' | 'no_of_days'>,
  rows: Pick<dvi_itinerary_route_details, 'itinerary_route_ID' | 'itinerary_route_date' | 'no_of_days' |
    'location_name' | 'next_visiting_location'>[],
  routeId: number,
): NightRoutePlan | undefined {
  const insertion = selectedNightInsertion(plan, rows, routeId, cityKey);
  if (!insertion || !plan.trip_end_date_and_time) return;
  const end = plan.trip_end_date_and_time;
  return { routes: proposedNightRows(rows, insertion), departureTime: end.getUTCHours() * 60 + end.getUTCMinutes() };
}

export function savedNightDay(day: SavedDay, original: RebuildRows): ElasticPreviewDay | null {
  const rows = original.timeline.filter(row => row.itinerary_route_ID === day.routeId && row.status === 1 && !row.deleted)
    .sort((a, b) => (a.hotspot_start_time?.getTime() ?? 0) - (b.hotspot_start_time?.getTime() ?? 0) ||
      (a.hotspot_end_time?.getTime() ?? 0) - (b.hotspot_end_time?.getTime() ?? 0) || a.hotspot_order - b.hotspot_order);
  if (!rows.length || day.saved.arrival === null || !rows[0].hotspot_start_time) return null;
  let cursor = approvedWallClock(rows[0].hotspot_start_time);
  const start = cursor;
  let drive = { start: cursor, km: 0, minutes: 0 };
  const stops: ElasticPreviewDay['stops'] = [];
  for (const row of rows) {
    if (!row.hotspot_start_time || !row.hotspot_end_time) return null;
    const from = approvedWallClock(row.hotspot_start_time), to = approvedWallClock(row.hotspot_end_time);
    if (from < cursor || to < from) return null;
    cursor = to;
    if (!row.allow_break_hours && [3, 5, 7].includes(row.item_type)) {
      const km = Number(row.hotspot_travelling_distance ?? 0);
      if (!Number.isFinite(km) || km < 0 || !row.hotspot_traveling_time) return null;
      drive.km += km;
      drive.minutes += approvedWallClock(row.hotspot_traveling_time);
    }
    const venue = row.item_type === 4 ? day.saved.stops.find(stop => stop.ref === venueRef(row.hotspot_ID)) : undefined;
    if (row.item_type === 4 && !venue) return null;
    const end = row.item_type === 6 || row.item_type === 7;
    if (!venue && !end && !row.allow_via_route) continue;
    stops.push({ id: venue ? row.hotspot_ID : null, name: venue?.name ??
      (end ? day.points.at(-1)?.name ?? day.route.to : row.via_location_name ?? 'Via stop'),
      kind: end ? 'end' : venue ? venue.kind : 'via', start: end ? to : from, end: to,
      departPrevious: drive.start, arrive: end ? to : from, km: drive.km, roadMinutes: drive.minutes });
    drive = { start: to, km: 0, minutes: 0 };
  }
  const arrival = stops.at(-1)?.end;
  if (stops.at(-1)?.kind !== 'end' || arrival == null || arrival > day.deadline) return null;
  return { date: day.date, day: day.day, routeId: day.routeId, start, arrival,
    target: arrivalPolicy(day).target, cutoff: day.deadline, waiting: 0, previousKm: day.saved.recordedKm,
    previousMinutes: day.saved.recordedDriveMinutes, pickup: day.points[0]?.name, destination: day.points.at(-1)?.name,
    roadKm: stops.reduce((total, stop) => total + stop.km, 0),
    roadMinutes: stops.reduce((total, stop) => total + (stop.roadMinutes ?? 0), 0), stops };
}

type EndpointChanges = { start: boolean; end: boolean };

export async function measureSavedNightEndpoints(day: SavedDay, changes: EndpointChanges, until: number) {
  const first = day.saved.stops[0]?.ref ?? END;
  const last = day.saved.stops.at(-1)?.ref ?? START;
  const refs = new Set([START, END, ...(changes.start ? [first] : []), ...(changes.end ? [last] : [])]);
  const { roads } = await loadDailyRoadContext({
    ...day, points: day.points.filter(point => refs.has(point.ref)), candidates: [],
  }, true, { stayGraph: 'auto', deadlineMs: until });
  const leg = (from: string, to: string) =>
    roads?.matrix[roads.refs.indexOf(from)]?.[roads.refs.indexOf(to)] ?? null;
  return {
    start: changes.start ? leg(START, first) : undefined,
    end: changes.end || (changes.start && first === END) ? leg(last, END) : undefined,
  };
}

type MeasuredEndpoints = { start?: RoadLeg | null; end?: RoadLeg | null };
type SavedTimelineRow = RebuildRows['timeline'][number];
const clock = (minute: number) => new Date(Date.UTC(1970, 0, 1, 0, minute));
const displayTime = (minute: number) => clock(minute).toISOString().slice(11, 16);
const measuredDrive = (leg: RoadLeg, minutes: number) => ({
  hotspot_travelling_distance: leg[1].toFixed(2),
  hotspot_traveling_time: clock(leg[0]),
  itinerary_travel_type_buffer_time: clock(minutes - leg[0]),
});

function retimeFirstNightVisit(day: SavedDay, rows: SavedTimelineRow[], first: SavedTimelineRow, arrival: number) {
  const stop = day.saved.stops[0];
  const index = rows.indexOf(first);
  const visit = rows[index + 1];
  const next = rows[index + 2];
  if (stop?.kind !== 'visit' || !visit?.hotspot_start_time || !visit.hotspot_end_time || !next?.hotspot_start_time ||
    visit.item_type !== 4 || visit.hotspot_ID !== first.hotspot_ID || visit.hotspot_plan_own_way === 1 ||
    day.fixed.some(value => value.id === visit.hotspot_ID) || !day.sightseeingAllowed) return;
  const place = day.candidates.find(candidate => candidate.id === visit.hotspot_ID);
  if (!place || place.bookedAdmission || place.routingHold || place.hours === 'closed' || place.hours === 'unknown') return;
  const start = approvedWallClock(visit.hotspot_start_time);
  const duration = approvedWallClock(visit.hotspot_end_time) - start;
  const finish = arrival + duration;
  if (duration <= 0 || arrival < start || finish > approvedWallClock(next.hotspot_start_time) ||
    !place.windows.some(window => arrival >= window.start && arrival <= (window.lastEntry ?? window.end) && finish <= window.end)) return;
  return { id: visit.route_hotspot_ID, data: { hotspot_start_time: clock(arrival), hotspot_end_time: clock(finish) } };
}

/** An unchanged date keeps its saved commitments and interior drives. Only the drives
 * that touch the newly selected hotel need fresh evidence. A movable first visit
 * can use an existing gap before the next saved commitment. */
export function planSavedNightEndpoints(day: SavedDay, original: RebuildRows['timeline'], measured: MeasuredEndpoints) {
  const rows = original.filter(row => row.status === 1 && !row.deleted)
    .sort((a, b) => approvedWallClock(a.hotspot_start_time) - approvedWallClock(b.hotspot_start_time) ||
      approvedWallClock(a.hotspot_end_time) - approvedWallClock(b.hotspot_end_time));
  const first = rows.find(row => [3, 5].includes(row.item_type) && !row.allow_break_hours);
  const final = rows.find(row => row.item_type === 5);
  const checkIn = rows.find(row => row.item_type === 6);
  const startName = day.points.find(point => point.ref === START)?.name ?? day.route.from;
  const endName = day.points.find(point => point.ref === END)?.name ?? day.route.to;
  const updates: { id: number; data: Partial<SavedTimelineRow> }[] = [];
  if (!first || !final || !checkIn || !first.hotspot_start_time || !first.hotspot_end_time ||
      !final.hotspot_start_time || !final.hotspot_end_time || !checkIn.hotspot_start_time ||
      approvedWallClock(final.hotspot_end_time) !== approvedWallClock(checkIn.hotspot_start_time) ||
      rows.at(-1) !== checkIn) {
    return { reason: 'The saved hotel drives or check-in time could not be matched.' };
  }
  if (measured.start !== undefined && first !== final) {
    const stop = day.saved.stops[0];
    const knownDestination = stop && (stop.kind === 'via' || stop.kind === 'lunch'
      ? first.allow_via_route === 1
      : stop.ref === venueRef(first.hotspot_ID));
    if (!measured.start || !knownDestination) {
      return { reason: `The drive from ${startName} to ${stop?.name ?? 'the first stop'} could not be verified.` };
    }
    const depart = approvedWallClock(first.hotspot_start_time);
    const allocated = approvedWallClock(first.hotspot_end_time) - depart;
    const required = sightseeingDriveMinutes(...measured.start);
    if (required > allocated) {
      const shifted = retimeFirstNightVisit(day, rows, first, depart + required);
      if (!shifted) {
        return { reason: `${startName} → ${stop.name} needs ${required} minutes with buffers, but its saved drive slot has ${allocated} minutes.` };
      }
      updates.push({ id: first.route_hotspot_ID, data: {
        ...measuredDrive(measured.start, required), hotspot_end_time: clock(depart + required),
      } }, shifted);
    } else {
      // Any unused time stays in the original drive slot, preserving the visit and waiting rows.
      updates.push({ id: first.route_hotspot_ID, data: measuredDrive(measured.start, allocated) });
    }
  }
  if (measured.end !== undefined) {
    if (!measured.end) return { reason: `The drive to ${endName} could not be verified.` };
    const depart = approvedWallClock(final.hotspot_start_time);
    const arrival = depart + bufferedRoadMinutes(measured.end[0], true);
    // An existing tight day may retain its original arrival. A hotel change cannot make it tighter.
    const target = Math.max(arrivalPolicy(day).target, approvedWallClock(final.hotspot_end_time));
    if (arrival > Math.min(target, day.deadline)) {
      const from = day.saved.stops.at(-1)?.name ?? startName;
      return { reason: `${from} → ${endName} arrives at ${displayTime(arrival)}, after the latest allowed arrival of ${displayTime(Math.min(target, day.deadline))}.` };
    }
    updates.push({ id: final.route_hotspot_ID, data: {
      ...measuredDrive(measured.end, arrival - depart), hotspot_end_time: clock(arrival),
    } }, { id: checkIn.route_hotspot_ID, data: { hotspot_start_time: clock(arrival), hotspot_end_time: clock(arrival) } });
  }
  return { updates };
}

export function makeExtraHotelDay(source: SavedDay, routeId: number, date: string, city: string, ids: number[]): SavedDay | null {
  const hotel = source.points.find(point => point.ref === END);
  if (!hotel?.point || !source.sightseeingAllowed) return null;
  const refs = new Set(ids.map(venueRef));
  const points = source.points.filter(point => refs.has(point.ref));
  if (points.length !== ids.length || points.some(point => !point.point)) return null;
  const { lunchStop: _savedLunch, lunchTime: _savedLunchTime, ...local } = source;
  return elasticDayVariant({
    ...local, routeId, day: source.day + 1, savedDate: date, date, route: { from: city, to: city },
    points: [{ ...hotel, ref: START }, ...points, hotel], candidates: source.candidates.filter(place => ids.includes(place.id)),
    arrival: null, departureKind: null, departure: null, approved: [], vias: [], fixed: [], blockers: [], warnings: [],
    saved: { stops: [], arrival: null, scheduledDriveMinutes: null, recordedDriveMinutes: null, recordedKm: null, discrepancies: [] },
  }, 480, 1200);
}

export function nightRouteCandidate(day: SavedDay, venue: number) {
  return day.candidates.find(candidate => venueKey(candidate.id) === venue &&
    candidate.membership.some(member => !member.includes('corridor')) && !candidate.routingHold && !candidate.bookedAdmission);
}

export async function chooseNightRoutes(
  extra: SavedDay, departure: SavedDay, departureOrder: number[], requests: number[], city: string, until: number,
  measure = measureNightDay,
  options: { dayTripIds?: ReadonlySet<number>; restMinutes?: number } = {},
): Promise<{ local: ElasticPart; final: ElasticPart } | { reason: string }> {
  const requested: { local?: number; final?: number; dayTrip?: number }[] = [];
  let alternatives = 0;
  for (const venue of requests) {
    const local = nightRouteCandidate(extra, venue);
    const final = nightRouteCandidate(departure, venue);
    if (local) {
      requested.push({ local: local.id });
    } else if (final) {
      const dayTrip = extra.candidates.find(candidate => venueKey(candidate.id) === venue &&
        options.dayTripIds?.has(candidate.id) && !candidate.routingHold && !candidate.bookedAdmission &&
        candidate.hours !== 'closed' && candidate.hours !== 'unknown');
      requested.push(dayTrip ? { local: dayTrip.id, final: final.id, dayTrip: 2 ** alternatives++ } : { final: final.id });
    } else {
      const name = extra.candidates.find(place => venueKey(place.id) === venue)?.name ??
        departure.candidates.find(place => venueKey(place.id) === venue)?.name;
      return { reason: `${name || 'A requested place'} needs verified location or admission details on the added hotel day or revised departure.` };
    }
  }
  const moveable = departureOrder.filter(id => nightRouteCandidate(extra, venueKey(id))?.id === id);
  const checks = new Map<string, ReturnType<typeof measure>>();
  function measured(day: SavedDay, order: number[]) {
    const key = `${day.date}:${order.join(',')}`;
    let check = checks.get(key);
    if (!check) {
      check = measure(day, order, until, pendingIds(day, order));
      checks.set(key, check);
    }
    return check;
  }
  let reason = 'The two revised days could not be measured in time. Check the quote again.';
  // Check requested day trips first. Keep every requested and saved visit
  // while trying other assignments, with as few saved visits moved as possible.
  for (let count = 0; count <= moveable.length && Date.now() < until; count++) {
    const moved = new Set(moveable.slice(0, count));
    for (let mask = 2 ** alternatives - 1; mask >= 0 && Date.now() < until; mask--) {
      const localOrder = [...moved];
      const finalOrder = departureOrder.filter(id => !moved.has(id));
      for (const place of requested) {
        if (place.local !== undefined && (place.dayTrip === undefined || (mask & place.dayTrip))) {
          localOrder.push(place.local);
        } else if (place.final !== undefined) finalOrder.push(place.final);
      }
      const added = makeExtraHotelDay(extra, departure.routeId, extra.date, city, localOrder);
      if (!added) {
        reason = 'The selected hotel or a place on the added day needs a verified map pin.';
        continue;
      }
      if (added.vehicle !== 'active' && added.vehicle !== 'own') {
        return { reason: 'A vehicle or confirmed own transport must be available on the added day.' };
      }
      const [local, final] = await Promise.all([
        measured(added, localOrder),
        measured({ ...departure, day: departure.day + 1 }, finalOrder),
      ]);
      if ('reason' in local) reason = `Added hotel day ${extra.date} · ${local.reason}`;
      else if ('reason' in final) reason = `Revised departure ${departure.date} · ${final.reason}`;
      else if (options.restMinutes !== undefined &&
          1440 + final.context.day.start - local.validation.proposed!.arrival < options.restMinutes) {
        reason = 'The revised dates do not leave the required rest before pickup or departure.';
      } else return { local, final };
    }
  }
  return { reason };
}

export async function redistributeLastHotelVisits(source: SavedDay, extra: SavedDay, local: ElasticPart,
  savedIds: number[], movableIds: number[], until: number, measure = measureNightDay) {
  const movable = new Set(movableIds);
  const candidates = savedIds.filter(id => movable.has(id) && extra.candidates.some(place =>
    place.id === id && place.membership.length && !place.routingHold && !place.bookedAdmission));
  // Keep the order within each day and prefer moving the fewest saved visits.
  const subsets = (from: number, left: number, prefix: number[]): number[][] => {
    if (!left) return [prefix];
    return candidates.slice(from, candidates.length - left + 1)
      .flatMap((id, index) => subsets(from + index + 1, left - 1, [...prefix, id]));
  };
  let checked = 0;
  for (let count = 1; count <= candidates.length; count++) {
    for (const moved of subsets(0, count, [])) {
      if (Date.now() >= until || ++checked > 24) return;
      const remaining = savedIds.filter(id => !moved.includes(id));
      const order = [...moved, ...local.actual];
      const added = makeExtraHotelDay(extra, local.context.day.routeId, extra.date, extra.route.to, order);
      if (!added) continue;
      const pending = added.candidates.filter(place => moved.includes(place.id) && admissionUnconfirmed(place));
      const refs = new Set([START, END, ...remaining.map(venueRef)]);
      const reduced = { ...source, points: source.points.filter(point => refs.has(point.ref)),
        candidates: source.candidates.filter(place => remaining.includes(place.id)) };
      const [prior, next] = await Promise.all([
        measure(reduced, remaining, until, pendingIds(reduced, remaining)),
        measure(added, order, until, pendingIds(added, order)),
      ]);
      if (!('reason' in prior) && !('reason' in next)) return { prior, local: next, moved, pending };
    }
  }
}

export async function measureNightDay(day: SavedDay, ids: number[], until: number,
  pendingAdmissionPreview: ReadonlySet<number> = pendingIds(day, ids), earliest = day.start,
  retryOrder = false): Promise<ElasticPart | { reason: string }> {
  const measured = await loadDailyRoadContext(day, true, { smartAdd: true, stayGraph: 'auto', deadlineMs: until });
  if (!measured.roads) return { reason: 'Road travel estimates are unavailable.' };
  let reason: string | undefined;
  const orders = [ids];
  // All retries use the same measured road matrix and the same arrival target.
  if (retryOrder && !day.fixed.length && !day.vias.length && !day.lunchStop && !day.timelineEdits?.length) {
    const seen = new Set([ids.join(',')]);
    const add = (next: number[]) => {
      const key = next.join(',');
      if (!seen.has(key) && orders.length < 96) { seen.add(key); orders.push(next); }
    };
    add([...ids].reverse());
    // Explore multiple relocations, not just a single moved visit.
    for (let k = 0; k < orders.length && orders.length < 96; k++) {
      for (let i = orders[k].length - 1; i >= 0 && orders.length < 96; i--) {
        for (let j = 0; j < ids.length && orders.length < 96; j++) {
          if (i === j) continue;
          const next = orders[k].slice();
          next.splice(j, 0, next.splice(i, 1)[0]);
          add(next);
        }
      }
    }
  }
  for (const order of orders) {
    if (order !== ids && Date.now() >= until) break;
    const manual = new Set(ids);

    for (let start = day.start; start >= earliest; start--) {
      if (start !== day.start && Date.now() >= until) break;
      const scheduled = start === day.start ? day : elasticDayVariant(day, start, day.deadline);
      const context = dailyRoadEligibility(scheduled, measured.roads, undefined, false, true, true, manual, pendingAdmissionPreview);
      const validation = validateDailyDraft(context, order.map(id => ({ id, preference: null })), manual, order === ids);
      const route = validation.proposed;
      if (route?.road && !validation.blockers.length && !validation.skipped.length && route.arrival <= validation.policy.target &&
        route.stops.filter(stop => stop.kind === 'visit').map(stop => stop.id).join() === order.join()) {
        return { context, validation, selected: order, actual: order, manual: order, originalStart: day.start, originalCutoff: day.deadline };
      }
      const skipped = validation.skipped[0];
      reason ??= validation.blockers[0] || (skipped && [
        day.candidates.find(venue => venue.id === skipped.id)?.name, skipped.reason,
      ].filter(Boolean).join(' · ')) || 'The route cannot preserve the required arrival margin and visit order.';
    }
  }
  return { reason: reason ?? 'The route could not be verified within the available time.' };
}
import type { dvi_itinerary_plan_details, dvi_itinerary_route_details } from '@prisma/client';
