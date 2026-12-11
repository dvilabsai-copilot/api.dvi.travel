const defaultArrivalMargins = { hotel: 20, rail: 30, domestic: 30, international: 45, road: 0 };

export function arrivalMarginMinutes(kind: keyof typeof defaultArrivalMargins): number {
  const value = process.env[`DVI_DAILY_${kind.toUpperCase()}_MARGIN_MIN`];
  return value && /^\d{1,3}$/.test(value) && Number(value) <= 180 ? Number(value) : defaultArrivalMargins[kind];
}

export function bufferedRoadMinutes(roadMinutes: number, final: boolean): number {
  return Math.ceil(roadMinutes * 1.35) + (final ? 15 : 5);
}

export function sightseeingDriveMinutes(roadMinutes: number, km: number): number {
  return roadMinutes === 0 && km === 0 ? 0 : bufferedRoadMinutes(roadMinutes, false);
}
