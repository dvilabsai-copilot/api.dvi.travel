import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { RebuildRows } from '../engines/helpers/approved-hotspot-rebuild';
import { normaliseViaSelectedHotspotIds } from '../utils/via-selected-hotspot-mode';
import { MAX_DRAFT_STOPS, type DraftRoadContext, type SavedDay } from './daily-optimization.types';
import { createDailyScheduleEvaluator, validateDailyDraft } from './daily-optimization-scheduler';
import { venueKey } from './smart-add-remaining';
import { commitmentConflict, flexible } from './smart-add-planner';
import { skippedDecision } from './sightseeing-skip-evidence';
import type { SelectionInput } from './hotspot-selection-evidence';
import { automaticVisit } from './hotspot-selection-source';
import type { protectedItineraryState } from './itinerary-approval-state';
import { tripRules, protectedDeadline } from './whole-trip-policy';
import { DestinationIntelligenceService } from './destination-intelligence.service';

export type ArrangementRequest = {
  sessionId: number; requestVersion: number; selectedHotspotIds: number[];
  release: number[]; across: boolean;
};
type Validation = ReturnType<typeof validateDailyDraft>;
export type Part = { context: DraftRoadContext; validation: Validation; added: number[]; removed: number[];
  rowIds: number[]; reorder: boolean; maxKm: number };
export type Batch = { parts: Part[]; release: number[] };
type State = Awaited<ReturnType<typeof protectedItineraryState>>;
type Rows = RebuildRows['timeline'];
export const arrangementsEnabled = () => process.env.ITINERARY_SMART_SWAPS_ENABLED !== 'false';
export const visits = (rows: Rows) => rows.filter(r => r.status === 1 && !r.deleted && r.item_type === 4);

export async function changesPolicy(db: Prisma.TransactionClient, state: State, rows: Rows) {
  const [rules, activities, versions] = await Promise.all([
    tripRules(db,new DestinationIntelligenceService(db as import('../../../prisma.service').PrismaService)),
    db.dvi_itinerary_route_activity_details.findMany({where:{itinerary_plan_ID:state.plan!.itinerary_plan_ID,status:1,deleted:0},
      select:{route_hotspot_ID:true,hotspot_ID:true}}),
    db.dvi_destination_intelligence_versions.findMany({where:{active_key:{not:null}},select:{entries:true}}),
  ]);
  const mandatory = new Set(versions.flatMap(v => (v.entries as unknown as {id:number;mustVisit:boolean}[])
    .filter(e=>e.mustVisit).map(e=>venueKey(e.id))));
  const excluded = new Set(state.routes.flatMap(r => Array.isArray(r.excluded_hotspot_ids)
    ? r.excluded_hotspot_ids.map(id=>venueKey(Number(id))) : []));
  const active = visits(rows);
  const controls = active.map(row => {
    const id = row.hotspot_ID, route = state.routes.find(r=>r.itinerary_route_ID === row.itinerary_route_ID);
    const locked = !!row.hotspot_plan_own_way || !!row.selection_locked || mandatory.has(venueKey(id)) ||
      activities.some(a => a.route_hotspot_ID === row.route_hotspot_ID || a.hotspot_ID === id) ||
      !!normaliseViaSelectedHotspotIds(route?.via_selected_hotspot_ids).length ||
      active.filter(r => venueKey(r.hotspot_ID) === venueKey(id)).length !== 1;
    return { id, rowId:row.route_hotspot_ID, route:row.itinerary_route_ID, locked,
      // Retention does not erase automatic provenance. A generic moved record
      // still needs evidence of its original source before it can be released.
      auto:!locked && row.selection_source !== 'moved' && automaticVisit(row),
      source: row.selection_source ?? 'unknown' };
  });
  return {controls,excluded,rules};
}
export type Policy = Awaited<ReturnType<typeof changesPolicy>>;

