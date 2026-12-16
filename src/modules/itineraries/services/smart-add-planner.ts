import { approvedWallClock, type RebuildRows } from '../engines/helpers/approved-hotspot-rebuild';
import { createDailyScheduleEvaluator, validateDailyDraft } from './daily-optimization-scheduler';
import { MAX_DRAFT_STOPS, venueRef, type DraftRoadContext, type SavedDay } from './daily-optimization.types';
import { visitsRepeatVenue } from './sightseeing-venue-identity';

type Validation = ReturnType<typeof validateDailyDraft>;
export type SmartSnapshot = { planId: number; selected: number[]; context: DraftRoadContext; validation: Validation; apiRequests: number };
export type Ranking = { ranked: number[]; orders: number[][] };
const original = (day: SavedDay) => day.saved.stops.filter(s => s.kind !== 'via').map(s => Number(s.ref.slice(1)));
export const flexible = (day: SavedDay) => original(day).filter(id => !day.fixed.some(s => s.id === id));
const unique = (ids: number[]) => ids.every(id => Number.isSafeInteger(id) && id > 0) && new Set(ids).size === ids.length;

export function decodeRanking(reply: Record<string, unknown>, day: SavedDay, ids: number[]): Ranking | null {
  const { ranked, orders } = reply ?? {};
  const keep = flexible(day);
  if (reply?.day !== day.day || !Array.isArray(ranked) || ranked.length !== ids.length || !unique(ranked) ||
    ranked.some(id => !ids.includes(id)) || !Array.isArray(orders) || !orders.length || orders.length > 4 ||
    orders.some(order => !Array.isArray(order) || !unique(order) || order.length <= keep.length ||
      order.filter(id => !ids.includes(id)).join() !== keep.join())) return null;
  return { ranked, orders };
}

type Visits = NonNullable<Validation['proposed']>['stops'];
function retains(day: SavedDay, visits: Visits, additions: number[]) {
  const kept = visits.filter(v => v.kind !== 'end' && !additions.includes(v.id!));
  const added = visits.filter(v => additions.includes(v.id!));
  return kept.length === day.saved.stops.length && kept.every((v, i) => v.ref === day.saved.stops[i].ref) &&
    added.length === additions.length && additions.every(id => added.some(v => v.kind === 'visit' && v.id === id)) &&
    day.fixed.every(f => kept.some(v => v.kind === 'fixed' && v.ref === f.ref && v.start <= f.start && v.end >= f.end)) &&
    day.saved.stops.filter(s => s.kind === 'fixed').every(s => kept.some(v => v.ref === s.ref && v.start === s.start && v.end === s.end)) &&
    visits.filter(v => v.kind === 'via').map(v => v.ref).join() === day.vias.map(v => v.ref).join();
}

export function exactAdditions(day: SavedDay, validation: Validation, ids: number[]) {
  const all = [...original(day), ...ids];
  return ids.length > 0 && ids.length <= 8 && unique(all) && all.length <= MAX_DRAFT_STOPS &&
    !visitsRepeatVenue(all, new Map(day.candidates.map(c => [c.id, c]))) &&
    !validation.skipped.length && !validation.blockers.length && !!validation.proposed?.road &&
    validation.proposed.arrival <= validation.policy.target && retains(day, validation.proposed.stops, ids);
}

// The approved rebuild only carries over initial rest and one terminal transfer.
// Some airport days have an intermediate hotel check-in before sightseeing.
export function commitmentConflict(day: SavedDay, rows: RebuildRows['timeline']) {
  const active = rows.filter(r => r.itinerary_route_ID === day.routeId && r.status === 1 && !r.deleted);
  const visits = active.filter(r => r.item_type === 4);
  if (visits.some(r => !r.hotspot_ID) || visits.length !== original(day).length) {
    return 'A saved attraction or activity cannot be matched to exactly one visit. Check the saved day first.';
  }
  const lastVisit = Math.max(0, ...visits.map(r => approvedWallClock(r.hotspot_end_time)));
  const terminal = active.filter(r => [5,6,7].includes(r.item_type) && !r.allow_break_hours);
  if (new Set(terminal.map(r => r.item_type)).size !== terminal.length ||
      terminal.some(r => approvedWallClock(r.hotspot_start_time) < lastVisit ||
        (day.departureKind ? r.item_type !== 7 : r.item_type === 7))) {
    return 'This day includes a separate hotel or airport transfer. Smart Add cannot verify that stop and its rest period, so the saved day is protected.';
  }
  if (active.some(r => [1,2].includes(r.item_type) && (!r.hotspot_end_time || approvedWallClock(r.hotspot_end_time) > day.start))) {
    return 'A saved rest period falls inside the sightseeing window. Smart Add cannot move or remove it.';
  }
}

