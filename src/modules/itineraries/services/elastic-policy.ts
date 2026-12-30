import { timelineLunch, timelineMatches } from './elastic-timeline';
import { arrivalPolicy, dailyRoadEligibility, validateDailyDraft } from './daily-optimization-scheduler';
import { END, MAX_DRAFT_STOPS, START, venueRef, type DraftRoadContext, type SavedDay } from './daily-optimization.types';
import { measuredLunchDay } from './en-route-lunch';

export type ElasticBounds = { earliest: number; latest: number; latestStart?: number; exactStart?: number };
export type ElasticPart = {
  context: DraftRoadContext;
  validation: ReturnType<typeof validateDailyDraft>;
  selected: number[];
  actual: number[];
  manual: number[];
  originalStart: number;
  originalCutoff: number;
};

function operatorMinutes(name: string, min: number, max: number) {
  const raw = process.env[name];
  const value = raw?.trim() ? Number(raw) : NaN;
  return Number.isInteger(value) && value >= min && value <= max ? value : undefined;
}

export function permittedElasticBounds(day: SavedDay, pickupHotel: boolean, overnightHotel: boolean,
  previousArrival: number | null, nextDeparture: number | null): ElasticBounds {
  const bounds: ElasticBounds = { earliest: day.start, latest: day.deadline };
  // Without verified hotel locations and rest-period evidence the saved hours are the bounds.
  if (day.departureKind || !day.sightseeingAllowed ||
      day.vehicle !== 'active' || day.blockers.length || !overnightHotel) return bounds;
  const arrivalDay = day.day <= 1 || day.arrival !== null;
  if (!arrivalDay && !pickupHotel) return bounds;
  const rest = operatorMinutes('ELASTIC_HOTEL_MIN_REST_MINUTES', 480, 900);
  const floor = operatorMinutes('ELASTIC_HOTEL_EARLIEST_MINUTE', 300, 720);
  const ceiling = operatorMinutes('ELASTIC_HOTEL_LATEST_CUTOFF_MINUTE', 720, 1439);
  if (!rest) return bounds;
  if (!arrivalDay && floor !== undefined && previousArrival !== null) {
    const rested = Math.max(floor, previousArrival - 1440 + rest);
    bounds.earliest = Math.min(day.start, rested);
    // A user may shorten an eligible hotel day. The full schedule still needs to fit.
    if (rested <= day.start) bounds.latestStart = Math.max(day.start, arrivalPolicy(day).target - 1);
  }
  // Arrival-day departure remains fixed; only extend the verified hotel cutoff
  // when the following departure and configured minimum rest permit it.
  if (ceiling !== undefined && nextDeparture !== null) {
    bounds.latest = Math.max(day.deadline, Math.min(ceiling, nextDeparture + 1440 - rest));
  }
  return bounds;
}

export function elasticDayVariant(day: SavedDay, start: number, deadline: number) {
  return timelineLunch(day, start, deadline);
}

