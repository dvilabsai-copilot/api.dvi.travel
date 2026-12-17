import type { dvi_hotspot_place } from '@prisma/client';
import { normalizeCityAlias } from '../utils/city-normalization.util';
import { hotspotBelongsToSelectedVia } from '../utils/via-selected-hotspot-mode';
import type { RoutePoint, SavedStop } from './daily-optimization.types';
import { distanceFromRoute } from './trip-advisor-road';

type VenueLocation = Pick<dvi_hotspot_place, 'hotspot_location' | 'hotspot_to_location'>;
type ViaEvidence = {
  visits: ReadonlySet<SavedStop>;
  cityViaRefs: ReadonlySet<string>;
  points: RoutePoint[];
  locations: ReadonlyMap<number, VenueLocation>;
};

// A location tag alone can include outlying venues. Require a visit near the configured pin.
const waypointVicinityKm = 5;
const locationKey = (value?: string | null) => String(value ?? '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
const facilityLabelSuffix = /\b(?:airport|railway station|bus stand|terminal|fort|palace|temple|church|mosque|museum|beach)$/;

export function isSavedCityVia(name: string, city: string | null | undefined, state: string | null | undefined,
  knownStates: ReadonlySet<string>, knownCountries: ReadonlySet<string>) {
  const [label, region, country, ...extra] = name.split(',').map(locationKey);
  const normalizedCity = normalizeCityAlias(city);
  if (!normalizedCity || normalizeCityAlias(label) !== normalizedCity || extra.length ||
      facilityLabelSuffix.test(label) || region === '' || (country !== undefined && !knownCountries.has(country))) return false;
  if (region === undefined) return true;
  const recordedState = locationKey(state);
  return recordedState ? recordedState === region : knownStates.has(region);
}

function visitBelongsToCityVia(location: VenueLocation, name: string) {
  if (hotspotBelongsToSelectedVia(location, [name])) return true;
  const [label, state, country] = name.split(',').map(locationKey);
  const city = normalizeCityAlias(label);
  if (!city) return false;
  return [location.hotspot_location, location.hotspot_to_location].some(value => value?.split('|').some(tag => {
    const [first, middle, last, ...extra] = tag.split(',').map(locationKey);
    if (extra.length) return false;
    if (normalizeCityAlias(first) === city && (middle === undefined || (middle === state && last === country))) return true;
    // The master also uses tags such as "Katpadi, Railway Station, Vellore".
    return !!first && /^(?:railway station|rail station|airport|bus stand)$/.test(middle ?? '') &&
      normalizeCityAlias(last) === city;
  }));
}

export function recoverSavedViaStops(stops: SavedStop[], vias: RoutePoint[],
  { visits, cityViaRefs, points, locations }: ViaEvidence) {
  const recorded = new Set(stops.filter(stop => stop.kind === 'via').map(stop => stop.ref));
  const missing = vias.filter(via => !recorded.has(via.ref));
  if (!missing.length || missing.some(via => !cityViaRefs.has(via.ref))) return { stops, warnings: [] };

  const cityVias = vias.filter(via => cityViaRefs.has(via.ref));
  const byRef = new Map(points.map(point => [point.ref, point.point]));
  const inferred = new Map<number, RoutePoint>();
  for (const via of missing) {
    const index = stops.findIndex(stop => {
      if (!visits.has(stop) || stop.start == null || stop.end == null || stop.end <= stop.start) return false;
      const location = locations.get(Number(stop.ref.slice(1)));
      const point = byRef.get(stop.ref);
      if (!location || !point) return false;
      const matches = cityVias.filter(candidate => candidate.point && visitBelongsToCityVia(location, candidate.name) &&
        distanceFromRoute(point, [candidate.point]) <= waypointVicinityKm);
      return matches.length === 1 && matches[0] === via;
    });
    if (index < 0 || inferred.has(index)) return { stops, warnings: [] };
    inferred.set(index, via);
  }

  // Place the waypoint on the approach to its first saved visit. The exact time at
  // the pin is unknown. Proposals retain the pin and calculate the real road legs.
  const recovered = stops.flatMap((stop, index): SavedStop[] => {
    const via = inferred.get(index);
    return via ? [{ ref: via.ref, name: via.name, kind: 'via', start: null, end: null }, stop] : [stop];
  });
  if (recovered.filter(stop => stop.kind === 'via').map(stop => stop.ref).join() !== vias.map(via => via.ref).join()) {
    return { stops, warnings: [] };
  }
  return { stops: recovered, warnings: [...inferred].map(([index, via]) =>
    `The saved visit to ${stops[index].name} confirms the route reaches ${via.name}. Proposals use the configured waypoint.`) };
}