export function smartChoices(context: DraftRoadContext, protectedConflict?: string) {
  const { day } = context;
  const ids = original(day);
  const base = validateDailyDraft(context, flexible(day).map(id => ({ id, preference: null })), undefined, true);
  const conflicts = [...(protectedConflict ? [protectedConflict] : []), ...base.blockers, ...base.skipped.map(s =>
    (day.candidates.find(c => c.id === s.id)?.name || '#' + s.id) + ' — ' + s.reason)];
  if (!unique(ids) || ids.length >= MAX_DRAFT_STOPS) conflicts.push('The saved visits repeat or reach the daily stop limit.');
  if (!base.saved.road) conflicts.push('The saved route needs complete road and via evidence.');
  if (day.fixed.some(f => !day.candidates.find(c => c.id === f.id && (c.windows.length || c.bookedAdmission)))) {
    conflicts.push('A fixed visit needs a verified window.');
  }
  const candidates = [...context.eligible].filter(c => !ids.includes(c.id) && c.windows.length && c.duration &&
    day.points.some(p => p.ref === venueRef(c.id) && p.point) && !c.venueScheduledElsewhere && !c.routingHold)
    .sort((a,b) => (a.priority || 9999) - (b.priority || 9999) || b.rating - a.rating ||
      a.detourMinutes - b.detourMinutes || a.id - b.id);
  const available: typeof candidates = [];
  const venues = new Map(day.candidates.map(c => [c.id, c]));
  if (!conflicts.length) for (const c of candidates) {
    if (visitsRepeatVenue([...ids, ...available.map(a => a.id), c.id], venues)) continue;
    if (planSmart(context, [c.id], 1).selected.length) available.push(c);
    if (available.length === 8) break;
  }
  if (!available.length && !conflicts.length) conflicts.push('No additional visit fits the saved stops, opening hours and arrival margin on this date.');
  return { available, conflicts, base };
}

// Keep a small frontier for each number of insertions. Only a complete final validation can become a review.
export function planSmart(context: DraftRoadContext, ids: number[], target: number, ranking?: Ranking) {
  const { day } = context;
  const keep = flexible(day);
  const evaluate = createDailyScheduleEvaluator(context, new Set(), true);
  const catalogue = new Map(day.candidates.map(c => [c.id, c]));
  const saved = original(day);
  const ordered = (ranking?.ranked ?? ids).filter(id => ids.includes(id));
  const asStops = (order: number[]) => order.map(id => ({ id, preference: catalogue.get(id)?.preference ?? null }));
  type Node = { order: number[]; selected: number[]; score: number };
  let frontier: Node[] = [{ order: keep, selected: [], score: 0 }];
  let best: Node | undefined;
  let remaining = 2400;
  const seen = new Set<string>();
  for (let depth = 1; depth <= Math.min(target, ids.length, MAX_DRAFT_STOPS - saved.length) && remaining > 0; depth++) {
    const next: Node[] = [];
    function attempt(order: number[]) {
      const key = order.join();
      if (order.length !== keep.length + depth || seen.has(key) || remaining <= 0) return;
      seen.add(key);
      remaining--;
      const selected = order.filter(id => ids.includes(id));
      if (selected.length !== depth || !unique([...saved, ...selected]) ||
        visitsRepeatVenue([...saved, ...selected], catalogue)) return;
      const result = evaluate(asStops(order));
      if (!result?.road || !retains(day, result.visits, selected)) return;
      const stability = result.visits.reduce((total,v) => {
        const prior = day.saved.stops.find(s => s.ref === v.ref)?.start;
        return total + (prior == null ? 0 : Math.abs(v.start - prior));
      }, 0);
      const rank = selected.reduce((sum,id) => sum + ordered.indexOf(id) * 10 + Math.min(20, catalogue.get(id)?.priority || 20), 0);
      next.push({ order, selected, score: rank + result.road.minutes + result.road.km + result.waitingMinutes / 4 +
        stability / 5 + (result.arrival - day.start) / 8 });
    }
    for (const order of ranking?.orders ?? []) attempt(order.filter(id => keep.includes(id) || ids.includes(id)));
    for (const node of frontier) for (const id of ordered) {
      if (node.selected.includes(id)) continue;
      for (let i = 0; i <= node.order.length; i++) attempt([...node.order.slice(0,i), id, ...node.order.slice(i)]);
    }
    if (!next.length) break;
    frontier = next.sort((a,b) => a.score - b.score).slice(0, 8);
    best = frontier[0];
  }
  const targetCount = Math.min(target, ids.length, MAX_DRAFT_STOPS - saved.length);
  if (targetCount > (best?.selected.length ?? 0) && targetCount <= 8) {
    // A useful temporary detour can be pruned from the small beam. Try the selected IDs jointly
    // before falling back to a subset. Limit shortlist combinations so suggestions stay responsive.
    const combinations: number[][] = [];
    function collect(offset: number, group: number[]) {
      if (combinations.length >= 12) return;
      if (group.length === targetCount) {
        combinations.push(group);
        return;
      }
      for (let i = offset; i <= ordered.length - (targetCount - group.length); i++) {
        collect(i + 1, [...group, ordered[i]]);
      }
    }
    collect(0, []);
    for (const selected of combinations) {
      if (!unique([...saved, ...selected]) || visitsRepeatVenue([...saved, ...selected], catalogue)) continue;
      const fit = evaluate(asStops(keep), asStops(selected));
      if (!fit?.road || !retains(day, fit.visits, selected)) continue;
      const order = fit.visits.filter(stop => stop.kind === 'visit').map(stop => stop.id!);
      const checked = validateDailyDraft(context, asStops(order), undefined, true);
      if (exactAdditions(day, checked, selected)) return { validation: checked, selected };
    }
  }
  const validation = validateDailyDraft(context, asStops(best?.order ?? keep), undefined, true);
  const selected = best && exactAdditions(day, validation, best.selected) ? best.selected : [];
  return { validation, selected };
}
