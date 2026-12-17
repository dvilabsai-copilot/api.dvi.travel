import type { dvi_hotspot_place } from '@prisma/client';
import { hotspotBelongsToSelectedVia } from '../utils/via-selected-hotspot-mode';
import type { RoutePoint, SavedStop } from './daily-optimization.types';
import { distanceFromRoute } from './trip-advisor-road';

type ViaEvidence = {
  visits: ReadonlySet<SavedStop>;
  cityViaRefs: ReadonlySet<string>;
  points: RoutePoint[];
  locations: ReadonlyMap<number, Pick<dvi_hotspot_place, 'hotspot_location' | 'hotspot_to_location'>>;
};

// A location tag alone can include outlying venues. Require a visit near the configured pin.
const waypointVicinityKm = 5;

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
      const matches = cityVias.filter(candidate => candidate.point && hotspotBelongsToSelectedVia(location, [candidate.name]) &&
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
