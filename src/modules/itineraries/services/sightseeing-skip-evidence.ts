import type { DraftRoadContext } from './daily-optimization.types';

export type SkipDecision = {
  id: number; name: string; reason: string;
  reasonCode?: string; evidence?: Record<string, unknown>;
};

// Capture the facts known to the planner. The absence of a tested visit
// must not be presented as a failed arrival at a particular time.
export function skippedDecision(context: DraftRoadContext, row: SkipDecision,
  code?: string, extra?: Record<string,unknown>): SkipDecision {
  const { day } = context;
  const eligible = context.eligible.find(c => c.id === row.id);
  const candidate = eligible ?? day.candidates.find(c => c.id === row.id);
  const failed = context.ineligible.find(c => c.id === row.id);
  const prior = day.skippedBeforeRouting?.find(c => c.id === row.id);
  const reasonCode = code ?? row.reasonCode ?? (
    prior ? 'SHORTLIST_NOT_EVALUATED' :
    failed?.missingRoadLeg ? 'ROAD_UNAVAILABLE' :
    candidate?.routingHold ? 'PIN' :
    candidate?.hours === 'closed' ? 'CLOSED' :
    candidate?.hours === 'unknown' ? 'HOURS' :
    failed?.admissionUnconfirmed ? 'ADMISSION' :
    failed ? 'INELIGIBLE' : 'NOT_SELECTED');
  return { ...row, reasonCode, evidence: {
    day:day.day, routeId:day.routeId, date:day.date, start:day.start, deadline:day.deadline,
    ...(candidate && { hours:candidate.hours, windows:candidate.windows, duration:candidate.duration,
      priority:candidate.priority, membership:candidate.membership }),
    ...(eligible && { detourMinutes:eligible.detourMinutes, detourKm:eligible.detourKm }),
    ...(failed && { constraint:failed.reason }), ...extra,
  } };
}
