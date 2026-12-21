import { Injectable } from '@nestjs/common';
import { dailyKmLimit, distanceCents } from '../engines/helpers/strict-daily-km.helper';
import { sharedMandatoryRoadEnabled, mandatoryInteriorWindowFits } from '../engines/helpers/mandatory-road-transfer.helper';
import { timeToSeconds } from '../engines/helpers/time.helper';
import { AsyncLocalStorage } from 'node:async_hooks';
import { ItineraryRouteRoadMatrix } from './itinerary-route-road-matrix.service';
import { PrismaService } from '../../../prisma.service';
import {
  ItineraryRouteNormalizationService,
  RouteOptimizationContext,
} from './itinerary-route-normalization.service';
import {
  parseDurationToMinutes,
  DistanceHelper,
} from '../engines/helpers/distance.helper';
import { approvalHash, itineraryAutomaticOptimizationEnabled, liveItineraryOrigin } from './itinerary-approval-state';
import { destinationJson } from './destination-intelligence.service';

// The road catalogue uses Trichy for the city and separate labels for its terminals.
const TRICHY_CITY_ALIASES = new Set([
  'tiruchirappalli',
  'tiruchirapalli',
  'thiruchirapalli',
]);

type RouteSegmentMetric = {
  source: string;
  destination: string;
  distanceKm: number;
  durationMinutes: number;
  valid: boolean;
};

export type RouteOptimizationScoreBreakdown = {
  totalDistanceKm: number;
  totalTravelMinutes: number;
  backtrackingKm: number;

  // Existing compatibility / relaxed-route metric.
  comfortPenalty: number;

  // DVI Dynamic Tourism Route Optimisation metrics.
  waitingMinutes: number;
  trafficRiskMinutes: number;
  futurePositionKm: number;
  constraintPenalty: number;

  // All weighted inputs are normalized to 0-100 before scoring.
  normalizedTravelTime: number;
  normalizedDistance: number;
  normalizedBacktracking: number;
  normalizedWaiting: number;
  normalizedTrafficRisk: number;
  normalizedFuturePosition: number;

  distanceCost: number;
  timeCost: number;
  backtrackingCost: number;
  waitingCost: number;
  trafficRiskCost: number;
  futurePositionCost: number;

  // Kept for existing Relaxed Route / response compatibility.
  comfortCost: number;

  totalCost: number;
};

export type RouteOptimizationCandidate = {
  rank: number;

  label:
    | 'Best Overall'
    | 'Least Driving'
    | 'Relaxed Route'
    | 'Alternative';

  routeScore: number;

  routeLocations: string[];

  routes: any[];

  metrics: RouteOptimizationScoreBreakdown;
  segmentDistancesKm?: number[];
};

export type RouteOptimizationPreview = {
  optimized: boolean;

  originalRouteCount: number;

  originalRouteLocations: string[];
  originalDistanceKm?: number;
  originalDistanceUnavailable?: true;
  searchExhaustive?: boolean;
  distanceSource?: 'osrm' | 'stored';
  distanceBasis?: 'table';
  originalRouteInfeasible?: true;

  fixedArrival: string;

  fixedDeparture: string;

  candidates: RouteOptimizationCandidate[];

  fallbackReason: string | null;
};

type EvaluatedCandidate = {
  routeLocations: string[];
  metrics: RouteOptimizationScoreBreakdown;
};


// DVI_MINIMUM_KM_STABLE_SEARCH
export async function refineManualRoadCandidates(
  initial: EvaluatedCandidate[],
  initialOrders: string[][],
  key: (chain: string[]) => string,
  neighbors: (seed: string[], limit: number) => string[][],
  evaluate: (orders: string[][]) => Promise<EvaluatedCandidate[]>,
  roundLimit: number,
): Promise<EvaluatedCandidate[]> {
  const pool = new Map(initial.map(candidate => [key(candidate.routeLocations), candidate]));
  const attempted = new Set(initialOrders.map(key));
  const rank = (a: EvaluatedCandidate, b: EvaluatedCandidate) =>
    a.metrics.totalDistanceKm - b.metrics.totalDistanceKm ||
    a.metrics.totalTravelMinutes - b.metrics.totalTravelMinutes ||
    key(a.routeLocations).localeCompare(key(b.routeLocations));
  let best = [...pool.values()].sort(rank)[0];
  if (!best) return [];
  // Bounded multi-pass local improvement, NOT an unbounded global-optimality claim.
  // Existing evaluator enforces the literal multiset, anchors, protected days,
  // available driving windows, directional metrics and Location Master pairs.
  const limit = Math.min(2500, Math.max(1, Math.floor(roundLimit)));
  for (let round = 0; round < 4; round++) {
    const orders: string[][] = [];
    for (const order of neighbors(best.routeLocations.slice(1, -1), limit)) {
      const id = key(order);
      if (attempted.has(id)) continue;
      attempted.add(id);
      orders.push(order);
      if (orders.length >= limit) break;
    }
    if (!orders.length) break;
    const beforeKm = best.metrics.totalDistanceKm;
    for (const candidate of await evaluate(orders)) {
      const id = key(candidate.routeLocations);
      const previous = pool.get(id);
      if (!previous || rank(candidate, previous) < 0) pool.set(id, candidate);
    }
    best = [...pool.values()].sort(rank)[0];
    if (best.metrics.totalDistanceKm >= beforeKm) break;
  }
  return [...pool.values()].sort(rank);
}


// DVI_DRAFT_DAILY_KM_POLICY: compare both road estimates and mandatory stored transfers.
type DraftDailyKmPolicy = { limit: number; master: ReadonlyMap<string, number | null>; coordinate: ReadonlyMap<string, number | null>; sharedRoad: boolean; refreshSeconds: number; roadBufferSeconds: number };
const draftDailyPairKey = (a: unknown, b: unknown) => JSON.stringify([a,b].map(v => String(v ?? '').trim().toLowerCase().replace(/\s+/g, ' ')));
function buildDraftMasterKm(rows: readonly {source_location: unknown; destination_location: unknown; distance: unknown}[]): Map<string, number | null> {
  const result = new Map<string, number | null>();
  for (const row of rows) {
    const key = draftDailyPairKey(row.source_location, row.destination_location);
    const cents = distanceCents(row.distance);
    const previous = result.get(key);
    // Save may pick any active exact pair. Conservatively reject ambiguous unsafe data.
    result.set(key, cents === null || previous === null ? null : Math.max(previous ?? 0, cents));
  }
  return result;
}

// DVI_DRAFT_SAVE_DISTANCE_COMPATIBILITY: the legacy final-transfer engine can
// use corrected coordinate distance. Check it for feasibility, never ranking.
function buildDraftCoordinateKm(names: readonly string[],
  pointFor: (name: string) => {lat:number;lon:number} | undefined,
  estimate: (a:{lat:number;lon:number},b:{lat:number;lon:number}) => number
): Map<string, number | null> {
  const result = new Map<string, number | null>();
  for (const a of names) for (const b of names) {
    const key = draftDailyPairKey(a,b);
    if (key === draftDailyPairKey(a,a)) { result.set(key,0); continue; }
    const from = pointFor(a), to = pointFor(b);
    const km = from && to ? estimate(from,to) : NaN;
    const cents = Number.isFinite(km) && km >= 0 ? Math.round(km*100) : null;
    result.set(key, cents !== null && Number.isSafeInteger(cents) ? cents : null);
  }
  return result;
}

function draftLegDistances(policy: DraftDailyKmPolicy, from: string, to: string, road: number, interior: boolean): {road:number;master:number;coordinate:number} | null {
  if (!Number.isFinite(road) || road < 0) return null;
  const stay = draftDailyPairKey(from,from) === draftDailyPairKey(from,to);
  if (stay ? road !== 0 : road <= 0) return null;
  const stored = stay ? 0 : policy.master.get(draftDailyPairKey(from,to));
  if (stored == null || (!stay && stored <= 0)) return null;
  // Use road metrics for interior transfers only when the scheduling engine
  // is configured to use them too. Retain the legacy boundary checks.
  const coordinate = stay ? 0 : policy.sharedRoad && interior
    ? Math.round(road*100) : policy.coordinate.get(draftDailyPairKey(from,to));
  if (coordinate == null || coordinate < 0) return null;
  return {road:Math.round(road*100),master:stored,coordinate};
}

function draftDailyKmAllowed(policy: DraftDailyKmPolicy, chain: readonly string[], routes: readonly any[], distances: readonly number[]): boolean {
  if (chain.length !== routes.length + 1 || distances.length !== routes.length) return false;
  const totals = new Map<number, {road:number; master:number; coordinate:number}>();
  const limit = Math.round(policy.limit * 100);
  for (let i=0; i<routes.length; i++) {
    const leg = draftLegDistances(policy,chain[i],chain[i+1],distances[i],i>0 && i<routes.length-1);
    if (!leg) return false;
    const dayValue = Number(routes[i]?.no_of_days);
    const day = Number.isSafeInteger(dayValue) && dayValue > 0 ? dayValue : i+1;
    const total = totals.get(day) ?? {road:0, master:0, coordinate:0};
    total.road += leg.road;
    total.master += leg.master;
    total.coordinate += leg.coordinate;
    if (total.road > limit || total.master > limit || total.coordinate > limit) return false;
    totals.set(day,total);
  }
  return true;
}

/** Exact count-state search for manageable drafts, including revisits.
 * Large state spaces use the existing heuristic. Never assert booking optimality:
 * the selected city matrix, day windows and master-pair rules are the inputs. */
export function findExactDraftRoadSeed(
  start: string, end: string, middle: readonly string[],
  legKm: (from:string,to:string,dayIndex:number)=>number|null,
  stateBudget = 500_000,
): string[] | null {
  if (middle.length > 100 || !Number.isSafeInteger(stateBudget) || stateBudget < 1) return null;
  const counts = new Map<string,number>();
  for (const name of middle) counts.set(name,(counts.get(name)??0)+1);
  const names = [...counts.keys()].sort();
  const remaining = names.map(name=>counts.get(name)!);
  const stride:number[]=[]; let space=1;
  for (const n of remaining) { stride.push(space); space *= n+1; if (!Number.isSafeInteger(space) || !Number.isSafeInteger(space*(names.length+1))) return null; }
  const width=names.length+1, memo=new Map<number,{km:number;next:number}>();
  const initial=space-1;
  // Budget actual reachable states, not the theoretical full Cartesian product.
  let visited=0, budgetExceeded=false;
  const cost=(mask:number,last:number,day:number):number=>{
    const id=mask*width+last; const cached=memo.get(id); if(cached)return cached.km;
    if(budgetExceeded || ++visited>stateBudget){budgetExceeded=true;return Infinity;}
    const from=last===names.length?start:names[last];
    if(mask===0){const km=legKm(from,end,day);const value=km!==null&&Number.isFinite(km)&&km>=0?km:Infinity;memo.set(id,{km:value,next:-1});return value;}
    let best=Infinity,next=-1;
    for(let j=0;j<names.length;j++){
      if(Math.floor(mask/stride[j])%(remaining[j]+1)===0)continue;
      const km=legKm(from,names[j],day);
      if(km===null||!Number.isFinite(km)||km<0)continue;
      const tail=cost(mask-stride[j],j,day+1);
      if(budgetExceeded)return Infinity;
      if(km+tail<best){best=km+tail;next=j;}
    }
    memo.set(id,{km:best,next});return best;
  };
  const bestCost=cost(initial,names.length,0);
  if(budgetExceeded||!Number.isFinite(bestCost))return null;
  let mask=initial,last=names.length;const order:string[]=[];
  while(mask){const j=memo.get(mask*width+last)?.next??-1;if(j<0)return null;order.push(names[j]);mask-=stride[j];last=j;}
  return order.length===middle.length?order:null;
}


