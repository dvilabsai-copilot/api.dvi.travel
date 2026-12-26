import type { ElasticTimelineField } from './elastic-contract';
import type { SavedDay } from './daily-optimization.types';
import { requiresLunch } from '../engines/helpers/timeline-lunch-policy';

export const timelineFields: readonly ElasticTimelineField[] = [
  'visit-start', 'visit-duration', 'drive-start', 'drive-buffer', 'wait-drive', 'wait-visit', 'lunch',
];
export function validTimelineEdit(ref: unknown, field: unknown, value: unknown) {
  if (typeof ref !== 'string' || typeof field !== 'string' ||
    !timelineFields.includes(field as ElasticTimelineField)) return false;
  const visit = /^h[1-9][0-9]{0,9}$/.test(ref);
  const leg = visit || /^(end|via[1-9][0-9]{0,3}|lunch:[a-z0-9-]{1,100})$/.test(ref);
  if (field === 'lunch' ? ref !== 'lunch' :
    field === 'visit-start' || field === 'visit-duration' ? !visit : !leg) return false;
  if (value === null) return true;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value >= 1440) return false;
  if (field === 'lunch') return value <= 1;
  if (field === 'visit-duration') return value >= 1 && value <= 720;
  if (field === 'drive-buffer' || field === 'wait-drive' || field === 'wait-visit') return value <= 720;
  return true;
}
export function timingValue(day: SavedDay, ref: string, field: ElasticTimelineField) {
  return day.timelineEdits?.find(edit => edit.ref === ref && edit.field === field)?.value;
}
export function mandatoryLunch(day: SavedDay, start = day.start, deadline = day.deadline) {
  return (day.lunchRequired ?? day.lunch) || requiresLunch({
    isArrivalDay: day.day === 1, isDepartureDay: !!day.departureKind,
    arrivalSeconds: (day.arrival ?? 0) * 60, routeStartSeconds: start * 60, routeEndSeconds: deadline * 60,
  });
}
export function timelineLunch(day: SavedDay, start: number, deadline: number): SavedDay {
  const requested = timingValue(day, 'lunch', 'lunch');
  const required = mandatoryLunch(day, start, deadline);
  const lunch = required || (requested === undefined ? day.lunch : requested === 1);
  return { ...day, start, deadline, lunchRequired: day.lunchRequired ?? day.lunch, lunch, ...(lunch ? {} : { lunchStop: undefined, lunchTime: undefined }) };
}
type Stop = { ref: string; kind: string; start: number; end: number; departPrevious: number; arrive: number;
  roadMinutes: number; bufferedDriveMinutes: number };
export function timelineMatches(day: SavedDay, stops: Stop[], lunch: { start: number; end: number } | null) {
  return (day.timelineEdits ?? []).every(edit => {
    if (edit.field === 'lunch') {
      if (!edit.value) return !mandatoryLunch(day) && !lunch;
      // An advertised lunch must be present in the actual schedule, not after arrival.
      return !!lunch && lunch.end - lunch.start === 45 && lunch.start >= day.start &&
        lunch.end <= (stops.at(-1)?.end ?? day.start) &&
        (stops.some(stop => stop.kind === 'lunch' && stop.start === lunch.start && stop.end === lunch.end) ||
         stops.some((stop, i) => ((stops[i-1]?.end ?? day.start) <= lunch.start && stop.departPrevious >= lunch.end) ||
           (stop.arrive <= lunch.start && stop.start >= lunch.end)));
    }
    const i = stops.findIndex(stop => stop.ref === edit.ref);
    if (i < 0) return false;
    const stop = stops[i];
    const candidate = day.candidates.find(c => 'h' + c.id === edit.ref);
    if ((edit.field === 'visit-start' || edit.field === 'visit-duration') &&
       (stop.kind !== 'visit' || !candidate || candidate.bookedAdmission || candidate.admissionStart !== undefined ||
        candidate.routingHold)) return false;
    switch (edit.field) {
      case 'visit-start': return stop.start === edit.value;
      case 'visit-duration': return stop.end - stop.start === edit.value;
      case 'drive-start': return stop.departPrevious === edit.value;
      case 'drive-buffer': return stop.bufferedDriveMinutes - stop.roadMinutes === edit.value;
      case 'wait-drive': return stop.departPrevious - (stops[i-1]?.end ?? day.start) === edit.value;
      case 'wait-visit': return stop.start - stop.arrive === edit.value;
    }
  });
}
