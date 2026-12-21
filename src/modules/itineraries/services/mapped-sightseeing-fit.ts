import { ConflictException } from '@nestjs/common';
import { validateDailyDraft } from './daily-optimization-scheduler';
import { START, type DraftRoadContext } from './daily-optimization.types';
import type { RoutedLeg } from './trip-advisor-road';

/** Apply driving directions to the scheduled legs and verify the same order again. */
export function validateMappedFit(context: DraftRoadContext, original: ReturnType<typeof validateDailyDraft>,
  legs: RoutedLeg[], preserveSavedOrder = false) {
  const refs = [START, ...(original.proposed?.stops.map(stop => stop.ref) ?? [])];
  if (!context.roads || legs.length !== refs.length - 1) throw new ConflictException('The driving route is incomplete.');
  const { matrix, refs: matrixRefs } = context.roads;
  const updated = matrix.map(row => [...row]);
  for (const [i, leg] of legs.entries()) {
    const from = matrixRefs.indexOf(refs[i]), to = matrixRefs.indexOf(refs[i + 1]);
    if (!matrix[from]?.[to]) throw new ConflictException('A scheduled road leg is unavailable.');
    updated[from][to] = [leg.minutes, leg.km];
  }
  const fresh = validateDailyDraft({ ...context, roads: { refs: matrixRefs, matrix: updated } }, original.placed, undefined, preserveSavedOrder);
  const stops = fresh.proposed?.stops ?? [];
  if (!['verified', 'provisional'].includes(fresh.status) || fresh.blockers.length || fresh.skipped.length ||
      !fresh.proposed?.road || fresh.proposed.arrival > fresh.policy.target || stops.length !== legs.length ||
      stops.some((stop, i) => stop.ref !== refs[i + 1] || stop.km !== legs[i].km || stop.roadMinutes !== legs[i].minutes)) {
    throw new ConflictException(['The mapped driving route does not fit the proposed stops and timing constraints.',
      ...fresh.blockers, ...fresh.skipped.map(stop => stop.reason)].join(' '));
  }
  return fresh;
}
