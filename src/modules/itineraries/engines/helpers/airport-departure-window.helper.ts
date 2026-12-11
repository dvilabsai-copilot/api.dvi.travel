/** Same-day airport reporting window. Keep the full measured drive and buffer. */
export function airportTransferSlot(input: { pickup: number; deadline: number; travel: number; buffer: number; margin: number; reserveLeisure: boolean }): { start: number; end: number; leisureSeconds: number } | null {
  const { pickup, deadline, travel, buffer, margin, reserveLeisure } = input;
  if (![pickup,deadline,travel,buffer,margin].every(Number.isSafeInteger) || pickup < 0 || deadline >= 86400 || deadline <= pickup || travel <= 0 || buffer < 0 || margin < 0) return null;
  const target = deadline - margin;
  const latest = target - travel - buffer;
  if (latest < pickup) return null;
  const start = reserveLeisure ? latest : pickup;
  return { start, end: start + travel + buffer, leisureSeconds: start - pickup };
}
