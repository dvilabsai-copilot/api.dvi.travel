import type { Prisma } from '@prisma/client';
import { TripAdvisorContextService } from './trip-advisor-context';
import { DailyOptimizationContextService } from './daily-optimization-context';
import { loadDailyRoadContext } from './daily-optimization-scheduler';
import { approvalHash, itineraryApprovalEnabled } from './itinerary-approval-state';
import { commitmentConflict, smartChoices } from './smart-add-planner';
import { remainingVenues, venueKey } from './smart-add-remaining';
import type { DraftRoadContext } from './daily-optimization.types';
import type { readSelection } from './hotspot-selection-evidence';

type Selection = NonNullable<Awaited<ReturnType<typeof readSelection>>>;
type Days = Parameters<typeof remainingVenues>[3];
export type SkipCheck = { skipCheckAt?: string; needsSkipCheck?: boolean };

export function needsSkipCheck(saved: Selection) {
  return !saved.rejected.length && saved.version !== '3' && saved.version !== 'swap-1';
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

const pending = new Map<string,Promise<{created_at:Date; result:Prisma.JsonValue} | null>>();

// GET is a lookup only. An authorized check archives a separate observation,
// never a selection, application, or new route version.
export async function withSkippedHistory(db: Prisma.TransactionClient, quote: string, number: number,
  saved: Selection, actor?: number): Promise<Selection & SkipCheck> {
  if (!itineraryApprovalEnabled() || !needsSkipCheck(saved)) return saved;
  const advisor = new TripAdvisorContextService(db);
  const trip = await advisor.load(quote);
  const { day, planId } = await new DailyOptimizationContextService(db,advisor)
    .load(quote,number,undefined,[],undefined,undefined,true,trip);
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
  const key = approvalHash(['learn-skips-v1',planId,day,days,conflict,process.env.DVI_SIGHTSEEING_VENUE_ALIASES]);
  const where = {kind:'learn-skips',scope:quote,context_hash:key};
  const select = {created_at:true,result:true};
  const runs = db.dvi_destination_planning_runs;
  let record = await runs.findFirst({where,select,orderBy:{id:'desc'}});
  if (!record && actor) {
    const check = async () => {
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
  return {...saved,rejected:record.result as Selection['rejected'],skipCheckAt:record.created_at.toISOString()};
}
