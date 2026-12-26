import { timingValue } from './elastic-timeline';
import { arrivalMarginMinutes, bufferedRoadMinutes, sightseeingDriveMinutes } from './arrival-time-policy';
import { flexibleLunchWindow, LUNCH_DURATION_MINUTES, LUNCH_END_SECONDS, LUNCH_START_SECONDS } from '../engines/helpers/timeline-lunch-policy';
import { TimelineOperatingHoursService, type TimingMap } from '../engines/helpers/timeline-operating-hours.service';
import { TimelineSlotPolicyService } from '../engines/helpers/timeline-slot-policy.service';
import { secondsToTime } from '../engines/helpers/time.helper';
import { visitOptions } from './automatic-hotspot-preview.optimizer';
import { END, MAX_DRAFT_STOPS, START, venueRef, type DraftRoadContext, type DraftRoads, type DraftStop, type EligibleStop, type FixedStop, type SavedDay } from './daily-optimization.types';
import { visitsRepeatVenue } from './sightseeing-venue-identity';
import { lunchAtVenue, lunchVenueCandidates, measuredLunchDays, measuredLunchLeg } from './en-route-lunch';
import { stayRoadGraphs, tripAdvisorRoadTable, type RoadLeg } from './trip-advisor-road';

const slots = new TimelineSlotPolicyService();
const hours = new TimelineOperatingHoursService();
const defaultLunch = { start: LUNCH_START_SECONDS / 60, end: LUNCH_END_SECONDS / 60 };
type LunchInterval = NonNullable<SavedDay['lunchTime']>;
const reservedLunch = (day: SavedDay): LunchInterval | false => day.lunch && (day.lunchTime ?? defaultLunch);
const lunchOverlap = (meal: LunchInterval | false, start: number, end: number) =>
  meal && end > start && start < meal.end && end > meal.start;
const roadCache = new Map<string, { expires: number; matrix: (RoadLeg | null)[][] }>();
const pendingRoads = new Map<string, ReturnType<typeof tripAdvisorRoadTable>>();

export async function loadDailyRoadContext(day: SavedDay, fresh = false,
  options?: { explainDetoursFor?: number; manualDetour?: boolean; smartAdd?: boolean; explainAll?: boolean; stayGraph?: string; deadlineMs?: number }) {
  const heldRefs = new Set(day.candidates.filter(candidate => candidate.routingHold).map(candidate => venueRef(candidate.id)));
  const lunchOptions = lunchVenueCandidates(day);
  const routePoints = [...day.points, ...lunchOptions];
  const points = routePoints.flatMap(item => item.point && !heldRefs.has(item.ref) ? [{ ref: item.ref, point: item.point }] : []);
  const coordinates = points.map(item => item.point);
  const requiredRefs = options?.smartAdd ? new Set([START, END,
    ...[...day.vias, ...day.fixed, ...day.saved.stops].map(stop => stop.ref)]) : undefined;
  const lunchRefs = new Set(lunchOptions.map(point => point.ref));
  const optionalIndexes = points.flatMap((point, index) =>
    lunchRefs.has(point.ref) || (requiredRefs && !requiredRefs.has(point.ref)) ? [index] : []);
  if (options?.stayGraph) {
    // Deduplicate only the matrix request. Keep every physical stop and reference.
    // A shared coordinate is mandatory if any one of its stops is mandatory.
    const groups = new Map<string, number>();
    const unique: typeof coordinates = [];
    let positions = coordinates.map(point => {
      const key = point.lon.toFixed(6) + ',' + point.lat.toFixed(6);
      if (!groups.has(key)) { groups.set(key, unique.length); unique.push(point); }
      return groups.get(key)!;
    });
    // A single point cannot be snapped by the table endpoint.
    if (unique.length === 1 && coordinates.length > 1) {
      positions = positions.map((_,i) => i ? 1 : 0);
      unique.push(unique[0]);
    }
    const mandatory = new Set(positions.filter((_, i) => !optionalIndexes.includes(i)));
    const optional = unique.flatMap((_,i) => mandatory.has(i) ? [] : [i]);
    const graphs = options.stayGraph === 'auto' ? stayRoadGraphs() : [options.stayGraph];
    for (const graph of graphs) {
      const remaining = (options.deadlineMs ?? Infinity) - Date.now();
      if (remaining <= 0) break;
      const key = JSON.stringify([graph, unique, optional]);
      const request: typeof fetch = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(
        Math.max(1, Math.min(4200,(options.deadlineMs ?? Infinity) - Date.now()))) });
      const table = await readTable(key, () => tripAdvisorRoadTable(unique, request, 2_000, false, new Set(optional), graph), fresh);
      if (!table) continue;
      const matrix = positions.map(i => positions.map(j => table[i][j]));
      return dailyRoadEligibility(day, {refs:points.map(p => p.ref), matrix, graph},
        options.explainDetoursFor, options.manualDetour, options.smartAdd, options.explainAll);
    }
    return dailyRoadEligibility(day,null,options.explainDetoursFor,options.manualDetour,options.smartAdd,options.explainAll);
  }
  const key = JSON.stringify([process.env.ROUTE_OPT_OSRM_TABLE_URL, process.env.OSRM_BASE_URL, coordinates, optionalIndexes]);
  const matrix = await readTable(key, () => tripAdvisorRoadTable(coordinates, undefined, 2_000, false,
    optionalIndexes.length ? new Set(optionalIndexes) : undefined), fresh);
  return dailyRoadEligibility(day, matrix ? { refs: points.map(item => item.ref), matrix } : null,
    options?.explainDetoursFor, options?.manualDetour, options?.smartAdd, options?.explainAll);
}

async function readTable(key: string, load: () => ReturnType<typeof tripAdvisorRoadTable>, fresh: boolean) {
  const cached = roadCache.get(key);
  let matrix: (RoadLeg | null)[][] | null = null;
  if (!fresh && cached && cached.expires > Date.now()) matrix = cached.matrix;
  if (!matrix) {
    const pending = fresh ? undefined : pendingRoads.get(key);
    const request = pending ?? load();
    if (!pending && !fresh) pendingRoads.set(key, request);
    try {
      matrix = await request;
      if (!fresh && !pending && matrix?.some((row, i) => row.some((leg, j) => i !== j && leg))) {
        roadCache.delete(key);
        roadCache.set(key, { matrix, expires: Date.now() + 120_000 });
        if (roadCache.size > 64) roadCache.delete(roadCache.keys().next().value!);
      }
    } finally {
      if (!pending && !fresh) pendingRoads.delete(key);
    }
  }
  return matrix;
}

export function arrivalPolicy(day: SavedDay) {
  const terminal = day.points.find(point => point.ref === END)?.name ?? day.route.to;
  const kind = day.departureKind === 'flight' ? (/\bdomestic\b/i.test(terminal) ? 'domestic' : 'international') :
    day.departureKind === 'train' ? 'rail' : day.departureKind === 'road' ? 'road' : 'hotel';
  const minutes = arrivalMarginMinutes(kind);
  return { kind, minutes, target: day.deadline - minutes };
}

