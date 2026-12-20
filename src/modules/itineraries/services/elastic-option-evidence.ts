import type { ElasticOmissionReason, ElasticPlanBlocker, ElasticPreviewDay } from './elastic-contract';
import { arrivalPolicy } from './daily-optimization-scheduler';
import type { SavedDay } from './daily-optimization.types';
import type { prepareStay } from './smart-stay';
import type { ElasticBounds } from './elastic-policy';
import { venueKey } from './smart-add-remaining';

type Stay = Awaited<ReturnType<typeof prepareStay>>;
type DayView = Pick<ElasticPreviewDay, 'day' | 'date' | 'routeId' | 'start' | 'target' | 'lunch' | 'stops'>;

export const wallClock = (minutes: number) =>
  String(Math.floor(minutes / 60)).padStart(2, '0') + ':' + String(minutes % 60).padStart(2, '0');

/** The largest opening-hours gap in the displayed route with all its stops and routed journeys left in place. */
export function longestOpenGap(day: DayView, windows: readonly {start: number; end: number; lastEntry?: number}[]) {
  const gap = longestOpenInterval(day, windows);
  return gap ? gap.end - gap.start : 0;
}

function longestOpenInterval(day: DayView, windows: readonly {start: number; end: number; lastEntry?: number}[]) {
  const occupied = day.stops.flatMap(stop => [
    { start: stop.departPrevious, end: stop.arrive },
    { start: stop.start, end: stop.end },
  ]);
  if (day.lunch) occupied.push(day.lunch);
  const periods = occupied.filter(period => period.end > period.start)
    .sort((a, b) => a.start - b.start);
  const gaps: {start: number; end: number}[] = [];
  let cursor = day.start;
  for (const period of periods) {
    if (period.start > cursor) gaps.push({start: cursor, end: Math.min(period.start, day.target)});
    cursor = Math.max(cursor, period.end);
  }
  if (cursor < day.target) gaps.push({start: cursor, end: day.target});
  let largest: { start: number; end: number } | undefined;
  for (const gap of gaps) for (const window of windows) {
    const start = Math.max(gap.start, window.start);
    if (window.lastEntry !== undefined && start > window.lastEntry) continue;
    const end = Math.min(gap.end, window.end);
    if (end - start > (largest ? largest.end - largest.start : 0)) largest = { start, end };
  }
  return largest;
}

export function fixedOpeningGap(day: SavedDay, bounds: ElasticBounds,
  venue: { duration: number | null; windows: readonly {start: number; end: number; lastEntry?: number}[] }) {
  if (!venue.duration || !venue.windows.length || !day.fixed.length) return;
  // Ignore driving and lunch here. This is an upper bound, even with the most generous allowed hours.
  const interval = longestOpenInterval({
    day: day.day, routeId: day.routeId, start: bounds.exactStart ?? bounds.earliest,
    target: arrivalPolicy({ ...day, deadline: bounds.latest }).target,
    stops: day.fixed.map(stop => ({ id: stop.id, name: stop.name, kind: 'fixed',
      start: stop.start, end: stop.end, departPrevious: stop.start, arrive: stop.start, km: 0 })),
  }, venue.windows);
  const minutes = interval ? interval.end - interval.start : 0;
  if (minutes < venue.duration) return { interval, minutes, shortfall: venue.duration - minutes,
    reason: `This visit needs ${venue.duration} minutes. With fixed visits kept, the longest open gap is ${minutes} minutes before driving or lunch.` };
}

export function fixedOpeningGapReason(...args: Parameters<typeof fixedOpeningGap>) {
  return fixedOpeningGap(...args)?.reason;
}

export function omissionReasons(stay: Stay, scheduled: DayView[], omitted: readonly number[]): ElasticOmissionReason[] {
  return omitted.map(venueId => {
    const venue = stay.all.find(item => item.id === venueId);
    const name = venue?.name ?? 'Hotspot #' + venueId;
    const facts = scheduled.flatMap(day => {
      const slot = venue?.availability.find(item => item.routeId === day.routeId);
      if (!slot) return ['Day ' + day.day + ': outside the places available for this route.'];
      if (!slot.requestable) return ['Day ' + day.day + ': ' + slot.reason];
      if (!slot.duration || !slot.windows.length) return [];
      const gap = longestOpenGap(day, slot.windows);
      if (gap >= slot.duration) return [];
      return ['Day ' + day.day + ': this visit needs ' + slot.duration + ' min. The longest open gap in this option is ' +
        gap + ' min before any additional driving.'];
    });
    return { venueId, name, reason: facts.join(' ') ||
      'This verified option leaves this request out. Including it requires a different route or visit combination.' };
  });
}

/** A capacity claim uses only known visit durations. It never assumes a drive estimate or a missing opening window. */
export function capacityBlocker(day: SavedDay, bounds: ElasticBounds, selections: readonly number[]): ElasticPlanBlocker | undefined {
  const saved = day.saved.stops.filter(stop => (stop.kind === 'visit' || stop.kind === 'fixed') &&
    stop.end != null && stop.start != null && stop.end > stop.start);
  const savedIds = new Set(saved.flatMap(stop => /^h\d+$/.test(stop.ref) ? [venueKey(Number(stop.ref.slice(1)))] : []));
  const candidates = selections.filter(id => !savedIds.has(id)).map(id =>
    day.candidates.find(candidate => venueKey(candidate.id) === id && candidate.duration));
  if (candidates.some(candidate => !candidate)) return;
  const minimum = saved.reduce((total, stop) => total + stop.end! - stop.start!, 0) +
    candidates.reduce((total, candidate) => total + (candidate?.duration ?? 0), 0);
  const target = arrivalPolicy({ ...day, deadline: bounds.latest }).target;
  const available = Math.max(0, target - bounds.earliest);
  if (minimum <= available) return;
  return {
    code: 'DAY_CAPACITY', day: day.day, date: day.date,
    reason: 'All requests and the saved visits need ' + minimum + ' min of visits. From ' +
      wallClock(bounds.earliest) + ' to the ' + wallClock(target) + ' arrival target there are ' +
      available + ' min. That is ' + (minimum - available) + ' min short before driving or lunch.',
  };
}
