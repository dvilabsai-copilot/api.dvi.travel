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
  options: { allowMissing?: boolean } = {},
): void {
  if (selected.length === 0) return; // AUTO remains completely unchanged.
  const intended = new Set(normaliseViaSelectedHotspotIds([...selected]));
  const actual = new Set(scheduled.map(Number).filter(n => Number.isSafeInteger(n) && n > 0));
  const missing = [...intended].filter(id => !actual.has(id));
  const extras = [...actual].filter(id => !intended.has(id));
  const duplicateVisits = scheduled.length !== actual.size;
  if ((!options.allowMissing && missing.length) || extras.length || duplicateVisits) {
    throw new Error(`Day ${routeDay}: selected-only sightseeing cannot be saved. ` +
      `${missing.length} selected hotspot(s) could not be scheduled and ` +
      `${extras.length} unselected hotspot(s) were generated; ` +
      `${duplicateVisits ? 'duplicate visits were generated' : 'no duplicate visits'}. Adjust Via Route hotspots, times or operating hours.`);
  }
}
/** Stable checkbox groups. The group key is the exact stored Via Route ID. */
export type ViaHotspotGroups = Record<string, number[]>;
export function normaliseViaHotspotGroups(
  value: unknown,
  vias: readonly { itinerary_via_location_ID: unknown; itinerary_via_location_name?: unknown }[],
  selected: readonly number[],
): ViaHotspotGroups {
  const ids = normaliseViaSelectedHotspotIds([...selected]);
  const viaIds = new Set(vias.map(v => Number(v.itinerary_via_location_ID))
    .filter(id => Number.isSafeInteger(id) && id > 0));
  if (value === undefined || value === null) {
    if (ids.length === 0) return {};
    if (viaIds.size === 1) return { [String([...viaIds][0])]: ids };
    throw new Error('Exact checkbox groups are required when multiple Via Routes share selected hotspots. Reopen the updated editor.');
  }
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('Via Route hotspot groups must be an object.');
  const groups: ViaHotspotGroups = {};
  const union = new Set<number>();
  for (const [key, values] of Object.entries(value)) {
    const viaId = Number(key);
    if (!/^\d+$/.test(key) || !viaIds.has(viaId) || !Array.isArray(values) || values.length > 25) {
      throw new Error('Via Route checkbox group contains an invalid Via Route ID or list.');
    }
    const selectedForVia = normaliseViaSelectedHotspotIds(values);
    if (selectedForVia.length !== values.length) throw new Error('Duplicate hotspot IDs in a Via Route checkbox group.');
    if (selectedForVia.length) groups[String(viaId)] = selectedForVia;
    for (const id of selectedForVia) union.add(id);
  }
  if (union.size !== ids.length || ids.some(id => !union.has(id))) {
    throw new Error('Saved Via Route checkbox groups do not match the selected hotspot IDs.');
  }
  return groups;
}
/** Detect real checkbox-only updates independently from unchanged route geometry. */
export function didViaSelectionChange(
  oldIds: unknown, oldGroups: unknown, nextIds: readonly number[], nextGroups: ViaHotspotGroups,
): boolean {
  const old = normaliseViaSelectedHotspotIds(oldIds);
  const next = normaliseViaSelectedHotspotIds([...nextIds]);
  if (old.length !== next.length || old.some((id, i) => id !== next[i])) return true;
  const canonical = (value: unknown) => {
    if (value === null || value === undefined) return '[]';
    if (typeof value !== 'object' || Array.isArray(value)) return JSON.stringify(value);
    return JSON.stringify(Object.entries(value).sort(([a], [b]) => Number(a) - Number(b))
      .map(([key, ids]) => [key, Array.isArray(ids) ? [...ids].map(Number).sort((a,b) => a-b) : ids]));
  };
  return canonical(oldGroups) !== canonical(nextGroups);
}
/** Read an exact saved mapping; never guess the first Via Route on a multi-Via day. */
export function restoreExactViaHotspotGroups(
  selected: unknown,
  storedGroups: unknown,
  vias: readonly { itinerary_via_location_ID: unknown; itinerary_via_location_name?: unknown }[],
): ViaHotspotGroups {
  return normaliseViaHotspotGroups(storedGroups, vias, normaliseViaSelectedHotspotIds(selected));
}
/** Reserve every explicit visit before automatic scheduling begins on Day 1. */
export function reserveExplicitViaVisits(
  routes: readonly { itinerary_route_ID: unknown; via_selected_hotspot_ids: unknown }[],
): Map<number, number> {
  const ownedBy = new Map<number, number>();
  for (const route of routes) {
    const routeId = Number(route.itinerary_route_ID);
    for (const id of normaliseViaSelectedHotspotIds(route.via_selected_hotspot_ids)) {
      if (ownedBy.has(id) && ownedBy.get(id) !== routeId) {
        throw new Error(`Hotspot ${id} is explicitly selected on multiple days. Select one day.`);
      }
      ownedBy.set(id, routeId);
    }
  }
  return ownedBy;
}
export function mayAutoScheduleViaHotspot(ownedBy: ReadonlyMap<number, number>, routeId: number, hotspotId: number): boolean {
  const owner = ownedBy.get(hotspotId);
  return owner === undefined || owner === routeId;
}
export function removeSelectedVisitFromGroups(
  selected: unknown,
  groups: unknown,
  hotspotId: number,
  vias: readonly { itinerary_via_location_ID: unknown; itinerary_via_location_name?: unknown }[],
): { ids: number[]; groups: ViaHotspotGroups | null } {
  const ids = normaliseViaSelectedHotspotIds(selected).filter(id => id !== hotspotId);
  // Older multi-Via records lack the original mapping. The deletion must still
  // succeed without inventing a false checkbox location for remaining IDs.
  if (groups == null && vias.length > 1) return { ids, groups: null };
  const before = normaliseViaHotspotGroups(groups, vias, normaliseViaSelectedHotspotIds(selected));
  const after: ViaHotspotGroups = {};
  for (const [via, values] of Object.entries(before)) {
    const remaining = values.filter(id => id !== hotspotId);
    if (remaining.length) after[via] = remaining;
  }
  normaliseViaHotspotGroups(after, vias, ids);
  return { ids, groups: after };
}
