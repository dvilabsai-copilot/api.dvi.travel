import type { PrismaService } from '../../../prisma.service';

export type DirectionalRoadMetric = Readonly<{
  distanceKm: number;
  durationMinutes: number;
}>;

type VerifiedRoadJourney = DirectionalRoadMetric & {
  segmentDistancesKm: number[];
  segmentDurationsMinutes: number[];
};

type RoadPoint = Readonly<{ lat: number; lon: number }>;
type CoordinateVariant = Readonly<{ point: RoadPoint; count: number }>;
type Fetcher = typeof fetch;
type StoredCoordinateRow = {
  source_location: string | null;
  source_location_lattitude: unknown;
  source_location_longitude: unknown;
  destination_location: string | null;
  destination_location_lattitude: unknown;
  destination_location_longitude: unknown;
};

const identity = (name: unknown): string =>
  String(name ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

function positiveInteger(value: string | undefined, fallback: number, maximum: number): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= maximum ? parsed : fallback;
}

function coordinate(value: unknown): number | null {
  if (value == null || String(value).trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function point(latitude: unknown, longitude: unknown): RoadPoint | null {
  const lat = coordinate(latitude);
  const lon = coordinate(longitude);
  if (lat === null || lon === null || Math.abs(lat) > 90 || Math.abs(lon) > 180 || (lat === 0 && lon === 0)) return null;
  return { lat, lon };
}

function pointKey(p: RoadPoint): string {
  // Same precision for conflict detection, table requests and verification.
  return `${p.lon.toFixed(6)},${p.lat.toFixed(6)}`;
}

// Used only to reconcile nearby master coordinates, never to estimate driving KM.
function coordinateSeparationMetres(a: RoadPoint, b: RoadPoint): number {
  const radians = Math.PI / 180;
  const deltaLat = (b.lat - a.lat) * radians;
  const deltaLon = (b.lon - a.lon) * radians;
  const h = Math.sin(deltaLat / 2) ** 2 +
    Math.cos(a.lat * radians) * Math.cos(b.lat * radians) *
    Math.sin(deltaLon / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(Math.min(1, Math.max(0, h))));
}

// A correct city coordinate must never be routed from a remote road component.
const MAX_ROAD_SNAP_METRES = 1000;
function assertSafeRoadSnaps(
  waypoints: unknown, expected: readonly RoadPoint[], names: readonly string[], kind: string,
): void {
  if (!Array.isArray(waypoints) || waypoints.length !== expected.length) {
    throw new Error(`OSRM ${kind} waypoint metadata unavailable.`);
  }
  for (let i = 0; i < expected.length; i++) {
    const waypoint = waypoints[i] as { location?: unknown; distance?: unknown } | null;
    const loc = waypoint?.location;
    if (!Array.isArray(loc) || loc.length !== 2 ||
        typeof loc[0] !== 'number' || typeof loc[1] !== 'number') {
      throw new Error(`OSRM ${kind} waypoint unavailable for ${names[i]}.`);
    }
    const snapped = point(loc[1], loc[0]);
    if (!snapped) throw new Error(`Invalid OSRM ${kind} waypoint for ${names[i]}.`);
    const measured = coordinateSeparationMetres(expected[i], snapped);
    const reported = waypoint?.distance;
    if (reported !== undefined && (typeof reported !== 'number' || !Number.isFinite(reported) || reported < 0)) {
      throw new Error(`Invalid OSRM ${kind} snap distance for ${names[i]}.`);
    }
    const separation = Math.max(measured, typeof reported === 'number' ? reported : 0);
    if (separation > MAX_ROAD_SNAP_METRES) {
      throw new Error(`Unsafe OSRM ${kind} snapping for ${names[i]}: ${Math.round(separation)}m (limit ${MAX_ROAD_SNAP_METRES}m).`);
    }
  }
}

/** Resolve one actual, directed mandatory road transfer using the same provider
 * and snapping rules as route optimization. Never substitute an air distance. */
export async function loadMandatoryRoadMetric(
  from: RoadPoint, to: RoadPoint, request: Fetcher = fetch, env: NodeJS.ProcessEnv = process.env,
): Promise<DirectionalRoadMetric | null> {
  const a = point(from?.lat, from?.lon), b = point(to?.lat, to?.lon);
  if (!a || !b || pointKey(a) === pointKey(b)) return null;
  try {
    const routeBase = (env.ROUTE_OPT_OSRM_ROUTE_URL?.trim() || env.OSRM_BASE_URL?.trim() || '').replace(/\/+$/, '');
    if (!/\/route\/v1\/[^/?#]+$/.test(routeBase)) return null;
    const endpoint = new URL(routeBase);
    if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) return null;
    const response = await request(`${routeBase}/${pointKey(a)};${pointKey(b)}?overview=false&steps=false&radiuses=${MAX_ROAD_SNAP_METRES};${MAX_ROAD_SNAP_METRES}`, {
      signal: AbortSignal.timeout(positiveInteger(env.ROUTE_OPT_MATRIX_TIMEOUT_MS, 5000, 30000)), redirect: 'error',
    });
    if (!response.ok) return null;
    const result = await response.json() as { code?: unknown; waypoints?: unknown; routes?: Array<{distance?: unknown; duration?: unknown; legs?: Array<{distance?: unknown; duration?: unknown}>}> };
    if (result.code !== 'Ok') return null;
    assertSafeRoadSnaps(result.waypoints, [a,b], ['origin','destination'], 'mandatory route');
    const route = result.routes?.[0], leg = route?.legs?.[0];
    if (!route || route.legs?.length !== 1 || !leg || !positiveMetric(route.distance) || !positiveMetric(route.duration) ||
      !positiveMetric(leg.distance) || !positiveMetric(leg.duration) || Math.abs(route.distance-leg.distance)>1 || Math.abs(route.duration-leg.duration)>1) return null;
    const snaps = result.waypoints as Array<{location:number[]}>;
    const lower = coordinateSeparationMetres({lon:snaps[0].location[0],lat:snaps[0].location[1]}, {lon:snaps[1].location[0],lat:snaps[1].location[1]});
    if (route.distance + 25 + lower * 0.006 < lower) return null;
    return {distanceKm:route.distance/1000, durationMinutes:route.duration/60};
  } catch { return null; }
}

function pairKey(source: string, destination: string): string {
  return JSON.stringify([identity(source), identity(destination)]);
}

function positiveMetric(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}


// Request-local adaptive matrix. No extrapolation, reverse-distance fallback or shared cache.
async function loadBoundedRoadMetrics(
  names: readonly string[], points: ReadonlyMap<string, RoadPoint>, tableBase: string,
  request: Fetcher, timeoutMs: number, allowSplit: boolean, maxRequests: number,
  priorityChain?: readonly string[],
): Promise<{ metrics: Map<string, DirectionalRoadMetric>; split: boolean }> {
  const metrics = new Map<string, DirectionalRoadMetric>();
  const resolved = new Set<string>();
  const started = Date.now();
  let calls = 0;
  let split = false;
  let budgetReached = false;
  // Breadth-first bounded recovery: keep safely validated metrics when the budget ends.
  const queue: number[][] = [];
  const enqueued = new Set<string>();
  const attempted = new Set<string>();
  const needed = (ids: readonly number[]) => ids.some(i => ids.some(j => i !== j && !resolved.has(pairKey(names[i], names[j]))));
  const enqueue = (ids: number[]): void => {
    const key = ids.join(',');
    if (ids.length < 2 || enqueued.has(key) || !needed(ids)) return;
    enqueued.add(key);
    queue.push(ids);
  };
  const cover = async (ids: number[]): Promise<void> => {
    if (!needed(ids)) return;
    const requestKey = ids.join(',');
    if (attempted.has(requestKey)) return;
    if (calls >= maxRequests || Date.now() - started > 90000) { budgetReached = true; return; }
    attempted.add(requestKey);
    calls++;
    const batchNames = ids.map(i => names[i]);
    const expected = batchNames.map(name => points.get(identity(name))!);
    const coordinates = expected.map(pointKey).join(';');
    const radiuses = expected.map(() => MAX_ROAD_SNAP_METRES).join(';');
    const response = await request(tableBase + '/' + coordinates + '?annotations=distance,duration&radiuses=' + radiuses, {
      signal: AbortSignal.timeout(timeoutMs), redirect: 'error',
    });
    const data = await response.json().catch(() => null) as { code?: unknown; distances?: unknown; durations?: unknown; sources?: unknown; destinations?: unknown } | null;
    const recoverable = [400, 414].includes(response.status) && ['NoSegment', 'NoTable', 'TooBig'].includes(String(data?.code));
    if (recoverable && allowSplit) {
      split = true;
      if (ids.length === 2) {
        // An unavailable leaf is not a zero-distance or reverse-distance route.
        // Do not poison later successful overlapping batches with a failed pair.
        // The enqueued set already prevents retrying this exact request.
        return;
      }
      // Cover every direction with pairwise unions of four-location chunks.
      // Failed small unions are subdivided into three strictly smaller subsets.
      const groups: number[][] = ids.length > 8 ? Array.from({length: Math.ceil(ids.length / 4)}, (_, i) => ids.slice(i * 4, i * 4 + 4)) : [[], [], []];
      if (ids.length <= 8) ids.forEach((id, i) => groups[i % 3].push(id));
      const unions: number[][] = [];
      for (let i = 0; i < groups.length; i++) for (let j = i + 1; j < groups.length; j++) unions.push([...groups[i], ...groups[j]].sort((a, b) => a - b));
      // Adjacent groups first, then other combinations; input order follows the selected itinerary.
      const adjacent = (batch: number[]) => batch.reduce((n, id, i) => n + (i > 0 && id === batch[i - 1] + 1 ? 1 : 0), 0);
      unions.sort((a,b) => adjacent(b) - adjacent(a));
      for (const batch of unions) enqueue(batch);
      return;
    }
    if (!response.ok) throw new Error('OSRM table request failed (HTTP ' + response.status + ', ' + String(data?.code ?? 'unknown') + ').');
    const square = (v: unknown): v is unknown[][] => Array.isArray(v) && v.length === ids.length && v.every(row => Array.isArray(row) && row.length === ids.length);
    if (data?.code !== 'Ok' || !square(data.distances) || !square(data.durations)) throw new Error('OSRM did not return a complete distance/duration table.');
    // Invalid or absent waypoint metadata is never an acceptable fallback.
    assertSafeRoadSnaps(data.sources, expected, batchNames, 'table source');
    assertSafeRoadSnaps(data.destinations, expected, batchNames, 'table destination');
    for (let a = 0; a < ids.length; a++) for (let b = 0; b < ids.length; b++) {
      if (a === b) continue;
      const key = pairKey(batchNames[a], batchNames[b]);
      if (resolved.has(key)) continue;
      const metres = data.distances[a][b]; const seconds = data.durations[a][b];
      if (positiveMetric(metres) && positiveMetric(seconds)) {
        // Distances cannot be materially shorter than the separation of the actual snapped points.
        // Allow for spherical/geodesic differences and rounding, never substitute air distance.
        const s = (data.sources as Array<{ location: number[] }>)[a].location;
        const d = (data.destinations as Array<{ location: number[] }>)[b].location;
        const lower = coordinateSeparationMetres({lon:s[0],lat:s[1]}, {lon:d[0],lat:d[1]});
        if (split && metres + 25 + lower * 0.006 < lower) throw new Error('Impossible road distance for ' + batchNames[a] + ' to ' + batchNames[b] + '.');
        resolved.add(key);
        metrics.set(key, { distanceKm: metres / 1000, durationMinutes: seconds / 60 });
      }
    }
    // DVI_TARGETED_MATRIX_COVERAGE: an HTTP 200 / Ok table can contain null cells.
    // Manual drafts may recover those directions in smaller, deduplicated batches.
    // Do not turn an unknown distance into zero or copy the reverse direction.
    if (allowSplit && priorityChain && needed(ids) && ids.length > 2) {
      split = true;
      for (let a = 0; a < ids.length; a++) for (let b = a + 1; b < ids.length; b++) {
        enqueue([ids[a], ids[b]].sort((x,y)=>x-y));
      }
    }
  };
  const allIds = names.map((_, i) => i);
  enqueue(allIds);
  await cover(allIds);
  // DVI_REGRESSION_BASELINE_RESERVATION: recover original mandatory comparison legs first using compact
  // windows, then spend the same remaining budget on high-coverage alternatives.
  // A greedy coverage score alone can starve original legs under restricted providers.
  if (allowSplit && priorityChain && priorityChain.length > 1) {
    const indexByName = new Map(names.map((name, i) => [identity(name), i]));
    const chain = priorityChain.map(name => indexByName.get(identity(name)));
    if (chain.some(i => i === undefined)) throw new Error('Original chain is outside the selected road matrix.');
    const original = chain as number[];
    const missing = (a:number,b:number) => a!==b && !resolved.has(pairKey(names[a],names[b]));
    const edges = original.slice(1).map((b,i)=>({a:original[i],b,day:i+1}));
    const originalKeys = new Set(edges.filter(({a,b})=>a!==b).map(({a,b})=>pairKey(names[a],names[b])));
    const weight = (a:number,b:number) => missing(a,b) ? (originalKeys.has(pairKey(names[a],names[b])) ? 5 : 1) : 0;
    const gain = (ids:readonly number[]) => ids.reduce((sum,a)=>sum+ids.reduce((n,b)=>n+weight(a,b),0),0);
    const unresolved = () => edges.filter(({a,b})=>missing(a,b));
    const before = unresolved().length;
    // DVI_FEASIBLE_GRAPH_FIRST: geographically distant original days can consume
    // all recovery calls even though those legs cannot help the 450 km search.
    // Geography is a ranking hint ONLY; never publish it as a driving metric.
    // Reserve part of the existing budget for useful alternative connections.
    const geo=names.map(from=>names.map(to=>coordinateSeparationMetres(points.get(identity(from))!,points.get(identity(to))!)/1000));
    const originalLikelyOverLimit=edges.some(({a,b})=>a!==b&&
      (geo[a][b]>452 || (metrics.get(pairKey(names[a],names[b]))?.distanceKm??0)>450));
    if(originalLikelyOverLimit && before>0 && names.length>8){
      const alternativeStop=Math.max(calls,Math.min(maxRequests-1,Math.ceil(maxRequests*0.70)));
      const losses=new Map<number,number>();
      const useful=(a:number,b:number)=>a!==b&&geo[a][b]<=452;
      const weightUseful=(a:number,b:number)=>missing(a,b)&&useful(a,b)?(1+3/(1+geo[a][b]/100)):0;
      const scoreBatch=(ids:readonly number[],degrees:readonly number[])=>{
        let value=0;
        for(const a of ids)for(const b of ids)if(a!==b&&weightUseful(a,b)>0){
          value+=weightUseful(a,b)*(1+1/(1+degrees[a])+1/(1+degrees[b]));
          if(originalKeys.has(pairKey(names[a],names[b])))value+=0.5;
        }
        return value/(1+(losses.get(ids.length)??0)*1.5+Math.max(0,ids.length-4)*0.35);
      };
      while(calls<alternativeStop&&!budgetReached){
        const degrees=allIds.map(a=>allIds.reduce((n,b)=>{
          const ab=metrics.get(pairKey(names[a],names[b])),ba=metrics.get(pairKey(names[b],names[a]));
          return n+(a!==b&&ab&&ab.distanceKm<=450?1:0)+(a!==b&&ba&&ba.distanceKm<=450?1:0);
        },0));
        let best:number[]|null=null,bestScore=0;
        const consider=(ids:number[])=>{
          const batch=[...ids].sort((a,b)=>a-b),key=batch.join(',');
          if(batch.length<2||attempted.has(key)||!needed(batch))return;
          const score=scoreBatch(batch,degrees);
          if(score>bestScore || (score===bestScore&&score>0&&best&&batch.length<best.length)){best=batch;bestScore=score;}
        };
        // Repack around each still-unresolved, potentially useful pair. Compact
        // groups recover multiple alternatives; overlapping pairs remain a fallback.
        for(let a=0;a<names.length;a++)for(let b=a+1;b<names.length;b++){
          if(!weightUseful(a,b)&&!weightUseful(b,a))continue;
          const batch=[a,b];consider(batch);
          while(batch.length<4&&batch.length<names.length){
            let next=-1,gain=0;
            for(const c of allIds){if(batch.includes(c))continue;
              const extra=batch.reduce((sum,d)=>sum+weightUseful(c,d)+weightUseful(d,c),0);
              if(extra>gain){next=c;gain=extra;}
            }
            if(next<0)break;batch.push(next);consider(batch);
          }
        }
        if(!best)break;
        const beforeSize=metrics.size;
        const selected:number[]=best;
        await cover(selected);
        if(metrics.size===beforeSize)losses.set(selected.length,(losses.get(selected.length)??0)+1);
      }
      console.warn('[RouteOptimization] Feasible-graph priority: '+calls+' table requests, '+metrics.size+' verified directional legs before baseline recovery.');
    }
    // Do not let optional alternatives consume the entire budget while baseline
    // legs are still missing. Windows recover several directed legs per request;
    // a rejected window is followed by its missing pairs only. No budget increase.
    for (let i=0;i<original.length-1 && !budgetReached;i+=3) {
      const window=original.slice(i,i+4);
      const windowEdges=window.slice(1).map((b,k)=>({a:window[k],b}));
      if(!windowEdges.some(({a,b})=>missing(a,b))) continue;
      const ids=[...new Set(window)].sort((a,b)=>a-b);
      if(ids.length>2) await cover(ids);
      for(const {a,b} of windowEdges){
        if(budgetReached) break;
        if(missing(a,b)) await cover([a,b].sort((x,y)=>x-y));
      }
    }
    // Keep unresolved baseline cells in the shared alternative recovery queue,
    // so an overlapping successful table may recover them without a duplicate call.
    for (let i=0;i<original.length-1;i+=3) enqueue([...new Set(original.slice(i,i+4))].sort((a,b)=>a-b));
    for (const {a,b} of edges) if(missing(a,b)) enqueue([a,b].sort((x,y)=>x-y));
    // Every unresolved unordered pair gets a compact candidate batch. Add up to two
    // other points with the greatest *new directed* coverage, never repeated requests.
    // This planning performs no network calls and is bounded by the existing location cap.
    const enqueueCoverageBatches=()=>{
    for(let a=0;a<names.length;a++) for(let b=a+1;b<names.length;b++) {
      if(!missing(a,b)&&!missing(b,a)) continue;
      const batch=[a,b];
      while(batch.length<4 && batch.length<names.length){
        let best=-1,bestGain=0;
        for(const c of allIds){
          if(batch.includes(c))continue;
          const extra=batch.reduce((n,d)=>n+weight(c,d)+weight(d,c),0);
          if(extra>bestGain){best=c;bestGain=extra;}
        }
        if(best<0)break;
        batch.push(best);
      }
      enqueue(batch.sort((x,y)=>x-y));
      enqueue([a,b]);
    }
    };
    enqueueCoverageBatches();
    if(queue.some(ids=>!attempted.has(ids.join(','))&&needed(ids))) split=true;
    // Re-evaluate marginal coverage after every response; skip exhausted/attempted batches.
    // Prefer compact groups after a failed size; this is a scheduling heuristic only.
    const failuresBySize = new Map<number,number>();
    while(!budgetReached){
      let best=-1,bestScore=0;
      for(let i=0;i<queue.length;i++){
        const ids=queue[i];
        if(attempted.has(ids.join(','))||!needed(ids))continue;
        const score=gain(ids)/(1+(failuresBySize.get(ids.length)??0)*2);
        if(score>bestScore || (score===bestScore&&best>=0&&ids.length<queue[best].length)){
          best=i;bestScore=score;
        }
      }
      if(best<0)break;
      const [ids]=queue.splice(best,1);
      const previous=metrics.size;
      await cover(ids);
      if(!budgetReached&&metrics.size===previous) failuresBySize.set(ids.length,(failuresBySize.get(ids.length)??0)+1);
      // Repack uncovered cells after successful compact batches, to avoid overlapping
      // static groups consuming the remaining request allowance.
      if(!budgetReached&&metrics.size>previous&&names.length<=20) enqueueCoverageBatches();
    }
    const remaining=unresolved();
    console.warn('[RouteOptimization] Coverage recovery: recovered '+(before-remaining.length)+'/'+before+' previously missing original daily legs; '+calls+' table requests used.');
    if(remaining.length) console.warn('[RouteOptimization] Original road legs still unavailable:',remaining.map(({a,b,day})=>({day,from:names[a],to:names[b]})));
  } else {
    // Existing saved/automatic and non-opted-in provider behaviour stays unchanged.
    for (let i=0;i<queue.length&&!budgetReached;i++) await cover(queue[i]);
  }
  if (split) {
    const expectedCount = names.length * (names.length - 1);
    if (budgetReached) {
      console.warn('[RouteOptimization] Matrix request budget reached; retained ' + metrics.size + '/' + expectedCount + ' verified-snap directional legs after ' + calls + ' requests. Unavailable legs remain excluded.');
    }
    // Every selected city needs at least some directional connectivity; the optimizer still validates every chosen edge.
    const isolated = names.filter(name => !names.some(other => other !== name && (metrics.has(pairKey(name,other)) || metrics.has(pairKey(other,name)))));
    if (isolated.length) throw new Error((budgetReached ? 'Road matrix retry budget reached. ' : '') + 'No safe road connection for ' + isolated.join(', ') + '. Use an approved routing endpoint.');
    console.warn('[RouteOptimization] Bounded matrix recovered: ' + metrics.size + '/' + names.length*(names.length-1) + ' directional legs; ' + calls + ' requests.');
  }
  return { metrics, split };
}

/** Read-only road data for one optimization request. No shared mutable matrix. */
export class ItineraryRouteRoadMatrix {
  private constructor(
    private readonly points: ReadonlyMap<string, RoadPoint>,
    private readonly metrics: ReadonlyMap<string, DirectionalRoadMetric>,
    private readonly masterPairs: ReadonlySet<string>,
    private readonly routeBase: string,
    private readonly distanceToleranceMetres: number,
    private readonly timeoutMs: number,
    private readonly request: Fetcher,
    private readonly splitMatrix: boolean,
  ) {}

  private readonly verifiedPairs = new Map<string, Promise<VerifiedRoadJourney | null>>();
  private readonly verifiedChunks = new Map<string, Promise<VerifiedRoadJourney | null>>();

  static async load(
    prisma: Pick<PrismaService, 'dvi_stored_locations'>,
    locations: readonly string[],
    request: Fetcher = fetch,
    env: NodeJS.ProcessEnv = process.env,
    prioritizeOriginal = false,
  ): Promise<ItineraryRouteRoadMatrix> {
    const names = Array.from(new Map(locations.map(name => [identity(name), name.trim()])).values());
    if (prioritizeOriginal) names.sort((a,b)=>identity(a)<identity(b)?-1:identity(a)>identity(b)?1:0);
    const maxLocations = positiveInteger(env.ROUTE_OPT_MATRIX_MAX_LOCATIONS, 40, 100);
    if (names.length < 2 || names.some(name => !name) || names.length > maxLocations) {
      throw new Error('Unsupported road-matrix location count.');
    }
    // A dedicated optimizer endpoint pins both requests to one OSRM graph. Other
    // features can keep using the shared OSRM settings and any custom table gateway.
    const optimizerRouteBase = env.ROUTE_OPT_OSRM_ROUTE_URL?.trim();
    const routeBase = (optimizerRouteBase || env.OSRM_BASE_URL?.trim() || '').replace(/\/+$/, '');
    if (!/\/route\/v1\/[^/?#]+$/.test(routeBase)) {
      throw new Error('The OSRM route URL must end with /route/v1/<profile>.');
    }
    const tableOverride = optimizerRouteBase ? undefined : env.ROUTE_OPT_OSRM_TABLE_URL?.trim().replace(/\/+$/, '');
    const tableBase = tableOverride || routeBase.replace(/\/route\/v1\//, '/table/v1/');
    for (const endpoint of [routeBase, tableBase]) {
      const url = new URL(endpoint);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
        throw new Error('Invalid road-routing endpoint configuration.');
      }
    }
    const timeoutMs = positiveInteger(env.ROUTE_OPT_MATRIX_TIMEOUT_MS, 5000, 30000);
    const coordinateToleranceMetres = positiveInteger(env.ROUTE_OPT_COORDINATE_TOLERANCE_METRES, 300, 1000);
    const maxRows = positiveInteger(env.ROUTE_OPT_MATRIX_MAX_MASTER_ROWS, 25000, 100000);
    const rows: StoredCoordinateRow[] = await prisma.dvi_stored_locations.findMany({
      where: {
        deleted: 0,
        status: 1,
        OR: [
          { source_location: { in: names } },
          { destination_location: { in: names } },
        ],
      },
      select: {
        source_location: true,
        source_location_lattitude: true,
        source_location_longitude: true,
        destination_location: true,
        destination_location_lattitude: true,
        destination_location_longitude: true,
      },
      take: maxRows + 1,
    });
    if (rows.length > maxRows) throw new Error('Location master lookup exceeded its configured limit.');
    const requested = new Set(names.map(identity));
    const variants = new Map<string, Map<string, CoordinateVariant>>();
    const masterPairs = new Set<string>();
    const add = (name: unknown, latitude: unknown, longitude: unknown): void => {
      const key = identity(name);
      if (!requested.has(key)) return;
      const p = point(latitude, longitude);
      if (!p) return;
      const existing = variants.get(key) ?? new Map<string, CoordinateVariant>();
      const coordinateKey = pointKey(p);
      const previous = existing.get(coordinateKey);
      existing.set(coordinateKey, {
        point: { lat: Number(p.lat.toFixed(6)), lon: Number(p.lon.toFixed(6)) },
        count: (previous?.count ?? 0) + 1,
      });
      variants.set(key, existing);
    };
    for (const row of rows) {
      add(row.source_location, row.source_location_lattitude, row.source_location_longitude);
      add(row.destination_location, row.destination_location_lattitude, row.destination_location_longitude);
    }
    const points = new Map<string, RoadPoint>();
    for (const name of names) {
      const candidates = variants.get(identity(name));
      if (!candidates?.size) throw new Error(`Missing coordinates for ${name}.`);
      // Select the most common stored point. Stable coordinate-key ordering
      // breaks count ties independently of database row ordering.
      const ranked = [...candidates.entries()].sort(([keyA, a], [keyB, b]) =>
        b.count - a.count || (keyA < keyB ? -1 : keyA > keyB ? 1 : 0),
      );
      const representative = ranked[0][1].point;
      const maxSeparation = ranked.reduce((max, [, variant]) =>
        Math.max(max, coordinateSeparationMetres(representative, variant.point)), 0);
      if (maxSeparation > coordinateToleranceMetres) {
        // Explicitly opt in only for a local data-quality experiment. Counts
        // are evidence of consistency, not proof of a canonical location.
        // Keep terminals strict, and never relax master-pair compatibility.
        const totalOccurrences = ranked.reduce((sum, [, variant]) => sum + variant.count, 0);
        const dominantOccurrences = ranked[0][1].count;
        const outsideTolerance = ranked.reduce((sum, [, variant]) =>
          sum + (coordinateSeparationMetres(representative, variant.point) > coordinateToleranceMetres ? variant.count : 0), 0);
        const terminal = /(airport|air\s*port|railway|station|stn|junction|terminal|bus\s*stand|terminus)/i.test(name);
        const allowConsensus = env.ROUTE_OPT_ALLOW_COORDINATE_CONSENSUS === 'true' &&
          !terminal && dominantOccurrences >= 100 &&
          dominantOccurrences / totalOccurrences >= 0.99 &&
          outsideTolerance <= 2 && maxSeparation <= 2000;
        if (!allowConsensus) {
          throw new Error(`Missing or ambiguous coordinates for ${name}: variants extend ${Math.round(maxSeparation)}m from the representative (limit ${coordinateToleranceMetres}m).`);
        }
        console.warn(`[RouteOptimization] Coordinate consensus used for ${name}: ${dominantOccurrences}/${totalOccurrences} occurrences; ${outsideTolerance} outliers; maximum separation ${Math.round(maxSeparation)}m. Verify canonical coordinates before deployment.`);
      }
      points.set(identity(name), representative);
    }
    // New legs still require an active exact-name master pair. Its endpoint
    // coordinates must match the resolved points within the same tolerance.
    // This is a conservative prerequisite, not a guarantee of save success.
    for (const row of rows) {
      if (!row.source_location || !row.destination_location) continue;
      const from = points.get(identity(row.source_location));
      const to = points.get(identity(row.destination_location));
      const rowFrom = point(row.source_location_lattitude, row.source_location_longitude);
      const rowTo = point(row.destination_location_lattitude, row.destination_location_longitude);
      if (from && to && rowFrom && rowTo &&
          coordinateSeparationMetres(from, rowFrom) <= coordinateToleranceMetres &&
          coordinateSeparationMetres(to, rowTo) <= coordinateToleranceMetres) {
        masterPairs.add(pairKey(row.source_location, row.destination_location));
      }
    }
    // Public demonstration service is not a production routing provider. Explicit opt-in only for a local diagnostic.
    const demo = [routeBase, tableBase].some(value => /^(router\.project-osrm\.org|routing\.openstreetmap\.de)$/i.test(new URL(value).hostname));
    const allowSplit = !demo || env.ROUTE_OPT_ALLOW_BATCHED_DEMO_TEST === 'true';
    const maxRequests = positiveInteger(env.ROUTE_OPT_MATRIX_MAX_REQUESTS, demo ? 24 : 96, demo ? 24 : 200);
    const originalRequest = request;
    let nextStart = 0;
    let totalCalls = 0;
    if (demo && allowSplit) {
      // Sequential callers reserve spaced slots even if multiple candidate verifications overlap.
      request = async (input, init) => {
        if (++totalCalls > 40) throw new Error('Local demo routing request budget exceeded. Use an approved routing endpoint.');
        const start = Math.max(Date.now(), nextStart);
        nextStart = start + 1100;
        if (start > Date.now()) await new Promise<void>(resolve => setTimeout(resolve, start - Date.now()));
        if (init?.signal?.aborted) throw new Error('Road request timed out before dispatch.');
        return originalRequest(input, init);
      };
    }
    const { metrics, split } = await loadBoundedRoadMetrics(names, points, tableBase, request, timeoutMs, allowSplit, maxRequests, prioritizeOriginal ? locations : undefined);
    // The same OSRM graph can return slightly different distances from Table and
    // Route for the same leg. Keep the stricter check for shared or mixed providers.
    const distanceToleranceMetres = optimizerRouteBase ? 10 : 1;
    return new ItineraryRouteRoadMatrix(points, metrics, masterPairs, routeBase, distanceToleranceMetres, timeoutMs, request, split);
  }

  get(source: string, destination: string): DirectionalRoadMetric | null {
    if (!this.points.has(identity(source)) || !this.points.has(identity(destination))) return null;
    if (identity(source) === identity(destination)) return { distanceKm: 0, durationMinutes: 0 };
    return this.metrics.get(pairKey(source, destination)) ?? null;
  }

  // Read-only copy of the point already selected and validated by the matrix.
  getDraftCompatibilityPoint(name: string): {lat:number;lon:number} | undefined {
    const point = this.points.get(identity(name));
    return point ? {lat:point.lat,lon:point.lon} : undefined;
  }

  canSavePair(source: string, destination: string): boolean {
    return this.masterPairs.has(pairKey(source, destination));
  }

  /** Verify the complete ordered journey against the same provider and matrix.
   * Consecutive literal stays are not road transfers. If the provider selects
   * a different road path at a waypoint, fail closed instead of mixing totals.
   */
  // DVI_SPLIT_MATRIX_DRAFT_COMPARISON: only expose the snap-validated, physically checked split table.
  usesSplitMatrix(): boolean { return this.splitMatrix; }

  summarizeSplitMatrixJourney(chain: readonly string[]): VerifiedRoadJourney | null {
    if (!this.splitMatrix || chain.length < 2) return null;
    const segmentDistancesKm: number[] = [];
    const segmentDurationsMinutes: number[] = [];
    let distanceKm = 0;
    let durationMinutes = 0;
    for (let i = 1; i < chain.length; i++) {
      const metric = this.get(chain[i - 1], chain[i]);
      if (!metric) return null;
      const stay = identity(chain[i - 1]) === identity(chain[i]);
      if (stay ? (metric.distanceKm !== 0 || metric.durationMinutes !== 0)
        : (!positiveMetric(metric.distanceKm) || !positiveMetric(metric.durationMinutes))) return null;
      segmentDistancesKm.push(metric.distanceKm);
      segmentDurationsMinutes.push(metric.durationMinutes);
      distanceKm += metric.distanceKm;
      durationMinutes += metric.durationMinutes;
    }
    return positiveMetric(distanceKm) && positiveMetric(durationMinutes)
      ? { distanceKm, durationMinutes, segmentDistancesKm, segmentDurationsMinutes } : null;
  }

  async verifyJourney(chain: readonly string[], verifyDailyChunks = false): Promise<VerifiedRoadJourney | null> {
    if (!this.splitMatrix && !verifyDailyChunks) return this.verifyRoadChain(chain);
    // A multi-day itinerary consists of independent daily road transfers.
    // Verify each selected direction with the same provider; reuse only request-local verified results.
    const segmentDistancesKm: number[] = [];
    const segmentDurationsMinutes: number[] = [];
    let distanceKm = 0, durationMinutes = 0;
    // Every non-stay leg must have a safe directional matrix metric before any verification.
    if (chain.slice(1).some((to, i) => !this.get(chain[i], to))) return null;
    for (let i = 1; i < chain.length; i++) {
      const last = Math.min(chain.length - 1, i + 2);
      const chunk = chain.slice(i - 1, last + 1);
      const transfers = chunk.slice(1).filter((to, k) => identity(to) !== identity(chunk[k])).length;
      if (transfers > 1) {
        const chunkKey = JSON.stringify(chunk.map(identity));
        let pendingChunk = this.verifiedChunks.get(chunkKey);
        if (!pendingChunk && this.verifiedChunks.size < 120) {
          pendingChunk = this.verifyRoadChain(chunk);
          this.verifiedChunks.set(chunkKey, pendingChunk);
        }
        const verifiedChunk = pendingChunk ? await pendingChunk : null;
        if (verifiedChunk && verifiedChunk.segmentDistancesKm.length === chunk.length - 1) {
          // verifyRoadChain checks each leg, both totals and all snapped waypoints.
          distanceKm += verifiedChunk.distanceKm;
          durationMinutes += verifiedChunk.durationMinutes;
          segmentDistancesKm.push(...verifiedChunk.segmentDistancesKm);
          segmentDurationsMinutes.push(...verifiedChunk.segmentDurationsMinutes);
          i = last;
          continue;
        }
        // If the provider cannot verify the combined request, keep the original pair check.
      }
      const from = chain[i - 1], to = chain[i];
      if (identity(from) === identity(to)) { segmentDistancesKm.push(0); segmentDurationsMinutes.push(0); continue; }
      if (!this.get(from,to)) return null;
      const key = pairKey(from,to);
      let pending = this.verifiedPairs.get(key);
      if (!pending) {
        if (this.verifiedPairs.size >= 120) return null;
        pending = this.verifyRoadChain([from,to]);
        this.verifiedPairs.set(key,pending);
      }
      const leg = await pending;
      if (!leg) return null;
      distanceKm += leg.distanceKm;
      durationMinutes += leg.durationMinutes;
      segmentDistancesKm.push(leg.segmentDistancesKm[0]);
      segmentDurationsMinutes.push(leg.segmentDurationsMinutes[0]);
    }
    return distanceKm > 0 && durationMinutes > 0 ? { distanceKm, durationMinutes, segmentDistancesKm, segmentDurationsMinutes } : null;
  }

  private async verifyRoadChain(chain: readonly string[]): Promise<VerifiedRoadJourney | null> {
    const stops = chain.filter((name, index) => index === 0 || identity(name) !== identity(chain[index - 1]));
    if (stops.length < 2) return null;
    const points = stops.map(name => this.points.get(identity(name)));
    if (points.some(p => !p)) return null;
    const expected = stops.slice(1).map((name, index) => this.get(stops[index], name));
    if (expected.some(metric => !metric)) return null;
    try {
      const coordinates = points.map(p => pointKey(p!)).join(';');
      const radiuses = stops.map(() => MAX_ROAD_SNAP_METRES).join(';');
      const response = await this.request(`${this.routeBase}/${coordinates}?overview=false&steps=false&continue_straight=false&radiuses=${radiuses}`, {
        signal: AbortSignal.timeout(this.timeoutMs), redirect: 'error',
      });
      if (!response.ok) return null;
      const result = await response.json() as { code?: unknown; waypoints?: unknown; routes?: Array<{ distance?: unknown; duration?: unknown; legs?: Array<{ distance?: unknown; duration?: unknown }> }> };
      assertSafeRoadSnaps(result?.waypoints, points.map(p => p!), stops, 'route');
      const route = result?.code === 'Ok' && Array.isArray(result.routes) ? result.routes[0] : undefined;
      if (!route || !positiveMetric(route.distance) || !positiveMetric(route.duration) || !Array.isArray(route.legs) || route.legs.length !== expected.length) return null;
      const expectedTotals = expected.reduce((sum, metric) => ({ metres: sum.metres + metric!.distanceKm * 1000, seconds: sum.seconds + metric!.durationMinutes * 60 }), { metres: 0, seconds: 0 });
      const consistent = Math.abs(route.distance - expectedTotals.metres) <= this.distanceToleranceMetres &&
        Math.abs(route.duration - expectedTotals.seconds) <= 1 &&
        route.legs.every((leg, i) => positiveMetric(leg?.distance) && positiveMetric(leg?.duration) &&
          Math.abs(leg.distance - expected[i]!.distanceKm * 1000) <= this.distanceToleranceMetres &&
          Math.abs(leg.duration - expected[i]!.durationMinutes * 60) <= 1);
      if (!consistent) return null;

      const routedLegs = route.legs as Array<{ distance: number; duration: number }>;
      const routedTotals = routedLegs.reduce((sum, leg) => ({ metres: sum.metres + leg.distance, seconds: sum.seconds + leg.duration }), { metres: 0, seconds: 0 });
      const roundingTolerance = Math.max(1, (routedLegs.length + 1) * 0.05);
      if (Math.abs(route.distance - routedTotals.metres) > roundingTolerance ||
          Math.abs(route.duration - routedTotals.seconds) > roundingTolerance) return null;

      let legIndex = 0;
      const segmentDistancesKm = chain.slice(1).map((name, index) =>
        identity(name) === identity(chain[index]) ? 0 : routedLegs[legIndex++].distance / 1000);
      let durationIndex = 0;
      const segmentDurationsMinutes = chain.slice(1).map((name,index)=>identity(name)===identity(chain[index])?0:routedLegs[durationIndex++].duration/60);
      return { distanceKm: route.distance / 1000, durationMinutes: route.duration / 60, segmentDistancesKm, segmentDurationsMinutes };
    } catch {
      return null;
    }
  }
}
