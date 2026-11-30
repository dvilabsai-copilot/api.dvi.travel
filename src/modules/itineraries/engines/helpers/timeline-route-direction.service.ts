import axios from 'axios';
import type { TimelineOsrmRouteCache } from './timeline-osrm-route-cache';

export interface RoadPoint { lat: number; lon: number }
export interface RoadJourney {
  distanceKm: number;
  durationSeconds: number;
  legs: Array<{ distanceKm: number; durationSeconds: number }>;
}
export type RoadRouter = (points: RoadPoint[]) => Promise<RoadJourney | null>;

/** Directional road lookups for automatic scheduling only; never writes master data. */
export class TimelineRouteDirectionService {
  private static cache = new Map<string, { expires: number; value: RoadJourney }>();
  private requests = 0;
  private unavailable = false;
  private readonly deadline = Date.now() + 8000;

  constructor(
    private readonly router?: RoadRouter,
    private readonly persistentCache?: TimelineOsrmRouteCache,
  ) {}

  static usable(point?: RoadPoint | null): point is RoadPoint {
    return !!point && Number.isFinite(point.lat) && Number.isFinite(point.lon) &&
      Math.abs(point.lat) <= 90 && Math.abs(point.lon) <= 180 &&
      (point.lat !== 0 || point.lon !== 0);
  }

  async journey(points: RoadPoint[]): Promise<RoadJourney | null> {
    if (points.length < 2 || !points.every(TimelineRouteDirectionService.usable)) return null;
    if (this.router) return this.router(points);
    const base = String(process.env.OSRM_BASE_URL || 'https://router.project-osrm.org/route/v1/driving').replace(/\/$/, '');
    const coordinates = points.map(p => `${p.lon.toFixed(6)},${p.lat.toFixed(6)}`).join(';');
    const key = `${base}/${coordinates}`;
    const persistentKey = this.persistentCache?.key(key);
    if (this.persistentCache && persistentKey) {
      const cached = await this.persistentCache.find(persistentKey, points.length - 1);
      if (cached) return cached;
    } else {
      const cached = TimelineRouteDirectionService.cache.get(key);
      if (cached && cached.expires > Date.now()) return cached.value;
    }
    // Bound provider work per route. A failed provider is not retried for every candidate.
    if (this.unavailable || this.requests >= 24 || Date.now() >= this.deadline) return null;
    this.requests++;
    if (this.persistentCache) this.persistentCache.metrics.providerRequests++;
    try {
      const { data } = await axios.get(key, {
        params: { overview: 'false', steps: 'false' }, timeout: Math.min(2500, Math.max(1, this.deadline - Date.now())),
      });
      const route = data?.code === 'Ok' ? data.routes?.[0] : null;
      if (!route || !Number.isFinite(route.distance) || route.distance < 0 ||
          !Number.isFinite(route.duration) || route.duration < 0 ||
          !Array.isArray(route.legs) || route.legs.length !== points.length - 1 ||
          route.legs.some((leg: any) => !Number.isFinite(leg.distance) || leg.distance < 0 ||
            !Number.isFinite(leg.duration) || leg.duration < 0)) {
        this.unavailable = true;
        return null;
      }
      const value: RoadJourney = {
        distanceKm: route.distance / 1000, durationSeconds: route.duration,
        legs: route.legs.map((leg: any) => ({ distanceKm: leg.distance / 1000, durationSeconds: leg.duration })),
      };
      if (this.persistentCache && persistentKey) {
        this.persistentCache.remember(persistentKey, value);
      } else {
        if (TimelineRouteDirectionService.cache.size >= 512) TimelineRouteDirectionService.cache.clear();
        TimelineRouteDirectionService.cache.set(key, { expires: Date.now() + 600000, value });
      }
      return value;
    } catch {
      this.unavailable = true;
      return null;
    }
  }

  async insertion(from: RoadPoint, candidate: RoadPoint, to: RoadPoint) {
    const direct = await this.journey([from, to]);
    if (!direct) return null;
    const inserted = await this.journey([from, candidate, to]);
    if (!inserted) return null;
    return {
      inserted,
      extraKm: Math.max(0, inserted.distanceKm - direct.distanceKm),
      extraSeconds: Math.max(0, inserted.durationSeconds - direct.durationSeconds),
      baselineKm: direct.distanceKm,
    };
  }

  static withinBudget(fit: { extraKm: number; extraSeconds: number; baselineKm: number } | null,
    usedKm = 0, usedSeconds = 0): boolean {
    const limit = (name: string, fallback: number) => {
      const value = Number(process.env[name]);
      return Number.isFinite(value) && value > 0 ? value : fallback;
    };
    return !!fit && fit.extraKm + usedKm <= limit('HOTSPOT_ROUTE_MAX_DETOUR_KM', 5) &&
      fit.extraSeconds + usedSeconds <= limit('HOTSPOT_ROUTE_MAX_DETOUR_MINUTES', 15) * 60 &&
      // Avoid unstable ratios on short town legs; the absolute limits still apply.
      fit.extraKm / Math.max(20, fit.baselineKm) <= limit('HOTSPOT_ROUTE_MAX_DETOUR_RATIO', 0.25);
  }
}

/** Order only existing, contiguous stops owned by the same opted-in corridor.
 * This does not select stops or move them across source/destination priorities. */
