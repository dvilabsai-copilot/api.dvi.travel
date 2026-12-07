/** A route with no explicit Via Route hotspot IDs remains in automatic mode. */
export const normaliseViaSelectedHotspotIds = (value: unknown): number[] => {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new Error('Selected Via Route hotspots must be an array.');
  if (value.length > 25) throw new Error('Select at most 25 Via Route hotspots per day.');
  const ids = value.map(Number);
  if (ids.some(id => !Number.isSafeInteger(id) || id <= 0)) {
    throw new Error('Every selected Via Route hotspot must have a valid positive master ID.');
  }
  return [...new Set(ids)];
};

const cleanLocation = (value: unknown): string => String(value ?? '')
  .normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase();

/** A hotspot master From or To Location must match a selected Via Route name. */
export const hotspotBelongsToSelectedVia = (
  master: { hotspot_location?: unknown; hotspot_to_location?: unknown },
  viaNames: readonly string[],
): boolean => {
  const allowed = new Set(viaNames.map(cleanLocation).filter(Boolean));
  if (!allowed.size) return false;
  const associations = [master.hotspot_location, master.hotspot_to_location]
    .flatMap(value => String(value ?? '').split('|').map(cleanLocation))
    .filter(Boolean);
  return associations.some(value => allowed.has(value));
};

export function assertSelectedOnlyVisits(
  routeDay: number,
  selected: readonly number[],
  scheduled: readonly number[],
): void {
  if (selected.length === 0) return; // AUTO remains completely unchanged.
  const intended = new Set(normaliseViaSelectedHotspotIds([...selected]));
  const actual = new Set(scheduled.map(Number).filter(n => Number.isSafeInteger(n) && n > 0));
  const missing = [...intended].filter(id => !actual.has(id));
  const extras = [...actual].filter(id => !intended.has(id));
  const duplicateVisits = scheduled.length !== actual.size;
  if (missing.length || extras.length || duplicateVisits) {
    throw new Error(`Day ${routeDay}: selected-only sightseeing cannot be saved. ` +
      `${missing.length} selected hotspot(s) could not be scheduled and ` +
      `${extras.length} unselected hotspot(s) were generated; ` +
      `${duplicateVisits ? 'duplicate visits were generated' : 'no duplicate visits'}. Adjust Via Route hotspots, times or operating hours.`);
  }
}
/** The database stores a per-day union, not the original per-Via checkbox groups.
 * Restore each ID once, against its first matching saved Via Route. Preserve
 * stale IDs under the first saved Via Route so they are never silently lost. */
export function groupSavedViaSelectedHotspotIds(
  selected: unknown,
  vias: readonly { itinerary_via_location_ID: unknown; itinerary_via_location_name: unknown }[],
  masters: readonly { hotspot_ID: unknown; hotspot_location?: unknown; hotspot_to_location?: unknown }[],
): Record<string, number[]> {
  const groups: Record<string, number[]> = {};
  const validVias = vias.filter(v => Number.isSafeInteger(Number(v.itinerary_via_location_ID)) && Number(v.itinerary_via_location_ID) > 0);
  for (const id of normaliseViaSelectedHotspotIds(selected)) {
    const master = masters.find(m => Number(m.hotspot_ID) === id);
    const match = validVias.find(v => master && hotspotBelongsToSelectedVia(master, [String(v.itinerary_via_location_name ?? '')])) ?? validVias[0];
    if (!match) continue;
    (groups[String(match.itinerary_via_location_ID)] ??= []).push(id);
  }
  return groups;
}