// DVI_ONE_CLICK_CONSTRAINED_SEARCH: deterministic, directed, day-indexed count-state
// beam search with bounded local improvement. All returned orders still pass the
// existing full candidate evaluator. No routing calls or database access here.
export function findBoundedDraftRoadOrders(
  start: string, end: string, middle: readonly string[],
  legKm: (from:string,to:string,day:number)=>number|null,
  exactSeed: readonly string[] | null = null,
  beamWidth = 512, localRounds = 12,
): string[][] {
  if (!middle.length || middle.length > 100) return [];
  const names=[...new Set([start,end,...middle])].sort();
  const ids=new Map(names.map((name,i)=>[name,i]));
  const n=middle.length, k=names.length, first=ids.get(start)!, last=ids.get(end)!;
  const original=middle.map(name=>ids.get(name)!);
  const counts=Array<number>(k).fill(0); for(const id of original)counts[id]++;
  const width=Math.max(1,Math.min(1024,Math.floor(beamWidth)||1));
  const rounds=Math.max(0,Math.min(20,Math.floor(localRounds)||0));
  // Each direction is cached separately, and the day is part of the key.
  const table=new Float64Array((n+1)*k*k); table.fill(NaN);
  const edge=(a:number,b:number,day:number):number=>{
    const index=(day*k+a)*k+b, old=table[index]; if(!Number.isNaN(old))return old;
    const value=legKm(names[a],names[b],day);
    return table[index]=value!==null&&Number.isFinite(value)&&value>=0?value:Infinity;
  };
  const routeCost=(order:readonly number[])=>{
    let km=0,from=first;
    for(let i=0;i<order.length;i++){km+=edge(from,order[i],i);if(!Number.isFinite(km))return Infinity;from=order[i];}
    return km+edge(from,last,n);
  };
  const compareOrder=(a:readonly number[],b:readonly number[])=>{for(let i=0;i<Math.min(a.length,b.length);i++)if(a[i]!==b[i])return a[i]-b[i];return a.length-b.length;};
  type Complete={order:number[];km:number};
  const rank=(a:Complete,b:Complete)=>a.km-b.km||compareOrder(a.order,b.order);
  const complete=new Map<string,Complete>();
  const add=(order:readonly number[])=>{
    if(order.length!==n)return;
    const seen=Array<number>(k).fill(0);for(const id of order)seen[id]++;
    if(seen.some((v,i)=>v!==counts[i]))return;
    const km=routeCost(order);if(!Number.isFinite(km))return;
    complete.set(order.join(','),{order:[...order],km});
  };
  // Start the search from canonical seeds, not the previously displayed route.
  // Otherwise a second click can start a new local-search basin.
  const canonical=original.slice().sort((a,b)=>a-b);
  add(canonical);add([...canonical].reverse());
  if(exactSeed){const seed=exactSeed.map(name=>ids.get(name)??-1);if(seed.every(id=>id>=0))add(seed);}
  // A cheap admissible lower bound: the least possible incoming edge for each
  // remaining occurrence and the final endpoint, across all day positions.
  // It may be loose (especially for repeated stays), but never fabricates a leg.
  const active=counts.map((v,i)=>v>0?i:-1).filter(i=>i>=0);
  const fromIds=[...new Set([first,...active])], toIds=[...new Set([...active,last])];
  const minIn=Array<number>(k).fill(Infinity);
  for(let day=0;day<=n;day++){
    for(const a of fromIds)for(const b of toIds){
      if(day===0&&a!==first)continue;
      if(day===n&&b!==last)continue;
      if(day<n&&!counts[b])continue;
      if(day>0&&!counts[a])continue;
      const v=edge(a,b,day);if(v<minIn[b])minIn[b]=v;
    }
  }
  const bound=(left:readonly number[])=>{
    let sum=minIn[last];
    for(const id of active)if(left[id])sum+=left[id]*minIn[id];
    return sum;
  };
  type State={order:number[];left:number[];at:number;km:number;estimate:number};
  const stateRank=(a:State,b:State)=>a.estimate-b.estimate||a.km-b.km||compareOrder(a.order,b.order);
  let beam:State[]=[{order:[],left:counts,at:first,km:0,estimate:bound(counts)}];
  for(let day=0;day<n&&beam.length;day++){
    const next=new Map<string,State>();
    for(const state of beam)for(const b of active){
      if(!state.left[b])continue;
      const km=state.km+edge(state.at,b,day);if(!Number.isFinite(km))continue;
      const left=state.left.slice();left[b]--;
      const tail=day===n-1?edge(b,last,n):bound(left);
      if(!Number.isFinite(tail))continue;
      const order=[...state.order,b], candidate={order,left,at:b,km,estimate:km+tail};
      const key=b+'|'+left.join(','), prev=next.get(key);
      if(!prev||stateRank(candidate,prev)<0)next.set(key,candidate);
    }
    beam=[...next.values()].sort(stateRank).slice(0,width);
  }
  for(const state of beam)add(state.order);
  // Deterministic best-improvement swap / relocate / reverse. Preserve occurrence
  // counts and the two fixed endpoints. Start from distinct best candidates.
  const local=(seed:Complete)=>{
    let best=seed;
    for(let pass=0;pass<rounds;pass++){
      let improved=best;
      const consider=(order:number[])=>{
        const km=routeCost(order);if(!Number.isFinite(km))return;
        if(km<improved.km-1e-9||(Math.abs(km-improved.km)<=1e-9&&compareOrder(order,improved.order)<0))improved={order,km};
      };
      for(let i=0;i<n;i++)for(let j=i+1;j<n;j++){
        const swap=best.order.slice();[swap[i],swap[j]]=[swap[j],swap[i]];consider(swap);
        if(j>i+1){const rev=best.order.slice();rev.splice(i,j-i+1,...rev.slice(i,j+1).reverse());consider(rev);}
        const fwd=best.order.slice();fwd.splice(j,0,fwd.splice(i,1)[0]);consider(fwd);
        const back=best.order.slice();back.splice(i,0,back.splice(j,1)[0]);consider(back);
      }
      if(improved===best)break;
      best=improved;
    }
    add(best.order);
  };
  // An exact seed already solves the edge-level objective; don't spend local
  // search on it. Beam alternatives remain for full-evaluator rejection cases.
  if(!exactSeed)for(const seed of [...complete.values()].sort(rank).slice(0,3))local(seed);
  // Compare with the original only after the deterministic search is finished.
  add(original);
  return [...complete.values()].sort(rank).slice(0,32).map(x=>x.order.map(id=>names[id]));
}


export function hasMeasuredOverLimitDraftLeg(chain:readonly string[],limit:number,
  getKm:(from:string,to:string)=>number|null):boolean {
  if(!Number.isFinite(limit)||limit<=0)return false;
  return chain.slice(1).some((to,i)=>{
    const km=getKm(chain[i],to);
    return km!==null&&Number.isFinite(km)&&Math.round(km*100)>Math.round(limit*100);
  });
}

@Injectable()
export class ItineraryRouteOptimizationService {
  // Nest providers are singletons: never keep the current itinerary matrix in
  // a shared field. This scope follows only the async work of one preview.
  private readonly roadMatrixScope = new AsyncLocalStorage<{ matrix?: ItineraryRouteRoadMatrix; dailyPolicy?: DraftDailyKmPolicy }>();
  private readonly routeMetricCache =
    new Map<
      string,
      Promise<RouteSegmentMetric>
    >();

  constructor(
    private readonly prisma: PrismaService,
    private readonly routeNormalization: ItineraryRouteNormalizationService,
  ) {}

async optimizeRouteOrder(routes: any[], plan?: any): Promise<any[]> {
    const preview =
      await this.previewRouteOptions(
        routes,
        plan,
        false, // Keep automatic save behavior unchanged.
      );

    if (
      !preview.optimized ||
      preview.candidates.length === 0
    ) {
      return routes;
    }

    // The ranking remains distance-first. Automatic saving must never
    // replace a route unless the same road catalogue proves a saving.
    const best = preview.candidates[0];
    return typeof preview.originalDistanceKm === 'number' &&
      best.metrics.totalDistanceKm < preview.originalDistanceKm
      ? best.routes : routes;
  }

  async previewRouteOptions(
    routes: any[],
    plan?: any,
    manualPreview = true,
  ): Promise<RouteOptimizationPreview> {
    // Explicit opt-in permits a safe deployment and a one-setting rollback.
    // An enabled road request NEVER falls back to estimated master distance.
    if (process.env.DVI_ROUTE_OPT_ROAD_MATRIX_ENABLED === 'true' &&
        (!liveItineraryOrigin() || sharedMandatoryRoadEnabled())) {
      return this.roadMatrixScope.run({}, () => this.previewRouteOptionsInternal(routes, plan, manualPreview));
    }
    return this.previewRouteOptionsInternal(routes, plan);
  }

