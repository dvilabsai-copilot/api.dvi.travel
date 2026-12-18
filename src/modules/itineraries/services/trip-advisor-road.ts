import { createHash } from 'node:crypto';

export type TripPoint = { lat: number; lon: number };
export type RoadLeg = [minutes: number, kilometres: number];

export type RoadTravel = { refs: string[]; matrix: (RoadLeg | null)[][] };

export function tripAdvisorRouteEstimate(roadTravel: RoadTravel | null | undefined, waypointCount: number) {
  if (!roadTravel) return null;
  const refs = ['start', ...Array.from({ length: waypointCount }, (_, i) => `via${i + 1}`), 'end'];
  const indexes = refs.map(ref => roadTravel.refs.indexOf(ref));
  let driveMinutes = 0;
  let roadKm = 0;
  for (let i = 1; i < indexes.length; i++) {
    const leg = roadTravel.matrix[indexes[i - 1]]?.[indexes[i]];
    if (!leg) return null;
    driveMinutes += leg[0];
    roadKm += leg[1];
  }
  return { driveMinutes, roadKm: Math.round(roadKm * 10) / 10 };
}

export function tripPoint(latitude: unknown, longitude: unknown): TripPoint | null {
  if (latitude == null || longitude == null || !String(latitude).trim() || !String(longitude).trim()) return null;
  const lat = Number(latitude);
  const lon = Number(longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180 || (lat === 0 && lon === 0)) return null;
  return { lat: Number(lat.toFixed(6)), lon: Number(lon.toFixed(6)) };
}

export function distanceFromRoute(point: TripPoint, anchors: TripPoint[]) {
  const xScale = 111 * Math.cos(point.lat * Math.PI / 180);
  const vectors = anchors.map(anchor => ({ x: (anchor.lon - point.lon) * xScale, y: (anchor.lat - point.lat) * 111 }));
  if (vectors.length === 1) return Math.hypot(vectors[0].x, vectors[0].y);
  return Math.min(...vectors.slice(1).map((b, i) => {
    const a = vectors[i];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const t = Math.max(0, Math.min(1, -(a.x * dx + a.y * dy) / (dx * dx + dy * dy || 1)));
    return Math.hypot(a.x + t * dx, a.y + t * dy);
  }));
}

