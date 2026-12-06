import { LUNCH_END_SECONDS, overlapsLunch } from '../engines/helpers/timeline-lunch-policy';
import { TimelineOperatingHoursService, type TimingMap } from '../engines/helpers/timeline-operating-hours.service';
import { TimelineSlotPolicyService } from '../engines/helpers/timeline-slot-policy.service';
import { secondsToTime } from '../engines/helpers/time.helper';
import { visitOptions } from './automatic-hotspot-preview.optimizer';
import { END, START, venueRef, type DraftRoadContext, type DraftRoads, type DraftStop, type EligibleStop, type FixedStop, type SavedDay } from './daily-optimization.types';
import type { RoadLeg } from './trip-advisor-road';

const slots = new TimelineSlotPolicyService();
const hours = new TimelineOperatingHoursService();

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

export function dailyRoadEligibility(day: SavedDay, roads: DraftRoads): DraftRoadContext {
  const travel = lookup(roads);
  const anchors = [START, ...day.vias.map(via => via.ref), END];
  const eligible: EligibleStop[] = [];
  const ineligible: DraftRoadContext['ineligible'] = [];
  const fixed = new Set(day.fixed.map(stop => stop.id));
  const roadWindow = roadTotal(travel, anchors);
  const local = (roadWindow?.km ?? Infinity) <= 65;
  for (const candidate of day.candidates) {
    if (fixed.has(candidate.id)) continue;
    const reason = candidate.hours === 'closed' ? 'Closed on this date.' :
      candidate.hours === 'admission-unverified' ? 'The session or admission needs separate confirmation.' :
      candidate.hours === 'unknown' ? 'Opening hours are unknown.' :
      !candidate.duration ? 'Visit duration is missing.' :
      day.vehicle === 'unavailable' || day.vehicle === 'standby' ? 'No available vehicle for sightseeing.' :
      !day.sightseeingAllowed ? 'The saved day excludes sightseeing.' : '';
    const shopping = slots.evaluateShoppingDayWindow({ hotspotType: candidate.type, isArrivalDay: day.day === 1,
      isDepartureDay: day.departureKind != null, arrivalTimeSeconds: day.arrival === null ? null : day.arrival * 60,
      departureTimeSeconds: day.departure === null ? null : day.departure * 60,
      availableFromSeconds: day.start * 60, availableUntilSeconds: day.deadline * 60 });
    if (reason || !shopping.allowed) {
      ineligible.push({ id: candidate.id, name: candidate.name, reason: reason || 'DVi shopping-day time limits do not allow this visit.' });
      continue;
    }
    const ref = venueRef(candidate.id);
    const detours = anchors.slice(1).flatMap((to, i) => {
      const from = anchors[i];
      const before = travel(from, ref), after = travel(ref, to), direct = travel(from, to);
      if (!before || !after || !direct) return [];
      return [{ index: i, minutes: Math.max(0, before[0] + after[0] - direct[0]),
        km: Math.max(0, Math.round((before[1] + after[1] - direct[1]) * 10) / 10) }];
    }).filter(leg => leg.minutes <= (local ? 70 : 40) && leg.km <= (local ? 45 : 25));
    if (!detours.length) {
      ineligible.push({ id: candidate.id, name: candidate.name,
        reason: roads ? 'There is no routed insertion within the day’s detour limits.' : 'Road travel is unavailable.' });
      continue;
    }
    const earliest = Math.round(shopping.schedulingStartSeconds / 60);
    const windows = candidate.windows.map(window => ({ ...window, start: Math.max(window.start, earliest) }))
      .filter(window => window.end > window.start && (window.lastEntry === undefined || window.lastEntry >= window.start));
    if (!windows.some(window => window.end - window.start >= candidate.duration!)) {
      ineligible.push({ id: candidate.id, name: candidate.name,
        reason: 'No opening window fits the full visit duration.' });
      continue;
    }
    const best = [...detours].sort((a, b) => a.minutes - b.minutes || a.km - b.km)[0];
    eligible.push({ ...candidate, windows, legs: detours.map(d => d.index), detourMinutes: best.minutes, detourKm: best.km });
  }
  return { day, roads, eligible, ineligible };
}

type DraftVisit = { ref: string; name: string; kind: 'visit' | 'fixed' | 'via' | 'end';
  id: number | null; departPrevious: number; arrive: number; start: number; end: number;
  roadMinutes: number; bufferedDriveMinutes: number; km: number; fallback: boolean };