  private async previewRouteOptionsInternal(
    routes: any[],
    plan?: any,
    manualPreview = false,
  ): Promise<RouteOptimizationPreview> {
    const roadScope = this.roadMatrixScope.getStore();
    const safeRoutes =
      Array.isArray(routes) ? routes : [];

    const originalRouteLocations =
      this.buildRawRouteLocations(safeRoutes);
    if (safeRoutes.length <= 2) {
      return this.buildFallbackPreview(
        safeRoutes,
        plan,
        'Not enough movable itinerary days to optimize.',
      );
    }

    // Never attempt optimization when itinerary header and route rows
    // already disagree.
    const planDayCount =
      Number(plan?.no_of_days || 0);

    if (
      planDayCount > 0 &&
      safeRoutes.length !== planDayCount
    ) {
      return this.buildFallbackPreview(
        safeRoutes,
        plan,
        `Incoming route count (${safeRoutes.length}) does not match plan day count (${planDayCount}).`,
      );
    }

        const debugOptimization =
      process.env.DEBUG_ROUTE_OPTIMIZER ===
      'true';

    /*
     * Do not use a fixed movable-day boundary.
     *
     * Exhaustive search is controlled by the actual number of
     * permutations the server is allowed to evaluate.
     *
     * Both limits are runtime configuration so they can be tuned
     * without changing or redeploying optimization logic.
     */
    const exhaustivePermutationBudget =
      this.getExhaustivePermutationBudget();

    const heuristicCandidateBudget =
      this.getHeuristicCandidateBudget();

    const log = (message: string) =>
      console.log(message);

    const logDebug = (message: string) => {
      if (debugOptimization) {
        log(message);
      }
    };

    // Exact selected location identity is required for coordinates. City aliases
    // remain supported by the existing stored-distance mode.
    const optimizerRoutes = roadScope ? safeRoutes : safeRoutes.map((route) => {
      const source = route?.location_name;
      const destination = route?.next_visiting_location;
      const resolvedSource = this.resolveRoadCityAlias(source);
      const resolvedDestination = this.resolveRoadCityAlias(destination);
      return source === resolvedSource && destination === resolvedDestination
        ? route
        : {
            ...route,
            location_name: resolvedSource,
            next_visiting_location: resolvedDestination,
          };
    });
    const normalizedContext =
      this.routeNormalization.extractRouteOptimizationContext(optimizerRoutes);
    // A fresh, unsaved manual preview may reorder all literal destinations,
    // including duplicate nights. No city-name aggregation or date locking of
    // ordinary stays. Saved routes and automatic saves retain their old rules.
    const flexibleDraftOccurrences = Boolean(roadScope) && manualPreview &&
      (plan?.itinerary_plan_id == null || Number(plan.itinerary_plan_id) === 0) &&
      optimizerRoutes.every(route =>
        route?.itinerary_route_id == null || Number(route.itinerary_route_id) === 0);
    const context: RouteOptimizationContext & { flexibleDraftOccurrences?: boolean } = flexibleDraftOccurrences ? {
      flexibleDraftOccurrences: true,
      ...normalizedContext,
      cleanedFullPath: [...normalizedContext.rawFullPath],
      rawMiddleLocations: normalizedContext.rawFullPath.slice(1, -1),
      movableStops: normalizedContext.rawFullPath.slice(1, -1).map(name => ({
        name,
        normalizedName: this.routeNormalization.normalizeLocationName(name),
      })),
      stayDays: [], // Every night is already represented by a literal occurrence.
    } : normalizedContext;

    this.logOptimizationSummary(
      context,
      log,
      debugOptimization,
    );

    if (!context.start || !context.end) {
      return this.buildFallbackPreview(
        safeRoutes,
        plan,
        'Missing fixed arrival or departure location.',
      );
    }

    if (
      this.routeNormalization
        .hasBrokenChain(optimizerRoutes)
    ) {
      return this.buildFallbackPreview(
        safeRoutes,
        plan,
        'Broken route chain detected.',
      );
    }

    const validation =
      this.validateOptimizationInputs(
        context,
      );

    if (!validation.isValid) {
      return this.buildFallbackPreview(
        safeRoutes,
        plan,
        `Route normalization is not safe for optimization: ${
          validation.reason || 'unknown'
        }.`,
      );
    }

    const middleLocations =
      context.movableStops.map(
        (stop) => stop.name,
      );

    if (middleLocations.length === 0) {
      return this.buildFallbackPreview(
        safeRoutes,
        plan,
        'No movable intermediate destinations remain after normalization.',
      );
    }

    log(
      `[RouteOptimization] Start smart optimization. ` +
      `routeCount=${safeRoutes.length}, ` +
      `start=${context.start}, ` +
      `end=${context.end}, ` +
      `movableCount=${middleLocations.length}, ` +
      `stayDayCount=${
        context.stayDays.reduce(
          (sum, item) =>
            sum + item.count,
          0,
        )
      }`,
    );

    const baselineChain = this.buildRawRouteLocations(optimizerRoutes);
    const circuitKey = !flexibleDraftOccurrences && roadScope && itineraryAutomaticOptimizationEnabled() ? approvalHash([
      1, context.start, context.end, [...middleLocations].sort(),
      optimizerRoutes.map((route, index) => this.hasProtectedRouteSelection(route) ||
        this.sameLiteralLocation(route.location_name, route.next_visiting_location)
        ? [index, route.location_name, route.next_visiting_location] : null),
    ]) : null;
    let preferred = circuitKey ? await this.preferredCircuit(context, middleLocations, baselineChain, circuitKey) : null;
    if (preferred && this.routeLocationsKey(this.expandStayDays([context.start, ...preferred, context.end], context)) ===
        this.routeLocationsKey(baselineChain)) {
      return this.buildFallbackPreview(safeRoutes, plan, 'The selected route already follows a saved DVi circuit.');
    }
    if (roadScope) {
      const literalChain = baselineChain;
      if (literalChain.length !== optimizerRoutes.length + 1 ||
          optimizerRoutes.some((route, index) =>
            !this.sameLiteralLocation(route?.location_name, literalChain[index])) ||
          (plan?.arrival_point && !this.sameLiteralLocation(plan.arrival_point, context.start)) ||
          (plan?.departure_point && !this.sameLiteralLocation(plan.departure_point, context.end))) {
        return this.buildFallbackPreview(safeRoutes, plan, 'Route endpoints are inconsistent. Your route remains unchanged.');
      }
      // Explicit via journeys are not represented by a direct city-pair matrix.
      // Until via-aware scoring is integrated, preserve those itineraries exactly.
      if (optimizerRoutes.some(route => String(route?.via_route ?? '').trim() ||
          (Array.isArray(route?.via_routes) && route.via_routes.length > 0))) {
        return this.buildFallbackPreview(safeRoutes, plan, 'Selected enroute visits require the original route.');
      }
      try {
        // DVI_ORIGINAL_LEGS_FIRST: reserve comparison legs only for a manual unsaved draft.
        roadScope.matrix = await ItineraryRouteRoadMatrix.load(this.prisma, literalChain, undefined, undefined, flexibleDraftOccurrences);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        console.warn('[RouteOptimization] Road matrix unavailable', { reason });
        // Only expose a selected location, never arbitrary infrastructure errors.
        const conflictingLocation = literalChain.find((name) =>
          reason === `Missing coordinates for ${name}.` ||
          reason.startsWith(`Missing or ambiguous coordinates for ${name}:`));
        return this.buildFallbackPreview(safeRoutes, plan, conflictingLocation
          ? `Missing or inconsistent road coordinates for ${conflictingLocation}. Your route remains unchanged. Please contact Location Master support.`
          : 'Verified road-distance data is unavailable. Your route remains unchanged.');
      }
    } else {
      // Existing stored-distance workflow remains available for rollback.
      await this.preloadRouteMetrics([context.start, ...middleLocations, context.end]);
    }

    if (baselineChain.length !== optimizerRoutes.length + 1) {
      return this.buildFallbackPreview(safeRoutes, plan, 'Route endpoints are inconsistent. Your route remains unchanged.');
    }
    if (roadScope?.matrix && flexibleDraftOccurrences) {
      try {
        const names = [...new Set(baselineChain)];
        const [settings, master] = await Promise.all([
          this.prisma.dvi_global_settings.findFirst({ where: {status:1, deleted:0}, select: {itinerary_distance_limit:true, itinerary_common_buffer_time:true, itinerary_travel_by_road_buffer_time:true} }),
          this.prisma.dvi_stored_locations.findMany({
            where: {status:1, deleted:0, source_location:{in:names}, destination_location:{in:names}},
            select: {source_location:true, destination_location:true, distance:true},
          }),
        ]);
        const helper = new DistanceHelper();
        const coordinate = buildDraftCoordinateKm(names,
          name => roadScope.matrix?.getDraftCompatibilityPoint(name),
          (a,b) => helper.calculateHaversine(a.lat,a.lon,b.lat,b.lon));
        helper.setGlobalSettings(settings ?? {});
        roadScope.dailyPolicy = {limit:dailyKmLimit(settings?.itinerary_distance_limit), master:buildDraftMasterKm(master), coordinate,
          sharedRoad:sharedMandatoryRoadEnabled(),
          refreshSeconds:timeToSeconds(settings?.itinerary_common_buffer_time || '01:00:00'),
          roadBufferSeconds:timeToSeconds(await helper.getBufferTime(this.prisma,2))};
      } catch (error) {
        console.warn('[RouteOptimization] Cannot load daily travel policy', {reason:error instanceof Error ? error.message : String(error)});
        return this.buildFallbackPreview(safeRoutes, plan, 'Daily travel limit or stored distances could not be checked. Your route remains unchanged.');
      }
    }

    const originalMetrics = await this.getChainSegmentDistances(baselineChain);
    // DVI_FEASIBLE_GRAPH_FIRST: proof from a validated road cell, not absence of data.
    const originalPolicy=roadScope?.dailyPolicy, originalMatrix=roadScope?.matrix;
    const originalRouteInfeasible=Boolean(flexibleDraftOccurrences && originalPolicy && originalMatrix &&
      hasMeasuredOverLimitDraftLeg(baselineChain,originalPolicy.limit,(from,to)=>originalMatrix.get(from,to)?.distanceKm??null));

    // Only new, unsaved manual OSRM drafts may search without a baseline.
    // An unknown baseline must never be represented by zero or Infinity.
    const allowMissingOriginal = Boolean(roadScope?.matrix && flexibleDraftOccurrences);
    if (!originalMetrics && !allowMissingOriginal) {
      return this.buildFallbackPreview(safeRoutes, plan,
        'Original road distance unavailable. Your route remains unchanged.');
    }
    let originalDistanceKm: number | undefined = originalMetrics
      ? this.round(originalMetrics.reduce((sum, km) => sum + km, 0)) : undefined;
    if (originalDistanceKm === undefined) {
      log('[RouteOptimization] Original road distance unavailable; searching verified draft alternatives.');
    }
    const preferredCandidates = preferred
      ? await this.evaluateMovableOrders(optimizerRoutes, plan, context, [preferred], logDebug) : [];
    if (originalDistanceKm === undefined || !preferredCandidates.length || preferredCandidates[0].metrics.totalDistanceKm >= originalDistanceKm) preferred = null;

    let movableOrders: string[][];
    const sharedPolicy = roadScope?.dailyPolicy;
    const exactMatrix = roadScope?.matrix;
    const useDeterministicSearch = !preferred && flexibleDraftOccurrences && Boolean(sharedPolicy?.sharedRoad && exactMatrix) &&
        !optimizerRoutes.some(route => this.hasProtectedRouteSelection(route)) &&
        new Set(optimizerRoutes.map((route,i)=>Number(route?.no_of_days)||i+1)).size===optimizerRoutes.length;
    // The deterministic beam path is bounded, so do not advertise exhaustive search.
    const useExhaustiveSearch = !useDeterministicSearch && this.shouldUseExhaustiveSearch(middleLocations.length, exhaustivePermutationBudget);
    if (useDeterministicSearch && sharedPolicy && exactMatrix) {
      const allowedOriginalPairs = new Set(optimizerRoutes.map(route=>draftDailyPairKey(route.location_name,route.next_visiting_location)));
      const limit = Math.round(sharedPolicy.limit*100);
      const edgeCosts = new Map<string,number|null>();
      const legKm = (from:string,to:string,day:number):number|null => {
        const key=JSON.stringify([day,from,to]);
        if(edgeCosts.has(key))return edgeCosts.get(key)!;
        const metric=exactMatrix.get(from,to);
        const interior=day>0 && day<optimizerRoutes.length-1;
        const leg=metric&&draftLegDistances(sharedPolicy,from,to,metric.distanceKm,interior);
        let result:number|null=null;
        if(metric && leg && leg.road<=limit && leg.master<=limit && leg.coordinate<=limit &&
            (allowedOriginalPairs.has(draftDailyPairKey(from,to))||exactMatrix.canSavePair(from,to))) {
          const available=this.resolveDayAvailableMinutes(day,optimizerRoutes,plan);
          const timeFits=metric.durationMinutes===0 || (available>0 && metric.durationMinutes<=available);
          if(timeFits && (!interior || metric.distanceKm===0 || mandatoryInteriorWindowFits(
              this.parseWallClockMinutes(optimizerRoutes[day]?.route_start_time,8*60)*60,
              this.parseWallClockMinutes(optimizerRoutes[day]?.route_end_time,20*60)*60,
              sharedPolicy.refreshSeconds,sharedPolicy.roadBufferSeconds,metric))) result=metric.distanceKm;
        }
        edgeCosts.set(key,result);return result;
      };
      const seed=findExactDraftRoadSeed(context.start,context.end,middleLocations,legKm);
      movableOrders=findBoundedDraftRoadOrders(context.start,context.end,middleLocations,legKm,seed);
      // Always submit the original to the authoritative evaluator too. Its
      // feasibility is not established merely by a city-level edge search.
      movableOrders.push([...middleLocations]);
      log('[RouteOptimization] One-click constrained search: exact seed='+Boolean(seed)+', full candidates='+movableOrders.length+', cached day edges='+edgeCosts.size);
    } else {
      if (preferred) {
        movableOrders = [preferred];
      } else if (useExhaustiveSearch) {
        movableOrders =
          this.generatePermutations_PHP(
            [...middleLocations],
          );

        log(
          `[RouteOptimization] Smart exhaustive candidate generation. ` +
          `movable=${middleLocations.length}, ` +
          `permutationBudget=${exhaustivePermutationBudget}, ` +
          `candidates=${movableOrders.length}`,
        );
      } else {
        /*
         * IMPORTANT:
         * Existing Nearest Neighbor + Simulated Annealing logic remains
         * completely untouched and is still used as the distance seed.
         */
        const distanceSeedChain =
          await this
            .optimizeWith_NearestNeighborAndAnnealing(
              context.start,
              context.end,
              middleLocations,
              logDebug,
            );

        const distanceSeedMiddle =
          distanceSeedChain.slice(1, -1);

        movableOrders =
          this.buildHeuristicMovableOrders(
            middleLocations,
            distanceSeedMiddle,
            heuristicCandidateBudget,
          );

        log(
          `[RouteOptimization] Smart heuristic candidate generation. ` +
          `movable=${middleLocations.length}, ` +
          `permutationBudget=${exhaustivePermutationBudget}, ` +
          `candidateBudget=${heuristicCandidateBudget}, ` +
          `candidates=${movableOrders.length}`,
        );
      }

    }

    let evaluated = preferred ? preferredCandidates : await this.evaluateMovableOrders(
        optimizerRoutes,
        plan,
        context,
        movableOrders,
        logDebug,
      );

    if (useDeterministicSearch && evaluated.length === 0) {
      const canonical=[...middleLocations].sort();
      const fallbackOrders=this.buildHeuristicMovableOrders(canonical,canonical,heuristicCandidateBudget);
      evaluated=await this.evaluateMovableOrders(optimizerRoutes,plan,context,fallbackOrders,logDebug);
      log('[RouteOptimization] Full-evaluator fallback candidates='+evaluated.length);
    }
    if (flexibleDraftOccurrences && !useExhaustiveSearch && !useDeterministicSearch && evaluated.length > 0) {
      const initialCount = evaluated.length;
      const refined = await refineManualRoadCandidates(
        evaluated, movableOrders,
        chain => this.routeLocationsKey(chain),
        (seed, limit) => this.buildHeuristicMovableOrders(seed, seed, limit),
        orders => this.evaluateMovableOrders(optimizerRoutes, plan, context, orders, logDebug),
        heuristicCandidateBudget,
      );
      // Recompute dynamic scores on the combined pool. Actual road KM remains priority #1.
      evaluated = this.applyDynamicTourismScores(refined).sort((left, right) =>
        left.metrics.totalDistanceKm - right.metrics.totalDistanceKm ||
        left.metrics.totalCost - right.metrics.totalCost ||
        left.metrics.totalTravelMinutes - right.metrics.totalTravelMinutes);
      log('[RouteOptimization] Multi-pass draft search: ' + initialCount + ' initial valid candidates; ' + evaluated.length + ' total valid candidates; best matrix km=' + evaluated[0].metrics.totalDistanceKm);
    }

    if (evaluated.length === 0) {
      const matrix = roadScope?.matrix;
      const lastDay = optimizerRoutes.length - 1;
      const availableMinutes = this.resolveDayAvailableMinutes(lastDay, optimizerRoutes, plan);
      // Every possible final-day origin is a selected intermediate occurrence.
      // Report infeasibility only when ALL such road metrics are known and exceed the window.
      const finalDayOrigins = [...new Set(baselineChain.slice(1, -1))];
      if (matrix && availableMinutes > 0 && finalDayOrigins.length > 0) {
        const metrics = finalDayOrigins.map((origin) => matrix.get(origin, context.end));
        if (metrics.every((metric) => metric !== null && Number.isFinite(metric.durationMinutes) && metric.durationMinutes > availableMinutes)) {
          const shortestMinutes = Math.ceil(Math.min(...metrics.map((metric) => metric!.durationMinutes)));
          return this.buildFallbackPreview(safeRoutes, plan,
            `Departure-day travel time exceeded: Day ${lastDay + 1} has ${availableMinutes} minutes available, but the shortest road-matrix drive to ${context.end} takes ${shortestMinutes} minutes. Select an overnight stop closer to departure or adjust the departure time. Your route remains unchanged.`);
        }
      }
      const distinctRoadLocations=[...new Set(baselineChain)];
      const missingRoadConnections=matrix ? distinctRoadLocations.reduce((sum,from)=>sum+distinctRoadLocations.filter(to=>from!==to&&matrix.get(from,to)===null).length,0):0;
      if(missingRoadConnections>0){
        return this.buildFallbackPreview(safeRoutes,plan,
          'Road data incomplete: '+missingRoadConnections+' directional connections are unavailable. No feasible route could be verified from the available data. Retry with an approved routing service or contact Location Master support. Your route remains unchanged.');
      }
      return this.buildFallbackPreview(
        safeRoutes,
        plan,
        originalDistanceKm === undefined
          ? 'No verified alternative route was found. Some road distances or travel times are unavailable. Your route remains unchanged.'
          : roadScope?.dailyPolicy ? 'No feasible route was found within the configured search and daily road/time constraints. Review the selected destinations or add an intermediate overnight stop. Your route remains unchanged.' : 'No candidate had usable distance and travel-time data.',
      );
    }

    let selected = this.selectDisplayCandidates(evaluated);
    if (flexibleDraftOccurrences) {
      // Do not spend the verification budget on a high-KM comfort alternative
      // ahead of a lower-KM candidate in a manual distance-first preview.
      selected = selected.map((selection, index) => ({ ...selection, candidate: evaluated[index] }));
    }
    const verifiedSegments = new Map<EvaluatedCandidate, number[]>();
    let distanceBasis: 'table' | undefined;
    if (roadScope?.matrix) {
      // Do not replace equal-distance or longer journeys. Matrix distances are
      // compared at the same displayed precision as the existing scorer.
      if (!originalRouteInfeasible && originalDistanceKm !== undefined && evaluated[0].metrics.totalDistanceKm >= originalDistanceKm) {
        return {
          ...await this.buildFallbackPreview(safeRoutes, plan, 'No shorter valid route was found. Your route remains unchanged.'),
          originalDistanceKm, searchExhaustive: useExhaustiveSearch, distanceSource: 'osrm',
        };
      }
      const matrix = roadScope.matrix;
      // DVI_SPLIT_MATRIX_DRAFT_COMPARISON: a draft consists of independent day-to-day transfers.
      // A bounded Table is road-network data, not a geometry verification. Use it
      // consistently for BOTH totals only when the original is fully comparable.
      const compareSplitTable = flexibleDraftOccurrences && originalDistanceKm !== undefined && matrix.usesSplitMatrix();
      const demoProvider = [process.env.ROUTE_OPT_OSRM_ROUTE_URL,process.env.OSRM_BASE_URL,process.env.ROUTE_OPT_OSRM_TABLE_URL].some(value=>{
        try { return /^(router\.project-osrm\.org|routing\.openstreetmap\.de)$/i.test(new URL(value || '').hostname); } catch { return false; }
      });
      const allowLocalTableEstimate = compareSplitTable && demoProvider && process.env.ROUTE_OPT_ALLOW_BATCHED_DEMO_TEST === 'true' && process.env.NODE_ENV !== 'production';
      // Independent Route responses are preferred even for split matrices. A
      // dedicated/production provider never falls back to table-only success.
      let verifiedOriginal = originalDistanceKm === undefined || originalRouteInfeasible ? null : await matrix.verifyJourney(baselineChain,flexibleDraftOccurrences);
      if (originalDistanceKm !== undefined && !verifiedOriginal && !allowLocalTableEstimate && !originalRouteInfeasible) {
        return this.buildFallbackPreview(safeRoutes, plan, 'Original road journey could not be independently verified. Your route remains unchanged.');
      }
      // Verify candidates sequentially; a failed first candidate must not hide another verified route.
      // Keep automatic/saved optimization's original strict first-candidate policy.
      const baselineKey = this.routeLocationsKey(baselineChain);
      let verified: Array<Awaited<ReturnType<typeof matrix.verifyJourney>>> = [];
      const acceptsJourney=(candidate:EvaluatedCandidate,journey:Awaited<ReturnType<typeof matrix.verifyJourney>>) => {
        if(!journey)return null;
        const policy=roadScope.dailyPolicy;
        if(policy&&!draftDailyKmAllowed(policy,candidate.routeLocations,optimizerRoutes,journey.segmentDistancesKm))return null;
        if(!flexibleDraftOccurrences||!policy)return journey;
        if(journey.segmentDurationsMinutes.length!==optimizerRoutes.length)return null;
        for(let day=0;day<optimizerRoutes.length;day++){
          const distanceKm=journey.segmentDistancesKm[day],durationMinutes=journey.segmentDurationsMinutes[day];
          if(!Number.isFinite(distanceKm)||distanceKm<0||!Number.isFinite(durationMinutes)||durationMinutes<0||
             (distanceKm===0?durationMinutes!==0:durationMinutes<=0))return null;
          const available=this.resolveDayAvailableMinutes(day,optimizerRoutes,plan);
          if(durationMinutes>0&&(available<=0||durationMinutes>available))return null;
          if(policy?.sharedRoad&&day>0&&day<optimizerRoutes.length-1&&distanceKm>0&&
             !mandatoryInteriorWindowFits(this.parseWallClockMinutes(optimizerRoutes[day]?.route_start_time,8*60)*60,
               this.parseWallClockMinutes(optimizerRoutes[day]?.route_end_time,20*60)*60,policy.refreshSeconds,policy.roadBufferSeconds,{distanceKm,durationMinutes}))return null;
        }
        return journey;
      };
      // Best-ranked alternatives first, within the existing routing request cap.
      for (const { candidate } of selected) {
        const key = this.routeLocationsKey(candidate.routeLocations);
        const rawJourney = key === baselineKey ? verifiedOriginal :
          (originalDistanceKm === undefined || verifiedOriginal || originalRouteInfeasible ? await matrix.verifyJourney(candidate.routeLocations,flexibleDraftOccurrences) : null);
        const journey = acceptsJourney(candidate,rawJourney);
        verified.push(journey);
        if (!journey) console.warn('[RouteOptimization] Candidate road verification failed', { route: candidate.routeLocations });
      }
      // Infeasible baseline must not consume the candidate verification allowance.
      // If candidate verification succeeded, compare only independently verified totals.
      const hasIndependentAlternative=verified.some((journey,index)=>journey!==null &&
          this.routeLocationsKey(selected[index].candidate.routeLocations)!==baselineKey);
      if(originalRouteInfeasible && hasIndependentAlternative && originalDistanceKm!==undefined){
        verifiedOriginal=await matrix.verifyJourney(baselineChain,flexibleDraftOccurrences);
        if(!verifiedOriginal)originalDistanceKm=undefined;
      }
      if (allowLocalTableEstimate && !(originalRouteInfeasible && hasIndependentAlternative) && (!verifiedOriginal || !hasIndependentAlternative)) {
        // Controlled local testing only. Never compare one Route total with one
        // Table total. The response remains explicitly labelled table estimate.
        verifiedOriginal=matrix.summarizeSplitMatrixJourney(baselineChain);
        if(verifiedOriginal){
          verified=selected.map(({candidate})=>acceptsJourney(candidate,matrix.summarizeSplitMatrixJourney(candidate.routeLocations)));
          distanceBasis='table';
          log('[RouteOptimization] Local demo only: independent Route verification unavailable; both totals use the validated Table estimate.');
        }
      }
      if(originalDistanceKm!==undefined&&!verifiedOriginal)return this.buildFallbackPreview(safeRoutes,plan,'Original road journey could not be independently verified. Your route remains unchanged.');
      const hasVerifiedAlternative = verified.some((journey, index) => journey !== null &&
        this.routeLocationsKey(selected[index].candidate.routeLocations) !== baselineKey);
      if ((!flexibleDraftOccurrences && !verified[0]) || (flexibleDraftOccurrences && !hasVerifiedAlternative)) {
        return this.buildFallbackPreview(safeRoutes, plan, 'Optimized road journey could not be verified. Your route remains unchanged.');
      }
      if (verifiedOriginal) originalDistanceKm = this.round(verifiedOriginal.distanceKm);
      selected = selected.filter(({ candidate }, index) => {
        const journey = verified[index];
        if (!journey) return false;
        candidate.metrics.totalDistanceKm = this.round(journey.distanceKm);
        verifiedSegments.set(candidate, journey.segmentDistancesKm);
        return true;
      });
      const first = selected.find(selection => selection.label === 'Best Overall');
      selected.sort((a, b) => a.candidate.metrics.totalDistanceKm - b.candidate.metrics.totalDistanceKm);
      const bestVerified = selected[0];
      if (!originalRouteInfeasible && originalDistanceKm !== undefined && bestVerified.candidate.metrics.totalDistanceKm >= originalDistanceKm) {
        return {
          ...await this.buildFallbackPreview(safeRoutes, plan, 'No shorter valid route was found. Your route remains unchanged.'),
          originalDistanceKm, searchExhaustive: useExhaustiveSearch, distanceSource: 'osrm',
        };
      }
      if (first) [first.label, bestVerified.label] = [bestVerified.label, first.label];
      else bestVerified.label = 'Best Overall';
    }

    const bestCost =
      Math.max(
        0.0001,
        evaluated[0].metrics.totalCost,
      );

    const candidates = await Promise.all(
      selected.map(
        async (selection, index) => {
          const optimizedRoutes =
            this.buildOptimizedRouteDtos(
              optimizerRoutes,
              selection
                .candidate
                .routeLocations,
              log,
            );

          const segmentDistancesKm = verifiedSegments.get(selection.candidate) ??
            (await this.getChainSegmentDistances(selection.candidate.routeLocations)) ?? undefined;
          if (roadScope?.matrix && segmentDistancesKm) {
            optimizedRoutes.forEach((route, i) => {
              // Do not turn a local/stay-day billing allowance into zero km.
              if (!this.sameLiteralLocation(route.location_name, route.next_visiting_location) &&
                  !this.hasProtectedRouteSelection(route)) {
                route.no_of_km = String(segmentDistancesKm[i]);
              }
              if (!this.sameLiteralLocation(route.location_name, optimizerRoutes[i].location_name) ||
                  !this.sameLiteralLocation(route.next_visiting_location, optimizerRoutes[i].next_visiting_location)) {
                route.itinerary_route_id = 0;
              }
              // Preserve the exact input calendar date and day number.
              route.itinerary_route_date = optimizerRoutes[i].itinerary_route_date;
              route.no_of_days = optimizerRoutes[i].no_of_days;
            });
          }
          return {
            rank: index + 1,

            label:
              selection.label,

            routeScore:
              this.calculateRelativeRouteScore(
                selection
                  .candidate
                  .metrics
                  .totalCost,
                bestCost,
              ),

            routeLocations:
              selection
                .candidate
                .routeLocations,

            routes:
              optimizedRoutes,

            metrics:
              selection
                .candidate
                .metrics,
            segmentDistancesKm,
          } satisfies RouteOptimizationCandidate;
        },
      ),
    );

    const best = candidates[0];
    if (circuitKey && best && !preferred) {
      const existing = await this.prisma.dvi_destination_planning_runs.findFirst({ where: {
        kind: 'auto-circuit', scope: 'city-route', context_hash: circuitKey,
      }, select: { id: true } });
      if (!existing) await this.prisma.dvi_destination_planning_runs.create({ data: {
        kind: 'auto-circuit', scope: 'city-route', context_hash: circuitKey, actor_id: 0,
        result: destinationJson({ order: this.routeNormalization.extractRouteOptimizationContext(best.routes).movableStops.map(stop => stop.name) }),
      } });
    }

    log(
      `[RouteOptimization] OK Smart optimization completed. ` +
      `bestScore=${best?.routeScore ?? 0}, ` +
      `bestCost=${best?.metrics.totalCost ?? 0}, ` +
      `bestRoute=[${
        best?.routeLocations.join(' -> ') ||
        ''
      }]`,
    );

    return {
      optimized: true,

      originalRouteCount:
        safeRoutes.length,

      originalRouteLocations,
      originalDistanceKm,
      ...(originalRouteInfeasible ? { originalRouteInfeasible: true as const } : {}),
      ...(distanceBasis ? { distanceBasis } : {}),
      ...(originalDistanceKm === undefined ? { originalDistanceUnavailable: true as const } : {}),
      searchExhaustive: useExhaustiveSearch,
      distanceSource: roadScope ? 'osrm' : 'stored',

      fixedArrival:
        context.start,

      fixedDeparture:
        context.end,

      candidates,

      fallbackReason: null,
    };
  }