export function evaluateElasticPart(context: DraftRoadContext, actual: number[], selected: number[], manual: number[],
  original: SavedDay, maxKm: number): ElasticPart | null {
  if (actual.length + context.day.fixed.length > MAX_DRAFT_STOPS || !context.roads) return null;
  const validation = validateDailyDraft({ ...context, lunchDistanceLimit: maxKm },
    actual.map(id => ({ id, preference: null })), new Set(manual));
  const proposed = validation.proposed;
  if (!proposed?.road || !validation.saved.road || validation.skipped.length || validation.blockers.length ||
      !['provisional', 'verified'].includes(validation.status) || (maxKm > 0 && proposed.road.km > maxKm) ||
      proposed.arrival > arrivalPolicy(context.day).target ||
      !timelineMatches(context.day, proposed.stops, proposed.lunch) ||
      proposed.stops.filter(visit => visit.kind === 'visit').map(visit => visit.id).join() !== actual.join()) return null;

  const table = context.roads;
  const road = (from: string, to: string) => table.matrix[table.refs.indexOf(from)]?.[table.refs.indexOf(to)];
  const anchors = [START, ...context.day.vias.map(via => via.ref), END];
  const direct = anchors.slice(1).reduce((km, to, i) => km + (road(anchors[i], to)?.[1] ?? Infinity), 0);
  const existing = new Set(original.saved.stops.map(stop => stop.ref));
  // When a new manual neighbour stretches the route, avoid attributing its detour
  // to a retained visit. An unscheduled automatic visit still needs its own check.
  for (const [index, stop] of proposed.stops.entries()) {
    if (stop.id === null || manual.includes(stop.id) || existing.has(stop.ref)) continue;
    const after = proposed.stops[index + 1];
    const bypass = after && road(proposed.stops[index - 1]?.ref ?? START, after.ref);
    if (!after || !bypass || stop.roadMinutes + after.roadMinutes - bypass[0] > (direct <= 65 ? 70 : 40) ||
        Math.round((stop.km + after.km - bypass[1]) * 10) / 10 > (direct <= 65 ? 45 : 25)) return null;
  }
  const lunch = proposed.stops.find(stop => stop.kind === 'lunch');
  const measured = lunch && measuredLunchDay(context.day, context.roads, lunch.ref);
  if (lunch && !measured) return null;
  return { context: measured ? { ...context, day: measured } : context, validation, actual, selected, manual,
    originalStart: original.start, originalCutoff: original.deadline };
}

export function elasticAtBounds(roadContext: DraftRoadContext, day: SavedDay, actual: number[], selected: number[],
  manual: number[], bounds: ElasticBounds, maxKm: number, normalOnly: boolean, until: number) {
  if (!roadContext.roads) return { status: 'missing_data' as const };
  const refTable = roadContext.roads;
  const refs = [START, END, ...day.vias.map(via => via.ref), ...day.fixed.map(stop => stop.ref), ...actual.map(venueRef)];
  const missingLeg = refs.some(from => refs.some(to => from !== to &&
    !refTable.matrix[refTable.refs.indexOf(from)]?.[refTable.refs.indexOf(to)]));
  // Try every minute from the saved start downward. This covers split windows and
  // fixed lunch boundaries without assuming that feasibility is monotonic.
  let best: ElasticPart | null = null;
  let bestExtra = Infinity;
  const min = normalOnly ? day.start : bounds.earliest;
  const limit = normalOnly ? day.deadline : bounds.latest;
  for (let start = bounds.exactStart ?? day.start; start >= min && day.start - start <= bestExtra; start--) {
    if (Date.now() >= until) return { status: 'limited' as const };
    const changed = elasticDayVariant(day, start, limit);
    const eligibility = dailyRoadEligibility(changed, refTable, undefined, false, true, true, new Set(manual));
    const part = evaluateElasticPart(eligibility, actual, selected, manual, day, maxKm);
    if (!part) continue;
    const neededCutoff = Math.max(day.deadline, part.validation.proposed!.arrival + part.validation.policy.minutes);
    const exact = neededCutoff === limit ? part : evaluateElasticPart(dailyRoadEligibility(
      elasticDayVariant(part.context.day, start, neededCutoff), refTable, undefined, false, true, true, new Set(manual)),
    actual, selected, manual, day, maxKm);
    if (!exact) continue;
    const extra = Math.abs(day.start - start) + neededCutoff - day.deadline;
    if (extra < bestExtra) { best = exact; bestExtra = extra; }
  }
  if (!best) return { status: missingLeg ? 'missing_data' as const : 'no_fit' as const };
  const proposed = best.validation.proposed!;
  return { status: 'fit' as const, value: {
    data: best,
    extraMinutes: bestExtra,
    earlyMinutes: Math.max(0, day.start - best.context.day.start),
    lateMinutes: best.context.day.deadline - day.deadline,
    waiting: proposed.waitingMinutes,
    driving: proposed.road!.minutes,
    km: proposed.road!.km,
  } };
}