function roadTableEndpoints() {
  const route = process.env.OSRM_BASE_URL?.trim().replace(/\/+$/, '').replace('/route/v1/', '/table/v1/');
  return [...new Set([process.env.ROUTE_OPT_OSRM_TABLE_URL?.trim().replace(/\/+$/, ''), route,
    'https://routing.openstreetmap.de/routed-car/table/v1/driving', 'https://router.project-osrm.org/table/v1/driving'])]
    .filter((url): url is string => !!url && /^https?:\/\/[^/?#]+\/.*table\/v1\/[^/?#]+$/.test(url));
}

function sightseeingRouteEndpoint(): string | undefined {
  const endpoint = process.env.ROUTE_OPT_OSRM_ROUTE_URL?.trim().replace(/\/+$/, '');
  return endpoint && /^https?:\/\/[^/?#]+\/.*route\/v1\/[^/?#]+$/.test(endpoint) ? endpoint : undefined;
}

// Persist only an opaque identity. A replay must resolve to the same configured
// provider and profile, never a caller-supplied URL or another fallback graph.
function stayProviders() {
  // A dedicated sightseeing route may be configured without a table override.
  // Ask that same profile for the matrix before trying the general providers.
  const tables = roadTableEndpoints();
  const dedicated = sightseeingRouteEndpoint()?.replace('/route/v1/', '/table/v1/');
  if (dedicated) tables.unshift(dedicated);
  return [...new Set(tables)].map(table => ({ table, graph: createHash('sha256').update(table).digest('hex') }));
}
export const stayRoadGraphs = () => stayProviders().map(p => p.graph);

export async function tripAdvisorRoadTable(points: TripPoint[], request: typeof fetch = fetch, maxSnapMetres?: number,
  useSchedulingGraph = false, optionalPointIndexes?: ReadonlySet<number>, graph?: string): Promise<(RoadLeg | null)[][] | null> {
  if (points.length < 2 || points.length > 60) return null;
  const dedicated = useSchedulingGraph ? sightseeingRouteEndpoint() : undefined;
  const tables = graph ? stayProviders().filter(p => p.graph === graph).map(p => p.table) : dedicated ? [dedicated.replace('/route/v1/', '/table/v1/')] : roadTableEndpoints();
  const mayOmitPoint = Boolean(dedicated || optionalPointIndexes?.size);
  const attempts = mayOmitPoint ? 4 : 1;
  for (const table of tables) {
    try {
      const indexes = points.map((_, index) => index);
      for (let attempt = 0; attempt < attempts && indexes.length > 1; attempt++) {
        const coordinates = indexes.map(index => {
          const { lon, lat } = points[index];
          return `${lon.toFixed(6)},${lat.toFixed(6)}`;
        }).join(';');
        const radiuses = maxSnapMetres === undefined ? '' : `&radiuses=${indexes.map(() => maxSnapMetres).join(';')}`;
        const response = await request(`${table}/${coordinates}?annotations=duration,distance${radiuses}`, { signal: AbortSignal.timeout(4200), redirect: 'error' });
        if (!response.ok && (!mayOmitPoint || response.status !== 400)) break;
        const { code, message, durations, distances } = await response.json() as {
          code: string; message?: string; durations?: unknown[][]; distances?: unknown[][];
        };
        // OSRM reports an index in this request. Check the original index before omitting it.
        const unsnapped = mayOmitPoint && code === 'NoSegment' && message?.match(/matching segment for coordinate (\d+)$/);
        const index = unsnapped ? Number(unsnapped[1]) : -1;
        if (index >= 0 && index < indexes.length && (!optionalPointIndexes || optionalPointIndexes.has(indexes[index]))) {
          indexes.splice(index, 1);
          continue;
        }
        const size = indexes.length;
        const valid = (rows?: unknown[][]): rows is unknown[][] => Array.isArray(rows) && rows.length === size &&
          rows.every(row => Array.isArray(row) && row.length === size);
        if (!response.ok || code !== 'Ok' || !valid(durations) || !valid(distances)) break;
        const result = points.map(() => points.map((): RoadLeg | null => null));
        durations.forEach((row, i) => row.forEach((seconds, j) => {
          const metres = distances[i][j];
          if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0 &&
              typeof metres === 'number' && Number.isFinite(metres) && metres >= 0) {
            result[indexes[i]][indexes[j]] = [Math.ceil(seconds / 60), Math.round(metres / 100) / 10];
          }
        }));
        return result;
      }
    } catch { /* Try the next routing provider. Stored travel rows remain available. */ }
  }
  return null;
}

type ShapeCoordinate = [longitude: number, latitude: number];
export type RoutedLeg = { coordinates: ShapeCoordinate[]; km: number; minutes: number };
type RouteLeg = { distance: number; duration: number; steps: { geometry: { type: string; coordinates: ShapeCoordinate[] } }[] };

function roadShape(leg: RouteLeg): RoutedLeg | null {
  if (!Number.isFinite(leg?.distance) || leg.distance < 0 || !Number.isFinite(leg.duration) ||
    leg.duration < 0 || !Array.isArray(leg.steps)) return null;
  const coordinates: ShapeCoordinate[] = [];
  for (const step of leg.steps) {
    const geometry = step?.geometry;
    if (geometry?.type !== 'LineString' || !Array.isArray(geometry.coordinates) || !geometry.coordinates.length) return null;
    for (const point of geometry.coordinates) {
      if (!Array.isArray(point) || point.length !== 2 || !Number.isFinite(point[0]) || Math.abs(point[0]) > 180 ||
        !Number.isFinite(point[1]) || Math.abs(point[1]) > 90) return null;
      const previous = coordinates.at(-1);
      if (!previous || previous[0] !== point[0] || previous[1] !== point[1]) coordinates.push(point);
    }
  }
  if (coordinates.length < (leg.distance === 0 ? 1 : 2)) return null;
  return { coordinates, km: Math.round(leg.distance / 100) / 10, minutes: Math.ceil(leg.duration / 60) };
}

function defaultRouteEndpoints() {
  return roadTableEndpoints().map(table => table.replace('/table/v1/', '/route/v1/'));
}

export function proposedRoadShapes(points: (TripPoint | null)[], request: typeof fetch = fetch, useSchedulingGraph = false) {
  const dedicated = useSchedulingGraph ? sightseeingRouteEndpoint() : undefined;
  return routeShapes(points, dedicated ? [dedicated] : defaultRouteEndpoints(), request);
}

/** Smart Add checks the sightseeing graph first and can fall back to the general directions providers. */
export function proposedSmartAddRoadShapes(points: (TripPoint | null)[], request: typeof fetch = fetch, graph?: string) {
  if (graph) return routeShapes(points, stayProviders().filter(p => p.graph === graph)
    .map(p => p.table.replace('/table/v1/', '/route/v1/')), request);
  const dedicated = sightseeingRouteEndpoint();
  const routes = defaultRouteEndpoints();
  if (dedicated) routes.unshift(dedicated);
  return routeShapes(points, [...new Set(routes)], request);
}

// Saved maps can display independent sections. Never use this for a proposed
// schedule: approval requires a complete route through every required stop.
export async function savedRoadShapes(points: (TripPoint | null)[], smart: boolean, request: typeof fetch = fetch,
  unavailable?: (index: number) => void) {
  if (points.length < 2 || points.length > 60) return null;
  const dedicated = sightseeingRouteEndpoint();
  const routes = dedicated ? [dedicated, ...(smart ? defaultRouteEndpoints() : [])] : defaultRouteEndpoints();
  const result = Array<RoutedLeg | null>(points.length - 1).fill(null);
  // Never join the stops on opposite sides of an unresolved waypoint.
  const pending: [number, number][] = [];
  let start = 0;
  for (let i = 0; i <= points.length; i++) {
    const p = points[i];
    if (p && tripPoint(p.lat, p.lon)) continue;
    if (i - start >= 2) pending.push([start, i]);
    start = i + 1;
  }
  // Bound follow-up work even for old, heavily fragmented quotes.
  for (let i = 0; i < pending.length && i < 5; i++) {
    const [from, to] = pending[i];
    let missing: number | undefined;
    const shapes = await routeShapes(points.slice(from, to), [...new Set(routes)], request,
      index => { missing ??= index; });
    if (shapes) result.splice(from, shapes.length, ...shapes);
    else if (missing !== undefined && missing >= 0 && from + missing < to) {
      const gap = from + missing;
      unavailable?.(gap);
      if (gap - from >= 2) pending.push([from, gap]);
      if (to - gap > 2) pending.push([gap + 1, to]);
    }
  }
  return result.some(Boolean) ? result : null;
}

async function routeShapes(points: (TripPoint | null)[], routes: string[], request: typeof fetch,
  onNoSegment?: (index: number) => void) {
  if (points.length < 2 || points.length > 60 || points.some(p => !p || !tripPoint(p.lat, p.lon))) return null;
  const coordinates = points.map(p => `${p!.lon.toFixed(6)},${p!.lat.toFixed(6)}`).join(';');
  const params = new URLSearchParams({ overview: 'false', steps: 'true', geometries: 'geojson',
    continue_straight: 'false', radiuses: points.map(() => '2000').join(';') });
  for (const route of routes) {
    try {
      const response = await request(`${route}/${coordinates}?${params}`,
        { signal: AbortSignal.timeout(6500), redirect: 'error' });
      if (onNoSegment && response.status === 400) {
        const failure = await response.json();
        const bad = failure?.code === 'NoSegment' && failure.message?.match(/matching segment for coordinate (\d+)$/);
        if (bad) onNoSegment(Number(bad[1]));
        continue;
      }
      if (!response.ok) continue;
      const payload = await response.json();
      const legs: RouteLeg[] = payload.routes?.[0]?.legs;
      if (payload.code !== 'Ok' || !Array.isArray(legs) || legs.length !== points.length - 1) continue;
      const shapes = legs.map(roadShape);
      if (shapes.every(shape => shape !== null)) return shapes;
    } catch { /* Try the next configured road source. */ }
  }
  return null;
}