  private async preferredCircuit(context: RouteOptimizationContext, middle: string[], original: string[], key: string) {
    const admins = await this.prisma.dvi_users.findMany({ where: { roleID: 1, status: 1, deleted: 0 }, select: { userID: true } });
    const templates = await this.prisma.dvi_itinerary_reusable_templates.findMany({ where: {
      source_location: context.start, destination_location: context.end, day_count: original.length - 1,
      status: 1, deleted: 0, createdby: { in: admins.map(admin => Number(admin.userID)).filter(Number.isSafeInteger) },
    }, select: { template_payload: true }, orderBy: { template_id: 'desc' }, take: 30 });
    for (const template of templates) {
      let routes: unknown;
      try { routes = JSON.parse(template.template_payload)?.routes; } catch { continue; }
      if (!Array.isArray(routes)) continue;
      const chain = this.buildRawRouteLocations(routes);
      if (!this.sameLiteralLocation(context.start, chain[0]) || !this.sameLiteralLocation(context.end, chain.at(-1)) ||
          !this.hasSameLocationMultiset(original, chain)) continue;
      const order = this.routeNormalization.extractRouteOptimizationContext(routes).movableStops.map(stop => stop.name);
      const expanded = this.expandStayDays([context.start, ...order, context.end], context);
      if (this.hasSameLocationMultiset(middle, order) && this.routeLocationsKey(expanded) === this.routeLocationsKey(chain)) return order;
    }
    const prior = await this.prisma.dvi_destination_planning_runs.findFirst({ where: {
      kind: 'auto-circuit', scope: 'city-route', context_hash: key,
    }, select: { result: true }, orderBy: { id: 'desc' } });
    const order = (prior?.result as { order?: string[] } | null)?.order;
    return Array.isArray(order) && this.hasSameLocationMultiset(middle, order) ? order : null;
  }