export function arrangementDay(day: SavedDay, policy: Policy) {
  return {...day, deadline:protectedDeadline(day), candidates:day.candidates.map(c => {
    const rule = policy.rules.places.get(c.id);
    if (!rule) return c;
    return {...c, hours:rule.bookingRequired && !c.bookedAdmission ? 'admission-unverified' as const : c.hours,
      windows:c.windows.map(w => rule.lastEntry === null ? w : {...w,lastEntry:Math.min(w.lastEntry??w.end,rule.lastEntry)})};
  })};
}

const sorted = (ids: number[]) => [...ids].sort((a,b)=>a-b).join(',');
// Check the two actual driving legs for each addition against its direct bypass.
// Retain the original city/via detour caps even when a different order was tried.
function detoursFit(part: Part, validation: Validation) {
  const {context:{day,roads},added} = part;
  if (!roads || !validation.proposed) return false;
  const leg = (from:string,to:string)=> roads.matrix[roads.refs.indexOf(from)]?.[roads.refs.indexOf(to)];
  const anchors = ['start',...day.vias.map(v=>v.ref),'end'];
  let direct = 0;
  for (let i=1;i<anchors.length;i++) direct += leg(anchors[i-1],anchors[i])?.[1]??Infinity;
  const stops = validation.proposed.stops;
  for (const [index,stop] of stops.entries()) {
    if (stop.id==null || !added.includes(stop.id)) continue;
    const next = stops[index+1];
    if (!next) return false;
    const bypass = leg(stops[index-1]?.ref??'start',next.ref);
    if (!bypass || stop.roadMinutes+next.roadMinutes-bypass[0]>(direct<=65?70:40) ||
        Math.round((stop.km+next.km-bypass[1])*10)/10>(direct<=65?45:25)) return false;
  }
  return true;
}
const original = (day: SavedDay) => day.saved.stops.filter(s=>s.kind!=='via').map(s=>Number(s.ref.slice(1)));
export function exactPart(part: Part, validation: Validation) {
  const {context:{day},added,removed,maxKm,reorder} = part;
  const p = validation.proposed;
  if (!p?.road || validation.blockers.length || validation.skipped.length || p.arrival > validation.policy.target ||
    (maxKm > 0 && p.road.km > maxKm) || (day.departureKind && (day.departure == null || p.arrival > day.departure-validation.policy.minutes))) return false;
  const kept = original(day).filter(id=>!removed.includes(id));
  const all = [...kept,...added];
  const ids = p.stops.flatMap(s=>s.id == null ? [] : [s.id]);
  if (!detoursFit(part,validation) || all.length > MAX_DRAFT_STOPS || sorted(ids)!==sorted(all) ||
    added.some(id=>ids.filter(v=>venueKey(v)===venueKey(id)).length!==1)) return false;
  const required = day.saved.stops.filter(s=>s.kind!=='visit' || (!reorder && !removed.includes(Number(s.ref.slice(1)))));
  const refs = new Set(required.map(s=>s.ref));
  const actual = p.stops.filter(s=>refs.has(s.ref));
  return actual.length===required.length && required.every((s,i)=>s.ref===actual[i].ref &&
    (s.kind!=='fixed'||(s.start===actual[i].start && s.end===actual[i].end))) &&
    day.vias.map(v=>v.ref).join()===p.stops.filter(s=>s.kind==='via').map(s=>s.ref).join();
}

