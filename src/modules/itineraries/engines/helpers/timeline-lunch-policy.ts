/** Business-local wall-clock seconds, not UTC timestamps. */
export const LUNCH_START_SECONDS = 13 * 3600;
export const LUNCH_DURATION_MINUTES = 45;
export const LUNCH_END_SECONDS = LUNCH_START_SECONDS + LUNCH_DURATION_MINUTES * 60;
export const LUNCH_LABEL = 'Lunch Break';

export function flexibleLunchWindow() {
  const read = (value: string | undefined) => {
    const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value?.trim() ?? '');
    return match ? Number(match[1]) * 60 + Number(match[2]) : undefined;
  };
  const start = read(process.env.DVI_LUNCH_WINDOW_START) ?? 12 * 60;
  const end = read(process.env.DVI_LUNCH_WINDOW_END) ?? 15 * 60;
  return end - start >= LUNCH_DURATION_MINUTES ? { start, end } : { start: 12 * 60, end: 15 * 60 };
}

export function isFullLunch(start: number, end: number): boolean {
  return Number.isFinite(start) && start >= 0 && end < 1440 && end - start === LUNCH_DURATION_MINUTES;
}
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

/**
 * Schedule a final, uninterrupted hotel transfer using its measured duration
 * (including the existing travel buffer). Never shorten the drive to fit.
 * Call only for a lunch-eligible route; all inputs are absolute route seconds.
 */
export function lunchSafeFinalTransfer(start: number, end: number, deadline: number): { start: number; end: number } | null {
  if (![start, end, deadline].every(Number.isFinite) || start < 0 || end < start) return null;
  const safeStart = overlapsLunch(start, end) ? LUNCH_END_SECONDS : start;
  const safeEnd = safeStart + (end - start);
  return safeEnd <= deadline ? { start: safeStart, end: safeEnd } : null;
}

/** Fallback only when moving the whole final transfer after lunch cannot fit.
 * Distance shares are planning estimates; total stored KM, travel and buffer
 * are conserved. The existing road buffer is allocated after driving time.
 */
export function splitLunchFinalTransfer(
  start: number, end: number, deadline: number,
  travelSeconds: number, bufferSeconds: number, distanceKm: number,
): Array<{ start: number; end: number; travelSeconds: number; bufferSeconds: number; distanceKm: string }> | null {
  if (![start, end, deadline, travelSeconds, bufferSeconds].every(Number.isSafeInteger) ||
      start < 0 || start >= LUNCH_START_SECONDS || end <= LUNCH_START_SECONDS ||
      travelSeconds <= 0 || bufferSeconds < 0 || end - start !== travelSeconds + bufferSeconds ||
      !Number.isFinite(distanceKm) || distanceKm <= 0) return null;
  const before = LUNCH_START_SECONDS - start;
  const arrival = end + LUNCH_END_SECONDS - LUNCH_START_SECONDS;
  // This fallback requires actual driving on both sides of lunch.
  if (arrival > deadline || before >= travelSeconds) return null;
  const cents = Math.round(distanceKm * 100);
  if (!Number.isSafeInteger(cents) || cents < 2) return null;
  const firstCents = Math.max(1, Math.min(cents - 1, Math.round(cents * before / travelSeconds)));
  return [
    { start, end: LUNCH_START_SECONDS, travelSeconds: before, bufferSeconds: 0, distanceKm: (firstCents / 100).toFixed(2) },
    { start: LUNCH_END_SECONDS, end: arrival, travelSeconds: travelSeconds - before, bufferSeconds, distanceKm: ((cents - firstCents) / 100).toFixed(2) },
  ];
}

/** The same admission rule is used before adding a visit and when building the
 * final hotel transfer. Keep the existing uninterrupted-first, split-second
 * policy; never shorten a drive or its buffer to meet the deadline. */
export function planLunchFinalTransfer(
  start: number, deadline: number, travelSeconds: number, bufferSeconds: number,
  distanceKm: number, allowSplit: boolean,
): { start: number; end: number; parts: ReturnType<typeof splitLunchFinalTransfer> } | null {
  if (![start, deadline, travelSeconds, bufferSeconds].every(Number.isSafeInteger) ||
      start < 0 || travelSeconds < 0 || bufferSeconds < 0) return null;
  const end = start + travelSeconds + bufferSeconds;
  const scheduled = lunchSafeFinalTransfer(start, end, deadline);
  if (scheduled) return { ...scheduled, parts: null };
  const parts = allowSplit ? splitLunchFinalTransfer(start, end, deadline, travelSeconds, bufferSeconds, distanceKm) : null;
  return parts ? { start: parts[0].start, end: parts[1].end, parts } : null;
}