  private validateOptimizationInputs(
  context: RouteOptimizationContext,
): {
  isValid: boolean;
  reason?: string;
} {
  if (
    !context.start ||
    !context.end
  ) {
    return {
      isValid: false,
      reason:
        'missing-start-or-end',
    };
  }

  for (
    const stop of
      context.movableStops
  ) {
    if (
      !stop.name ||
      !stop.normalizedName
    ) {
      return {
        isValid: false,
        reason:
          'empty-movable-stop',
      };
    }
  }

  /*
   * Repeated movable locations are valid.
   *
   * Example:
   * A -> B -> C -> B -> D
   *
   * Both B occurrences must participate in optimization.
   * Candidate integrity is already protected later by
   * hasSameLocationMultiset().
   */
  return {
    isValid: true,
  };
}
  private logOptimizationSummary(
  context: RouteOptimizationContext,
  log: (msg: string) => void,
  debug: boolean,
): void {
  log(
    `[RouteOptimization] Raw route chain: ${
      context.sourceLocations
        .map(
          (source, index) =>
            `${source} -> ${
              context.nextVisitingLocations[index] || ''
            }`,
        )
        .join(' | ')
    }`,
  );

  log(
    `[RouteOptimization] Full path raw=[${
      context.rawFullPath.join(', ')
    }], cleaned=[${
      context.cleanedFullPath.join(', ')
    }]`,
  );

  log(
    `[RouteOptimization] Fixed anchors: ` +
      `arrival=${context.start}, ` +
      `departure=${context.end}. ` +
      `Movable=[${
        context.movableStops
          .map((stop) => stop.name)
          .join(', ')
      }]`,
  );

  if (context.stayDays.length > 0) {
    log(
      `[RouteOptimization] Preserved stay days: ${
        context.stayDays
          .map(
            (item) =>
              `${item.name}x${item.count}`,
          )
          .join(', ')
      }`,
    );
  }

  if (context.removedDuplicates.length > 0) {
    log(
      `[RouteOptimization] Removed duplicate movable stops: [${
        context.removedDuplicates
          .map((item) => item.name)
          .join(', ')
      }]`,
    );
  }

  if (
    context.removedInvalidTerminalNodes.length > 0
  ) {
    log(
      `[RouteOptimization] Removed invalid anchor-like nodes: ${
        context.removedInvalidTerminalNodes
          .map(
            (item) =>
              `${item.name}(${item.reason})`,
          )
          .join(', ')
      }`,
    );
  }

  if (debug) {
    log(
      `[RouteOptimization][DEBUG] Raw middle locations: [${
        context.rawMiddleLocations.join(', ')
      }]`,
    );
  }
}

  private buildOptimizedRouteDtos(
    routes: any[],
    routeLocations: string[],
    log: (msg: string) => void,
  ): any[] {
    // IMPORTANT:
    // Never remove consecutive duplicate locations here.
    // They are explicit stay days reconstructed after optimization.
    const cleanedLocations =
      routeLocations
        .map((location) =>
          String(location || '').trim(),
        )
        .filter(Boolean);

    if (
      cleanedLocations.length < 2
    ) {
      log(
        '[RouteOptimization] WARN Optimized route locations are invalid. Returning original route order.',
      );

      return routes;
    }

    const expectedLocationCount =
      routes.length + 1;

    if (
      cleanedLocations.length !==
      expectedLocationCount
    ) {
      log(
        `[RouteOptimization] WARN Route length mismatch after optimization. ` +
        `expectedLocations=${expectedLocationCount}, ` +
        `actualLocations=${cleanedLocations.length}, ` +
        `expectedRoutes=${routes.length}. ` +
        `Returning original route order to preserve all itinerary days.`,
      );

      return routes;
    }

    const optimizedRoutes: any[] = [];

    const usedPairTemplateIndexes =
      new Set<number>();

    for (
      let index = 0;
      index < routes.length;
      index++
    ) {
      const source =
        cleanedLocations[index];

      const destination =
        cleanedLocations[index + 1];

      // Day-specific properties such as date/start/end remain associated
      // with the itinerary day.
      const dayTemplate =
        routes[index] || {};

      // Leg-specific properties such as via route and km should move only
      // when the exact original source/destination pair still exists.
      const pairTemplateIndex =
        routes.findIndex(
          (
            candidate: any,
            candidateIndex: number,
          ) =>
            !usedPairTemplateIndexes.has(
              candidateIndex,
            ) &&
            (!this.hasProtectedRouteSelection(candidate) || candidateIndex === index) &&
            (!this.hasProtectedRouteSelection(dayTemplate) || candidateIndex === index) &&
            this.sameLiteralLocation(
              candidate?.location_name,
              source,
            ) &&
            this.sameLiteralLocation(
              candidate
                ?.next_visiting_location,
              destination,
            ),
        );

      const pairTemplate =
        pairTemplateIndex >= 0
          ? routes[pairTemplateIndex]
          : null;

      if (
        pairTemplateIndex >= 0
      ) {
        usedPairTemplateIndexes.add(
          pairTemplateIndex,
        );
      }

      const newRoute: any = {
        ...dayTemplate,

        location_name:
          source,

        next_visiting_location:
          destination,
      };

      if (pairTemplate) {
        // Exact road leg still exists; preserve its route-specific data.
        newRoute.no_of_km =
          pairTemplate.no_of_km ?? '';

        newRoute
          .direct_to_next_visiting_place =
          pairTemplate
            .direct_to_next_visiting_place ??
          dayTemplate
            .direct_to_next_visiting_place ??
          1;

        newRoute.via_route =
          pairTemplate.via_route ?? '';

        newRoute.via_routes =
          Array.isArray(
            pairTemplate.via_routes,
          )
            ? pairTemplate
                .via_routes
                .map(
                  (item: any) => ({
                    ...item,
                  }),
                )
            : [];
      } else {
        // This is a NEW road leg produced by optimization.
        //
        // Never reuse distance/via information belonging to the old
        // destination at this day index. RouteEngine will resolve the
        // new source/destination distance from dvi_stored_locations.
        newRoute.no_of_km = '';

        newRoute.via_route = '';

        newRoute.via_routes = [];
      }

      optimizedRoutes.push(
        newRoute,
      );
    }

    if (this.roadMatrixScope.getStore()?.matrix) return optimizedRoutes;

        const startDate =
      new Date(
        routes[0]
          .itinerary_route_date,
      );

    optimizedRoutes.forEach(
      (route, index) => {
        const newDate =
          new Date(startDate);

        newDate.setDate(
          newDate.getDate() + index,
        );

        route.itinerary_route_date =
          newDate
            .toISOString()
            .split('T')[0];

        route.no_of_days =
          index + 1;
      },
    );

    return optimizedRoutes;
  }

  private async evaluateMovableOrders(
    routes: any[],
    plan: any,
    context: RouteOptimizationContext & { flexibleDraftOccurrences?: boolean },
    movableOrders: string[][],
    logDebug: (msg: string) => void,
  ): Promise<EvaluatedCandidate[]> {
    const expectedLocationCount =
      routes.length + 1;

    const byKey =
      new Map<
        string,
        EvaluatedCandidate
      >();

    for (
      let index = 0;
      index < movableOrders.length;
      index++
    ) {
      const order =
        movableOrders[index];

      const baseChain = [
        context.start,
        ...order,
        context.end,
      ];

      const routeLocations =
        this.expandStayDays(
          baseChain,
          context,
        );

      // Absolute rule:
      // optimization cannot add or remove itinerary days.
      if (
        routeLocations.length !==
        expectedLocationCount
      ) {
        logDebug(
          `[RouteOptimization][DEBUG] Reject candidate because day count changed. ` +
          `expectedLocations=${expectedLocationCount}, ` +
          `actualLocations=${routeLocations.length}, ` +
          `chain=[${routeLocations.join(' -> ')}]`,
        );

        continue;
      }

      // Preserve every literal destination occurrence and any day with
      // selected via/houseboat/explore preferences. Existing stay expansion
      // and repeated-destination ordering remain unchanged.
      const originalChain = this.buildRawRouteLocations(routes);
      if (!this.hasSameLocationMultiset(routeLocations, originalChain) ||
          routes.some((route, i) => this.hasProtectedRouteSelection(route) &&
            (!this.sameLiteralLocation(route.location_name, routeLocations[i]) ||
             !this.sameLiteralLocation(route.next_visiting_location, routeLocations[i + 1])))) {
        continue;
      }
      // Save-time master lookup must not be broken by an otherwise valid
      // OSRM leg. Existing road pairs are left alone; new pairs need an active
      // exact master record. No insert/update of Locations Master is performed.
      const roadMatrix = this.roadMatrixScope.getStore()?.matrix;
      if (roadMatrix && routeLocations.slice(1).some((destination, i) => {
        const source = routeLocations[i];
        const existed = routes.some(route => this.sameLiteralLocation(route.location_name, source) &&
          this.sameLiteralLocation(route.next_visiting_location, destination));
        return !existed && !roadMatrix.canSavePair(source, destination);
      })) continue;
      // Keep explicit dates and stay locations even for repeated visits. Do not
      // move an explicit stay day to a different occurrence in road mode.
      if (roadMatrix && !context.flexibleDraftOccurrences && routes.some((route, i) =>
        this.sameLiteralLocation(route.location_name, route.next_visiting_location) &&
        (!this.sameLiteralLocation(route.location_name, routeLocations[i]) ||
         !this.sameLiteralLocation(route.next_visiting_location, routeLocations[i + 1])))) continue;
      const key =
        this.routeLocationsKey(
          routeLocations,
        );

      if (byKey.has(key)) {
        continue;
      }

      const dailyPolicy = this.roadMatrixScope.getStore()?.dailyPolicy;
      if (dailyPolicy && roadMatrix) {
        const distances = routeLocations.slice(1).map((destination,i) => roadMatrix.get(routeLocations[i],destination)?.distanceKm ?? NaN);
        if (!draftDailyKmAllowed(dailyPolicy, routeLocations, routes, distances)) continue;
      }

      const metrics =
        await this.scoreRouteLocations(
          routeLocations,
          routes,
          plan,
        );

      // Missing road metric makes this candidate unsafe.
      if (!metrics) {
        continue;
      }

      byKey.set(key, {
        routeLocations,
        metrics,
      });
    }

   const scoredCandidates =
  this.applyDynamicTourismScores(
    Array.from(byKey.values()),
  );

return scoredCandidates.sort(
  (left, right) =>
    // IMPORTANT:
    // Preserve B2B/DVI requirement: actual road distance is priority #1.
    left.metrics.totalDistanceKm -
      right.metrics.totalDistanceKm ||

    // When distance is equal/competitive, use the complete
    // normalized DVI Dynamic Tourism score.
    left.metrics.totalCost -
      right.metrics.totalCost ||

    left.metrics.totalTravelMinutes -
      right.metrics.totalTravelMinutes,
);
  }

  private expandStayDays(
    baseChain: string[],
    context: RouteOptimizationContext,
  ): string[] {
    const expanded: string[] = [];

    const consumedStayKeys =
      new Set<string>();

    for (
      const location of baseChain
    ) {
      expanded.push(location);

      const identity =
        this.routeLocationIdentity(
          location,
        );

      if (
        !identity ||
        consumedStayKeys.has(identity)
      ) {
        continue;
      }

      const stay =
        context.stayDays.find(
          (item) =>
            this.routeLocationIdentity(
              item.name,
            ) === identity,
        );

      if (
        !stay ||
        stay.count <= 0
      ) {
        continue;
      }

      consumedStayKeys.add(
        identity,
      );

      for (
        let count = 0;
        count < stay.count;
        count++
      ) {
        expanded.push(location);
      }
    }

    return expanded;
  }

  private hasProtectedRouteSelection(route: any): boolean {
    return Boolean(String(route?.via_route ?? '').trim() ||
      (Array.isArray(route?.via_routes) && route.via_routes.length) ||
      route?.prefer_houseboats === true || Number(route?.prefer_houseboats) === 1 ||
      Number(route?.direct_to_next_visiting_place) === 1);
  }

  // Baseline and candidate segment distances use exactly the same directional
  // road metric cache as scoreRouteLocations. No air-distance or reverse fallback.
  private async getChainSegmentDistances(chain: string[]): Promise<number[] | null> {
    if (chain.length < 2) return null;
    const distances: number[] = [];
    for (let i = 0; i < chain.length - 1; i++) {
      const metric = await this.getRouteMetric(chain[i], chain[i + 1]);
      if (!metric.valid || !Number.isFinite(metric.distanceKm) || metric.distanceKm < 0) return null;
      distances.push(metric.distanceKm);
    }
    return distances;
  }

