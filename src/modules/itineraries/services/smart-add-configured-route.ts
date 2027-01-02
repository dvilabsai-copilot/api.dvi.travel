// Hotspot Master stores separate pipe-delimited lists of From and To labels.
// Do not split commas (e.g. "Bangalore, International Airport"), strip terminal
// names, use city aliases, match substrings, or treat a missing To as a wildcard.
type MasterRoute = { hotspot_ID: number; hotspot_location: string | null; hotspot_to_location: string | null };
type Route = { routeId: number; from: string; to: string };
const key = (value: string | null | undefined) => (value ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
const keys = (value: string | null) => new Set((value ?? '').split('|').map(key).filter(Boolean));

export function matchesConfiguredHotspotRoute(master: Pick<MasterRoute, 'hotspot_location' | 'hotspot_to_location'>,
  from: string, to: string): boolean {
  const origin = key(from), destination = key(to);
  return !!origin && !!destination && keys(master.hotspot_location).has(origin) && keys(master.hotspot_to_location).has(destination);
}

// Index only the configured entrances, before grouping venue aliases or
// calculating availability, counts, pagination or recommendations.
export function configuredHotspotsByRoute(routes: readonly Route[], catalogue: readonly MasterRoute[]) {
  const memberships = catalogue.map(row => ({id: row.hotspot_ID, from: keys(row.hotspot_location), to: keys(row.hotspot_to_location)}));
  return new Map(routes.map(route => {
    const origin = key(route.from), destination = key(route.to);
    return [route.routeId, new Set(memberships.filter(row => !!origin && !!destination &&
      row.from.has(origin) && row.to.has(destination)).map(row => row.id))] as const;
  }));
}
