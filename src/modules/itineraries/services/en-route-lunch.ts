import { LUNCH_END_SECONDS, LUNCH_START_SECONDS } from '../engines/helpers/timeline-lunch-policy';
import { sightseeingDriveMinutes } from './arrival-time-policy';
import { END, START, type DraftRoads, type SavedDay } from './daily-optimization.types';
import { distanceFromRoute } from './trip-advisor-road';

// Reviewed venue catalogue. Coordinates are the restaurant's published directions pin.
// https://hotelnalainternational.com/ lists service daily from 07:30 to midnight.
const venues = [{
  ref: 'lunch:nala-kothamangalam',
  name: 'Lunch at Nala International, Kothamangalam',
  point: { lat: 10.06071, lon: 76.63357 },
}];

export const savedLunchVenue = (name: string | null | undefined) => venues.find(venue => venue.name === name);

export function lunchVenueCandidates(day: SavedDay) {
  if (!day.lunch || day.lunchStop || day.start >= LUNCH_START_SECONDS / 60 ||
      day.deadline <= LUNCH_END_SECONDS / 60 || day.vehicle !== 'active' || day.departureKind) return [];
  const anchors = [day.points.find(point => point.ref === START)?.point,
    ...day.vias.map(via => via.point), day.points.find(point => point.ref === END)?.point];
  if (anchors.some(point => !point)) return [];
  return venues.filter(venue => distanceFromRoute(venue.point, anchors.flatMap(point => point ? [point] : [])) <= 20);
}

export function measuredLunchDay(day: SavedDay, roads: DraftRoads, ref?: string): SavedDay | undefined {
  if (!roads || (day.lunchStop && day.lunchStop.ref !== ref)) return;
  const leg = (from: string, to: string) => roads.matrix[roads.refs.indexOf(from)]?.[roads.refs.indexOf(to)];
  const anchors = [START, ...day.vias.map(via => via.ref), END];
  const candidates = day.lunchStop ? [day.lunchStop] : lunchVenueCandidates(day);
  for (const venue of candidates) {
    if (ref && venue.ref !== ref) continue;
    const onCorridor = anchors.slice(1).some((to, i) => {
      const from = anchors[i];
      const direct = leg(from, to), before = leg(from, venue.ref), after = leg(venue.ref, to);
      return direct && before && after && direct[0] >= 45 && before[1] + after[1] - direct[1] <= 15;
    });
    const earliest = leg(START, venue.ref);
    if (onCorridor && earliest && day.start + sightseeingDriveMinutes(...earliest) <= LUNCH_START_SECONDS / 60) {
      return { ...day, lunchStop: venue, points: day.points.some(point => point.ref === venue.ref) ? day.points : [...day.points, venue] };
    }
  }
}