  private async scoreRouteLocations(
  routeLocations: string[],
  routes: any[],
  plan: any,
): Promise<
  RouteOptimizationScoreBreakdown | null
> {
  let totalDistanceKm = 0;
  let totalTravelMinutes = 0;
  let waitingMinutes = 0;
  let trafficRiskMinutes = 0;
  let constraintPenalty = 0;

  const segmentDistances: number[] = [];

  for (
    let index = 0;
    index < routeLocations.length - 1;
    index++
  ) {
    const source =
      routeLocations[index];

    const destination =
      routeLocations[index + 1];

    const metric =
      await this.getRouteMetric(
        source,
        destination,
      );

    // Same safety behaviour as B2B:
    // unusable road data = unusable candidate.
    if (!metric.valid) {
      return null;
    }

    const availableMinutes =
      this.resolveDayAvailableMinutes(
        index,
        routes,
        plan,
      );

    const sharedPolicy = this.roadMatrixScope.getStore()?.dailyPolicy;
    if (sharedPolicy?.sharedRoad && index > 0 && index < routes.length-1 && metric.distanceKm > 0) {
      const start = this.parseWallClockMinutes(routes[index]?.route_start_time, 8*60)*60;
      const end = this.parseWallClockMinutes(routes[index]?.route_end_time, 20*60)*60;
      if (!mandatoryInteriorWindowFits(start,end,sharedPolicy.refreshSeconds,sharedPolicy.roadBufferSeconds,metric)) return null;
    }

    // HARD CONSTRAINT:
    // If the road transfer itself cannot fit inside the available
    // itinerary window, reject the candidate instead of rewarding it
    // with a lower mathematical score.
    if (
      availableMinutes > 0 &&
      metric.durationMinutes >
        availableMinutes
    ) {
      return null;
    }

    totalDistanceKm +=
      metric.distanceKm;

    totalTravelMinutes +=
      metric.durationMinutes;

    segmentDistances.push(
      metric.distanceKm,
    );

    waitingMinutes +=
      this.calculateKnownWaitingMinutes(
        index,
        routes,
        plan,
      );

    trafficRiskMinutes +=
      this.calculateTrafficRiskMinutes(
        metric,
      );

    constraintPenalty +=
      this.calculateComfortPenalty(
        metric.durationMinutes,
        index,
        routes,
        plan,
      );
  }

  const backtrackingKm =
    await this.calculateBacktrackingKm(
      routeLocations,
    );

  const futurePositionKm =
    this.calculateFuturePositionPenalty(
      segmentDistances,
    );

  /*
   * Do NOT calculate the weighted score here.
   *
   * T, D, B, W, R and F must first be normalized
   * against all valid candidate routes.
   *
   * applyDynamicTourismScores() performs that second pass.
   */
  return {
    totalDistanceKm:
      this.round(
        totalDistanceKm,
      ),

    totalTravelMinutes:
      Math.round(
        totalTravelMinutes,
      ),

    backtrackingKm:
      this.round(
        backtrackingKm,
      ),

    comfortPenalty:
      this.round(
        constraintPenalty,
      ),

    waitingMinutes:
      Math.round(
        waitingMinutes,
      ),

    trafficRiskMinutes:
      this.round(
        trafficRiskMinutes,
      ),

    futurePositionKm:
      this.round(
        futurePositionKm,
      ),

    constraintPenalty:
      this.round(
        constraintPenalty,
      ),

    normalizedTravelTime: 0,
    normalizedDistance: 0,
    normalizedBacktracking: 0,
    normalizedWaiting: 0,
    normalizedTrafficRisk: 0,
    normalizedFuturePosition: 0,

    distanceCost: 0,
    timeCost: 0,
    backtrackingCost: 0,
    waitingCost: 0,
    trafficRiskCost: 0,
    futurePositionCost: 0,

    // Kept for Relaxed Route compatibility.
    comfortCost:
      this.round(
        constraintPenalty,
      ),

    totalCost: 0,
  };
}

private applyDynamicTourismScores(
  candidates: EvaluatedCandidate[],
): EvaluatedCandidate[] {
  if (candidates.length === 0) {
    return [];
  }

  const travelTimeRange =
    this.getMetricRange(
      candidates,
      (candidate) =>
        candidate.metrics
          .totalTravelMinutes,
    );

  const distanceRange =
    this.getMetricRange(
      candidates,
      (candidate) =>
        candidate.metrics
          .totalDistanceKm,
    );

  const backtrackingRange =
    this.getMetricRange(
      candidates,
      (candidate) =>
        candidate.metrics
          .backtrackingKm,
    );

  const waitingRange =
    this.getMetricRange(
      candidates,
      (candidate) =>
        candidate.metrics
          .waitingMinutes,
    );

  const trafficRiskRange =
    this.getMetricRange(
      candidates,
      (candidate) =>
        candidate.metrics
          .trafficRiskMinutes,
    );

  const futurePositionRange =
    this.getMetricRange(
      candidates,
      (candidate) =>
        candidate.metrics
          .futurePositionKm,
    );

  return candidates.map(
    (candidate) => {
      const metrics =
        candidate.metrics;

      const normalizedTravelTime =
        this.normalizeLowerIsBetter(
          metrics.totalTravelMinutes,
          travelTimeRange.min,
          travelTimeRange.max,
        );

      const normalizedDistance =
        this.normalizeLowerIsBetter(
          metrics.totalDistanceKm,
          distanceRange.min,
          distanceRange.max,
        );

      const normalizedBacktracking =
        this.normalizeLowerIsBetter(
          metrics.backtrackingKm,
          backtrackingRange.min,
          backtrackingRange.max,
        );

      const normalizedWaiting =
        this.normalizeLowerIsBetter(
          metrics.waitingMinutes,
          waitingRange.min,
          waitingRange.max,
        );

      const normalizedTrafficRisk =
        this.normalizeLowerIsBetter(
          metrics.trafficRiskMinutes,
          trafficRiskRange.min,
          trafficRiskRange.max,
        );

      const normalizedFuturePosition =
        this.normalizeLowerIsBetter(
          metrics.futurePositionKm,
          futurePositionRange.min,
          futurePositionRange.max,
        );

      /*
       * DVI Dynamic Tourism Route Optimisation Formula
       *
       * Lower score = better.
       *
       * T = 40%
       * D = 15%
       * B = 15%
       * W = 10%
       * R = 10%
       * F = 10%
       *
       * IMPORTANT:
       * Road distance is still the primary B2B/DVI sort criterion.
       * This formula is the smart secondary comparison.
       */
      const timeCost =
        normalizedTravelTime * 0.40;

      const distanceCost =
        normalizedDistance * 0.15;

      const backtrackingCost =
        normalizedBacktracking * 0.15;

      const waitingCost =
        normalizedWaiting * 0.10;

      const trafficRiskCost =
        normalizedTrafficRisk * 0.10;

      const futurePositionCost =
        normalizedFuturePosition * 0.10;

      const totalCost =
        timeCost +
        distanceCost +
        backtrackingCost +
        waitingCost +
        trafficRiskCost +
        futurePositionCost;

      return {
        ...candidate,

        metrics: {
          ...metrics,

          normalizedTravelTime:
            this.round(
              normalizedTravelTime,
            ),

          normalizedDistance:
            this.round(
              normalizedDistance,
            ),

          normalizedBacktracking:
            this.round(
              normalizedBacktracking,
            ),

          normalizedWaiting:
            this.round(
              normalizedWaiting,
            ),

          normalizedTrafficRisk:
            this.round(
              normalizedTrafficRisk,
            ),

          normalizedFuturePosition:
            this.round(
              normalizedFuturePosition,
            ),

          timeCost:
            this.round(
              timeCost,
            ),

          distanceCost:
            this.round(
              distanceCost,
            ),

          backtrackingCost:
            this.round(
              backtrackingCost,
            ),

          waitingCost:
            this.round(
              waitingCost,
            ),

          trafficRiskCost:
            this.round(
              trafficRiskCost,
            ),

          futurePositionCost:
            this.round(
              futurePositionCost,
            ),

          totalCost:
            this.round(
              totalCost,
            ),
        },
      };
    },
  );
}

private getMetricRange(
  candidates: EvaluatedCandidate[],
  selector: (
    candidate: EvaluatedCandidate,
  ) => number,
): {
  min: number;
  max: number;
} {
  let min = Infinity;
  let max = -Infinity;

  for (const candidate of candidates) {
    const value =
      Number(selector(candidate));

    if (!Number.isFinite(value)) {
      continue;
    }

    if (value < min) {
      min = value;
    }

    if (value > max) {
      max = value;
    }
  }

  if (
    !Number.isFinite(min) ||
    !Number.isFinite(max)
  ) {
    return {
      min: 0,
      max: 0,
    };
  }

  return {
    min,
    max,
  };
}

private normalizeLowerIsBetter(
  value: number,
  min: number,
  max: number,
): number {
  if (!Number.isFinite(value)) {
    return 100;
  }

  if (
    !Number.isFinite(min) ||
    !Number.isFinite(max) ||
    max <= min
  ) {
    return 0;
  }

  return Math.max(
    0,
    Math.min(
      100,
      (
        (value - min) /
        (max - min)
      ) * 100,
    ),
  );
}

private calculateKnownWaitingMinutes(
  dayIndex: number,
  routes: any[],
  plan: any,
): number {
  const route =
    routes[dayIndex] || {};

  /*
   * At Show Better Route stage the hotspot timeline has not
   * been rebuilt yet, so do not invent attraction waiting time.
   *
   * Use only waiting that is already known from the route's
   * planned start window.
   */
  if (!route?.route_start_time) {
    return 0;
  }

  const isFirst =
    dayIndex === 0;

  const baselineStartMinutes =
    isFirst
      ? this.parseWallClockMinutes(
          plan?.trip_start_date ||
            plan
              ?.pick_up_date_and_time,
          8 * 60,
        )
      : 8 * 60;

  const actualStartMinutes =
    this.parseWallClockMinutes(
      route.route_start_time,
      baselineStartMinutes,
    );

  return Math.max(
    0,
    actualStartMinutes -
      baselineStartMinutes,
  );
}

private calculateTrafficRiskMinutes(
  metric: RouteSegmentMetric,
): number {
  if (
    !metric.valid ||
    metric.distanceKm <= 0 ||
    metric.durationMinutes <= 0
  ) {
    return 0;
  }

  /*
   * No new Google/Mapbox dependency is introduced here.
   *
   * B2B/DVI already trusts stored road distance + duration.
   * A route materially slower than the normal reference road
   * speed naturally receives additional hill/congestion risk.
   */
  const referenceSpeedKmph =
    this.readPositiveNumber(
      process.env
        .ROUTE_OPT_REFERENCE_SPEED_KMPH,
      45,
    );

  if (referenceSpeedKmph <= 0) {
    return 0;
  }

  const referenceMinutes =
    (
      metric.distanceKm /
      referenceSpeedKmph
    ) * 60;

  return Math.max(
    0,
    metric.durationMinutes -
      referenceMinutes,
  );
}

private calculateFuturePositionPenalty(
  segmentDistances: number[],
): number {
  if (
    !Array.isArray(
      segmentDistances,
    ) ||
    segmentDistances.length <= 1
  ) {
    return 0;
  }

  /*
   * Penalise leaving large driving burdens for later days.
   *
   * Example:
   * if one route leaves a 200 KM transfer for the final part
   * of the itinerary while another progressively moves toward
   * the departure side, the second route receives a better
   * Future Position value.
   */
  let remainingDistance =
    segmentDistances.reduce(
      (sum, distance) =>
        sum +
        (
          Number.isFinite(distance)
            ? Math.max(0, distance)
            : 0
        ),
      0,
    );

  let futurePositionPenalty = 0;

  for (
    let index = 0;
    index <
      segmentDistances.length - 1;
    index++
  ) {
    remainingDistance -=
      Math.max(
        0,
        segmentDistances[index] || 0,
      );

    futurePositionPenalty +=
      Math.max(
        0,
        remainingDistance,
      );
  }

  return futurePositionPenalty;
}

  private calculateComfortPenalty(
    durationMinutes: number,
    dayIndex: number,
    routes: any[],
    plan: any,
  ): number {
    if (
      !Number.isFinite(
        durationMinutes,
      ) ||
      durationMinutes <= 0
    ) {
      return 0;
    }

    // Defaults can later be changed through environment values.
    const comfortableDriveMinutes =
      this.readPositiveNumber(
        process.env
          .ROUTE_OPT_COMFORT_DRIVE_MINUTES,
        240, // 4 hours
      );

    const hardDriveMinutes =
      Math.max(
        comfortableDriveMinutes,

        this.readPositiveNumber(
          process.env
            .ROUTE_OPT_HARD_DRIVE_MINUTES,
          360, // 6 hours
        ),
      );

    let penalty = 0;

    // Gradual penalty after 4h of driving.
    if (
      durationMinutes >
      comfortableDriveMinutes
    ) {
      penalty +=
        Math.ceil(
          (
            durationMinutes -
            comfortableDriveMinutes
          ) / 30,
        ) * 5;
    }

    // Additional strong penalty after 6h.
    if (
      durationMinutes >
      hardDriveMinutes
    ) {
      penalty +=
        Math.ceil(
          (
            durationMinutes -
            hardDriveMinutes
          ) / 30,
        ) * 10;
    }

    // Arrival/departure days have smaller usable windows.
    const availableMinutes =
      this.resolveDayAvailableMinutes(
        dayIndex,
        routes,
        plan,
      );

    if (
      availableMinutes > 0 &&
      durationMinutes >
        availableMinutes
    ) {
      penalty +=
        Math.ceil(
          (
            durationMinutes -
            availableMinutes
          ) / 30,
        ) * 20;
    }

    return penalty;
  }

  private resolveDayAvailableMinutes(
    dayIndex: number,
    routes: any[],
    plan: any,
  ): number {
    const isFirst =
      dayIndex === 0;

    const isLast =
      dayIndex ===
      routes.length - 1;

    const route =
      routes[dayIndex] || {};

    let startMinutes =
      this.parseWallClockMinutes(
        route?.route_start_time,

        isFirst
          ? this.parseWallClockMinutes(
              plan?.trip_start_date ||
                plan
                  ?.pick_up_date_and_time,
              8 * 60,
            )
          : 8 * 60,
      );

    let endMinutes =
      this.parseWallClockMinutes(
        route?.route_end_time,

        isLast
          ? this.parseWallClockMinutes(
              plan?.trip_end_date,
              20 * 60,
            )
          : 20 * 60,
      );

    // Match the same departure concept already used by RouteEngine:
    // Flight 2h buffer, Train 1h, Road 0.
    if (
      isLast &&
      !route?.route_end_time
    ) {
      endMinutes =
        Math.max(
          startMinutes,

          endMinutes -
            this.getDepartureBufferMinutes(
              plan?.departure_type,
            ),
        );
    }

    if (
      endMinutes <
      startMinutes
    ) {
      endMinutes +=
        24 * 60;
    }

    return Math.max(
      0,
      endMinutes -
        startMinutes,
    );
  }

