import type { Prisma } from '@prisma/client';
import type { readSelection } from './hotspot-selection-evidence';
import { excludedSightseeingFixtures, learnVenueNames, reviewedSightseeingVenue } from './sightseeing-venue-identity';

type Saved = NonNullable<Awaited<ReturnType<typeof readSelection>>>;
const venue = (id: number) => reviewedSightseeingVenue(id) ?? id;

// A display projection of a saved run. Never re-run routing, rank today's
// catalogue or replace historical skip reasons when opening Learn.
export async function learnDayHistory(db: Prisma.TransactionClient, saved: Saved) {
  const seen = new Set(saved.selected.map(s => venue(s.id)));
  const excluded = new Set(excludedSightseeingFixtures());
  const rejected = saved.rejected.filter(s => {
    if (excluded.has(s.id)) return false;
    const id = venue(s.id);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  const name = await learnVenueNames(db,[...saved.selected,...rejected].map(s=>s.id));
  return {...saved,
    selected:saved.selected.map(s=>({...s,name:name(s.id,s.name)})),
    rejected:rejected.map(s=>({...s,name:name(s.id,s.name)}))};
}
