import type { DraftRoadContext } from './daily-optimization.types';
import { smartGroupConstraint, type smartChoices } from './smart-add-planner';
import { reviewedSightseeingVenue } from './sightseeing-venue-identity';

export const venueKey = (id: number) => reviewedSightseeingVenue(id) ?? id;

type TripDays = { day: number; timeline: { kind: string; hotspotId?: number | null }[] }[];

// Informational rows never enter the session's selectable IDs or approval path.
export function remainingVenues(context: DraftRoadContext, options: ReturnType<typeof smartChoices>,
  selectable: number[], days: TripDays) {
  const { day } = context;
  const seen = new Set(selectable.map(venueKey));
  for (const stop of day.saved.stops) if (stop.kind !== 'via') seen.add(venueKey(Number(stop.ref.slice(1))));
  const reasons = new Map(context.ineligible.map(c => [c.id, c.reason]));
  return [...day.candidates, ...(day.skippedBeforeRouting ?? [])].flatMap(c => {
    const venueId = venueKey(c.id);
    if (seen.has(venueId)) return [];
    seen.add(venueId);
    const scheduledDays = days.filter(d => d.timeline.some(t =>
      t.kind === 'hotspot visit' && t.hotspotId && venueKey(t.hotspotId) === venueId)).map(d => d.day);
    let reason = reasons.get(c.id);
    if (scheduledDays.length) reason = 'Already scheduled on ' + scheduledDays.map(n => 'Day ' + n).join(', ') + '.';
    else if ('reason' in c) reason = c.reason;
    else if (!reason && options.blocked) reason = 'Saved route needs review. ' + options.conflicts[0];
    else if (!reason && (options.available.length >= 8 || options.available.some(a => a.id === c.id))) {
      reason = 'Outside the first ' + selectable.length + ' suggestions for this day.';
    }
    if (!reason) {
      reason = smartGroupConstraint(context, [c.id], options.base.policy.target);
      const slot = context.eligible.find(v => v.id === c.id);
      if (slot) reason = `${slot.duration} min visit, at least ${slot.detourMinutes} min extra driving. ${reason}`;
    }
    return [{ id: c.id, venueId, name: c.name, reason, scheduledDays }];
  }).sort((a,b) => a.scheduledDays.length - b.scheduledDays.length || a.name.localeCompare(b.name));
}