  private async calculateBacktrackingKm(
    routeLocations: string[],
  ): Promise<number> {
    const departure =
      routeLocations[
        routeLocations.length - 1
      ];

    const toleranceKm =
      this.readPositiveNumber(
        process.env
          .ROUTE_OPT_BACKTRACK_TOLERANCE_KM,
        10,
      );

    let penaltyKm = 0;

    for (
      let index = 0;
      index <
      routeLocations.length - 2;
      index++
    ) {
      const current =
        routeLocations[index];

      const next =
        routeLocations[index + 1];

      const [
        currentToDeparture,
        nextToDeparture,
      ] =
        await Promise.all([
          this.getRouteMetric(
            current,
            departure,
          ),

          this.getRouteMetric(
            next,
            departure,
          ),
        ]);

      if (
        !currentToDeparture.valid ||
        !nextToDeparture.valid
      ) {
        continue;
      }

      // If the next city is materially farther from final departure,
      // the itinerary is geographically moving backwards.
      const movedAwayByKm =
        nextToDeparture.distanceKm -
        currentToDeparture.distanceKm;

      if (
        movedAwayByKm >
        toleranceKm
      ) {
        penaltyKm +=
          movedAwayByKm;
      }
    }

    return penaltyKm;
  }

  private selectDisplayCandidates(
    ranked: EvaluatedCandidate[],
  ): Array<{
    label:
      RouteOptimizationCandidate['label'];

    candidate:
      EvaluatedCandidate;
  }> {
    const selected: Array<{
      label:
        RouteOptimizationCandidate['label'];

      candidate:
        EvaluatedCandidate;
    }> = [];

    const used =
      new Set<string>();

    const add = (
      label:
        RouteOptimizationCandidate['label'],

      candidate?:
        EvaluatedCandidate,
    ) => {
      if (!candidate) {
        return;
      }

      const key =
        this.routeLocationsKey(
          candidate.routeLocations,
        );

      if (used.has(key)) {
        return;
      }

      used.add(key);

      selected.push({
        label,
        candidate,
      });
    };

    // Lowest combined cost.
    add(
      'Best Overall',
      ranked[0],
    );

    // Lowest road distance among remaining unique alternatives.
    add(
      'Least Driving',

      [...ranked]
        .filter(
          (candidate) =>
            !used.has(
              this.routeLocationsKey(
                candidate
                  .routeLocations,
              ),
            ),
        )
        .sort(
          (left, right) =>
            left.metrics
              .totalDistanceKm -
              right.metrics
                .totalDistanceKm ||

            left.metrics
              .totalTravelMinutes -
              right.metrics
                .totalTravelMinutes ||

            left.metrics.totalCost -
              right.metrics.totalCost,
        )[0],
    );

    // Smallest comfort penalty among remaining routes.
    add(
      'Relaxed Route',

      [...ranked]
        .filter(
          (candidate) =>
            !used.has(
              this.routeLocationsKey(
                candidate
                  .routeLocations,
              ),
            ),
        )
        .sort(
          (left, right) =>
            left.metrics
              .comfortPenalty -
              right.metrics
                .comfortPenalty ||

            left.metrics
              .totalTravelMinutes -
              right.metrics
                .totalTravelMinutes ||

            left.metrics
              .backtrackingKm -
              right.metrics
                .backtrackingKm ||

            left.metrics.totalCost -
              right.metrics.totalCost,
        )[0],
    );

    // A small itinerary may not have three distinct permutations.
    for (
      const candidate of ranked
    ) {
      if (
        selected.length >= 3
      ) {
        break;
      }

      add(
        'Alternative',
        candidate,
      );
    }

    return selected.slice(0, 3);
  }

    private buildHeuristicMovableOrders(
    original: string[],
    distanceSeed: string[],
    maxCandidates: number,
  ): string[][] {
    const orders: string[][] = [];

    const seen =
      new Set<string>();

    const hasCapacity = () =>
      orders.length <
      maxCandidates;

    const add = (
      order: string[],
    ) => {
      if (
        order.length !==
          original.length ||
        !hasCapacity() ||
        !this.hasSameLocationMultiset(
          order,
          original,
        )
      ) {
        return;
      }

      const key =
        order
          .map((item) =>
            this.routeLocationIdentity(
              item,
            ),
          )
          .join('>');

      if (
        !key ||
        seen.has(key)
      ) {
        return;
      }

      seen.add(key);

      orders.push([
        ...order,
      ]);
    };

    /*
     * Do not trust the annealing seed only because its length matches.
     * It must contain exactly the same movable destinations.
     */
    const validDistanceSeed =
      this.hasSameLocationMultiset(
        distanceSeed,
        original,
      )
        ? distanceSeed
        : original;

    const rawSeeds = [
      original,
      validDistanceSeed,
      [...original].reverse(),
      [...validDistanceSeed].reverse(),
    ];

    const seedMap =
      new Map<string, string[]>();

    for (
      const seed of rawSeeds
    ) {
      if (
        !this.hasSameLocationMultiset(
          seed,
          original,
        )
      ) {
        continue;
      }

      const key =
        seed
          .map((item) =>
            this.routeLocationIdentity(
              item,
            ),
          )
          .join('>');

      if (
        key &&
        !seedMap.has(key)
      ) {
        seedMap.set(
          key,
          [...seed],
        );
      }
    }

    const seeds =
      Array.from(
        seedMap.values(),
      );

    for (
      const seed of seeds
    ) {
      add(seed);
    }

    /*
     * Span-first traversal is important.
     *
     * Every itinerary position gets a chance to move before progressively
     * wider changes are attempted. This prevents later itinerary days
     * from being ignored when a candidate budget is reached.
     *
     * The existing scoring formula evaluates these candidates afterwards.
     */
    for (
      let span = 1;
      span < original.length;
      span++
    ) {
      for (
        let left = 0;
        left + span <
          original.length;
        left++
      ) {
        const right =
          left + span;

        for (
          const seed of seeds
        ) {
          /*
           * 1. Existing pair-swap style candidate.
           */
          const swapped =
            [...seed];

          [
            swapped[left],
            swapped[right],
          ] = [
            swapped[right],
            swapped[left],
          ];

          add(swapped);

          if (!hasCapacity()) {
            return orders;
          }

          /*
           * 2. Segment reversal / 2-opt style candidate.
           *
           * This lets the optimizer investigate several connected
           * itinerary positions instead of changing only one pair.
           */
          const segmentReversed =
            [...seed];

          const reversedSegment =
            segmentReversed
              .slice(
                left,
                right + 1,
              )
              .reverse();

          segmentReversed.splice(
            left,
            reversedSegment.length,
            ...reversedSegment,
          );

          add(segmentReversed);

          if (!hasCapacity()) {
            return orders;
          }

          /*
           * 3. Relocate left destination to the right.
           */
          const moveLeftToRight =
            [...seed];

          const [
            leftLocation,
          ] =
            moveLeftToRight.splice(
              left,
              1,
            );

          moveLeftToRight.splice(
            right,
            0,
            leftLocation,
          );

          add(moveLeftToRight);

          if (!hasCapacity()) {
            return orders;
          }

          /*
           * 4. Relocate right destination to the left.
           */
          const moveRightToLeft =
            [...seed];

          const [
            rightLocation,
          ] =
            moveRightToLeft.splice(
              right,
              1,
            );

          moveRightToLeft.splice(
            left,
            0,
            rightLocation,
          );

          add(moveRightToLeft);

          if (!hasCapacity()) {
            return orders;
          }
        }
      }
    }

    return orders;
  }
  private shouldUseExhaustiveSearch(
    movableCount: number,
    maxPermutations: number,
  ): boolean {
    if (
      !Number.isInteger(
        movableCount,
      ) ||
      movableCount < 0 ||
      !Number.isFinite(
        maxPermutations,
      ) ||
      maxPermutations < 1
    ) {
      return false;
    }

    /*
     * Calculate factorial progressively without ever constructing
     * the permutations first.
     *
     * Stop as soon as the configured workload would be exceeded.
     * This prevents factorial memory/CPU explosions.
     */
    let permutationCount = 1;

    for (
      let factor = 2;
      factor <= movableCount;
      factor++
    ) {
      if (
        permutationCount >
        maxPermutations /
          factor
      ) {
        return false;
      }

      permutationCount *=
        factor;
    }

    return (
      permutationCount <=
      maxPermutations
    );
  }

  private hasSameLocationMultiset(
    candidate: string[],
    expected: string[],
  ): boolean {
    if (
      !Array.isArray(candidate) ||
      candidate.length !==
        expected.length
    ) {
      return false;
    }

    const counts =
      new Map<string, number>();

    for (
      const location of expected
    ) {
      const identity =
        this.routeLocationIdentity(
          location,
        );

      if (!identity) {
        return false;
      }

      counts.set(
        identity,
        (counts.get(identity) || 0) +
          1,
      );
    }

    for (
      const location of candidate
    ) {
      const identity =
        this.routeLocationIdentity(
          location,
        );

      const remaining =
        counts.get(identity) || 0;

      if (
        !identity ||
        remaining <= 0
      ) {
        return false;
      }

      if (remaining === 1) {
        counts.delete(identity);
      } else {
        counts.set(
          identity,
          remaining - 1,
        );
      }
    }

    return counts.size === 0;
  }

  private calculateRelativeRouteScore(
    totalCost: number,
    bestCost: number,
  ): number {
    if (
      !Number.isFinite(totalCost) ||
      totalCost < 0
    ) {
      return 0;
    }

    if (
      !Number.isFinite(bestCost) ||
      bestCost <= 0
    ) {
      return 100;
    }

    const relativeLoss =
      Math.max(
        0,
        (
          totalCost -
          bestCost
        ) / bestCost,
      );

    return Math.max(
      1,
      Math.min(
        100,
        Math.round(
          100 -
          relativeLoss * 100,
        ),
      ),
    );
  }
  private async buildFallbackPreview(
    routes: any[],
    plan: any,
    reason: string,
  ): Promise<RouteOptimizationPreview> {
    const routeLocations =
      this.buildRawRouteLocations(routes);

const rawMetrics =
  routeLocations.length === routes.length + 1
    ? await this.scoreRouteLocations(
        routeLocations,
        routes,
        plan,
      )
    : null;

const fallbackCandidate =
  rawMetrics
    ? this.applyDynamicTourismScores([
        {
          routeLocations,
          metrics: rawMetrics,
        },
      ])[0]
    : null;

const metrics =
  fallbackCandidate?.metrics || null;
    return {
      optimized: false,

      originalRouteCount: routes.length,

      originalRouteLocations: routeLocations,

      fixedArrival:
        routeLocations[0] || '',

      fixedDeparture:
        routeLocations[
          routeLocations.length - 1
        ] || '',

      candidates: metrics
        ? [
            {
              rank: 1,

              label: 'Best Overall',

              routeScore: 100,

              routeLocations,

              routes,

              metrics,
            },
          ]
        : [],

      fallbackReason: reason,
    };
  }

  private buildRawRouteLocations(
    routes: any[],
  ): string[] {
    if (
      !Array.isArray(routes) ||
      routes.length === 0
    ) {
      return [];
    }

    const first =
      String(
        routes[0]?.location_name || '',
      ).trim();

    return [
      first,

      ...routes.map(
        (route) =>
          String(
            route?.next_visiting_location || '',
          ).trim(),
      ),
    ].filter(Boolean);
  }

  private async preloadRouteMetrics(
    locations: string[],
  ): Promise<void> {
    const unique =
      Array.from(
        new Set(
          locations
            .map((location) =>
              String(location || '').trim(),
            )
            .filter(Boolean),
        ),
      );

    const lookups: Array<
      Promise<RouteSegmentMetric>
    > = [];

    for (const source of unique) {
      for (const destination of unique) {
        if (
          this.sameLiteralLocation(
            source,
            destination,
          )
        ) {
          continue;
        }

        lookups.push(
          this.getRouteMetric(
            source,
            destination,
          ),
        );
      }
    }

    await Promise.all(lookups);
  }

  private async getRouteMetric(
    sourceLocation: string,
    destinationLocation: string,
  ): Promise<RouteSegmentMetric> {
    const source =
      String(sourceLocation || '').trim();

    const destination =
      String(destinationLocation || '').trim();

    if (!source || !destination) {
      return {
        source,
        destination,
        distanceKm: Infinity,
        durationMinutes: Infinity,
        valid: false,
      };
    }

    // Literal same-place route is an explicit stay day.
    if (
      this.sameLiteralLocation(
        source,
        destination,
      )
    ) {
      return {
        source,
        destination,
        distanceKm: 0,
        durationMinutes: 0,
        valid: true,
      };
    }

    const roadScope = this.roadMatrixScope.getStore();
    if (roadScope) {
      const metric = roadScope.matrix?.get(source, destination);
      return metric
        ? { source, destination, ...metric, valid: true }
        : { source, destination, distanceKm: Infinity, durationMinutes: Infinity, valid: false };
    }
    const cacheKey =
      `${this.routeLocationIdentity(source)}|` +
      `${this.routeLocationIdentity(destination)}`;

    const cached =
      this.routeMetricCache.get(cacheKey);

    if (cached) {
      return cached;
    }

    const lookup =
      this.loadRouteMetric(
        source,
        destination,
      );

    this.routeMetricCache.set(
      cacheKey,
      lookup,
    );

    return lookup;
  }

