import type { ElasticDetourDetails } from './elastic-contract';
import { dailyRoadEligibility, directRequestConflict, measureSavedInsertion, timeSavedInsertion } from './daily-optimization-scheduler';
import type { DraftRoadContext, SavedDay } from './daily-optimization.types';
import { fixedOpeningGap, wallClock } from './elastic-option-evidence';
import { elasticDayVariant, type ElasticBounds } from './elastic-policy';
import type { TripPoint } from './trip-advisor-road';

export type StoredElasticDetour = {
  details: ElasticDetourDetails;
  entranceId: number;
  graph?: string;
  pin?: TripPoint | null;
  points?: [TripPoint, TripPoint] | [TripPoint, TripPoint, TripPoint];
};

export function explainLegacyGroup(context: DraftRoadContext, manual: number[], slotFor: (id: number) =>
  { venueId: number; slot: Slot } | undefined): StoredElasticDetour | undefined {
  const { day, roads } = context;
  if (!roads || day.vias.length || manual.length < 2) return;
  const measured = dailyRoadEligibility({ ...day, fixed: [] }, roads, undefined, false, true, true, new Set(manual));
  // Check the requested order and its reverse to give a concrete example, not a feasibility proof.
  const attempts = [manual, [...manual].reverse()].flatMap(order => directRequestConflict(measured, order) ?? []);
  const failure = attempts.sort((a, b) => b.completed - a.completed ||
    (a.leg.arrive - a.latest) - (b.leg.arrive - b.latest))[0];
  if (!failure) return;
  const item = slotFor(failure.id);
  const from = day.points.find(point => point.ref === failure.from);
  const to = day.points.find(point => point.ref === failure.to);
  const blocked = day.points.find(point => point.ref === 'h' + failure.id);
  if (!item || !from?.point || !to?.point || !blocked) return;
  const late = failure.leg.arrive - failure.latest;
  const timing = failure.kind === 'arrival' ? `That is ${late} min after the ${wallClock(failure.latest)} arrival target.` :
    late > 0 ? `The ${failure.duration}-minute visit must start by ${wallClock(failure.latest)} (${late} min too late).` :
      `The full ${failure.duration}-minute visit cannot be scheduled in an allowed opening window at this point.`;
  const reason = `No verified route for all requested stops together. In the direct check with removable saved visits left out, leaving ${from.name} at ${wallClock(failure.leg.departPrevious)} reaches ${to.name} at ${wallClock(failure.leg.arrive)}. ${timing}`;
  return { details: {
    venueId: item.venueId, routeId: day.routeId, day: day.day, date: day.date, name: blocked.name, reason,
    visitMinutes: item.slot.duration, windows: item.slot.windows,
    groupDrive: { from: from.name, to: to.name, departure: failure.leg.departPrevious,
      arrival: failure.leg.arrive, minutes: failure.leg.bufferedDriveMinutes, km: failure.leg.km },
  }, entranceId: failure.id, graph: roads.graph, pin: blocked.point, points: [from.point, to.point] };
}

type Slot = Pick<ElasticDetourDetails, 'windows'> & {
  entranceId: number; duration: number | null; requestable: boolean; reason: string;
};

/** A display-only check of the measured insertion between surrounding saved stops. */
export function explainElasticDetour(venueId: number, name: string, day: SavedDay, slot: Slot,
  target: { context: DraftRoadContext; bounds: ElasticBounds } | undefined, reason: string): StoredElasticDetour {
  const { routeId, date } = day;
  const details: ElasticDetourDetails = { venueId, routeId, day: day.day, date, name, reason,
    visitMinutes: slot.duration, windows: slot.windows };
  const evidence: StoredElasticDetour = { details, entranceId: slot.entranceId, graph: target?.context.roads?.graph,
    pin: day.points.find(point => point.ref === 'h' + slot.entranceId)?.point };
  if (!target || !slot.requestable) return evidence;
  const { context, bounds } = target;
  const gap = fixedOpeningGap(context.day, bounds, slot);
  if (gap) {
    details.reason = gap.reason;
    details.gap = { ...gap.interval, minutes: gap.minutes, shortfall: gap.shortfall };
  }
  if (!context.roads) return evidence;
  const variant = elasticDayVariant(context.day, bounds.exactStart ?? context.day.start, context.day.deadline);
  const manual = dailyRoadEligibility(variant, context.roads, undefined, false, true, true, new Set([slot.entranceId]));
  const attempt = measureSavedInsertion(manual, slot.entranceId);
  if (!attempt) {
    const blocked = manual.ineligible.find(item => item.id === slot.entranceId);
    if (!gap && blocked?.reason) details.reason = blocked.reason;
    return evidence;
  }
  const points = new Map(variant.points.map(point => [point.ref, point]));
  const [from, position, to] = attempt.path.slice(attempt.index, attempt.index + 3).map(ref => points.get(ref));
  if (!from?.point || !position?.point || !to?.point) return evidence;
  evidence.points = [from.point, position.point, to.point];
  const timing = timeSavedInsertion(manual, slot.entranceId, attempt);
  const conflicts: NonNullable<ElasticDetourDetails['insertion']>['conflicts'] = [];
  if (timing?.openingConflict) {
    const lastClosing = Math.max(...slot.windows.map(window => window.end));
    const reason = timing.start >= lastClosing
      ? `Reaches the hotspot at ${wallClock(timing.start)}, after it closes at ${wallClock(lastClosing)}.`
      : `The full ${slot.duration}-minute visit does not fit an allowed opening window.`;
    conflicts.push({ name, start: timing.start, end: timing.end, reason });
  }
  if (timing?.nextDue != null && timing.nextArrival > timing.nextDue) {
    const late = timing.nextArrival - timing.nextDue;
    const deadline = timing.nextIsDestination ? 'arrival target' : 'saved time';
    conflicts.push({ name: to.name, start: timing.nextArrival, end: timing.nextArrival,
      reason: `Would reach this stop ${late} min after its ${wallClock(timing.nextDue)} ${deadline}.` });
  }
  details.insertion = {
    from: from.name, to: to.name, minutes: attempt.minutes, km: Math.round(attempt.km * 10) / 10,
    ...(timing && { visit: { start: timing.start, end: timing.end } }),
    conflicts,
  };
  return evidence;
}
