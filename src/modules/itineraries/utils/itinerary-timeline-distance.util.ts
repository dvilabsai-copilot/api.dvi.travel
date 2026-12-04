type TimelineDistanceSegment = {
  type?: unknown;
  distance?: unknown;
};

/**
 * Display-only total of the final scheduled travel rows, in kilometres.
 * Return undefined only for a no-travel day without expected movement, so
 * existing legacy display behavior is preserved. A missing or synthetic zero
 * travel distance must not silently reduce a reported journey total.
 */
export function resolveTimelineDistance(
  segments: readonly TimelineDistanceSegment[],
  expectsTravel: boolean,
): string | undefined {
  let count = 0;
  let totalHundredths = 0;

  for (const segment of segments) {
    if (segment?.type !== 'travel') continue;
    count += 1;
    const match = /^(\d+(?:\.\d{1,2})?)\s+KM$/i.exec(
      String(segment.distance ?? '').trim(),
    );
    if (!match) return '--';

    const hundredths = Math.round(Number(match[1]) * 100);
    // Same-place rows are already suppressed by the details service.
    // Remaining 0.00 KM rows may be unmeasured synthetic transfers.
    if (!Number.isSafeInteger(hundredths) || hundredths <= 0) return '--';
    totalHundredths += hundredths;
    if (!Number.isSafeInteger(totalHundredths)) return '--';
  }

  if (count === 0) return expectsTravel ? '--' : undefined;
  return `${(totalHundredths / 100).toFixed(2)} KM`;
}