export function admissionUnconfirmed(candidate: DraftRoadContext['day']['candidates'][number]) {
  return !candidate.bookedAdmission && (candidate.hours === 'admission-unverified' ||
    /\b(jeep ride|zipline|elephant ride)\b/i.test(candidate.name) ||
    (process.env.DVI_DAILY_ADMISSION_REQUIRED_IDS ?? '').split(',').some(id => id.trim() === String(candidate.id)));
}

function lookup(roads: DraftRoads) {
  const index = new Map(roads?.refs.map((ref, i) => [ref, i]));
  return (from: string, to: string): RoadLeg | null => {
    if (!roads) return null;
    const i = index.get(from), j = index.get(to);
    return i === undefined || j === undefined ? null : roads.matrix[i]?.[j] ?? null;
  };
}

function roadTotal(travel: ReturnType<typeof lookup>, refs: string[]) {
  let minutes = 0, km = 0;
  for (let i = 1; i < refs.length; i++) {
    const leg = travel(refs[i - 1], refs[i]);
    if (!leg) return null;
    minutes += leg[0];
    km += leg[1];
  }
  return { minutes, km: Math.round(km * 10) / 10 };
}

type Detour = { index: number; minutes: number; km: number };
type MissingRoadLeg = [from: string, to: string];

function quickestDetour(detours: Detour[]) {
  return [...detours].sort((a, b) => a.minutes - b.minutes || a.km - b.km)[0];
}

function explainDetourRejection(day: SavedDay, measured: Detour[], limits: { minutes: number; km: number },
  missing: MissingRoadLeg | undefined) {
  const reasons: string[] = [];
  const best = quickestDetour(measured);
  if (best) {
    reasons.push(`The quickest measured detour adds ${best.minutes} min (limit ${limits.minutes} min) and ${best.km} km (limit ${limits.km} km).`);
  }
  if (missing) {
    const [from, to] = missing.map(ref => day.points.find(point => point.ref === ref)?.name);
    reasons.push(from && to
      ? `Road data is missing for the leg from ${from} to ${to}.`
      : 'Road data is missing for at least one leg needed to check this insertion.');
  }
  return reasons.join(' ');
}

export function dailyRoadEligibility(day: SavedDay, roads: DraftRoads, explainDetoursFor?: number, manualDetour = false,
  preserveSavedDetours = false, explainAll = false, manualVenueIds?: ReadonlySet<number>,
  pendingAdmissionPreview?: ReadonlySet<number>): DraftRoadContext {
  let detour: DraftRoadContext['detour'];
  const travel = lookup(roads);
  const anchors = [START, ...day.vias.map(via => via.ref), END];
  const eligible: EligibleStop[] = [];
  const ineligible: DraftRoadContext['ineligible'] = [];
  const fixed = new Set(day.fixed.map(stop => stop.id));
  const savedVisits = new Set(preserveSavedDetours
    ? day.saved.stops.filter(stop => stop.kind === 'visit').map(stop => stop.ref) : []);
  const roadWindow = roadTotal(travel, anchors);
  const limits = (roadWindow?.km ?? Infinity) <= 65 ? { minutes: 70, km: 45 } : { minutes: 40, km: 25 };
  for (const original of day.candidates) {
    const requestedDuration = timingValue(day, venueRef(original.id), 'visit-duration');
    const candidate = requestedDuration === undefined || original.bookedAdmission || original.admissionStart !== undefined ||
      original.routingHold ? original : { ...original, duration: requestedDuration };
    if (fixed.has(candidate.id)) continue;
    const needsAdmission = candidate.hours !== 'closed' && admissionUnconfirmed(candidate);
    const reason = candidate.venueScheduledElsewhere && !candidate.explicitVenueRepeat ? 'This physical attraction is already on the itinerary.' :
      candidate.routingHold ? 'Venue entrance coordinates need review before routing.' :
      candidate.hours === 'closed' ? 'Closed on this date.' :
      needsAdmission && !pendingAdmissionPreview?.has(candidate.id) ? 'The session or admission needs separate confirmation.' :
      candidate.hours === 'unknown' ? 'Opening hours are unknown.' :
      !candidate.duration ? 'Visit duration is missing.' :
      day.vehicle === 'unavailable' || day.vehicle === 'standby' ? 'No available vehicle for sightseeing.' :
      !day.sightseeingAllowed ? 'The saved day excludes sightseeing.' : '';
    const shopping = slots.evaluateShoppingDayWindow({ hotspotType: candidate.type, isArrivalDay: day.day === 1,
      isDepartureDay: day.departureKind != null, arrivalTimeSeconds: day.arrival === null ? null : day.arrival * 60,
      departureTimeSeconds: day.departure === null ? null : day.departure * 60,
      availableFromSeconds: day.start * 60, availableUntilSeconds: day.deadline * 60 });
    if (reason || !shopping.allowed) {
      ineligible.push({ id: candidate.id, name: candidate.name,
        reason: reason || 'DVi shopping-day time limits do not allow this visit.', ...(needsAdmission && { admissionUnconfirmed: true }) });
      continue;
    }
    const ref = venueRef(candidate.id);
    let missingRoadLeg: MissingRoadLeg | undefined;
    const measuredDetours = anchors.slice(1).flatMap((to, i) => {
      const from = anchors[i];
      const before = travel(from, ref), after = travel(ref, to), direct = travel(from, to);
      if (!before || !after || !direct) {
        missingRoadLeg ??= !before ? [from, ref] : !after ? [ref, to] : [from, to];
        return [];
      }
      return [{ index: i, minutes: Math.max(0, before[0] + after[0] - direct[0]),
        km: Math.max(0, Math.round((before[1] + after[1] - direct[1]) * 10) / 10) }];
    });
    // Smart Add retains the existing route through saved visits even when they exceed the cap for additions.
    const detours = savedVisits.has(ref) ? measuredDetours :
      measuredDetours.filter(leg => leg.minutes <= limits.minutes && leg.km <= limits.km);
    // A manually selected addition can exceed the cap when all relevant legs are measured.
    const explicitManual = manualVenueIds?.has(candidate.id);
    const exception = manualDetour && candidate.id === explainDetoursFor && !missingRoadLeg && !detours.length
      ? quickestDetour(measuredDetours) : undefined;
    if (explicitManual) {
      // Each phase still has to have both driving legs and a measured bypass.
      detours.splice(0, detours.length, ...measuredDetours);
    }
    if (exception) detours.push(exception);
    if (!detours.length) {
      let reason = 'Road travel is unavailable.';
      if (roads || explainAll) {
        reason = explainAll || candidate.id === explainDetoursFor
          ? explainDetourRejection(day, measuredDetours, limits, missingRoadLeg)
          : 'There is no routed insertion within the day’s detour limits.';
      }
      ineligible.push({ id: candidate.id, name: candidate.name, reason,
        ...(roads && (candidate.id === explainDetoursFor || explicitManual) && missingRoadLeg && { missingRoadLeg: true }) });
      continue;
    }
    const earliest = Math.round(shopping.schedulingStartSeconds / 60);
    const windows = candidate.windows.filter(window => !window.fixed || candidate.admissionStart === undefined ||
      window.start === candidate.admissionStart).map(window => ({
        ...window, start: Math.max(window.start, earliest, candidate.admissionStart ?? 0),
        ...(candidate.admissionStart !== undefined && { lastEntry: Math.min(window.lastEntry ?? window.end, candidate.admissionStart) }),
      }))
      .filter(window => window.end > window.start && (window.lastEntry === undefined || window.lastEntry >= window.start));
    if (!windows.some(window => window.end - window.start >= candidate.duration!)) {
      ineligible.push({ id: candidate.id, name: candidate.name,
        reason: candidate.admissionStart === undefined ? 'No opening window fits the full visit duration.' :
          'The confirmed entry time is outside an opening window that can hold the full visit.' });
      continue;
    }
    const best = quickestDetour(detours);
    if (exception) detour = { minutes: best.minutes, km: best.km, limitMinutes: limits.minutes, limitKm: limits.km };
    eligible.push({ ...candidate, windows, legs: detours.map(d => d.index), detourMinutes: best.minutes, detourKm: best.km });
  }
  return { day, roads, eligible, ineligible, ...(detour && { detour }) };
}

