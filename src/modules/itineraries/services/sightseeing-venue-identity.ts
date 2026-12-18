import type { Prisma } from '@prisma/client';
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

// Display the canonical catalogue name for reviewed entrances without
// substituting their IDs, coordinates, opening windows or saved distances.
export async function learnVenueNames(db: Prisma.TransactionClient, ids: number[]) {
  const canonical = [...new Set(ids.flatMap(id => {
    const primary = reviewedSightseeingVenue(id);
    return primary && primary !== id ? [primary] : [];
  }))];
  const rows = canonical.length ? await db.dvi_hotspot_place.findMany({
    where:{hotspot_ID:{in:canonical},status:1,deleted:0}, select:{hotspot_ID:true,hotspot_name:true},
  }) : [];
  const names = new Map(rows.map(row=>[row.hotspot_ID,row.hotspot_name?.trim()]));
  return (id:number, fallback:string) => names.get(reviewedSightseeingVenue(id) ?? id) || fallback;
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
