/** Business-local wall-clock seconds, not UTC timestamps. */
export const LUNCH_START_SECONDS = 13 * 3600;
export const LUNCH_END_SECONDS = 13 * 3600 + 45 * 60;
export const LUNCH_LABEL = 'Lunch Break';
export function overlapsLunch(start: number, end: number): boolean {
  return end > start && start < LUNCH_END_SECONDS && end > LUNCH_START_SECONDS;
}
export function requiresLunch(input: { isArrivalDay: boolean; isDepartureDay: boolean; arrivalSeconds: number; routeStartSeconds: number; routeEndSeconds: number }): boolean {
  return !input.isDepartureDay && (!input.isArrivalDay || input.arrivalSeconds < 12 * 3600) && input.routeStartSeconds <= LUNCH_START_SECONDS && input.routeEndSeconds >= LUNCH_END_SECONDS;
}
/** Keep the actual drive before lunch when it fits; otherwise depart after lunch. */
export function lunchSafeDeparture(current: number, travel: number, visitStart: number, visitEnd: number): { departure: number; evaluationDeparture: number } | null {
  const driveCrosses = overlapsLunch(current, current + travel);
  if (!driveCrosses && !overlapsLunch(visitStart, visitEnd)) return null;
  const departure = driveCrosses ? LUNCH_END_SECONDS : current;
  return { departure, evaluationDeparture: Math.max(departure, LUNCH_END_SECONDS - travel) };
}
/** Remove the lunch interval from a flexible waiting/leisure row. */
export function outsideLunch(start: number, end: number): Array<[number, number]> {
  if (!overlapsLunch(start, end)) return [[start, end]];
  const parts: Array<[number, number]> = [];
  if (start < LUNCH_START_SECONDS) parts.push([start, LUNCH_START_SECONDS]);
  if (end > LUNCH_END_SECONDS) parts.push([LUNCH_END_SECONDS, end]);
  return parts;
}
