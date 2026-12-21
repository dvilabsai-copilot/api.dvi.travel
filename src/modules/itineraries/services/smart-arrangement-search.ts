import { ConflictException } from '@nestjs/common';
import type { RebuildRows } from '../engines/helpers/approved-hotspot-rebuild';
import type { DailyOptimizationContextService } from './daily-optimization-context';
import { loadDailyRoadContext } from './daily-optimization-scheduler';
import { commitmentConflict } from './smart-add-planner';
import { arrangementDay, fitRequested, type Policy, type Part, type ArrangementRequest } from './smart-arrangement';
import type { TripAdvisorContextService } from './trip-advisor-context';
import type { DraftRoadContext } from './daily-optimization.types';

type Trip = Awaited<ReturnType<TripAdvisorContextService['load']>>;
type Target = {day:number; context:DraftRoadContext; forced:number[]};
export async function searchArrangements(trip:Trip, quote:string, anchor:number, request:ArrangementRequest,
  policy:Policy, rows:RebuildRows, loader:DailyOptimizationContextService,
  check:(day:DraftRoadContext['day'])=>void) {
  const {selectedHotspotIds: selected,release,across} = request;
  const moved = policy.controls.filter(c=>selected.includes(c.id));
  const targets:Target[] = [], errors:string[] = [];
  const record = (day:number,message:string) => errors.push('Day '+day+' · '+message);
  const blocked = new Set<number>();
  for (const fact of trip.context.travelDays) {
    const route = trip.endpointSources[fact.day-1].routeId;
    const forced = moved.filter(c=>c.route===route).map(c=>c.id);
    if (!forced.length && !across && fact.day!==anchor) continue;
    try {
      const input = await loader.load(quote,fact.day,undefined,selected,undefined,undefined,true,trip,selected);
      const day = arrangementDay(input.day,policy);
      check(day);
      const conflict = commitmentConflict(day,rows.timeline);
      if (conflict) throw new ConflictException(conflict);
      if (!forced.length && !day.candidates.some(c=>selected.includes(c.id))) continue;
      const context = await loadDailyRoadContext(day,false,{smartAdd:true,explainAll:true});
      targets.push({day:fact.day,context,forced});
      for (const id of selected) {
        if (forced.includes(id)) continue;
        const reason = context.ineligible.find(c=>c.id===id);
        if (reason) record(day.day,reason.name+' — '+reason.reason);
      }
    } catch (error) {
      if (!(error instanceof ConflictException)) throw error;
      if (forced.length) blocked.add(fact.day);
      record(fact.day,error.message);
    }
  }
  const budget = {left:420};
  const memo = new Map<string,Part|undefined>();
  const trial = (t:Target,ids:number[]) => {
    const key = t.day+'/'+ids.join();
    if (!memo.has(key)) memo.set(key,fitRequested(t.context,ids,t.forced,release,policy,budget));
    return memo.get(key);
  };
  const available = selected.map(id=>targets.filter(t=>!t.forced.includes(id) &&
    t.context.eligible.some(c=>c.id===id)).sort((a,b)=>Number(b.day===anchor)-Number(a.day===anchor)));
  const results:{parts:Part[];score:number}[] = [];
  let assignments=0;
  if (!blocked.size && available.every(a=>a.length)) {
    const chosen = new Map<Target,number[]>();
    function attempt() {
      if (++assignments>256 || budget.left<0) return;
      const parts:Part[] = [];
      for (const t of targets) {
        const ids = chosen.get(t)??[];
        if (!ids.length && !t.forced.length) continue;
        const part = trial(t,ids);
        if (!part) return;
        parts.push(part);
      }
      const score = parts.reduce((n,p)=>n+p.removed.length*1e7+10000+
        (p.context.day.day===anchor?0:1000)+p.validation.proposed!.road!.km,0);
      results.push({parts,score});
    }
    // Whole groups first. If needed, try explicit allocations across days.
    for (const target of available[0]) if (available.every(a=>a.includes(target))) {
      chosen.set(target,selected); attempt(); chosen.clear();
    }
    function assign(index:number) {
      if (assignments>=256 || budget.left<0) return;
      if (index===selected.length) { if(chosen.size>1) attempt(); return; }
      for (const t of available[index]) {
        const prior = chosen.get(t);
        chosen.set(t,[...(prior??[]),selected[index]]);
        assign(index+1);
        if (prior) chosen.set(t,prior); else chosen.delete(t);
        if (assignments>=256 || budget.left<0) return;
      }
    }
    if (across && selected.length>1) assign(0);
  }
  const limited = budget.left<0 || assignments>=256;
  if (!results.length && !blocked.size) for (const t of targets) {
    const ids = selected.filter(id=>!t.forced.includes(id));
    if (!ids.every(id=>t.context.eligible.some(c=>c.id===id))) continue;
    const duration = t.context.eligible.filter(c=>ids.includes(c.id)).reduce((n,c)=>n+(c.duration??0),0);
    record(t.day,(ids.length ? duration+' min of requested visits. ' : 'The remaining route after the move. ')+
      'No verified order preserves the other visits, opening hours and arrival margin.'+
      (!release.length && !t.forced.length ? ' Choose which current stops may be replaced.' : ''));
  }
  if (!results.length && !errors.length) errors.push('These stops are outside the verified route or missing usable road data.');
  return {results:results.sort((a,b)=>a.score-b.score),errors,limited};
}
