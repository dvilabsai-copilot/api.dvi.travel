import { destinationJson } from './destination-intelligence.service';
import { skippedDecision, type SkipDecision } from './sightseeing-skip-evidence';
import type { Prisma } from '@prisma/client';
import { TripAdvisorContextService } from './trip-advisor-context';
import { DailyOptimizationContextService, readSightseeingCatalogue } from './daily-optimization-context';
import { loadDailyRoadContext } from './daily-optimization-scheduler';
import { approvalHash, itineraryApprovalEnabled, protectedItineraryState, staySmartAddEnabled } from './itinerary-approval-state';
import { changesPolicy, type Policy } from './smart-arrangement';
import { stayCatalogue, stayProtection, stayReservations, routingHash } from './smart-stay';
import { individualStayFit } from './smart-stay-search';
import { tripDay } from './whole-trip-policy';
import { tripPoint } from './trip-advisor-road';
import { commitmentConflict, smartChoices } from './smart-add-planner';
import { remainingVenues, venueKey } from './smart-add-remaining';
import type { DraftRoadContext } from './daily-optimization.types';
import type { readSelection } from './hotspot-selection-evidence';

type Selection = NonNullable<Awaited<ReturnType<typeof readSelection>>>;
type Days = Parameters<typeof remainingVenues>[3];
export type SkipCheck = { skipCheckAt?: string; needsSkipCheck?: boolean };

export function needsSkipCheck(saved: Selection) {
  return !saved.rejected.length && saved.version !== '3' && saved.version !== 'swap-1' && saved.version !== 'stay-v2';
}

// Never turn today's ability to fit a stop into a claim about the original choice.
export function checkedSkips(context: DraftRoadContext, days: Days, conflict?: string) {
  const options = smartChoices(context, conflict);
  const fit = options.available.filter(c => !days.some(d => d.timeline.some(t =>
    t.kind === 'hotspot visit' && t.hotspotId && venueKey(t.hotspotId) === venueKey(c.id))));
  const remaining = remainingVenues(context,options,fit.map(c=>c.id),days);
  return [
    ...fit.map(c => ({ id:c.id, name:c.name,
      reason:'Fits individually in this check. The original reason was not saved. ' +
        c.duration + ' min visit, at least ' + c.detourMinutes + ' min extra driving.' })),
    ...remaining.map(({id,name,reason})=>({id,name,reason})),
  ];
}

// A day check is an observation, never permission to change the saved route.
// Use the V2 catalogue and individual solver with no release or move rights.
export function checkedStaySkips(context: DraftRoadContext, days: Days, policy: Policy,
  protectedBy: string[], pins: ReadonlySet<number>, reserved: ReadonlySet<number>) {
  const {day} = context;
  const slots = new Map(stayCatalogue([{day,protectedBy}],new Set(),policy.excluded,pins)
    .map(v => [v.id,v.availability[0]]));
  const seen = new Set(day.saved.stops.filter(s => s.kind !== 'via').map(s => venueKey(Number(s.ref.slice(1)))));
  const until = Date.now()+5000;
  return [...day.candidates,...(day.skippedBeforeRouting ?? [])].flatMap(c => {
    const key = venueKey(c.id);
    if (seen.has(key)) return [];
    const slot = slots.get(key);
    if (slot && c.id !== slot.entranceId) return [];
    seen.add(key);
    const other = days.filter(d => d.timeline.some(t => t.hotspotId && venueKey(t.hotspotId) === key));
    const result = (reason: string, code: string, facts?: Record<string, unknown>) =>
      [skippedDecision(context,{id:c.id,name:c.name,reason},code,{observation:true,...facts})];
    if (other.length) return result('Already scheduled on '+other.map(d => 'Day '+d.day).join(', ')+'.','OTHER_DAY',{scheduledDays:other.map(d=>d.day)});
    if (policy.excluded.has(key)) return result('Excluded from this quotation.','EXCLUDED');
    if (reserved.has(key)) return result('Already reserved as an activity or via stop.','RESERVED');
    if (protectedBy.length) return result(protectedBy[0],'PROTECTED',{protectedBy});
    if ('reason' in c) return result(c.reason,'SHORTLIST_NOT_EVALUATED');
    if (!slot) return result('This venue is already scheduled elsewhere on the trip.','OTHER_DAY');
    if (!slot.requestable) return result(slot.reason,slot.code.toUpperCase());
    if (!context.roads) return result('Driving legs could not be verified. Check the route and access pins before retrying.','ROAD_UNAVAILABLE');
    const check = individualStayFit(context,policy,c.id,until);
    const facts = check.detourMinutes == null ? '' : ' '+c.duration+' min visit, at least '+check.detourMinutes+' min extra driving.';
    return result(check.reason+facts,check.status==='provisional' ? 'FITS_ALONE' :
      check.status==='conditional' ? 'EARLIER' : check.status==='limited' ? 'SEARCH_LIMITED' :
      check.status==='unavailable' ? 'ROAD_UNAVAILABLE' : 'NO_FIT',
      {checks:check.checks,assignments:check.assignments,detourMinutes:check.detourMinutes,detourKm:check.detourKm});
  });
}

