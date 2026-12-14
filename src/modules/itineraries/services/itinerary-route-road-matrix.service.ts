import type { PrismaService } from '../../../prisma.service';

export type DirectionalRoadMetric = Readonly<{
  distanceKm: number;
  durationMinutes: number;
}>;

type VerifiedRoadJourney = DirectionalRoadMetric & {
  segmentDistancesKm: number[];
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

function pairKey(source: string, destination: string): string {
  return JSON.stringify([identity(source), identity(destination)]);
}

function positiveMetric(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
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
  ) {}

  static async load(
    prisma: Pick<PrismaService, 'dvi_stored_locations'>,
    locations: readonly string[],
    request: Fetcher = fetch,
    env: NodeJS.ProcessEnv = process.env,
  ): Promise<ItineraryRouteRoadMatrix> {
    const names = Array.from(new Map(locations.map(name => [identity(name), name.trim()])).values());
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
    const coordinates = names.map(name => pointKey(points.get(identity(name))!)).join(';');
    const response = await request(`${tableBase}/${coordinates}?annotations=distance,duration`, {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    });
    if (!response.ok) throw new Error(`OSRM table request failed (HTTP ${response.status}).`);
    const data: unknown = await response.json();
    if (!data || typeof data !== 'object') throw new Error('Invalid OSRM table response.');
    const table = data as { code?: unknown; distances?: unknown; durations?: unknown };
    const square = (value: unknown): value is unknown[][] => Array.isArray(value) && value.length === names.length &&
      value.every(row => Array.isArray(row) && row.length === names.length);
    if (table.code !== 'Ok' || !square(table.distances) || !square(table.durations)) {
      throw new Error('OSRM did not return a complete distance/duration table.');
    }
    const metrics = new Map<string, DirectionalRoadMetric>();
    for (let i = 0; i < names.length; i++) {
      for (let j = 0; j < names.length; j++) {
        if (i === j) continue;
        const metres = table.distances[i][j];
        const seconds = table.durations[i][j];
        // Null means unreachable, not zero. No reverse or air-distance fallback.
        if (!positiveMetric(metres) || !positiveMetric(seconds)) continue;
        metrics.set(pairKey(names[i], names[j]), { distanceKm: metres / 1000, durationMinutes: seconds / 60 });
      }
    }
    // The same OSRM graph can return slightly different distances from Table and
    // Route for the same leg. Keep the stricter check for shared or mixed providers.
    const distanceToleranceMetres = optimizerRouteBase ? 10 : 1;
    return new ItineraryRouteRoadMatrix(points, metrics, masterPairs, routeBase, distanceToleranceMetres, timeoutMs, request);
  }

  get(source: string, destination: string): DirectionalRoadMetric | null {
    if (!this.points.has(identity(source)) || !this.points.has(identity(destination))) return null;
    if (identity(source) === identity(destination)) return { distanceKm: 0, durationMinutes: 0 };
    return this.metrics.get(pairKey(source, destination)) ?? null;
  }

  canSavePair(source: string, destination: string): boolean {
    return this.masterPairs.has(pairKey(source, destination));
  }

  /** Verify the complete ordered journey against the same provider and matrix.
   * Consecutive literal stays are not road transfers. If the provider selects
   * a different road path at a waypoint, fail closed instead of mixing totals.
   */
  async verifyJourney(chain: readonly string[]): Promise<VerifiedRoadJourney | null> {
    const stops = chain.filter((name, index) => index === 0 || identity(name) !== identity(chain[index - 1]));
    if (stops.length < 2) return null;
    const points = stops.map(name => this.points.get(identity(name)));
    if (points.some(p => !p)) return null;
    const expected = stops.slice(1).map((name, index) => this.get(stops[index], name));
    if (expected.some(metric => !metric)) return null;
    try {
      const coordinates = points.map(p => pointKey(p!)).join(';');
      const response = await this.request(`${this.routeBase}/${coordinates}?overview=false&steps=false&continue_straight=false`, {
        signal: AbortSignal.timeout(this.timeoutMs), redirect: 'error',
      });
      if (!response.ok) return null;
      const result = await response.json() as { code?: unknown; routes?: Array<{ distance?: unknown; duration?: unknown; legs?: Array<{ distance?: unknown; duration?: unknown }> }> };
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
      return { distanceKm: route.distance / 1000, durationMinutes: route.duration / 60, segmentDistancesKm };
    } catch {
      return null;
    }
  }
}