// Validate the whole diff, including the source of each move. Re-run inside the locked save transaction.
export function assertBatch(batch: Batch, selected: number[], policy: Policy, rows: Rows) {
  const {parts,release} = batch;
  const added = parts.flatMap(p=>p.added);
  const removed = parts.flatMap(p=>p.rowIds);
  const invalid = () => new ConflictException('The visits or protections have changed. Check the selection again.');
  if (!arrangementsEnabled() || !selected.length || sorted(added)!==sorted(selected) ||
    new Set(selected.map(venueKey)).size!==selected.length ||
    new Set(parts.map(p=>p.context.day.routeId)).size!==parts.length || new Set(removed).size!==removed.length) throw invalid();
  for (const id of added) {
    if (policy.excluded.has(venueKey(id)) || policy.controls.some(c=>venueKey(c.id)===venueKey(id) &&
      (c.id!==id || !removed.includes(c.rowId)))) throw invalid();
  }
  for (const p of parts) {
    const {day} = p.context;
    const released = policy.controls.filter(c=>c.route===day.routeId && p.rowIds.includes(c.rowId) && !c.locked &&
      (release.includes(c.rowId) || selected.includes(c.id)));
    if (released.length!==p.rowIds.length || sorted(released.map(c=>c.id))!==sorted(p.removed) ||
      p.removed.some(id=>p.added.includes(id)) || commitmentConflict(day,rows) || !exactPart(p,p.validation) ||
      p.maxKm!==policy.rules.maxKm || !p.validation.saved.road) throw invalid();
  }
}

export function fitRequested(context: DraftRoadContext, added: number[], forced: number[], releases: number[],
  policy: Policy, budget: {left:number}) {
  const {day} = context;
  const here = policy.controls.filter(c=>c.route===day.routeId && !c.locked && !day.fixed.some(s=>s.id===c.id));
  if (forced.some(id=>!here.some(c=>c.id===id)) || added.some(id=>!context.eligible.some(c=>c.id===id))) return;
  const optional = here.filter(c=>releases.includes(c.rowId) && !forced.includes(c.id));
  const order = flexible(day);
  const stops = (ids:number[]) => ids.map(id=>({id,preference:null}));
  const trials = [true,false].map(keep=>createDailyScheduleEvaluator(context,new Set(),keep));
  const drops = [forced];
  for (let i=0;i<drops.length && drops.length<256;i++) {
    const last = optional.findIndex(c=>c.id===drops[i].at(-1));
    for (const c of optional.slice(last+1)) drops.push([...drops[i],c.id]);
  }
  let winner: Part | undefined, best = Infinity;
  for (const removed of drops) {
    if (winner && removed.length>winner.removed.length) break;
    const keep = order.filter(id=>!removed.includes(id));
    if (keep.length+added.length+day.fixed.length>MAX_DRAFT_STOPS) continue;
    for (const reorder of [false,true]) {
      if (--budget.left<0) return winner;
      const schedule = reorder ? trials[1]([],stops([...keep,...added])) : trials[0](stops(keep),stops(added));
      if (!schedule?.road) continue;
      const ids = schedule.visits.filter(s=>s.kind==='visit').map(s=>s.id!);
      const validation = validateDailyDraft(context,stops(ids),undefined,!reorder);
      const part = {context,validation,added,removed,reorder,maxKm:policy.rules.maxKm,
        rowIds:here.filter(c=>removed.includes(c.id)).map(c=>c.rowId)};
      if (!exactPart(part,validation) || !validation.saved.road) continue;
      const score = removed.reduce((sum,id)=>sum+10000/(day.candidates.find(c=>c.id===id)?.priority||1000),0)
        + (reorder?100:0) + schedule.road.km + schedule.arrival;
      if (score<best) {best=score;winner=part;}
      break;
    }
  }
  if (!winner && drops.length>=256) budget.left=-1;
  return winner;
}