  private async loadRouteMetric(
    source: string,
    destination: string,
  ): Promise<RouteSegmentMetric> {
    try {
      const record =
        await (this.prisma as any)
          .dvi_stored_locations
          .findFirst({
            where: {
              source_location: source,
              destination_location:
                destination,
              status: 1,
              deleted: 0,
            },

            orderBy: {
              location_ID: 'desc',
            },

            select: {
              distance: true,
              duration: true,
            },
          });

      const distanceKm =
        Number.parseFloat(
          String(
            record?.distance ?? '',
          ),
        );

      const storedDurationMinutes =
        parseDurationToMinutes(
          record?.duration,
        );

      const fallbackAverageSpeedKmph =
        this.readPositiveNumber(
          process.env
            .ROUTE_OPT_FALLBACK_SPEED_KMPH,
          45,
        );

      const durationMinutes =
        Number.isFinite(
          Number(storedDurationMinutes),
        ) &&
        Number(storedDurationMinutes) > 0
          ? Number(storedDurationMinutes)
          : Number.isFinite(distanceKm) &&
              distanceKm > 0 &&
              fallbackAverageSpeedKmph > 0
            ? Math.max(
                5,
                Math.round(
                  (
                    distanceKm /
                    fallbackAverageSpeedKmph
                  ) * 60,
                ),
              )
            : Infinity;

      const valid =
        Number.isFinite(distanceKm) &&
        distanceKm > 0 &&
        Number.isFinite(durationMinutes) &&
        durationMinutes > 0;

      return {
        source,
        destination,

        distanceKm:
          valid
            ? distanceKm
            : Infinity,

        durationMinutes:
          valid
            ? durationMinutes
            : Infinity,

        valid,
      };
    } catch (error) {
      console.warn(
        '[RouteOptimization] Route metric lookup failed',
        {
          source,
          destination,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        },
      );

      return {
        source,
        destination,
        distanceKm: Infinity,
        durationMinutes: Infinity,
        valid: false,
      };
    }
  }

  private routeLocationsKey(
    routeLocations: string[],
  ): string {
    return routeLocations
      .map((location) =>
        this.routeLocationIdentity(location),
      )
      .join('>');
  }

  private routeLocationIdentity(
    value: unknown,
  ): string {
    return String(value || '')
      .trim()
      .toLowerCase()
      .replace(/\s+/g, ' ');
  }

  private resolveRoadCityAlias(location: string | null | undefined) {
    return TRICHY_CITY_ALIASES.has(this.routeLocationIdentity(location))
      ? 'Trichy'
      : location;
  }

  private sameLiteralLocation(
    left: unknown,
    right: unknown,
  ): boolean {
    return (
      this.routeLocationIdentity(left) ===
      this.routeLocationIdentity(right)
    );
  }

  private parseWallClockMinutes(
    value: unknown,
    fallback: number,
  ): number {
    const raw =
      String(value ?? '').trim();

    const match =
      raw.match(
        /(?:T|\s|^)(\d{1,2}):(\d{2})(?::\d{2})?/,
      );

    if (!match) {
      return fallback;
    }

    const hours =
      Number(match[1] || 0);

    const minutes =
      Number(match[2] || 0);

    if (
      !Number.isFinite(hours) ||
      !Number.isFinite(minutes) ||
      hours < 0 ||
      hours > 23 ||
      minutes < 0 ||
      minutes > 59
    ) {
      return fallback;
    }

    return (
      hours * 60 +
      minutes
    );
  }

  private getDepartureBufferMinutes(
    departureType: unknown,
  ): number {
    switch (
      Number(departureType || 0)
    ) {
      case 1:
        // Flight
        return 120;

      case 2:
        // Train
        return 60;

      default:
        // Road / unknown
        return 0;
    }
  }

    private getExhaustivePermutationBudget(): number {
    return 100000;
  }

  private getHeuristicCandidateBudget(): number {
    return 5000;
  }

  private readPositiveNumber(
    value: unknown,
    fallback: number,
  ): number {
    const parsed =
      Number(value);

    return (
      Number.isFinite(parsed) &&
      parsed >= 0
    )
      ? parsed
      : fallback;
  }

  private round(
    value: number,
  ): number {
    return Number(
      Number(value || 0)
        .toFixed(2),
    );
  }

 /**
  * PHP-EXACT: small candidate sets only - EXHAUSTIVE PERMUTATION
   * Tries all permutations of middleLocations and finds the one with minimum total distance
 */
  private async optimizeWith_ExhaustivePermutation(
    start: string,
    end: string,
    middleLocations: string[],
    log: (msg: string) => void,
    logDebug: (msg: string) => void
  ): Promise<string[]> {
    const perms = this.generatePermutations_PHP([...middleLocations]);

 let bestPerm: string[] = middleLocations; // Default to original order
    let bestDistance = Infinity;
    let bestChain = '';

    log(`[ExhaustivePermutation] Testing ${perms.length} permutations...`);

    let tested = 0;
    for (const perm of perms) {
      tested++;
      let current = start;
      let totalDistance = 0;
      const chain: string[] = [current];

 // Evaluate cost: start -> perm[0] -> perm[1] -> ... -> perm[n-1] -> end
      for (const loc of perm) {
        const distance = await this.getDistance_PHP(current, loc);
        if (distance === Infinity) {
          totalDistance = Infinity;
 break; // Missing distance = invalid permutation
        }
        totalDistance += distance;
        current = loc;
        chain.push(current);
      }

 // Add final segment: last middle location -> end
      if (totalDistance !== Infinity) {
        const finalDist = await this.getDistance_PHP(current, end);
        if (finalDist === Infinity) {
          totalDistance = Infinity;
        } else {
          totalDistance += finalDist;
          chain.push(end);
        }
      }

      const chainStr = chain.join(' -> ');

      if (totalDistance < bestDistance) {
        bestDistance = totalDistance;
        bestPerm = perm;
        bestChain = chainStr;
        log(`[ExhaustivePermutation] best-so-far=${bestDistance === Infinity ? 'INVALID' : bestDistance.toFixed(1) + ' km'} route=[${bestPerm.join(', ')}]`);
      } else if (tested % 250 === 0) {
        logDebug(`[ExhaustivePermutation][DEBUG] progress=${tested}/${perms.length} best=${bestDistance === Infinity ? 'INVALID' : bestDistance.toFixed(1) + ' km'}`);
      }
    }

    log(`[ExhaustivePermutation] âœ… Best permutation: [${bestPerm.join(',')}] = ${bestDistance.toFixed(1)} km`);
    log(`[ExhaustivePermutation] Best chain: ${bestChain}`);

 // Return final route locations: [start, ...bestPerm, end]
    return [start, ...bestPerm, end];
  }

 /**
   * PHP-EXACT: large candidate sets - NEAREST NEIGHBOR + SIMULATED ANNEALING
 */
  private async optimizeWith_NearestNeighborAndAnnealing(
    start: string,
    end: string,
    middleLocations: string[],
    log: (msg: string) => void
  ): Promise<string[]> {
 // Build remainingLocationsCounts (like PHP's array_count_values for duplicates)
    const remainingLocationsCounts = this.buildLocationCounts_PHP(middleLocations);
    log(`[NearestNeighbor] Location counts: ${JSON.stringify(remainingLocationsCounts)}`);

 // Greedy nearest neighbor
    const greedyRoute = await this.nearestNeighbor_PHP(start, remainingLocationsCounts, log);
    log(`[NearestNeighbor] Greedy route: [${greedyRoute.join(', ')}]`);

 // Build initial route: [start, ...greedy, end]
    let initialRoute = [start, ...greedyRoute, end];
    let initialDistance = await this.calculateChainDistance_PHP(initialRoute, log);
    log(`[SimulatedAnnealing] Initial route distance: ${initialDistance.toFixed(1)} km`);

 // Simulated annealing
    const finalRoute = await this.simulatedAnnealing_PHP(
      initialRoute,
 1000, // initialTemp
 0.003, // coolingRate
      log
    );

    let finalDistance = await this.calculateChainDistance_PHP(finalRoute, log);
    log(`[SimulatedAnnealing] Final route distance: ${finalDistance.toFixed(1)} km`);

    return finalRoute;
  }

 /**
   * PHP-EXACT: Build location counts like array_count_values
 */
  private buildLocationCounts_PHP(locations: string[]): { [location: string]: number } {
    const counts: { [location: string]: number } = {};
    for (const loc of locations) {
      counts[loc] = (counts[loc] || 0) + 1;
    }
    return counts;
  }

 /**
   * PHP-EXACT: Nearest neighbor greedy algorithm
   * Returns ordered list of middle locations (not including start/end)
 */
  private async nearestNeighbor_PHP(
    start: string,
    remainingLocationsCounts: { [location: string]: number },
    log: (msg: string) => void
  ): Promise<string[]> {
    const route: string[] = [];
    let current = start;

 // Total locations to visit
    const totalLocations = Object.values(remainingLocationsCounts).reduce((a, b) => a + b, 0);

    log(`[NearestNeighbor] Total middle locations to visit: ${totalLocations}`);

    for (let step = 0; step < totalLocations; step++) {
      let nearestLocation: string | null = null;
      let minDistance = Infinity;

 // Find nearest unvisited location
      for (const [location, count] of Object.entries(remainingLocationsCounts)) {
        if (count > 0) {
          const distance = await this.getDistance_PHP(current, location);
          if (distance < minDistance) {
            minDistance = distance;
            nearestLocation = location;
          }
        }
      }

      if (nearestLocation === null) break;

      route.push(nearestLocation);
      remainingLocationsCounts[nearestLocation]--;
      current = nearestLocation;

      log(`[NearestNeighbor] Step ${step + 1}: Selected ${nearestLocation} (distance: ${minDistance.toFixed(1)} km)`);
    }

    return route;
  }

 /**
   * PHP-EXACT: Simulated annealing optimization
 */
  private async simulatedAnnealing_PHP(
    initialRoute: string[],
    initialTemp: number,
    coolingRate: number,
    log: (msg: string) => void
  ): Promise<string[]> {
    let seed = Number.parseInt(approvalHash(initialRoute).slice(0, 8), 16);
    const random = this.roadMatrixScope.getStore()?.matrix ? () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 2 ** 32;
    } : Math.random;
    let currentRoute = [...initialRoute];
    let currentDistance = await this.calculateChainDistance_PHP(currentRoute, log);
    let bestRoute = [...currentRoute];
    let bestDistance = currentDistance;

    let temperature = initialTemp;
    const minTemp = 0.001;
    let iteration = 0;

    log(`[SimulatedAnnealing] Starting with temp=${temperature.toFixed(2)}, coolingRate=${coolingRate}`);

    while (temperature > minTemp) {
      iteration++;

 // Random swap of two middle indices (NOT first or last)
      const middleStart = 1;
 const middleEnd = currentRoute.length - 2; // Exclude end

 if (middleEnd <= middleStart) break; // Not enough locations to swap

      const i = middleStart + Math.floor(random() * (middleEnd - middleStart + 1));
      const j = middleStart + Math.floor(random() * (middleEnd - middleStart + 1));

      if (i === j) {
        temperature *= (1 - coolingRate);
        continue;
      }

 // Create neighbor solution
      const newRoute = [...currentRoute];
      [newRoute[i], newRoute[j]] = [newRoute[j], newRoute[i]];

      const newDistance = await this.calculateChainDistance_PHP(newRoute, log);
      const delta = newDistance - currentDistance;

 // Acceptance rule: accept if better OR accept with probability based on temperature
      if (delta < 0 || random() < Math.exp(-delta / temperature)) {
        currentRoute = newRoute;
        currentDistance = newDistance;

        if (currentDistance < bestDistance) {
          bestRoute = [...currentRoute];
          bestDistance = currentDistance;
          log(`[SimulatedAnnealing] Iteration ${iteration}: New best distance = ${bestDistance.toFixed(1)} km (temp=${temperature.toFixed(4)})`);
        }
      }

      temperature *= (1 - coolingRate);

      if (iteration % 100 === 0) {
        log(`[SimulatedAnnealing] Iteration ${iteration}: current=${currentDistance.toFixed(1)} km, best=${bestDistance.toFixed(1)} km, temp=${temperature.toFixed(4)}`);
      }
    }

    log(`[SimulatedAnnealing] Completed ${iteration} iterations`);
    return bestRoute;
  }

 /**
   * PHP-EXACT: Calculate total distance for a route chain
 */
  private async calculateChainDistance_PHP(chain: string[], log?: (msg: string) => void): Promise<number> {
    let totalDistance = 0;
    for (let i = 0; i < chain.length - 1; i++) {
      const distance = await this.getDistance_PHP(chain[i], chain[i + 1]);
      if (distance === Infinity) return Infinity;
      totalDistance += distance;
    }
    return totalDistance;
  }

 /**
   * Calculate distance matrix between locations
   * In a real scenario, this would call Google Maps or similar API
   * For now, using a simplified distance calculation or mock data
 */




 /**
   * PHP-EXACT: Get distance between two locations from database
   * Returns Infinity if distance not found (matching PHP's PHP_INT_MAX behavior)
   * NO reverse fallback, NO default 100, ONLY exact match
 */
private async getDistance_PHP(
  sourceLocation: string,
  destinationLocation: string,
): Promise<number> {
  const metric =
    await this.getRouteMetric(
      sourceLocation,
      destinationLocation,
    );

  return metric.valid
    ? metric.distanceKm
    : Infinity;
}

 /**
   * PHP-EXACT: Generate all permutations of a location array (preserves duplicates)
   * Used only when the configured exhaustive permutation budget allows it.
 */
  private generatePermutations_PHP(arr: string[]): string[][] {
    if (arr.length <= 1) return [arr];

    const result: string[][] = [];
    for (let i = 0; i < arr.length; i++) {
      const current = arr[i];
      const remaining = arr.slice(0, i).concat(arr.slice(i + 1));
      const perms = this.generatePermutations_PHP(remaining);

      for (const perm of perms) {
        result.push([current, ...perm]);
      }
    }

    return result;
  }
}
