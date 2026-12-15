import { loadMandatoryRoadMetric, type DirectionalRoadMetric } from '../../services/itinerary-route-road-matrix.service';
import { MIN_TRAVEL_MINUTES, type DistanceResult } from './distance.helper';
import { secondsToDurationTime, timeToSeconds } from './time.helper';
import { requiresLunch, planLunchFinalTransfer, overlapsLunch } from './timeline-lunch-policy';

type Point = {lat:number; lon:number};

/** Explicit rollout switch: the preview and scheduling engine must move together. */
export function sharedMandatoryRoadEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.DVI_ROUTE_OPT_ROAD_MATRIX_ENABLED === 'true' && env.DVI_ROUTE_OPT_SHARED_MANDATORY_ROAD_ENABLED === 'true';
}

export function mandatoryDriveSeconds(minutes: number): number {
  return Math.max(MIN_TRAVEL_MINUTES * 60, Math.ceil(minutes * 60));
}

/** City-level necessary feasibility, not a hotel/sightseeing schedule guarantee. */
export function mandatoryInteriorWindowFits(start: number, deadline: number, refresh: number, buffer: number, metric: DirectionalRoadMetric): boolean {
  if (![start,deadline,refresh,buffer].every(Number.isSafeInteger) || start < 0 || deadline <= start || refresh < 0 || buffer < 0 ||
      !Number.isFinite(metric.distanceKm) || metric.distanceKm <= 0 || !Number.isFinite(metric.durationMinutes) || metric.durationMinutes <= 0) return false;
  const departure = start + refresh;
  const travel = mandatoryDriveSeconds(metric.durationMinutes);
  if (!requiresLunch({isArrivalDay:false,isDepartureDay:false,arrivalSeconds:start,routeStartSeconds:start,routeEndSeconds:deadline})) {
    return departure + travel + buffer <= deadline;
  }
  // Do not let the initial refreshment hide the required lunch interval.
  if (overlapsLunch(start, departure)) return false;
  return planLunchFinalTransfer(departure,deadline,travel,buffer,metric.distanceKm,true) !== null;
}

/** One resolver per timeline build; cache exact directed endpoint coordinates.
 * Optional visit checks have a separate bounded allowance, preserving final transfers. */
export class MandatoryRoadTransferResolver {
  private readonly cache = new Map<string,Promise<DirectionalRoadMetric | null>>();
  private readonly demo: boolean;
  private readonly allowed: boolean;
  private readonly maxRequests: number;
  private readonly optionalAllowance: number;
  private calls = 0;
  private optionalCalls = 0;
  private nextStart = 0;
  constructor(routeCount: number, private readonly request: typeof fetch = fetch, private readonly env: NodeJS.ProcessEnv = process.env) {
    let host = '';
    try { host = new URL(env.ROUTE_OPT_OSRM_ROUTE_URL?.trim() || env.OSRM_BASE_URL?.trim() || '').hostname; } catch { /* unavailable */ }
    this.demo = /^(router\.project-osrm\.org|routing\.openstreetmap\.de)$/i.test(host);
    this.allowed = !!host && (!this.demo || env.ROUTE_OPT_ALLOW_BATCHED_DEMO_TEST === 'true');
    this.maxRequests = this.demo ? 40 : 200;
    this.optionalAllowance = Math.max(0, Math.min(this.demo ? 6 : 60, this.maxRequests - routeCount));
  }
  async resolve(from: Point | undefined, to: Point | undefined, buffer: string, optional: boolean): Promise<DistanceResult | null> {
    if (!this.allowed || !from || !to || ![from.lat,from.lon,to.lat,to.lon].every(Number.isFinite)) return null;
    const key = [from.lat,from.lon,to.lat,to.lon].map(v=>v.toFixed(6)).join(',');
    let pending = this.cache.get(key);
    if (!pending) {
      if (this.calls >= this.maxRequests || (optional && this.optionalCalls >= this.optionalAllowance)) return null;
      this.calls++;
      if (optional) this.optionalCalls++;
      pending = (async () => {
        if (this.demo) {
          const start = Math.max(Date.now(),this.nextStart); this.nextStart = start+1100;
          if (start > Date.now()) await new Promise<void>(r=>setTimeout(r,start-Date.now()));
        }
        return loadMandatoryRoadMetric(from,to,this.request,this.env);
      })();
      this.cache.set(key,pending);
    }
    const metric = await pending;
    if (!metric) return null;
    const seconds = mandatoryDriveSeconds(metric.durationMinutes);
    if (seconds + timeToSeconds(buffer) >= 86400) return null;
    return {distanceKm:metric.distanceKm,travelTime:secondsToDurationTime(seconds),bufferTime:buffer};
  }
}
