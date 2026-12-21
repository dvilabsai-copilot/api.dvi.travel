import { distanceFromRoute, proposedSmartAddRoadShapes, stayRoadGraphs, type RoutedLeg, type TripPoint } from './trip-advisor-road';

// A corridor is a discovery filter only. Neither offsets nor geometry supply scheduled driving minutes.
export function corridorDistance(anchors: TripPoint[], legs: RoutedLeg[] | null) {
  if (!legs || anchors.length < 2 || legs.length !== anchors.length - 1) return;
  const sections: { line: TripPoint[]; west: number; east: number; north: number; south: number }[] = [];
  for (const [i, leg] of legs.entries()) {
    const points = leg.coordinates.map(([lon, lat]) => ({ lon, lat }));
    if (points.length < 2 || points.some(p => !Number.isFinite(p.lon) || !Number.isFinite(p.lat) ||
        Math.abs(p.lon) > 180 || Math.abs(p.lat) > 90) ||
      !Number.isFinite(leg.km) || leg.km <= 0 || !Number.isFinite(leg.minutes) || leg.minutes <= 0 ||
      distanceFromRoute(anchors[i], [points[0]]) > 2 ||
      distanceFromRoute(anchors[i + 1], [points.at(-1)!]) > 2) return;
    for (let j = 0; j + 1 < points.length; j += 64) {
      const line = points.slice(j, j + 65);
      const xs = line.map(p => p.lon), ys = line.map(p => p.lat);
      sections.push({ line, west: Math.min(...xs), east: Math.max(...xs), south: Math.min(...ys), north: Math.max(...ys) });
    }
  }
  return (point: TripPoint) => {
    let nearest = Infinity;
    const dx = 7 / (111 * Math.cos(point.lat * Math.PI / 180));
    for (const s of sections) {
      if (point.lat < s.south - 7/111 || point.lat > s.north + 7/111 ||
          point.lon < s.west - dx || point.lon > s.east + dx) continue;
      nearest = Math.min(nearest, distanceFromRoute(point, s.line));
    }
    return nearest;
  };
}

type Corridor = NonNullable<ReturnType<typeof corridorDistance>> & {graph:string};
const cache = new Map<string, {until:number; distance:Corridor}>();
export async function routeCorridor(anchors: TripPoint[], deadlineMs = Infinity) {
  const deadline = Math.min(Date.now() + 2800, deadlineMs);
  for (const graph of stayRoadGraphs()) {
    const key = JSON.stringify([graph,anchors]);
    const cached = cache.get(key);
    if (cached && cached.until > Date.now()) return cached.distance;
    const ms = deadline - Date.now();
    if (ms <= 0) break;
    const signal = AbortSignal.timeout(ms);
    const legs = await proposedSmartAddRoadShapes(anchors, (url, init) => fetch(url, { ...init, signal }), graph);
    const measure = corridorDistance(anchors, legs);
    if (!measure) continue;
    const distance = Object.assign(measure, {graph});
    if (cache.size >= 32) cache.delete(cache.keys().next().value!);
    cache.set(key, { until: Date.now() + 120000, distance });
    return distance;
  }
}