type Observation = {created_at:Date; result:Prisma.JsonValue | SkipDecision[]; retry?:boolean};
const pending = new Map<string,Promise<Observation | null>>();

// GET is a lookup only. An authorized check archives a separate observation,
// never a selection, application, or new route version.
export async function withSkippedHistory(db: Prisma.TransactionClient, quote: string, number: number,
  saved: Selection, actor?: number): Promise<Selection & SkipCheck> {
  if (!itineraryApprovalEnabled() || !needsSkipCheck(saved)) return saved;
  const advisor = new TripAdvisorContextService(db);
  const trip = await advisor.load(quote);
  const contexts = new DailyOptimizationContextService(db,advisor);
  const { day, planId } = await contexts.load(quote,number,undefined,[],undefined,undefined,true,trip);
  const timeline = await db.dvi_itinerary_route_hotspot_details.findMany({
    where:{itinerary_plan_ID:planId,itinerary_route_ID:day.routeId,deleted:0,status:1},
    orderBy:[{hotspot_order:'asc'},{route_hotspot_ID:'asc'}],
  });
  const visits = timeline.filter(t=>t.item_type===4 && t.hotspot_ID>0).map(t=>t.hotspot_ID);
  if (day.date !== day.savedDate || day.day !== number ||
      visits.join() !== saved.selected.map(s=>s.id).join()) return saved;
  const days = trip.context.travelDays.map(d=>({day:d.day,
    timeline:d.timeline.filter(t=>t.kind==='hotspot visit').map(({kind,hotspotId})=>({kind,hotspotId}))}));
  const conflict = commitmentConflict(day,timeline);
  const stay = staySmartAddEnabled();
  const key = approvalHash([stay ? 'learn-skips-stay-v2-facts' : 'learn-skips-v1',planId,day,days,conflict,
    process.env.DVI_SIGHTSEEING_VENUE_ALIASES,process.env.DVI_SIGHTSEEING_EXCLUDED_FIXTURES,...(stay ? [routingHash()] : [])]);
  const where = {kind:'learn-skips',scope:quote,context_hash:key};
  const select = {created_at:true,result:true};
  const runs = db.dvi_destination_planning_runs;
  let record: Observation | null = await runs.findFirst({where,select,orderBy:{id:'desc'}});
  if (!record && actor) {
    const check = async () => {
      if (stay) {
        const state = await protectedItineraryState(db,planId);
        if (!state.plan || state.plan.itinerary_quote_ID !== quote) return null;
        const rows = await db.dvi_itinerary_route_hotspot_details.findMany({
          where:{itinerary_plan_ID:planId,deleted:0,status:1}, orderBy:[{hotspot_order:'asc'},{route_hotspot_ID:'asc'}]});
        const policy = await changesPolicy(db,state,rows);
        const {occupied,viaRoutes} = stayReservations(state,policy,trip.context.travelDays);
        const catalogue = await readSightseeingCatalogue(db);
        const input = await contexts.load(quote,number,undefined,[],undefined,undefined,true,trip,[],
          {catalogue,restrictions:policy.rules.restrictions},state.plan.transport_trip_type !== 'transfer');
        const current = tripDay(input.day,policy.rules);
        const {protectedBy} = stayProtection(current,trip.context.travelDays[number-1],state.plan,rows,viaRoutes.has(day.routeId));
        const context: DraftRoadContext = protectedBy.length ? {day:current,roads:null,eligible:[],ineligible:[]} :
          await loadDailyRoadContext(current,false,{smartAdd:true,explainAll:true});
        const pins = new Set(catalogue.filter(c => tripPoint(c.hotspot_latitude,c.hotspot_longitude)).map(c => c.hotspot_ID));
        const rejected = checkedStaySkips(context,days,policy,protectedBy,pins,occupied);
        if (!protectedBy.length && !context.roads && current.candidates.length) {
          return {created_at:new Date(),result:rejected,retry:true};
        }
        return runs.create({data:{...where,actor_id:actor,request:{planId,day:number,routeId:day.routeId},
          result:destinationJson(rejected)},select});
      }
      const context = await loadDailyRoadContext(day,false,{smartAdd:true,explainAll:true});
      const rejected = checkedSkips(context,days,conflict);
      // A routing outage must not be frozen as permanent skip evidence.
      if (!context.roads && context.day.candidates.length) return null;
      return runs.create({data:{...where,actor_id:actor,request:{planId,day:number,routeId:day.routeId},
        result:rejected},select});
    };
    const task = pending.get(key) ?? check();
    pending.set(key,task);
    try { record = await task; } finally { pending.delete(key); }
  }
  if (!record || !Array.isArray(record.result)) return {...saved,needsSkipCheck:true};
  return {...saved,rejected:record.result as Selection['rejected'],skipCheckAt:record.created_at.toISOString(),
    ...(record.retry && {needsSkipCheck:true})};
}