type State = { ref: string; time: number; next: number; anchor: number; via: number; fallbacks: number; visits: DraftVisit[] };

function timedLeg(leg: RoadLeg, at: number, final: boolean, lunch: boolean) {
  const [roadMinutes, km] = leg;
  // Match the buffered planning allowance and protected lunch used by DVi's hotspot preview.
  const bufferedDriveMinutes = roadMinutes === 0 && km === 0 && !final
    ? 0 : Math.ceil(roadMinutes * 1.35) + (final ? 15 : 5);
  const departPrevious = lunch && overlapsLunch(at * 60, (at + bufferedDriveMinutes) * 60)
    ? LUNCH_END_SECONDS / 60 : at;
  return { departPrevious, arrive: departPrevious + bufferedDriveMinutes, roadMinutes, bufferedDriveMinutes, km };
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

function fitDay({ day, roads, eligible }: DraftRoadContext, chosen: DraftStop[]) {
  if (!roads || day.blockers.length) return null;
  const travel = lookup(roads);
  const editable = new Map(eligible.map(candidate => [candidate.id, candidate]));
  const fixed = fixedGroups(day.fixed);
  const timing: TimingMap = new Map();
  const weekday = (new Date(day.date).getUTCDay() + 6) % 7;
  for (const { id, windows } of day.candidates) timing.set(id, new Map([[weekday, windows.map(window => ({
    hotspot_start_time: secondsToTime(window.start * 60),
    hotspot_end_time: window.end === 1440 ? '23:59:59' : secondsToTime(window.end * 60),
  }))]]));
  function arrival(state: State, ref: string) {
    const leg = travel(state.ref, ref);
    return leg ? timedLeg(leg, state.time, ref === END, day.lunch) : null;
  }
  let frontier: State[] = [{ ref: START, time: day.start, next: 0, anchor: 0, via: 0, fallbacks: 0, visits: [] }];
  for (let level = 0; level < chosen.length + fixed.length + day.vias.length; level++) {
    const best = new Map<string, State>();
    const add = (state: State, visit: DraftVisit, next: number, anchor: number, via: number) => {
      if (visit.end > day.deadline) return;
      const fallbacks = state.fallbacks + Number(visit.fallback);
      const key = `${next}:${anchor}:${via}:${visit.ref}:${fallbacks}`;
      if ((best.get(key)?.time ?? Infinity) <= visit.end) return;
      best.set(key, { ref: visit.ref, time: visit.end, next, anchor, via, fallbacks, visits: [...state.visits, visit] });
    };
    for (const state of frontier) {
      const via = day.vias[state.via];
      if (via) {
        const leg = arrival(state, via.ref);
        if (leg) add(state, { ...leg, ref: via.ref, name: via.name, kind: 'via', id: null,
          start: leg.arrive, end: leg.arrive, fallback: false }, state.next, state.anchor, state.via + 1);
      }
      const commitment = fixed[state.anchor];
      if (commitment) {
        const leg = arrival(state, commitment.ref);
        if (leg && leg.arrive <= commitment.start && !(day.lunch && overlapsLunch(commitment.start * 60, commitment.end * 60))) {
          add(state, { ...leg, ...commitment, kind: 'fixed', fallback: false }, state.next, state.anchor + 1, state.via);
        }
      }
      const selected = chosen[state.next];
      const candidate = editable.get(selected?.id);
      if (!candidate?.duration || !candidate.legs.includes(state.via)) continue;
      const ref = venueRef(candidate.id), leg = arrival(state, ref);
      if (!leg) continue;
      const preference = selected.preference ?? undefined;
      const options = visitOptions({ ...candidate, duration: candidate.duration, preference, phase: state.via }, leg.arrive, day.lunch);
      for (const visit of options) {
        const lunchWait = day.lunch && visit.start === LUNCH_END_SECONDS / 60 &&
          overlapsLunch(leg.arrive * 60, (leg.arrive + candidate.duration) * 60);
        if (visit.start !== leg.arrive && !slots.shouldAllowWaitUntilOpenForCandidate(candidate.priority, candidate.type) &&
            !lunchWait && !(preference === 'evening' && visit.start === 960)) continue;
        if (!hours.checkHotspotOperatingHoursFromMap(timing, candidate.id, weekday, visit.start * 60, visit.end * 60).canVisitNow) continue;
        add(state, { ...leg, ...visit, ref, name: candidate.name, kind: 'visit', id: candidate.id }, state.next + 1, state.anchor, state.via);
      }
    }
    frontier = [...best.values()];
    if (frontier.length === 0) return null;
  }
  const final = frontier.flatMap(state => {
    const leg = arrival(state, END);
    if (!leg || leg.arrive > day.deadline) return [];
    const destination = day.points.find(point => point.ref === END);
    const visit: DraftVisit = { ...leg, ref: END, name: destination?.name ?? day.route.to, kind: 'end', id: null,
      start: leg.arrive, end: leg.arrive, fallback: false };
    return [{ ...state, arrive: leg.arrive, visits: [...state.visits, visit] }];
  }).sort((a, b) => a.fallbacks - b.fallbacks || a.arrive - b.arrive)[0];
  return final ?? null;
}

export function validateDailyDraft(context: DraftRoadContext, requested: DraftStop[]) {
  const { day, roads } = context;
  const travel = lookup(roads);
  const expectedVias = day.vias.map(via => via.ref);
  const savedVias = day.saved.stops.filter(stop => stop.kind === 'via').map(stop => stop.ref);
  const savedRoad = expectedVias.join(',') === savedVias.join(',')
    ? roadTotal(travel, [START, ...day.saved.stops.map(stop => stop.ref), END]) : null;
  const directPath = [START, ...expectedVias, END];
  const directRoad = roadTotal(travel, directPath);
  const direct = directRoad ? { ...directRoad, arrival: directPath.slice(1).reduce((at, ref, index) =>
    timedLeg(travel(directPath[index], ref)!, at, ref === END, day.lunch).arrive, day.start) } : null;
  const optional = new Map(context.eligible.map(candidate => [candidate.id, candidate]));
  const unavailable = new Map(context.ineligible.map(item => [item.id, item.reason]));
  const matched: DraftStop[] = [];
  const skipped: { id: number; reason: string }[] = [];
  let solution = fitDay(context, []);
  for (const stop of requested) {
    const proposed = optional.has(stop.id) ? fitDay(context, [...matched, stop]) : null;
    if (proposed) {
      matched.push(stop);
      solution = proposed;
    } else skipped.push({ id: stop.id, reason: unavailable.get(stop.id) ??
      (!solution ? 'The required route and commitments cannot reach the cutoff.' :
        'This position cannot fit the full visit, required stops and cutoff using the available road legs and hours.') });
  }
  const proposedRoad = solution ? roadTotal(travel, [START, ...solution.visits.map(stop => stop.ref)]) : null;
  const blockers = [...day.blockers];
  const warnings = [...day.warnings];
  if (!roads) blockers.push('Road travel estimates are unavailable. No travel times were inferred.');
  if (!solution && !blockers.length) blockers.push('The required transfer and fixed commitments do not fit before the cutoff.');
  if (day.saved.discrepancies.length) warnings.push('Saved drive-duration fields differ from the scheduled drive slots listed below.');
  for (const stop of day.fixed) {
    const candidate = day.candidates.find(item => item.id === stop.id);
    if (candidate?.hours === 'closed' || (candidate?.windows.length && !candidate.windows.some(window => stop.start >= window.start &&
      stop.end <= window.end && stop.start <= (window.lastEntry ?? window.end)))) {
      blockers.push(`The saved commitment ${stop.name} conflicts with the available opening windows.`);
    }
    if (candidate?.hours === 'unknown') warnings.push(`Opening hours for the saved commitment ${stop.name} need confirmation.`);
  }
  if (solution?.visits.some(visit => visit.kind === 'visit' && optional.get(visit.id!)?.hours === 'master')) {
    warnings.push('Some visit windows use DVi master hours and need venue confirmation.');
  }
  const hasUnconfirmedEndpoint = day.warnings.some(warning => warning.includes('hotel is not selected'));
  return { status: blockers.length || skipped.length ? 'conflict' : hasUnconfirmedEndpoint ? 'provisional' : 'fits',
    requested, placed: matched, skipped, blockers, warnings,
    direct, saved: { ...day.saved, road: savedRoad }, proposed: solution ? {
      arrival: solution.arrive, stops: solution.visits, road: proposedRoad,
      bufferedDriveMinutes: solution.visits.reduce((total, stop) => total + stop.bufferedDriveMinutes, 0),
    } : null };
}