type DraftVisit = { ref: string; name: string; kind: 'visit' | 'fixed' | 'via' | 'lunch' | 'end';
  id: number | null; departPrevious: number; arrive: number; start: number; end: number;
  roadMinutes: number; bufferedDriveMinutes: number; km: number; fallback: boolean };
type State = { ref: string; time: number; next: number; anchor: number; via: number; fallbacks: number; visits: DraftVisit[]; additions?: number; lunched?: boolean; lunchFrom?: string };

function timedLeg(leg: RoadLeg, at: number, final: boolean, lunch: LunchInterval | false) {
  const [roadMinutes, km] = leg;
  // Match the buffered planning allowance and protected lunch used by DVi's hotspot preview.
  const bufferedDriveMinutes = final ? bufferedRoadMinutes(roadMinutes, true) : sightseeingDriveMinutes(roadMinutes, km);
  const departPrevious = lunch && lunchOverlap(lunch, at, at + bufferedDriveMinutes)
    ? lunch.end : at;
  return { departPrevious, arrive: departPrevious + bufferedDriveMinutes, roadMinutes, bufferedDriveMinutes, km };
}

/** Illustration only. A skipped visit must never disappear from a failed detour preview.
 * Keep this separate from the validated draft used for review and persistence. */
export function illustrateManualDetour(context: DraftRoadContext, selected: number) {
  if (!context.detour) return;
  const attempt = measureSavedInsertion(context, selected);
  return attempt && illustrateSavedInsertion(context, attempt.path);
}

/** Cheapest measured insertion between adjacent saved stops, with required vias in order. */
export function measureSavedInsertion(context: DraftRoadContext, selected: number) {
  const { day, roads } = context;
  const candidate = context.eligible.find(item => item.id === selected);
  if (!candidate || !roads || day.blockers.length) return;
  const travel = lookup(roads);
  const saved = day.saved.stops;
  if (saved.filter(stop => stop.kind === 'via').map(stop => stop.ref).join() !== day.vias.map(v => v.ref).join() ||
      day.fixed.some(fixed => !saved.some(stop => stop.ref === fixed.ref))) return;
  const ref = venueRef(selected);
  const path = [START, ...saved.map(item => item.ref), END];
  let phase = 0;
  const positions = path.slice(1).flatMap((to, index) => {
    const allowed = candidate.legs.includes(phase);
    if (saved[index]?.kind === 'via') phase++;
    if (!allowed) return [];
    const direct = travel(path[index], to), before = travel(path[index], ref), after = travel(ref, to);
    if (!direct || !before || !after) return [];
    return [{ index, minutes: before[0] + after[0] - direct[0], km: before[1] + after[1] - direct[1] }];
  });
  const position = quickestDetour(positions);
  if (!position) return;
  path.splice(position.index + 1, 0, ref);
  return { path, ...position };
}

function illustrateSavedInsertion(context: DraftRoadContext, path: readonly string[]) {
  const { day, roads } = context;
  const fixedLunch = !day.lunchStop && reservedLunch(day);
  const travel = lookup(roads);
  type Row = { kind: string; name: string; start: number; end: number; km: number | null;
    hotspotId?: number; openingWindows?: EligibleStop['windows']; conflict?: string };
  const rows: Row[] = [];
  let at = day.start;
  const waitUntil = (end: number) => {
    if (fixedLunch && at <= fixedLunch.start && end >= fixedLunch.end) {
      if (at < fixedLunch.start) rows.push({ kind: 'Wait', name: 'Waiting', start: at, end: fixedLunch.start, km: null });
      rows.push({ kind: 'Lunch', name: 'Lunch Break', start: fixedLunch.start, end: fixedLunch.end, km: null });
      at = fixedLunch.end;
    }
    if (at < end) rows.push({ kind: 'Wait', name: 'Waiting', start: at, end, km: null });
    at = end;
  };
  rows.push({ kind: 'Start', name: day.points.find(p => p.ref === START)?.name ?? day.route.from, start: at, end: at, km: null });
  for (const [i, to] of path.slice(1).entries()) {
    const leg = travel(path[i], to);
    if (!leg) return;
    const name = day.points.find(p => p.ref === to)?.name ?? day.route.to;
    const drive = timedLeg(leg, at, to === END, fixedLunch);
    waitUntil(drive.departPrevious);
    rows.push({ kind: 'Drive', name, start: at, end: drive.arrive, km: drive.km });
    at = drive.arrive;
    if (to === day.lunchStop?.ref) {
      const lunch = lunchAtVenue(day, at);
      if (!lunch) return;
      waitUntil(lunch.start);
      rows.push({ kind: 'Lunch', name, ...lunch, km: null });
      at = lunch.end;
      continue;
    }
    if (to === END || day.vias.some(v => v.ref === to)) {
      const late = at - arrivalPolicy(day).target;
      rows.push({ kind: 'Arrival', name, start: at, end: at, km: null,
        ...(to === END && late > 0 && { conflict: `${late} min past target` }) });
      continue;
    }
    const id = Number(to.slice(1));
    const fixed = day.fixed.find(item => item.ref === to);
    const original = day.candidates.find(item => item.id === id);
    const venue = context.eligible.find(item => item.id === id) ?? original;
    const duration = fixed ? fixed.end - fixed.start : venue?.duration;
    if (!venue || !duration) return;
    const slot = fixed ?? visitOptions({ ...venue, duration, preference: undefined, phase: 0 }, at, fixedLunch)
      .filter(v => venue.admissionStart === undefined || v.start === venue.admissionStart).sort((a, b) => a.start - b.start)[0];
    const conflict = !slot ? 'No valid visit window' : at > slot.start ? `${at - slot.start} min late` : undefined;
    let start = Math.max(at, slot?.start ?? at);
    if (!slot && fixedLunch && lunchOverlap(fixedLunch, start, start + duration)) start = fixedLunch.end;
    waitUntil(start);
    at += slot ? slot.end - slot.start : duration;
    // Eligible windows can be shortened by pickup, shopping or reservation rules.
    rows.push({ kind: 'Visit', name: venue.name, start, end: at, km: null, hotspotId: id, openingWindows: original?.windows, conflict });
  }
  return rows;
}

