import { LUNCH_END_SECONDS, LUNCH_START_SECONDS, overlapsLunch } from '../engines/helpers/timeline-lunch-policy';
import type { ApprovedStop } from './automatic-hotspot-reuse';

export type VisitPreference = 'morning' | 'evening';

export type PreviewWindow = { start: number; end: number; lastEntry?: number; fixed?: boolean };

export type PreviewCandidate = {
  id: number;
  name: string;
  priority: number;
  rating: number;
  phase: number;
  duration: number;
  preference?: VisitPreference;
  windows: PreviewWindow[];
};

type PreviewStop = {
  id: number;
  name: string;
  arrive: number;
  start: number;
  end: number;
  preference?: VisitPreference;
  fallback: boolean;
};

type Schedule = { stops: PreviewStop[]; time: number; at: number; phase: number; score: number; drive: number; approvedIndex: number; primaryCount: number };
export type PreviewRoads = ReadonlyMap<number, ReadonlyMap<number, number>>;

function preferredHours(preference?: VisitPreference): [number, number] | undefined {
  if (preference === 'morning') return [0, 12 * 60];
  if (preference === 'evening') return [16 * 60, 24 * 60];
}

export function visitOptions(candidate: PreviewCandidate, arrive: number,
  lunch: boolean | { start: number; end: number }) {
  const meal = lunch === true ? { start: LUNCH_START_SECONDS / 60, end: LUNCH_END_SECONDS / 60 } : lunch;
  const preferred = preferredHours(candidate.preference);
  return candidate.windows.flatMap(window => {
    const duration = window.fixed ? window.end - window.start : candidate.duration;
    const start = window.fixed ? window.start : Math.max(arrive, window.start);
    const preferredStart = preferred ? Math.max(start, preferred[0]) : start;
    const starts = window.fixed ? [start] : [...new Set([start, preferredStart].map(time =>
      meal && time < meal.end && time + duration > meal.start ? meal.end : time))];
    return starts.flatMap(time => {
      const end = time + duration;
      const admission = window.fixed ? arrive : time;
      if (duration <= 0 || time < arrive || admission > (window.lastEntry ?? window.end) || end > window.end ||
          (meal && time < meal.end && end > meal.start)) return [];
      return [{ start: time, end, fallback: Boolean(preferred && (time < preferred[0] || end > preferred[1])) }];
    });
  });
}

export function optimizeAutomaticHotspotPreview(input: {
  candidates: PreviewCandidate[];
  roads: PreviewRoads;
  start: number;
  deadline: number;
  origin: number;
  hotel: number;
  reserveLunch?: boolean;
  approvedStops?: ApprovedStop[];
}) {
  const { candidates, roads, start, deadline, origin, hotel, reserveLunch = false, approvedStops } = input;
  const approvedOrder = new Map<number, { index: number; primary: boolean }>();
  approvedStops?.forEach((stop, index) => {
    approvedOrder.set(stop.id, { index, primary: true });
    if (stop.alternateId) approvedOrder.set(stop.alternateId, { index, primary: false });
  });
  const travel = (from: number, to: number) => roads.get(from)?.get(to) ?? Infinity;
  const arriveAfterTravel = (time: number, duration: number) =>
    (reserveLunch && overlapsLunch(time * 60, (time + duration) * 60) ? LUNCH_END_SECONDS / 60 : time) + duration;
  const initial: Schedule = { stops: [], time: start, at: origin, phase: 0, score: 0, drive: 0, approvedIndex: -1, primaryCount: 0 };
  const hotelArrival = (schedule: Schedule) => arriveAfterTravel(schedule.time, travel(schedule.at, hotel));
  const compare = (a: Schedule, b: Schedule) => (approvedStops ? b.stops.length - a.stops.length || b.primaryCount - a.primaryCount : 0) ||
    b.score - a.score || hotelArrival(a) - hotelArrival(b) ||
    a.stops.map(stop => stop.id).join(',').localeCompare(b.stops.map(stop => stop.id).join(','));
  let best = hotelArrival(initial) <= deadline ? initial : undefined;
  let frontier = [initial];
  for (let depth = 0; depth < candidates.length && frontier.length > 0; depth++) {
    const next: Schedule[] = [];
    for (const state of frontier) {
      for (const candidate of candidates) {
        const approved = approvedOrder.get(candidate.id);
        if ((approvedStops && (!approved || approved.index <= state.approvedIndex)) || candidate.phase < state.phase ||
            state.stops.some(stop => stop.id === candidate.id) || !Number.isFinite(travel(state.at, hotel))) continue;
        const leg = travel(state.at, candidate.id);
        const arrive = arriveAfterTravel(state.time, leg);
        for (const visit of visitOptions(candidate, arrive, reserveLunch)) {
          if (arriveAfterTravel(visit.end, travel(candidate.id, hotel)) > deadline) continue;
          const drive = state.drive + leg;
          const score = state.score + 24 + (candidate.priority > 0 ? 120 / candidate.priority : 0) +
            candidate.rating + (candidate.preference && !visit.fallback ? 8 : 0) -
            (leg + travel(candidate.id, hotel) - travel(state.at, hotel)) * 0.1;
          next.push({
            at: candidate.id, time: visit.end, phase: candidate.phase, score, drive,
            approvedIndex: approved?.index ?? -1, primaryCount: state.primaryCount + Number(approved?.primary ?? false),
            stops: [...state.stops, { id: candidate.id, name: candidate.name, arrive, preference: candidate.preference, ...visit }],
          });
        }
      }
    }
    frontier = next.sort(compare).slice(0, 48);
    if (frontier[0] && (!best || compare(frontier[0], best) < 0)) best = frontier[0];
  }
  return best ? { stops: best.stops, hotelArrival: hotelArrival(best), deadline } : null;
}
