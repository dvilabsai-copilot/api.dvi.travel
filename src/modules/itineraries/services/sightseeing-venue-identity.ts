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

// Explicitly configured synthetic records never appear as potential additions.
// This does not archive master data or remove visits from existing itineraries.
export function excludedSightseeingFixtures() {
  return [...new Set((process.env.DVI_SIGHTSEEING_EXCLUDED_FIXTURES ?? '').split(',')
    .map(token => token.trim()).filter(token => /^[1-9]\d*$/.test(token)).map(Number)
    .filter(id => Number.isSafeInteger(id) && id <= 2147483647))];
}

export function sightseeingDisplayName(name: string) {
  return name.replace(/\s+\[QA [^\[\]]+\]$/i, '').trim() || name;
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
  return (id:number, fallback:string) => sightseeingDisplayName(names.get(reviewedSightseeingVenue(id) ?? id) || fallback);
}

// Apply only to the final display projection. Routing, exclusions, prices and
// opening hours must continue to use the saved entrance, not the primary ID.
export function displayVenueSegments(segments: Record<string, any>[],
  masters: { hotspot_ID: number; hotspot_name: string | null }[],
  display: (id: number, fallback: string) => string) {
  const aliases = new Map<string,string>();
  for (const row of masters) {
    const raw = row.hotspot_name?.trim();
    if (!raw) continue;
    const name = display(row.hotspot_ID,raw);
    if (name !== raw) aliases.set(raw,name);
  }
  if (!aliases.size) return segments;
  return segments.map(segment => {
    if (segment.type === 'attraction') {
      const name = display(segment.hotspotId,segment.name);
      return name === segment.name ? segment : {...segment,name};
    }
    if (segment.type !== 'travel') return segment;
    const copy = {...segment};
    for (const field of ['from','to','fromName','toName','displayFromName','displayToName']) {
      if (typeof copy[field] !== 'string') continue;
      for (const [raw,name] of aliases) {
        if (copy[field] === raw) copy[field] = name;
        else if (copy[field] === 'Lunch stop (en route to ' + raw + ')') copy[field] = 'Lunch stop (en route to ' + name + ')';
      }
    }
    if (segment.text === 'Travelling from ' + segment.from + ' to ' + segment.to) {
      copy.text = 'Travelling from ' + copy.from + ' to ' + copy.to;
    }
    return copy;
  });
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