/** Check only the changed edge, using the saved time at either end. */
export function timeSavedInsertion(context: DraftRoadContext, selected: number,
  position: NonNullable<ReturnType<typeof measureSavedInsertion>>) {
  const { day, roads } = context;
  const fixedLunch = !day.lunchStop && reservedLunch(day);
  const [from, ref, to] = position.path.slice(position.index, position.index + 3);
  const travel = lookup(roads);
  const before = travel(from, ref), after = travel(ref, to);
  const venue = context.eligible.find(item => item.id === selected);
  const departure = from === START ? day.start : day.saved.stops[position.index - 1]?.end;
  if (departure == null || !before || !after || !venue?.duration) return;
  const arrival = timedLeg(before, departure, false, fixedLunch).arrive;
  const slot = visitOptions({ ...venue, duration: venue.duration, preference: undefined, phase: 0 }, arrival, fixedLunch)
    .filter(item => venue.admissionStart === undefined || item.start === venue.admissionStart)
    .sort((a, b) => a.start - b.start)[0];
  const start = slot?.start ?? arrival, end = slot?.end ?? start + venue.duration;
  const nextArrival = timedLeg(after, end, to === END, fixedLunch).arrive;
  const nextSaved = day.saved.stops[position.index];
  const nextDue = to === END ? arrivalPolicy(day).target : nextSaved?.start;
  return { start, end, openingConflict: !slot, nextArrival, nextDue, nextIsDestination: to === END };
}

/** Explain a measured direct check of the requested visits in one specific order. */
export function directRequestConflict(context: DraftRoadContext, requested: readonly number[]) {
  const { day, roads } = context;
  const travel = lookup(roads);
  let from = START;
  let at = day.start;
  for (const [completed, id] of requested.entries()) {
    const ref = venueRef(id);
    const venue = context.eligible.find(item => item.id === id);
    const road = travel(from, ref);
    if (!road || !venue?.duration) return;
    const leg = timedLeg(road, at, false, reservedLunch(day));
    const slot = visitOptions({ ...venue, duration: venue.duration, preference: undefined, phase: 0 }, leg.arrive, reservedLunch(day))
      .filter(item => venue.admissionStart === undefined || item.start === venue.admissionStart)
      .sort((a, b) => a.start - b.start)[0];
    if (!slot) {
      const latestStart = Math.max(...venue.windows.map(window => Math.min(window.lastEntry ?? Infinity, window.end - venue.duration!)));
      return { kind: 'opening' as const, id, from, to: ref, completed, leg, latest: latestStart, duration: venue.duration };
    }
    from = ref;
    at = slot.end;
  }
  const final = travel(from, END);
  if (!final || !requested.length) return;
  const leg = timedLeg(final, at, true, reservedLunch(day));
  const latest = arrivalPolicy(day).target;
  if (leg.arrive > latest) return { kind: 'arrival' as const, id: requested[requested.length - 1],
    from, to: END, completed: requested.length, leg, latest };
}

/** Validate the saved clock times with the same directional legs and lunch policy as proposals. */
export function savedSightseeingConflict(context: DraftRoadContext) {
  const { day, roads, eligible } = context;
  const fixedLunch = !day.lunchStop && reservedLunch(day);
  const { stops, arrival } = day.saved;
  const policy = arrivalPolicy(day);
  if (day.blockers.length) return day.blockers[0];
  if (arrival === null || arrival > policy.target ||
      (day.departureKind && (day.departure === null || arrival > day.departure - policy.minutes))) {
    return 'The saved itinerary does not demonstrate the required arrival margin.';
  }
  if (stops.filter(stop => stop.kind === 'via').map(stop => stop.ref).join(',') !== day.vias.map(via => via.ref).join(',')) {
    return 'The saved itinerary does not show every required via in order.';
  }
  const travel = lookup(roads);
  const candidates = new Map(day.candidates.map(stop => [venueRef(stop.id), stop]));
  const editable = new Set(eligible.map(stop => venueRef(stop.id)));
  if (day.fixed.some(fixed => !stops.some(stop => stop.ref === fixed.ref &&
      stop.start !== null && stop.end !== null && stop.start <= fixed.start && stop.end >= fixed.end))) {
    return 'The saved itinerary does not show every fixed commitment.';
  }
  let previous = START;
  let time = day.start;
  for (const { ref, name, kind, start, end } of [...stops, { ref: END, name: 'arrival', kind: 'end', start: arrival, end: arrival }]) {
    if (start === null || end === null || end < start) return `The saved time for ${name} could not be verified.`;
    const leg = travel(previous, ref);
    if (!leg || timedLeg(leg, time, ref === END, fixedLunch).arrive > start) {
      return `The saved travel time to ${name} could not be verified.`;
    }
    if (kind === 'fixed' || kind === 'visit') {
      const venue = candidates.get(ref);
      if (!venue || admissionUnconfirmed(venue) || venue.hours === 'closed' ||
          (kind === 'visit' && !editable.has(ref)) ||
          !(venue.bookedAdmission || venue.windows.some(window => start >= window.start && end <= window.end &&
            start <= (window.lastEntry ?? window.end))) ||
          lunchOverlap(fixedLunch, start, end)) {
        return `The saved time for ${name} conflicts with current visit constraints.`;
      }
    }
    previous = ref;
    time = end;
  }
  return null;
}

function fixedGroups(fixed: FixedStop[]) {
  const groups: FixedStop[] = [];
  for (const item of fixed) {
    const last = groups.at(-1);
    if (last?.ref === item.ref && item.start <= last.end) {
      groups[groups.length - 1] = { ...last, name: `${last.name} · ${item.name}`, end: Math.max(last.end, item.end) };
    } else groups.push(item);
  }
  return groups;
}

