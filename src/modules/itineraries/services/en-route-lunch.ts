import { flexibleLunchWindow, LUNCH_DURATION_MINUTES, LUNCH_START_SECONDS } from '../engines/helpers/timeline-lunch-policy';
import { bufferedRoadMinutes, sightseeingDriveMinutes } from './arrival-time-policy';
import { END, START, type DraftRoads, type SavedDay } from './daily-optimization.types';
import { distanceFromRoute } from './trip-advisor-road';

// Reviewed venue catalogue. Coordinates are the restaurant's published directions pin.
// https://hotelnalainternational.com/ lists service daily from 07:30 to midnight.
const venues = [{
  ref: 'lunch:nala-kothamangalam',
  name: 'Lunch at Nala International, Kothamangalam',
  point: { lat: 10.06071, lon: 76.63357 },
  service: { start: 7 * 60 + 30, end: 1440 },
}, {
  // The hotel's published NH 87 Keeladi branch is the highway restaurant.
  // https://www.hoteltemplecity.com/branches
  ref: 'lunch:temple-city-keeladi',
  name: 'Lunch at Temple City Keeladi',
  point: { lat: 9.8726973, lon: 78.1813785 },
  service: { start: 6 * 60, end: 23 * 60 },
}];

export const savedLunchVenue = (name: string | null | undefined) => venues.find(venue => venue.name === name);

export const lunchVenuesNear = (anchors: { lat: number; lon: number }[]) =>
  venues.filter(venue => distanceFromRoute(venue.point, anchors) <= 20);

export function lunchVenueCandidates(day: SavedDay) {
  const window = flexibleLunchWindow();
  if (!day.lunch || day.lunchStop || (day.lunchTime && day.lunchTime.start !== LUNCH_START_SECONDS / 60) || day.start >= window.end - LUNCH_DURATION_MINUTES ||
      day.deadline < window.start + LUNCH_DURATION_MINUTES || day.vehicle !== 'active' || day.departureKind) return [];
  const anchors = [day.points.find(point => point.ref === START)?.point,
    ...day.vias.map(via => via.point), day.points.find(point => point.ref === END)?.point];
  if (anchors.some(point => !point)) return [];
  return lunchVenuesNear(anchors.flatMap(point => point ? [point] : []));
}

export function measuredLunchLeg(roads: NonNullable<DraftRoads>, from: string, lunch: string, to: string) {
  const leg = (a: string, b: string) => roads.matrix[roads.refs.indexOf(a)]?.[roads.refs.indexOf(b)];
  const direct = leg(from, to), before = leg(from, lunch), after = leg(lunch, to);
  if (!direct || !before || !after || direct[0] < 25 || before[0] <= 0 || after[0] <= 0) return null;
  const extraMinutes = before[0] + after[0] - direct[0];
  const extraKm = before[1] + after[1] - direct[1];
  return extraMinutes <= 20 && extraKm <= 15 ? { direct, before, after } : null;
}

export function lunchAtVenue(day: Pick<SavedDay, 'lunchTime' | 'deadline' | 'lunchStop'>, arrival: number) {
  if (day.lunchTime) return arrival <= day.lunchTime.start ? day.lunchTime : null;
  const window = flexibleLunchWindow();
  const service = venues.find(venue => venue.ref === day.lunchStop?.ref)?.service;
  const start = Math.max(arrival, window.start, service?.start ?? 0);
  const end = start + LUNCH_DURATION_MINUTES;
  return end <= Math.min(window.end, day.deadline, service?.end ?? 1440) ? { start, end } : null;
}

export function splitMeasuredLunchLeg(
  roads: NonNullable<DraftRoads>, day: Pick<SavedDay, 'lunchStop' | 'lunchTime' | 'deadline'>, from: string, to: string, at: number,
) {
  const venue = day.lunchStop;
  const pair = venue && measuredLunchLeg(roads, from, venue.ref, to);
  if (!pair) return null;
  const before = sightseeingDriveMinutes(...pair.before);
  const after = to === END ? bufferedRoadMinutes(pair.after[0], true) : sightseeingDriveMinutes(...pair.after);
  const interval = lunchAtVenue(day, at + before);
  return interval && { interval, before, after, arrival: interval.end + after, pair };
}

export function measuredLunchDays(day: SavedDay, roads: DraftRoads): SavedDay[] {
  if (!roads || day.lunchStop) return [];
  const leg = (from: string, to: string) => roads.matrix[roads.refs.indexOf(from)]?.[roads.refs.indexOf(to)];
  const anchors = [START, ...day.vias.map(via => via.ref), END];
  return lunchVenueCandidates(day).flatMap(venue => {
    const onCorridor = anchors.slice(1).some((to, i) => measuredLunchLeg(roads, anchors[i], venue.ref, to));
    const earliest = leg(START, venue.ref);
    if (!onCorridor || !earliest || !lunchAtVenue({ ...day, lunchStop: venue, lunchTime: undefined }, day.start + sightseeingDriveMinutes(...earliest))) return [];
    const points = day.points.flatMap(point => point.ref === END ? [venue, point] : [point]);
    return [{ ...day, lunchTime: undefined, lunchStop: venue, points }];
  });
}

export function measuredLunchDay(day: SavedDay, roads: DraftRoads, ref?: string): SavedDay | undefined {
  if (day.lunchStop) return day.lunchStop.ref === ref && roads ? day : undefined;
  return measuredLunchDays(day, roads).find(candidate => !ref || candidate.lunchStop?.ref === ref);
}
