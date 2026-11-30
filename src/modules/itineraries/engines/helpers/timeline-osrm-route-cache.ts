import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import type { RoadJourney } from './timeline-route-direction.service';

type CacheTable = Prisma.TransactionClient['dvi_osrm_route_cache'];

function isRouteMetrics(value: unknown): value is Pick<RoadJourney, 'distanceKm' | 'durationSeconds'> {
  if (!value || typeof value !== 'object') return false;
  const { distanceKm, durationSeconds } = value as Partial<RoadJourney>;
  return typeof distanceKm === 'number' && Number.isFinite(distanceKm) && distanceKm >= 0
    && typeof durationSeconds === 'number' && Number.isFinite(durationSeconds) && durationSeconds >= 0;
}

function isJourney(value: unknown, legCount: number): value is RoadJourney {
  const legs = (value as Partial<RoadJourney> | null)?.legs;
  return isRouteMetrics(value) && Array.isArray(legs)
    && legs.length === legCount && legs.every(isRouteMetrics);
}

export class TimelineOsrmRouteCache {
  private readonly memory = new Map<string, RoadJourney>();
  private readonly pending = new Map<string, RoadJourney>();
  readonly metrics = {
    databaseHits: 0,
    memoryHits: 0,
    providerRequests: 0,
    savedRoutes: 0,
    readFailed: false,
    writeFailed: false,
  };

  constructor(private readonly reader?: Pick<CacheTable, 'findUnique'>) {}

  key(routeUrl: string): string {
    return createHash('sha256').update('osrm-route-v1\n' + routeUrl).digest('hex');
  }

  async find(key: string, legCount: number): Promise<RoadJourney | null> {
    const remembered = this.memory.get(key);
    if (remembered) {
      this.metrics.memoryHits++;
      return remembered;
    }
    if (!this.reader || this.metrics.readFailed) return null;

    try {
      const row = await this.reader.findUnique({ where: { route_key: key }, select: { journey: true } });
      if (!isJourney(row?.journey, legCount)) return null;
      this.memory.set(key, row.journey);
      this.metrics.databaseHits++;
      return row.journey;
    } catch {
      this.metrics.readFailed = true;
      return null;
    }
  }

  remember(key: string, journey: RoadJourney): void {
    this.memory.set(key, journey);
    this.pending.set(key, journey);
  }

  async persist(writer?: Pick<CacheTable, 'createMany'>): Promise<void> {
    if (!writer || this.pending.size === 0) return;
    try {
      const result = await writer.createMany({
        skipDuplicates: true,
        data: Array.from(this.pending, ([route_key, journey]) => ({ route_key, journey: { ...journey } })),
      });
      this.metrics.savedRoutes = result.count;
    } catch {
      this.metrics.writeFailed = true;
    }
  }
}
