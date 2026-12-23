import { lunchVenuesNear, splitMeasuredLunchLeg } from '../../services/en-route-lunch';
import { tripAdvisorRoadTable, type TripPoint } from '../../services/trip-advisor-road';
import { flexibleLunchWindow, LUNCH_DURATION_MINUTES, LUNCH_LABEL } from './timeline-lunch-policy';
import { timeToSeconds } from './time.helper';
import { TimeConverter } from './time-converter';
import type { HotspotDetailRow } from './types';

const seconds = (value: Date | string) => timeToSeconds(TimeConverter.toTimeString(value));
const at = (value: number) => TimeConverter.secondsToDate(value);

/** Use the existing opening-hours gap without moving a visit or creating a drive. */
export function fitLunchBeforeOpening<Row extends HotspotDetailRow>(
  rows: readonly Row[],
  opensAt: (id: number, arrived: number, visitStart: number, visitEnd: number) => boolean,
) {
  const ordered = [...rows].sort((a, b) => seconds(a.hotspot_start_time) - seconds(b.hotspot_start_time) ||
    seconds(a.hotspot_end_time) - seconds(b.hotspot_end_time));
  const meals = ordered.filter(row => row.via_location_name === LUNCH_LABEL);
  if (meals.length !== 1) return;
  const meal = meals[0], index = ordered.indexOf(meal);
  if (index < 2 || index + 2 >= ordered.length) return;
  const [drive, before, , after, visit] = ordered.slice(index - 2, index + 3);
  const wait = (row: Row) => row.item_type === 3 && row.allow_break_hours === 1 && !row.allow_via_route &&
    !row.hotspot_ID && !row.isConflict;
  if (!wait(before) || !wait(meal) || !wait(after) || before.via_location_name || after.via_location_name ||
      drive.item_type !== 3 || drive.allow_break_hours || drive.allow_via_route || drive.isConflict ||
      visit.item_type !== 4 || visit.isConflict || !visit.hotspot_ID || drive.hotspot_ID !== visit.hotspot_ID) return;
  const start = seconds(drive.hotspot_end_time), visitStart = seconds(visit.hotspot_start_time);
  const oldStart = seconds(meal.hotspot_start_time), oldEnd = seconds(meal.hotspot_end_time);
  const duration = LUNCH_DURATION_MINUTES * 60;
  const end = start + duration;
  const window = flexibleLunchWindow();
  if (start % 60 || start < window.start * 60 || end > window.end * 60 ||
      seconds(drive.hotspot_start_time) >= start || seconds(before.hotspot_start_time) !== start || start >= oldStart ||
      seconds(before.hotspot_end_time) !== oldStart || oldEnd - oldStart !== duration ||
      seconds(after.hotspot_start_time) !== oldEnd || seconds(after.hotspot_end_time) !== visitStart ||
      oldEnd >= visitStart || !opensAt(visit.hotspot_ID, start, visitStart, seconds(visit.hotspot_end_time))) return;
  return {
    lunch: { start: start / 60, end: end / 60 },
    rows: rows.filter(row => row !== before).map(row => {
      if (row === meal) return { ...row, hotspot_start_time: at(start), hotspot_end_time: at(end) };
      if (row === after) return { ...row, hotspot_start_time: at(end), hotspot_traveling_time: at(visitStart - end) };
      return row;
    }),
  };
}

/** Replace an idle, reserved lunch and the following drive using two measured
 * legs. Preserve the chosen visit order, visit durations and existing waits. */
