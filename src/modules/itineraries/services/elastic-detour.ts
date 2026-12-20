import type { ElasticDetourDetails } from './elastic-contract';
import { dailyRoadEligibility, measureSavedInsertion, timeSavedInsertion } from './daily-optimization-scheduler';
import type { DraftRoadContext, SavedDay } from './daily-optimization.types';
import { fixedOpeningGap, wallClock } from './elastic-option-evidence';
import { elasticDayVariant, type ElasticBounds } from './elastic-policy';
import type { TripPoint } from './trip-advisor-road';

export type StoredElasticDetour = {
  details: ElasticDetourDetails;
  entranceId: number;
  graph?: string;
  pin?: TripPoint | null;
  points?: [TripPoint, TripPoint, TripPoint];
};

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
