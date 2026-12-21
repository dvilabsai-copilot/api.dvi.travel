/** Display the same drive duration after an avoidable wait at the pickup hotel. */
export function hotelDriveAfterWait(driveStart: number | null, driveEnd: number | null,
  waitStart: number | null, waitEnd: number | null) {
  if (driveStart === null || driveEnd === null || waitStart === null || waitEnd === null ||
    driveEnd !== waitStart || waitEnd <= waitStart) return null;
  return { start: waitEnd - Math.max(0, driveEnd - driveStart), end: waitEnd };
}