export async function planFlexibleRouteLunch(rows: readonly HotspotDetailRow[], options: {
  point: (hotspotId: number) => TripPoint | null;
  canAdvance: (hotspotId: number, start: number, end: number) => boolean;
  distanceLimit: number;
  roadTable?: typeof tripAdvisorRoadTable;
}) {
  const lunchIndex = rows.findIndex(row => row.item_type === 3 && row.allow_break_hours === 1 && row.via_location_name === LUNCH_LABEL);
  if (lunchIndex <= 0) return;
  const [wait, lunch, drive] = rows.slice(lunchIndex - 1, lunchIndex + 2);
  const from = rows[lunchIndex - 2];
  const tail = rows.slice(lunchIndex + 2);
  if (from?.item_type !== 4 || wait.item_type !== 3 || wait.allow_break_hours !== 1 || wait.via_location_name ||
      drive?.item_type !== 3 || drive.allow_via_route || drive.allow_break_hours || drive.isConflict ||
      !drive.hotspot_ID || !from.hotspot_ID || drive.hotspot_ID === from.hotspot_ID ||
      tail[0]?.item_type !== 4 || tail[0].hotspot_ID !== drive.hotspot_ID || tail.at(-1)?.item_type !== 6 ||
      tail.some(row => row.isConflict || row.isManual || row.hotspot_plan_own_way || row.allow_via_route ||
        ![3, 4, 5, 6].includes(row.item_type) || (row.allow_break_hours && row.via_location_name))) return;
  const start = seconds(wait.hotspot_start_time), previousArrival = seconds(drive.hotspot_end_time);
  if (seconds(from.hotspot_end_time) !== start || start >= seconds(wait.hotspot_end_time) ||
      seconds(wait.hotspot_end_time) !== seconds(lunch.hotspot_start_time) ||
      seconds(lunch.hotspot_end_time) !== seconds(drive.hotspot_start_time) ||
      tail.some((row, index) => seconds(row.hotspot_start_time) < seconds((tail[index - 1] ?? drive).hotspot_end_time) ||
        seconds(row.hotspot_end_time) < seconds(row.hotspot_start_time))) return;
  const origin = options.point(from.hotspot_ID), destination = options.point(drive.hotspot_ID);
  if (!origin || !destination) return;

  const routeKm = rows.reduce((sum, row) => sum + (Number(row.hotspot_travelling_distance) || 0), 0);
  const storedKm = Number(drive.hotspot_travelling_distance);
  const storedMinutes = seconds(drive.hotspot_traveling_time) / 60;
  if (!(storedKm > 0) || !Number.isInteger(start / 60)) return;
  let best: { arrival: number; rows: HotspotDetailRow[] } | undefined;
  for (const venue of lunchVenuesNear([origin, destination])) {
    const matrix = await (options.roadTable ?? tripAdvisorRoadTable)(
      [origin, venue.point, destination], undefined, 500, true,
    );
    if (!matrix) continue;
    const plan = splitMeasuredLunchLeg({ refs: ['from', venue.ref, 'to'], matrix },
      { lunchStop: venue, deadline: previousArrival / 60 }, 'from', 'to', start / 60);
    if (!plan || Math.abs(plan.pair.direct[0] - storedMinutes) > 5 ||
        Math.abs(plan.pair.direct[1] - storedKm) > 5 ||
        routeKm - storedKm + plan.pair.before[1] + plan.pair.after[1] > options.distanceLimit) continue;
    const arrival = plan.arrival * 60;
    const saved = previousArrival - arrival;
    if (saved <= 0 || (best && arrival >= best.arrival)) continue;
    const shifted = tail.map(row => ({ ...row,
      hotspot_start_time: at(seconds(row.hotspot_start_time) - saved),
      hotspot_end_time: at(seconds(row.hotspot_end_time) - saved),
    }));
    if (shifted.some(row => row.item_type === 4 && (!row.hotspot_ID ||
      !options.canAdvance(row.hotspot_ID, seconds(row.hotspot_start_time), seconds(row.hotspot_end_time))))) continue;

    const mealStart = plan.interval.start * 60, mealEnd = plan.interval.end * 60;
    const arriveAtMeal = start + plan.before * 60;
    const leg = (depart: number, end: number, [minutes, km]: [number, number]): HotspotDetailRow => ({
      ...drive, hotspot_start_time: at(depart), hotspot_end_time: at(end),
      hotspot_traveling_time: at(minutes * 60), itinerary_travel_type_buffer_time: at(end - depart - minutes * 60),
      hotspot_travelling_distance: km.toFixed(2),
    });
    const incoming: HotspotDetailRow = {
      ...leg(start, arriveAtMeal, plan.pair.before), hotspot_ID: 0, allow_via_route: 1, via_location_name: venue.name,
    };
    best = { arrival, rows: [...rows.slice(0, lunchIndex - 1), incoming,
      ...(arriveAtMeal < mealStart ? [{ ...wait, hotspot_start_time: at(arriveAtMeal), hotspot_end_time: at(mealStart),
        hotspot_traveling_time: at(mealStart - arriveAtMeal) }] : []),
      { ...lunch, hotspot_start_time: at(mealStart), hotspot_end_time: at(mealEnd) },
      leg(mealEnd, arrival, plan.pair.after), ...shifted,
    ] };
  }
  return best?.rows.map((row, index) => ({ ...row, hotspot_order: index + 1 }));
}
