import { LUNCH_LABEL, LUNCH_START_SECONDS, LUNCH_END_SECONDS } from "./timeline-lunch-policy";

export function findTerminalTravelAndOvernightRows(
  rows: any[],
  lastVisitEnd: number,
): { finalTravel: any; overnight: any } | null {
  const timestamp = (value: any): number =>
    value ? new Date(value).getTime() : NaN;

  if (!Number.isFinite(lastVisitEnd)) {
    return null;
  }

  const terminalTravels = rows.filter((row: any) => {
    if (Number(row?.item_type) !== 5) {
      return false;
    }

    const start = timestamp(row?.hotspot_start_time);
    const end = timestamp(row?.hotspot_end_time);
    return (
      Number.isFinite(start) &&
      Number.isFinite(end) &&
      start >= lastVisitEnd &&
      end > start
    );
  });

  let finalTravel: any;
  if (terminalTravels.length === 1) {
    finalTravel = terminalTravels[0];
  } else if (terminalTravels.length === 2) {
    const [before, after] = [...terminalTravels].sort((a, b) =>
      timestamp(a.hotspot_start_time) - timestamp(b.hotspot_start_time));
    const lunchStart = timestamp(before.hotspot_end_time);
    const lunchEnd = timestamp(after.hotspot_start_time);
    const wallSeconds = (value: number) => {
      const date = new Date(value);
      return date.getUTCHours() * 3600 + date.getUTCMinutes() * 60 + date.getUTCSeconds();
    };
    const lunch = rows.filter(row => Number(row.item_type) === 3 &&
      Number(row.allow_break_hours) === 1 && Number(row.allow_via_route || 0) !== 1 &&
      String(row.via_location_name) === LUNCH_LABEL &&
      timestamp(row.hotspot_start_time) === lunchStart && timestamp(row.hotspot_end_time) === lunchEnd);
    if (lunch.length !== 1 || wallSeconds(lunchStart) !== LUNCH_START_SECONDS ||
        wallSeconds(lunchEnd) !== LUNCH_END_SECONDS || lunchEnd - lunchStart !== 45 * 60 * 1000 ||
        [before, after].some(row => !Number.isFinite(Number(row.hotspot_travelling_distance)) ||
          Number(row.hotspot_travelling_distance) <= 0)) return null;
    finalTravel = after;
  } else {
    return null;
  }
  const finalArrival = timestamp(finalTravel.hotspot_end_time);
  const overnightMarkers = rows.filter((row: any) => {
    if (Number(row?.item_type) !== 6) {
      return false;
    }

    return (
      timestamp(row?.hotspot_start_time) === finalArrival &&
      timestamp(row?.hotspot_end_time) === finalArrival
    );
  });

  if (overnightMarkers.length !== 1) {
    return null;
  }

  return { finalTravel, overnight: overnightMarkers[0] };
}
