import type { Candidate } from './daily-optimization.types';

let previous: string | undefined;
let reviewed = new Map<number, number>();

/** Only explicitly reviewed catalogue aliases share a visit identity. */
export function reviewedSightseeingVenue(id: number): number | undefined {
  const setting = process.env.DVI_SIGHTSEEING_VENUE_ALIASES ?? '';
  if (setting !== previous) {
    previous = setting;
    reviewed = new Map();
    for (const group of setting.split(',')) {
      if (!/^\s*\d+(?::\d+)+\s*$/.test(group)) continue;
      const ids = group.split(':').map(Number);
      if (ids.some(value => !Number.isSafeInteger(value) || value < 1 || reviewed.has(value))) continue;
      for (const value of ids) reviewed.set(value, ids[0]);
    }
  }
  return reviewed.get(id);
}

/** Find a different catalogue record for the same reviewed venue. */
export function findReviewedSightseeingAlias(id: number, occupiedIds: Iterable<number>): number | undefined {
  const venue = reviewedSightseeingVenue(id);
  if (venue === undefined) return;
  for (const occupiedId of occupiedIds) {
    if (occupiedId !== id && reviewedSightseeingVenue(occupiedId) === venue) return occupiedId;
  }
}

export function visitsRepeatVenue(ids: number[], candidates: ReadonlyMap<number, Candidate>, occupied: Iterable<number> = []) {
  const used = new Set(occupied);
  for (const id of ids) {
    const candidate = candidates.get(id);
    const venue = candidate?.physicalVenueId;
    if (venue === undefined) continue;
    if (used.has(venue) && !candidate.explicitVenueRepeat) return true;
    used.add(venue);
  }
  return false;
}