export async function orderAdmittedCorridorStops<T>(input: {
  queue: T[]; from: RoadPoint; coords: (stop: T) => RoadPoint;
  group: (stop: T) => string | null; roads: TimelineRouteDirectionService;
}): Promise<T[]> {
  const queue = [...input.queue];
  let from = input.from;
  for (let start = 0; start < queue.length;) {
    const group = input.group(queue[start]);
    let end = start + 1;
    if (group) while (end < queue.length && input.group(queue[end]) === group) end++;
    if (group && end - start > 1 && TimelineRouteDirectionService.usable(from)) {
      const distances = await Promise.all(queue.slice(start, end).map(async (stop, index) => ({
        stop, index, road: await input.roads.journey([from, input.coords(stop)]),
      })));
      // No geographic guess when routing is unavailable: normal scheduling
      // retains its existing order and feasibility handling.
      if (distances.every(item => item.road)) {
        distances.sort((a, b) => a.road!.distanceKm - b.road!.distanceKm || a.index - b.index);
        queue.splice(start, end - start, ...distances.map(item => item.stop));
      }
    }
    const last = input.coords(queue[end - 1]);
    if (TimelineRouteDirectionService.usable(last)) from = last;
    start = end;
  }
  return queue;
}

/** Keep priority targets, inserting only proven, feasible stops along their approach. */
export async function orderPriorityApproach<T>(input: {
  queue: T[];
  candidates: T[];
  id: (candidate: T) => number;
  coords: (candidate: T) => RoadPoint;
  eligible: (candidate: T) => boolean;
  target: (candidate: T) => boolean;
  targetPriority?: (candidate: T) => number;
  shouldSkip?: (candidate: T) => boolean;
  from: RoadPoint;
  startSeconds: number;
  roads: TimelineRouteDirectionService;
  project: (candidate: T, from: RoadPoint, startSeconds: number, roadSeconds: number) => Promise<number | null>;
}): Promise<{ queue: T[]; approachIds: Set<number> }> {
  const queue: T[] = [];
  const approachIds = new Set<number>();
  const emitted = new Set<number>();
  const insertedIds = new Set<number>();
  const processed = new Set<T>();
  let from = input.from;
  let seconds = input.startSeconds;
  let usedKm = 0;
  let usedSeconds = 0;
  // A previous build may already begin with corridor visits. Re-evaluate that
  // optional prefix against the first priority window rather than treating the
  // saved visit order as an unconditional commitment on a later arrival.
  const priorityTarget = input.queue.filter(candidate =>
    input.target(candidate) && !input.shouldSkip?.(candidate))
    .sort((a, b) => (input.targetPriority?.(a) ?? 0) - (input.targetPriority?.(b) ?? 0))[0];
  const firstTargetIndex = priorityTarget ? input.queue.indexOf(priorityTarget) : -1;
  const prefix = firstTargetIndex > 0 ? input.queue.slice(0, firstTargetIndex) : [];
  const firstMovementIndex = prefix.findIndex(input.eligible);
  const evaluationQueue = prefix.length > 0 &&
    prefix.every(candidate => input.id(candidate) !== input.id(input.queue[firstTargetIndex])) &&
    firstMovementIndex >= 0 &&
    prefix.slice(0, firstMovementIndex).every(candidate => input.shouldSkip?.(candidate))
    ? [input.queue[firstTargetIndex], ...prefix, ...input.queue.slice(firstTargetIndex + 1)]
    : input.queue;
  for (const target of evaluationQueue) {
    processed.add(target);
    if (insertedIds.has(input.id(target))) continue;
    // Keep the actual scheduler's candidate and rejection reporting intact,
    // but do not move the projected clock/location through an excluded stop.
    if (input.shouldSkip?.(target)) {
      queue.push(target);
      emitted.add(input.id(target));
      continue;
    }
    if (!input.target(target)) {
      queue.push(target);
      emitted.add(input.id(target));
      const travel = await input.roads.journey([from, input.coords(target)]);
      const end = travel && await input.project(target, from, seconds, travel.durationSeconds);
      if (end == null) break;
      from = input.coords(target);
      seconds = end;
      continue;
    }
    const point = input.coords(target);
    const matches: Array<{ candidate: T; distance: number }> = [];
    for (const candidate of input.candidates.filter(input.eligible).slice(0, 8)) {
      if (input.id(candidate) === input.id(target) || emitted.has(input.id(candidate))) continue;
      const fit = await input.roads.insertion(from, input.coords(candidate), point);
      if (TimelineRouteDirectionService.withinBudget(fit)) {
        matches.push({ candidate, distance: fit!.inserted.legs[0].distanceKm });
      }
    }
    matches.sort((a, b) => a.distance - b.distance || input.id(a.candidate) - input.id(b.candidate));
    for (const { candidate } of matches) {
      const fit = await input.roads.insertion(from, input.coords(candidate), point);
      if (!TimelineRouteDirectionService.withinBudget(fit, usedKm, usedSeconds)) continue;
      const end = await input.project(candidate, from, seconds, fit!.inserted.legs[0].durationSeconds);
      if (end === null) continue;
      const targetEnd = await input.project(target, input.coords(candidate), end, fit!.inserted.legs[1].durationSeconds);
      if (targetEnd === null) continue;
      queue.push(candidate);
      emitted.add(input.id(candidate));
      insertedIds.add(input.id(candidate));
      approachIds.add(input.id(candidate));
      approachIds.add(input.id(target));
      from = input.coords(candidate);
      seconds = end;
      usedKm += fit!.extraKm;
      usedSeconds += fit!.extraSeconds;
    }
    queue.push(target);
    emitted.add(input.id(target));
    const travel = await input.roads.journey([from, point]);
    const end = travel && await input.project(target, from, seconds, travel.durationSeconds);
    // Do not plan later approaches from a stop that cannot itself be admitted.
    if (end == null) break;
    from = point;
    seconds = end;
  }
  // Unvisited candidates retain their original order and normal feasibility checks.
  for (const candidate of evaluationQueue) {
    if (!processed.has(candidate) && !insertedIds.has(input.id(candidate))) queue.push(candidate);
  }
  return { queue, approachIds };
}