function prepareDay({ day, roads, eligible, lunchDistanceLimit }: DraftRoadContext) {
  const travel = lookup(roads);
  const editable = new Map(eligible.map(candidate => [candidate.id, candidate]));
  const fixed = fixedGroups(day.fixed);
  const timing: TimingMap = new Map();
  const weekday = (new Date(day.date).getUTCDay() + 6) % 7;
  for (const { id, windows } of day.candidates) timing.set(id, new Map([[weekday, windows.map(window => ({
    hotspot_start_time: secondsToTime(window.start * 60),
    hotspot_end_time: window.end === 1440 ? '23:59:59' : secondsToTime(window.end * 60),
  }))]]));
  const fixedLunch = !day.lunchStop && reservedLunch(day);
  function arrival(state: State, ref: string) {
    const leg = travel(state.ref, ref);
    if (!leg || (state.lunchFrom && roads && !measuredLunchLeg(roads, state.lunchFrom, state.ref, ref))) return null;
    if (!day.timelineEdits?.length) return timedLeg(leg, state.time, ref === END, fixedLunch);
    const departure = timingValue(day, ref, 'drive-start');
    const wait = timingValue(day, ref, 'wait-drive');
    const buffer = timingValue(day, ref, 'drive-buffer');
    const wantedDeparture = departure ?? (wait === undefined ? state.time : state.time + wait);
    if (wantedDeparture < state.time || (wait !== undefined && wantedDeparture !== state.time + wait)) return null;
    const minimum = timedLeg(leg, wantedDeparture, ref === END, false);
    if (buffer !== undefined && buffer < minimum.bufferedDriveMinutes - minimum.roadMinutes) return null;
    const buffered = buffer === undefined ? minimum.bufferedDriveMinutes : minimum.roadMinutes + buffer;
    const actualDeparture = fixedLunch && lunchOverlap(fixedLunch, wantedDeparture, wantedDeparture + buffered)
      ? fixedLunch.end : wantedDeparture;
    if ((departure !== undefined || wait !== undefined) && actualDeparture !== wantedDeparture) return null;
    return { ...minimum, departPrevious: actualDeparture, arrive: actualDeparture + buffered, bufferedDriveMinutes: buffered };
  }
  return { day, roads, travel, editable, fixed, timing, weekday, arrival, fixedLunch, lunchDistanceLimit };
}

function fitDayWithLunch({ day, roads, editable, fixed, timing, weekday, arrival, fixedLunch }: ReturnType<typeof prepareDay>, chosen: DraftStop[], cutoff: number,
  reserve?: ReadonlySet<number>, preserveSavedOrder = false, pool: DraftStop[] = [], count = pool.length) {
  if (!roads || day.blockers.length || visitsRepeatVenue(chosen.map(stop => stop.id), editable)) return null;
  const keptRefs = new Set(preserveSavedOrder ? [...chosen.map(stop => venueRef(stop.id)),
    ...[...fixed, ...day.vias, ...(day.lunchStop ? [day.lunchStop] : [])].map(stop => stop.ref)] : []);
  const savedRefs = day.saved.stops.filter(stop => keptRefs.has(stop.ref)).map(stop => stop.ref);
  const savedSet = new Set(savedRefs);
  const candidateChoices = pool.map((stop, index) => ({ stop, index, bit: 1 << index }));
  let visitsExamined = 0;
  let frontier: State[] = [{ ref: START, time: day.start, next: 0, anchor: 0, via: 0, fallbacks: 0, visits: [] }];
  for (let level = 0; level < chosen.length + fixed.length + day.vias.length + count + Number(!!day.lunchStop); level++) {
    const best = new Map<string, State>();
    const add = (state: State, visit: DraftVisit, next: number, anchor: number, via: number, mask = state.additions ?? 0) => {
      if (visit.end > cutoff) return;
      const lunched = state.lunched || visit.kind === 'lunch';
      if (day.lunchStop && !lunched && visit.end > (day.lunchTime?.start ?? flexibleLunchWindow().end - LUNCH_DURATION_MINUTES)) return;
      if (savedSet.has(visit.ref)) {
        const kept = state.visits.filter(stop => savedSet.has(stop.ref)).length;
        if (savedRefs[kept] !== visit.ref) return;
      }
      const fallbacks = state.fallbacks + Number(visit.fallback);
      // For insertion search keep distinct times. Some venues prohibit waiting until opening.
      const lunchFrom = visit.kind === 'lunch' ? state.ref : undefined;
      const prefix = `${next}:${anchor}:${via}:${visit.ref}:${fallbacks}:${Number(!!lunched)}:${lunchFrom ?? ''}`;
      const key = pool.length ? `${prefix}:${mask}:${visit.end}` : prefix;
      if ((best.get(key)?.time ?? Infinity) <= visit.end) return;
      best.set(key, { ref: visit.ref, time: visit.end, next, anchor, via, fallbacks, lunched, lunchFrom, additions: mask, visits: [...state.visits, visit] });
    };
    for (const state of frontier) {
      const lunch = day.lunchStop;
      if (lunch && !state.lunched) {
        const leg = arrival(state, lunch.ref);
        const interval = leg && lunchAtVenue(day, leg.arrive);
        if (leg && interval) {
          add(state, { ...leg, ref: lunch.ref, name: lunch.name, kind: 'lunch', id: null,
            ...interval, fallback: false }, state.next, state.anchor, state.via);
        }
      }
      const via = day.vias[state.via];
      if (via) {
        const leg = arrival(state, via.ref);
        if (leg) add(state, { ...leg, ref: via.ref, name: via.name, kind: 'via', id: null,
          start: leg.arrive, end: leg.arrive, fallback: false }, state.next, state.anchor, state.via + 1);
      }
      const commitment = fixed[state.anchor];
      if (commitment) {
        const leg = arrival(state, commitment.ref);
        if (leg && leg.arrive <= commitment.start && !lunchOverlap(fixedLunch, commitment.start, commitment.end)) {
          add(state, { ...leg, ...commitment, kind: 'fixed', fallback: false }, state.next, state.anchor + 1, state.via);
        }
      }
      const mask = state.additions ?? 0;
      const stillNeeded = count - (level - state.next - state.anchor - state.via - Number(!!state.lunched));
      const optionsToAdd = [{ stop: chosen[state.next], index: -1, bit: 0 }];
      if (stillNeeded > 0) {
        const available = candidateChoices.filter(candidate => !(mask & candidate.bit));
        const shortest = available.map(candidate => editable.get(candidate.stop.id)?.duration ?? Infinity)
          .sort((a, b) => a - b).slice(0, stillNeeded).reduce((sum, minutes) => sum + minutes, 0);
        if (available.length < stillNeeded || state.time + shortest > cutoff) continue;
        optionsToAdd.push(...available);
      }
      for (const { stop: selected, index, bit } of optionsToAdd) {
        if (pool.length && ++visitsExamined > 120_000) return null;
        const candidate = editable.get(selected?.id);
        if (!candidate?.duration || !candidate.legs.includes(state.via)) continue;
        const ref = venueRef(candidate.id), leg = arrival(state, ref);
        if (!leg) continue;
        const preference = selected.preference ?? undefined;
        const requestedStart = timingValue(day, ref, 'visit-start');
        const waiting = timingValue(day, ref, 'wait-visit');
        const desired = requestedStart ?? (waiting === undefined ? undefined : leg.arrive + waiting);
        if (desired !== undefined && (desired < leg.arrive || (waiting !== undefined && desired !== leg.arrive + waiting))) continue;
        if (desired !== undefined && (requestedStart !== undefined || waiting !== undefined) &&
            (candidate.bookedAdmission || candidate.admissionStart !== undefined)) continue;
        const options = visitOptions({ ...candidate, duration: candidate.duration, preference, phase: state.via }, desired ?? leg.arrive, fixedLunch)
          .filter(visit => desired === undefined || visit.start === desired);
        for (const visit of options) {
          if (candidate.admissionStart !== undefined && visit.start !== candidate.admissionStart) continue;
          const lunchWait = fixedLunch && visit.start === fixedLunch.end &&
            lunchOverlap(fixedLunch, leg.arrive, leg.arrive + candidate.duration);
          if (desired === undefined && visit.start !== leg.arrive && candidate.admissionStart === undefined && !reserve?.has(candidate.id) && !slots.shouldAllowWaitUntilOpenForCandidate(candidate.priority, candidate.type) &&
              !lunchWait && !(preference === 'evening' && visit.start === 960)) continue;
          if (!hours.checkHotspotOperatingHoursFromMap(timing, candidate.id, weekday, visit.start * 60, visit.end * 60).canVisitNow) continue;
          add(state, { ...leg, ...visit, ref, name: candidate.name, kind: 'visit', id: candidate.id },
            state.next + Number(index < 0), state.anchor, state.via, mask | bit);
        }
      }
    }
    frontier = [...best.values()];
    if (frontier.length === 0) return null;
  }
  const final = frontier.flatMap(state => {
    if (state.next !== chosen.length || state.anchor !== fixed.length || state.via !== day.vias.length ||
        (day.lunchStop && !state.lunched)) return [];
    const leg = arrival(state, END);
    if (!leg || leg.arrive > cutoff) return [];
    const destination = day.points.find(point => point.ref === END);
    const visit: DraftVisit = { ...leg, ref: END, name: destination?.name ?? day.route.to, kind: 'end', id: null,
      start: leg.arrive, end: leg.arrive, fallback: false };
    return [{ ...state, arrive: leg.arrive, visits: [...state.visits, visit] }];
  }).sort((a, b) => a.fallbacks - b.fallbacks || a.arrive - b.arrive)[0];
  return final ?? null;
}

