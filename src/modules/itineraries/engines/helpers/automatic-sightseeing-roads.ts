import { sightseeingDriveMinutes } from '../../services/arrival-time-policy';
import { tripAdvisorRoadTable, tripPoint, type TripPoint } from '../../services/trip-advisor-road';
import { secondsToTime } from './time.helper';
import { MIN_TRAVEL_MINUTES } from './distance.helper';

type Point = TripPoint | undefined;
const key = (point: TripPoint) => `${point.lat.toFixed(6)},${point.lon.toFixed(6)}`;

/** One directional road table per automatic day, shared by admission and the saved rows. */
export async function loadSightseeingLegs(points: Point[], load = tripAdvisorRoadTable) {
  const indexes = new Map<string, number>();
  const coordinates: TripPoint[] = [];
  for (const source of points) {
    const point = tripPoint(source?.lat, source?.lon);
    if (!point || indexes.has(key(point))) continue;
    indexes.set(key(point), coordinates.length);
    coordinates.push(point);
  }
  const matrix = coordinates.length > 1 ? await load(coordinates, undefined, 2_000, true) : null;
  return (from: Point, to: Point, hotelBuffer?: string) => {
    if (!from || !to || !matrix) return undefined;
    const i = indexes.get(key(from)), j = indexes.get(key(to));
    const leg = i === undefined || j === undefined ? null : matrix[i]?.[j];
    if (!leg) return undefined;
    if (hotelBuffer !== undefined) {
      return leg[1] > 0 ? { distanceKm: leg[1],
        travelTime: secondsToTime(Math.max(leg[0], MIN_TRAVEL_MINUTES) * 60), bufferTime: hotelBuffer } : undefined;
    }
    return { distanceKm: leg[1], travelTime: secondsToTime(sightseeingDriveMinutes(...leg) * 60), bufferTime: '00:00:00' };
  };
}

/** Prefer master order unless only the earlier-closing visit can go first and retain both. */
export async function shouldSwapForClosingTime<T, S>(
  first: T, next: T, state: S, project: (stop: T, from: S) => Promise<S | undefined>,
  missesClosing: (from: S) => boolean,
) {
  const afterFirst = await project(first, state);
  if (!afterFirst || !missesClosing(afterFirst)) return false;
  const afterNext = await project(next, state);
  return !!afterNext && !!(await project(first, afterNext));
}

/** Both legs must validate and the visit we're waiting for must keep its original end time. */
export async function visitDuringOpeningWait<T extends { hotspot_priority?: number }, S extends { time: string }>(
  candidates: T[], anchor: T, cursor: S, anchorEnd: string,
  project: (stop: T, from: S) => Promise<S | undefined>,
) {
  const rank = (stop: T) => Number(stop.hotspot_priority) > 0 ? Number(stop.hotspot_priority) : Infinity;
  for (const stop of [...candidates].sort((a, b) => rank(a) - rank(b))) {
    const afterStop = await project(stop, cursor);
    if (!afterStop) continue;
    const afterAnchor = await project(anchor, afterStop);
    if (afterAnchor?.time === anchorEnd) return stop;
  }
}