export function arrangementEvidence(batch: Batch, actor: number, policy: Policy,
  stay?: import('./smart-stay-options').StayProof): SelectionInput {
  const parts = batch.parts;
  return {source:'smart-add',actor,version:stay?'stay-v2':'swap-1',days:parts.map(({context,added,removed,validation})=>{
    const {day} = context;
    const selected = validation.proposed!.stops.flatMap((s,i,stops)=>{
      if (s.id==null) return [];
      const prior = policy.controls.find(c=>c.id===s.id);
      const from = parts.find(p=>p.removed.includes(s.id!));
      const basis = from ? 'Moved here at your request from Day '+from.context.day.day+'.' : added.includes(s.id)
        ? 'Requested in Smart Add.' : 'Kept this scheduled stop while fitting your selection.';
      const venue = day.candidates.find(c => c.id === s.id);
      const window = venue?.windows.find(w => w.start <= s.start && w.end >= s.end && s.start <= (w.lastEntry ?? w.end));
      const roads = context.roads, next = stops[i+1];
      const direct = stay && roads && next &&
        roads.matrix[roads.refs.indexOf(stops[i-1]?.ref ?? 'start')]?.[roads.refs.indexOf(next.ref)];
      const detour = direct && {minutes:s.roadMinutes+next.roadMinutes-direct[0],
        km:Math.round((s.km+next.km-direct[1])*10)/10};
      const clock = (n:number) => String(Math.floor(n/60)).padStart(2,'0')+':'+String(n%60).padStart(2,'0');
      const facts = (stay && window ? ' Fits the '+clock(window.start)+'–'+clock(window.end)+' window.' : '') +
        ' Visit '+(s.end-s.start)+' min, incoming drive '+s.roadMinutes+' min.'+
        (detour ? ' Drive change with this stop '+detour.minutes+' min / '+detour.km+' km.' : '')+
        ' Arrival margin to target '+
        (validation.policy.target-validation.proposed!.arrival)+' min.';
      return [{id:s.id,source:from?'moved':added.includes(s.id)?'requested':prior?.source??'retained',
        reason:basis+facts,locked:added.includes(s.id)||prior?.locked,evidence:{basis,facts,origin:prior?.source,day:day.day,
          ...(stay && {option:stay.consent,requested:stay.request.requestedIds,window,
            hours:venue && {date:day.date,source:venue.hours,windows:venue.windows},
            membership:venue?.membership,priority:venue?.priority,km:s.km,drive:s.roadMinutes,start:s.start,end:s.end,
            routeId:day.routeId,date:day.date,detour,maxKm:policy.rules.maxKm,
            arrival:validation.proposed!.arrival,target:validation.policy.target,from:from?.context.day.day})}}];
    });
    const rejected: SelectionInput['days'][number]['rejected'] = [...day.candidates,...(day.skippedBeforeRouting??[])].flatMap(c=>{
      if (selected.some(s=>venueKey(s.id)===venueKey(c.id))) return [];
      const to = parts.find(p=>p.added.includes(c.id));
      const reason = removed.includes(c.id) ? (to ? 'Moved to Day '+to.context.day.day+' by request.' :
        'Approved replacement to fit '+added.map(id=>day.candidates.find(v=>v.id===id)?.name).join(', ')+'.') :
        context.ineligible.find(v=>v.id===c.id)?.reason ?? ('reason' in c ? c.reason : 'Outside the requested group. Only chosen visits were added.');
      const row = {id:c.id,name:c.name,reason};
      if (!stay) return [row];
      const code = removed.includes(c.id) ? (to ? 'MOVED' : 'REPLACED') :
        context.eligible.some(v=>v.id===c.id) ? 'NOT_REQUESTED' : undefined;
      return [skippedDecision(context,row,code,{optionId:stay.consent.optionId,
        target:validation.policy.target, ...(to && {toDay:to.context.day.day,fromDay:day.day})})];
    });
    for (const omitted of stay?.omitted ?? []) {
      const row = rejected.find(r => venueKey(r.id) === omitted.id);
      const detail = omitted.reason && !omitted.reason.startsWith('Outside this option.') ? omitted.reason :
        row && !row.reason.startsWith('Outside the requested group') ? row.reason : '';
      const reason = 'The approved combination included ' + stay!.consent.included.length + ' of ' +
        stay!.request.requestedIds.length + ' requests and left this visit out.' + (detail ? ' ' + detail : '');
      const decision = skippedDecision(context,{...omitted,reason,id:row?.id ?? omitted.id},
        omitted.reasonCode ?? 'REQUEST_OMITTED', {optionId:stay!.consent.optionId,
          target:validation.policy.target, requested:stay!.request.requestedIds,included:stay!.consent.included});
      if (row) Object.assign(row,decision);
      else rejected.push(decision);
    }
    return {day:day.day,selected,rejected};
  })};
}