function fitDay(prepared: ReturnType<typeof prepareDay>, ...args: [
  chosen: DraftStop[], cutoff: number, reserve?: ReadonlySet<number>,
  preserveSavedOrder?: boolean, pool?: DraftStop[], count?: number,
]) {
  let best = fitDayWithLunch(prepared, ...args);
  for (const day of measuredLunchDays(prepared.day, prepared.roads)) {
    const candidate = fitDayWithLunch(prepareDay({ day, roads: prepared.roads,
      eligible: [...prepared.editable.values()], ineligible: [] }), ...args);
    if (candidate && prepared.lunchDistanceLimit &&
      Math.round(candidate.visits.reduce((km, stop) => km + stop.km, 0) * 10) / 10 > prepared.lunchDistanceLimit) continue;
    if (candidate && (!best || candidate.fallbacks < best.fallbacks ||
      (candidate.fallbacks === best.fallbacks && candidate.arrive < best.arrive))) best = candidate;
  }
  return best;
}

export function scheduledLunch(day: SavedDay, stops: Pick<DraftVisit, 'kind' | 'start' | 'end'>[]) {
  const meal = stops.find(stop => stop.kind === 'lunch');
  return meal ? { start: meal.start, end: meal.end } : reservedLunch(day) || null;
}

export function scheduleMetrics(day: SavedDay, visits: DraftVisit[], arrival: number, target: number,
  lunch = scheduledLunch(day, visits)) {
  const bufferedDriveMinutes = visits.reduce((total, stop) => total + stop.bufferedDriveMinutes, 0);
  const sightseeingMinutes = visits.reduce((total, stop) => total + (stop.kind === 'visit' ? stop.end - stop.start : 0), 0);
  const commitmentMinutes = visits.reduce((total, stop) => total + (stop.kind === 'fixed' ? stop.end - stop.start : 0), 0);
  const overlap = (start: number, end: number) => lunch ? Math.max(0, Math.min(end, lunch.end) - Math.max(start, lunch.start)) : 0;
  const lunchMinutes = overlap(day.start, Math.max(arrival, target));
  const waitingMinutes = Math.max(0, arrival - day.start - bufferedDriveMinutes - sightseeingMinutes - commitmentMinutes - overlap(day.start, arrival));
  const unallocatedMinutes = Math.max(0, target - arrival - overlap(arrival, target));
  return { bufferedDriveMinutes, sightseeingMinutes, commitmentMinutes, lunchMinutes, waitingMinutes, unallocatedMinutes,
    freeMinutes: waitingMinutes + unallocatedMinutes, arrivalMarginMinutes: day.deadline - arrival };
}

function lunchComparison(context: DraftRoadContext, travel: ReturnType<typeof lookup>) {
  const { day } = context;
  const leg = travel(START, END);
  const meal = reservedLunch(day);
  if (!meal || day.lunchStop || !leg || day.vias.length || day.fixed.length || day.start >= meal.start) return null;
  const direct = timedLeg(leg, day.start, true, meal);
  if (direct.departPrevious !== meal.end) return null;
  // This comparison lacks a measured venue and remains illustrative.
  return { status: 'unvalidated' as const, existingDeparture: direct.departPrevious, existingArrival: direct.arrive,
    illustrativeArrival: day.start + direct.bufferedDriveMinutes + meal.end - meal.start,
    reason: 'An en-route break needs a confirmed lunch venue and separately routed legs. This illustration assumes the same total buffered drive.' };
}

export function validateDailyDraft(context: DraftRoadContext, requested: DraftStop[], reserve?: ReadonlySet<number>, preserveSavedOrder = false) {
  const { day, roads } = context;
  const policy = arrivalPolicy(day);
  const prepared = prepareDay(context);
  const travel = lookup(roads);
  const expectedVias = day.vias.map(via => via.ref);
  const savedVias = day.saved.stops.filter(stop => stop.kind === 'via').map(stop => stop.ref);
  const savedRoad = expectedVias.join(',') === savedVias.join(',')
    ? roadTotal(travel, [START, ...day.saved.stops.map(stop => stop.ref), END]) : null;
  const directPath = [START, ...expectedVias, END];
  const directRoad = roadTotal(travel, directPath);
  const direct = directRoad ? { ...directRoad, ...directPath.slice(1).reduce((result, ref, index) => {
    const leg = timedLeg(travel(directPath[index], ref)!, result.arrival, ref === END, reservedLunch(day));
    return { arrival: leg.arrive, bufferedDriveMinutes: result.bufferedDriveMinutes + leg.bufferedDriveMinutes };
  }, { arrival: day.start, bufferedDriveMinutes: 0 }) } : null;
  const optional = prepared.editable;
  const unavailable = new Map(context.ineligible.map(item => [item.id, item.reason]));
  const matched: DraftStop[] = [];
  const skipped: { id: number; reason: string }[] = [];
  const blockers = [...day.blockers];
  const warnings = [...day.warnings];
  const admission = context.ineligible.filter(item => item.admissionUnconfirmed);
  let provisional = day.warnings.some(warning => /hotel is not selected|confirm activity availability/i.test(warning));
  for (const stop of day.fixed) {
    const candidate = day.candidates.find(item => item.id === stop.id);
    if (candidate?.hours === 'closed' || (candidate?.windows.length && !candidate.windows.some(window => stop.start >= window.start &&
      stop.end <= window.end && stop.start <= (window.lastEntry ?? window.end)))) {
      blockers.push(`The saved commitment ${stop.name} conflicts with the available opening windows.`);
    }
    if (candidate && admissionUnconfirmed(candidate)) {
      admission.push({ id: stop.id, name: stop.name, reason: 'The saved commitment’s admission needs separate confirmation.', admissionUnconfirmed: true });
    }
    if (candidate?.hours !== 'official') {
      provisional = true;
      warnings.push(`Opening hours for the saved commitment ${stop.name} need confirmation.`);
    }
  }
  const admissionBlocked = day.fixed.some(stop => admission.some(item => item.id === stop.id));
  const missingRoad = !roads || !direct;
  if (missingRoad) blockers.push('Road travel estimates are unavailable. No travel times were inferred.');
  if (admissionBlocked) blockers.push('A fixed commitment needs admission confirmation.');
  const protectedFit = blockers.length ? null : fitDay(prepared, [], policy.target, undefined, preserveSavedOrder);
  let solution = protectedFit ?? (blockers.length ? null : fitDay(prepared, [], day.deadline, undefined, preserveSavedOrder));
  if (!solution && !blockers.length) blockers.push('The required transfer and fixed commitments do not fit before the cutoff.');
  const baseTight = Boolean(solution && !protectedFit);
  let optionalTight = false;
  if (baseTight) warnings.push('The required route fits the cutoff but cannot preserve the operational arrival margin.');
  const full = requested.length && protectedFit && requested.every(stop => optional.has(stop.id))
    ? fitDay(prepared, requested, policy.target, reserve, preserveSavedOrder) : null;
  if (full) {
    solution = full;
    matched.push(...requested);
  }
  for (const stop of full ? [] : requested) {
    const next = [...matched, stop];
    const proposed = protectedFit && optional.has(stop.id) ? fitDay(prepared, next, policy.target, reserve, preserveSavedOrder) : null;
    if (proposed) {
      matched.push(stop);
      solution = proposed;
      continue;
    }
    const failsMargin = baseTight || Boolean(solution && optional.has(stop.id) && fitDay(prepared, next, day.deadline, reserve, preserveSavedOrder));
    if (!unavailable.has(stop.id)) optionalTight ||= failsMargin;
    skipped.push({ id: stop.id, reason: unavailable.get(stop.id) ??
      (!solution ? 'The required route and commitments cannot reach the cutoff.' : failsMargin ?
        `This position would leave less than the ${policy.minutes}-minute arrival margin.` :
        'This position cannot fit the full visit, required stops and cutoff using the available road legs and hours.') });
  }
  const proposedRoad = solution ? roadTotal(travel, [START, ...solution.visits.map(stop => stop.ref)]) : null;
  if (day.saved.discrepancies.length) warnings.push('Saved drive-duration fields differ from the scheduled drive slots listed below.');
  if (solution?.visits.some(visit => visit.kind === 'visit' && optional.get(visit.id!)?.hours === 'master')) {
    provisional = true;
    warnings.push('Some visit windows use DVi master hours and need venue confirmation.');
  }
  const requiredLocationMissing = !day.points.find(point => point.ref === START)?.point || !day.points.find(point => point.ref === END)?.point ||
    day.vias.some(via => !via.point) || day.fixed.some(stop => !day.points.find(point => point.ref === stop.ref)?.point);
  const status = (admissionBlocked || (missingRoad && (!day.blockers.length || requiredLocationMissing))) ? 'unavailable' :
    blockers.length ? 'conflict' : baseTight || (optionalTight && skipped.length > 0) ? 'tight' :
    skipped.length ? 'conflict' : provisional ? 'provisional' : 'verified';
  return { status, policy, requested, placed: matched, skipped, blockers, warnings, admission,
    lunchComparison: lunchComparison(context, travel), direct, saved: { ...day.saved, road: savedRoad }, proposed: solution ? {
      arrival: solution.arrive, stops: solution.visits, road: proposedRoad,
      lunch: scheduledLunch(day, solution.visits),
      ...scheduleMetrics(day, solution.visits, solution.arrive, policy.target),
    } : null };
}

/** Reuse one day’s feasibility state across the cross-day search. */
export function createDailyScheduleEvaluator(context: DraftRoadContext, reserve: ReadonlySet<number>, preserveSavedOrder = false) {
  const prepared = prepareDay(context);
  const policy = arrivalPolicy(context.day);
  const base = validateDailyDraft(context, [], undefined, preserveSavedOrder);
  const fits = base.status === 'verified' || base.status === 'provisional';
  return (stops: DraftStop[], pool: DraftStop[] = [], count = pool.length, cutoff = policy.target) => {
    const result = fits ? fitDay(prepared, stops, cutoff, reserve, preserveSavedOrder, pool, count) : null;
    if (!result) return null;
    const road = roadTotal(prepared.travel, [START, ...result.visits.map(stop => stop.ref)]);
    return { visits: result.visits, fallbacks: result.fallbacks,
      road, arrival: result.arrive, ...scheduleMetrics(context.day, result.visits, result.arrive, policy.target) };
  };
}

type EvaluatedSchedule = { stops: DraftStop[]; solution: NonNullable<ReturnType<typeof fitDay>>; score: number[] };
const searchWidth = 10;

export function optimizeDailyDraft(context: DraftRoadContext, seed: DraftStop[], suggestions: DraftStop[]) {
  const { day, eligible } = context;
  const prepared = prepareDay(context);
  const policy = arrivalPolicy(day);
  const base = validateDailyDraft(context, []);
  const empty = { validation: base, autoAdded: [] as number[], rejectedSuggestions: [] as typeof base.skipped };
  if (!base.proposed || base.status === 'tight') {
    return { ...empty, rejectedSuggestions: eligible.map(stop => ({ id: stop.id, reason: base.status === 'tight' ?
      `Sightseeing was omitted because the required route cannot preserve the ${policy.minutes}-minute arrival margin.` :
      'Sightseeing was omitted because the required route or commitments are unavailable or miss the cutoff.' })) };
  }
  const suggestedPreferences = new Map([...suggestions, ...seed].map(stop => [stop.id, stop.preference]));
  const seedIds = new Set(seed.map(stop => stop.id));
  const pool = eligible.map(stop => ({ id: stop.id, preference: stop.preference ?? suggestedPreferences.get(stop.id) ?? null }));
  const choices = new Map(pool.map(stop => [stop.id, stop]));
  const priorityOf = (id: number) => {
    const priority = prepared.editable.get(id)!.priority;
    return priority > 0 ? priority : Infinity;
  };
  const priorities = [...new Set(pool.map(stop => priorityOf(stop.id)))].sort((a, b) => a - b);
  const evaluated = new Map<string, EvaluatedSchedule | null>();
  const keyOf = (stops: DraftStop[]) => stops.map(stop => stop.id).join(',');
  const excessiveDetour = (solution: NonNullable<ReturnType<typeof fitDay>>) => solution.visits.some((visit, index) => {
    if (visit.kind !== 'visit' || seedIds.has(visit.id!)) return false;
    const next = solution.visits[index + 1];
    const bypass = prepared.travel(solution.visits[index - 1]?.ref ?? START, next.ref);
    if (!bypass) return false;
    const difference = visit.bufferedDriveMinutes + next.bufferedDriveMinutes -
      timedLeg(bypass, day.start, next.ref === END, false).bufferedDriveMinutes;
    return difference > visit.end - visit.start;
  });
  const compare = (a: EvaluatedSchedule, b: EvaluatedSchedule) => {
    for (let i = 0; i < a.score.length; i++) {
      const difference = b.score[i] - a.score[i];
      if (difference) return difference;
    }
    return keyOf(a.stops).localeCompare(keyOf(b.stops), 'en');
  };
  function evaluate(stops: DraftStop[]) {
    const key = keyOf(stops);
    if (evaluated.has(key)) return evaluated.get(key) ?? null;
    const solution = fitDay(prepared, stops, policy.target);
    let result: EvaluatedSchedule | null = null;
    if (solution && !excessiveDetour(solution)) {
      const metrics = scheduleMetrics(day, solution.visits, solution.arrive, policy.target);
      // Preserve a small recovery allowance in busier drafts, over and above the endpoint margin.
      const recovery = Math.max(0, stops.length - 3) * 15;
      if (metrics.freeMinutes >= recovery) {
        const counts = new Map<number, number>();
        const fallbacks = new Map<number, number>();
        for (const { id } of stops) {
          const priority = priorityOf(id);
          counts.set(priority, (counts.get(priority) ?? 0) + 1);
        }
        for (const { id, fallback } of solution.visits) {
          if (!id || !fallback) continue;
          const priority = priorityOf(id);
          fallbacks.set(priority, (fallbacks.get(priority) ?? 0) + 1);
        }
        const travelKm = solution.visits.reduce((total, stop) => total + stop.km, 0);
        result = { stops, solution, score: [...priorities.flatMap(priority => [counts.get(priority) ?? 0, -(fallbacks.get(priority) ?? 0)]),
          -metrics.bufferedDriveMinutes, -travelKm, -metrics.waitingMinutes,
          stops.filter(stop => seedIds.has(stop.id)).length, metrics.arrivalMarginMinutes] };
      }
    }
    evaluated.set(key, result);
    return result;
  }
  let best = evaluate([])!;
  const aiOrder = seed.flatMap(stop => choices.get(stop.id) ?? []);
  const seededBySize = new Map<number, EvaluatedSchedule>();
  let feasibleSeed: DraftStop[] = [];
  for (const stop of aiOrder) {
    const evaluation = evaluate([...feasibleSeed, stop]);
    if (evaluation) {
      feasibleSeed = evaluation.stops;
      seededBySize.set(feasibleSeed.length, evaluation);
      if (compare(evaluation, best) < 0) best = evaluation;
    }
  }
  // A valid full AI order remains a contender even if one of its prefixes could not end the day.
  const fullSeed = evaluate(aiOrder);
  if (fullSeed && compare(fullSeed, best) < 0) best = fullSeed;
  let frontier = [evaluate([])!];
  for (let size = 1; size <= Math.min(pool.length, MAX_DRAFT_STOPS) && frontier.length; size++) {
    const next = new Map<string, EvaluatedSchedule>();
    const seeded = seededBySize.get(size);
    if (seeded) next.set(keyOf(seeded.stops), seeded);
    for (const current of frontier) {
      const selected = new Set(current.stops.map(stop => stop.id));
      for (const stop of pool) {
        if (selected.has(stop.id)) continue;
        for (let position = 0; position <= current.stops.length; position++) {
          const stops = [...current.stops.slice(0, position), stop, ...current.stops.slice(position)];
          const evaluation = evaluate(stops);
          if (evaluation) next.set(keyOf(stops), evaluation);
        }
      }
    }
    const setCounts = new Map<string, number>();
    frontier = [];
    for (const option of [...next.values()].sort(compare)) {
      const set = option.stops.map(stop => stop.id).sort((a, b) => a - b).join(',');
      const seen = setCounts.get(set) ?? 0;
      if (seen >= 2) continue;
      setCounts.set(set, seen + 1);
      frontier.push(option);
      if (frontier.length === searchWidth) break;
    }
    if (frontier[0] && compare(frontier[0], best) < 0) best = frontier[0];
  }
  const selected = new Set(best.stops.map(stop => stop.id));
  const rejectedSuggestions = pool.filter(stop => !selected.has(stop.id)).map(stop => {
    const inserts = Array.from({ length: best.stops.length + 1 }, (_, index) =>
      [...best.stops.slice(0, index), stop, ...best.stops.slice(index)]);
    const duration = prepared.editable.get(stop.id)!.duration;
    const hardFits = inserts.some(list => fitDay(prepared, list, day.deadline));
    const protectedFits = inserts.flatMap(list => fitDay(prepared, list, policy.target) ?? []);
    const alone = fitDay(prepared, [stop], policy.target);
    return { id: stop.id, reason: protectedFits.length ? (protectedFits.every(excessiveDetour) ?
      'Adding this stop requires more additional buffered driving than time at the venue.' :
      'The alternatives preserve preferred times for higher-priority stops or recovery time between commitments.') : hardFits ?
      `Adding this visit would use the required ${policy.minutes}-minute arrival margin.` : alone ?
      'Fits in a different itinerary, but the selected stops have stronger priority or route fit.' :
      `The full ${duration}-minute visit cannot fit with opening hours, protected lunch, road travel and required commitments.` };
  });
  return { validation: validateDailyDraft(context, best.stops), autoAdded: best.stops.filter(stop => !seedIds.has(stop.id)).map(stop => stop.id),
    rejectedSuggestions };
}
