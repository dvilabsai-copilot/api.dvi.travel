import { createDailyScheduleEvaluator, validateDailyDraft } from './daily-optimization-scheduler';
import { MAX_DRAFT_STOPS, type DraftRoadContext, type DraftStop, type EligibleStop } from './daily-optimization.types';
import { reviewedSightseeingVenue } from './sightseeing-venue-identity';

export type WholeTripInput = {
  context: DraftRoadContext;
  protectedReason?: string;
  lockedIds: number[];
  maxKm: number;
  importance?: Record<number, number>;
  checkInsertion?: (order: DraftStop[]) => boolean;
  preferredTime?: Record<number,string>;
  preferenceBonus?: Record<number, number>;
};
export type WholeTripDay = {
  day: number;
  order: DraftStop[];
  reordered?: boolean;
  validation?: ReturnType<typeof validateDailyDraft>;
  skipped?: Map<number,string>;
  reason?: string;
};

type Route = { order: DraftStop[]; cost: number; freeMinutes: number };
const recoveryMinutes = 30;
type Insertion = { route: Route; id: number; gain: number };
const key = (order: DraftStop[]) => order.map(s => s.id).join(',');
const byDestination = (c: EligibleStop) => c.membership.includes('destination');
const stop = (c: EligibleStop): DraftStop => ({ id: c.id, preference: c.preference });

// Insertion and cross-day search keep retained visits in sequence. Only a fully
// automatic day can be resequenced after the day's membership is settled.
function prepare(input: WholeTripInput, budget: number, automatic: boolean) {
  const { context, maxKm } = input;
  const { day } = context;
  const eligible = new Map(context.eligible.filter(c => !c.routingHold && !c.venueScheduledElsewhere).map(c => [c.id, c]));
  const ids = day.saved.stops.filter(s => s.kind !== 'via').map(s => Number(s.ref.slice(1)));
  const original = day.saved.stops.filter(s => s.kind === 'visit').map(s => {
    const id = Number(s.ref.slice(1));
    return { id, preference: eligible.get(id)?.preference ?? null };
  });
  const locked = new Set([...input.lockedIds, ...day.fixed.map(s => s.id),
    ...day.candidates.filter(c => c.bookedAdmission || c.admissionStart != null).map(c => c.id)]);
  const base = validateDailyDraft(context, original, undefined, true);
  const reason = input.protectedReason || base.blockers[0] ||
    (!day.sightseeingAllowed || ['standby', 'unavailable'].includes(day.vehicle) ? 'Sightseeing is unavailable on this day.' :
    !base.saved.road ? 'The saved route needs verified road legs and via stops.' :
    ids.some(id => !Number.isSafeInteger(id) || id <= 0) || new Set(ids).size !== ids.length ?
      'The saved visits need distinct, verified locations.' : undefined);
  const canOrder = automatic && !reason && !input.checkInsertion && !day.fixed.length &&
    !day.vias.length && !locked.size && day.saved.stops.every(s => s.kind === 'visit');
  const evaluate = createDailyScheduleEvaluator(context, new Set(), !canOrder);
  const cache = new Map<string, Route | null>();
  const overDistance = new Map<string, number>();
  const gains = new Map<string, number>();
  function fit(order: DraftStop[]) {
    const ref = key(order);
    if (cache.has(ref)) return cache.get(ref);
    if (reason || cache.size >= budget || order.length + day.fixed.length > MAX_DRAFT_STOPS ||
        order.some(s => !eligible.has(s.id))) return null;
    const plan = evaluate(order);
    if (plan?.road && maxKm > 0 && plan.road.km > maxKm) overDistance.set(ref, plan.road.km);
    const valid = plan?.road && (maxKm <= 0 || plan.road.km <= maxKm) &&
      plan.arrival <= base.policy.target &&
      day.fixed.every(f => plan.visits.some(s => s.kind === 'fixed' && s.ref === f.ref && s.start === f.start && s.end === f.end)) &&
      plan.visits.filter(s => s.kind === 'via').map(s => s.ref).join() === day.vias.map(s => s.ref).join();
    const timingBonus = plan?.visits.reduce((sum,s) => {
      const pref = s.id && input.preferredTime?.[s.id];
      return sum + ((pref === 'morning' && s.start < 720) || (pref === 'evening' && s.start >= 960) ? 8 : 0);
    },0) ?? 0;
    const route = valid ? { order, freeMinutes: plan.freeMinutes,
      cost: plan.bufferedDriveMinutes * .15 - timingBonus + plan.road.km * .1 +
      plan.waitingMinutes * .1 + plan.fallbacks * 5 + Math.max(0, recoveryMinutes - plan.freeMinutes) * .15 } : null;
    cache.set(ref, route);
    return route;
  }
  const saved = fit(original);
  const transfer = day.route.from !== day.route.to;
  function value(c: EligibleStop) {
    const importance = Math.max(0, Math.min(100, input.importance?.[c.id] ?? 0));
    const priority = c.priority > 0 ? 1 / Math.sqrt(c.priority) : 0;
    return 75 + (input.preferenceBonus?.[c.id] ?? 0) + 30 * Math.max(priority, importance / 100) + (transfer && byDestination(c) ? 20 : 0);
  }
  const market = [...eligible.values()].sort((a,b) => value(b) - value(a) || a.detourMinutes - b.detourMinutes || a.id - b.id);
  function insert(order: DraftStop[], id: number): Route | null {
    const candidate = eligible.get(id);
    if (!candidate || order.some(s => s.id === id)) return null;
    let best: Route | null = null;
    for (let pos = 0; pos <= order.length; pos++) {
      const trial = fit([...order.slice(0,pos), stop(candidate), ...order.slice(pos)]);
      if (trial && (!best || trial.cost < best.cost) &&
          (!input.checkInsertion || input.checkInsertion(trial.order))) best = trial;
    }
    return best;
  }
  // Inspect the actual cached trials for the final order. Never run another search or
  // attribute a failure on an intermediate route to the saved one.
  function skipped(route: Route | null) {
    const reasons = new Map<number,string>();
    if (!route || reason) return reasons;
    const { order } = route;
    for (const c of market) {
      if (order.some(s => s.id === c.id)) continue;
      if (order.length + day.fixed.length >= MAX_DRAFT_STOPS) {
        reasons.set(c.id, 'The day already reached its limit of ' + MAX_DRAFT_STOPS + ' stops.');
        continue;
      }
      const keys = Array.from({length: order.length + 1}, (_,pos) =>
        key([...order.slice(0,pos),stop(c),...order.slice(pos)]));
      const tried = keys.filter(k => cache.has(k));
      const distances = tried.flatMap(k => overDistance.has(k) ? [overDistance.get(k)!] : []);
      const gain = gains.get(key(order) + '/' + c.id);
      if (gain != null && gain <= 0) {
        reasons.set(c.id, 'A time slot was available, but the net gain after travel and scheduling costs was ' + gain.toFixed(1) + ' points. Additions must improve the score.');
      } else if (tried.some(k => cache.get(k))) {
        continue;
      } else if (tried.length < keys.length) {
        reasons.set(c.id, 'The search limit was reached after checking ' + tried.length + ' of ' + keys.length + ' positions without verifying a fit.');
      } else if (distances.length) {
        reasons.set(c.id, 'The shortest timed route found was ' + Math.min(...distances) + ' km, above the daily limit of ' + maxKm + ' km.');
      } else {
        reasons.set(c.id, 'None of the ' + keys.length + ' positions fit the opening hours, existing stops and arrival target together.');
      }
    }
    return reasons;
  }
  // Below the existing recovery allowance, compare the same complete set via
  // the scheduler's bounded pool search. Stable venue order breaks timing ties
  // without replacing a saved entrance or accepting a partial itinerary.
  function recoverTime(route: Route, identity: (id: number) => number) {
    if (!canOrder || route.freeMinutes >= recoveryMinutes || route.order.length < 2) return route;
    const pool = [...route.order].sort((a,b) => identity(a.id) - identity(b.id) || a.id - b.id);
    const plan = evaluate([],pool);
    if (!plan) return route;
    const stops = new Map(pool.map(s => [s.id,s]));
    const ordered = plan.visits.flatMap(v => v.kind === 'visit' && v.id != null ? stops.get(v.id) ?? [] : []);
    if (ordered.length !== pool.length || new Set(ordered).size !== pool.length) return route;
    const best = fit(ordered);
    return best && best.cost <= route.cost ? best : route;
  }
  return { day, original, ids, locked, context, reason, saved, current: saved, insert, fit, value, market, base, skipped, gains, recoverTime };
}

/**
 * A move is considered only as a complete pair of feasible days. A single-day insertion
 * competes with moving an original visit and filling its vacancy. After assigning the
 * winning pairs, fill the remaining windows jointly across the trip, one visit at a time.
 */
export function planPass(inputs: WholeTripInput[], options: { requestedId?: number; onlyAdd?: boolean } = {},
  originalInputs = inputs): WholeTripDay[] {
  const budget = Math.max(100, Math.min(1200, Math.floor(10000 / Math.max(1, inputs.length))));
  const days = inputs.map(input => prepare(input, budget, !options.onlyAdd && !options.requestedId));
  type Day = typeof days[number];
  const venueIds = new Map<number, number>();
  for (const d of days) for (const c of d.day.candidates) {
    if (c.physicalVenueId != null) venueIds.set(c.id, c.physicalVenueId);
  }
  const identity = (id: number) => venueIds.get(id) ?? reviewedSightseeingVenue(id) ?? id;
  const used = new Set(days.flatMap(d => [...d.ids, ...d.day.fixed.map(s => s.id)]).map(identity));
  const movable = (d: Day, id: number) => !d.locked.has(id) &&
    !days.some(other => other !== d && other.ids.some(v => identity(v) === identity(id)));
  const dates = new Map<number, Day[]>();
  for (const d of days) if (!d.reason) for (const c of d.market) {
    if (!dates.has(c.id)) dates.set(c.id, []);
    dates.get(c.id)!.push(d);
  }
  function additions(d: Day, route: Route): Insertion[] {
    const result: Insertion[] = [];
    for (const c of d.market) {
      if (used.has(identity(c.id)) || (options.requestedId != null && c.id !== options.requestedId)) continue;
      const trial = d.insert(route.order, c.id);
      if (!trial) continue;
      const scarce = dates.get(c.id)?.length === 1 ? 12 : 0;
      const gain = d.value(c) + scarce + route.cost - trial.cost - route.order.length * 3;
      d.gains.set(key(route.order) + '/' + c.id, gain);
      if (gain > 0) result.push({ id: c.id, gain, route: trial });
    }
    return result.sort((a,b) => b.gain - a.gain || a.id - b.id);
  }

  // Reserve opportunities on days that cannot accept a visit without moving one away.
  const initial = new Map(days.map(d => [d, d.saved ? additions(d,d.saved) : []]));
  type Move = { from: Day; to: Day; receive: Route; release: Route; gain: number; addition?: number };
  const moves: Move[] = [];
  if (!options.onlyAdd) for (const from of days) {
    if (from.reason) continue;
    for (const { id } of from.original) {
      // A saved repeat may have distinct commitments. Never collapse those records onto one date.
      if (!movable(from,id)) continue;
      const remaining = from.original.filter(s => s.id !== id);
      const released = from.fit(remaining);
      if (!released) continue;
      const fill = additions(from, released);
      const targets = (dates.get(id) ?? []).filter(d => d !== from && d.saved && !d.locked.has(id))
        .sort((a,b) => Math.abs(a.day.day - from.day.day) - Math.abs(b.day.day - from.day.day));
      for (const to of targets.slice(0, 8)) {
        const receive = to.insert(to.original, id);
        if (!receive) continue;
        const cost = receive.cost - to.saved!.cost + released.cost - (from.saved?.cost ?? released.cost);
        // Prefer keeping both days intact over equivalent moves. Account for another
        // attractive visit the receiving day may otherwise be able to accommodate.
        const displaced = initial.get(to)![0];
        const alternative = initial.get(from)![0]?.gain ?? 0;
        const repair = from.saved ? 0 : 35;
        for (const change of fill.slice(0, 4)) {
          // A visit available on either day is one opportunity, not two independent gains.
          const opportunity = displaced && identity(displaced.id) !== identity(change.id) &&
            !to.insert(receive.order, displaced.id) ? displaced.gain : 0;
          const gain = change.gain + repair - cost - 6 - alternative - opportunity;
          if (gain > 0) moves.push({ from, to, receive, release: change.route, gain, addition: change.id });
        }
        if (!from.saved && options.requestedId == null) {
          moves.push({ from, to, receive, release: released, gain: repair - cost });
        }
      }
    }
  }
  // At a local optimum, an exchange can make room for one more visit even
  // when neither day can accept a one-way move. Both halves must pass fit()
  // and the same mapped validation as ordinary moves. Never exchange just to
  // reorder visits. Keep the existing per-day evaluation budget.
  if (!moves.length && !options.onlyAdd && !options.requestedId &&
      !inputs.some(input => input.checkInsertion) && !days.some(d => initial.get(d)!.length)) {
    const exchanges = new Map<string,Move & {displaced: number}>();
    const datesBefore = new Map(originalInputs.flatMap(({context:{day}}) =>
      day.saved.stops.filter(s => s.kind === 'visit').map(s => [identity(Number(s.ref.slice(1))),day.day] as const)));
    const displaced = (d: Day, route: Route) => route.order.filter(s => {
      const prior = datesBefore.get(identity(s.id));
      return prior != null && prior !== d.day.day;
    }).length;
    for (const from of days) {
      if (!from.saved || !from.market.some(c => !used.has(identity(c.id)))) continue;
      for (const {id} of from.original) {
        if (!movable(from,id)) continue;
        const targets = (dates.get(id) ?? []).filter(d => d !== from && d.saved && !d.locked.has(id))
          .sort((a,b) => Math.abs(a.day.day-from.day.day) - Math.abs(b.day.day-from.day.day));
        for (const to of targets.slice(0,8)) for (const other of to.original) {
          if (from.locked.has(other.id) || !movable(to,other.id)) continue;
          const swapped = from.insert(from.original.filter(s => s.id !== id),other.id);
          if (!swapped) continue;
          const receive = to.insert(to.original.filter(s => s.id !== other.id),id);
          if (!receive) continue;
          const change = additions(from,swapped)[0];
          if (!change) continue;
          const gain = change.gain + from.saved.cost + to.saved!.cost - swapped.cost - receive.cost - 12;
          if (gain <= 0) continue;
          // For the same added venue and pair of dates, prefer changing fewer
          // original visit dates. A stop added in a trial is not a commitment.
          const key = [from.day.day,to.day.day,identity(change.id)].join('/');
          const move = {from,to,receive,release:change.route,gain,addition:change.id,
            displaced:displaced(from,change.route) + displaced(to,receive)};
          const best = exchanges.get(key);
          if (!best || move.displaced < best.displaced || (move.displaced === best.displaced && gain > best.gain))
            exchanges.set(key,move);
        }
      }
    }
    moves.push(...exchanges.values());
  }
  const paired = new Set<Day>();
  for (const m of moves.sort((a,b) => b.gain - a.gain)) {
    if (paired.has(m.from) || paired.has(m.to) || (m.addition != null && used.has(identity(m.addition)))) continue;
    if (m.addition != null) used.add(identity(m.addition));
    paired.add(m.from); paired.add(m.to);
    m.from.current = m.release;
    m.to.current = m.receive;
  }

  const available = new Map(days.map(d => [d, paired.has(d) ? additions(d, d.current!) : initial.get(d)!]));
  for (let i = 0; i < days.length * MAX_DRAFT_STOPS; i++) {
    let winner: { day: Day; change: Insertion } | undefined;
    for (const [day, list] of available) {
      const change = list.find(c => !used.has(identity(c.id)));
      if (change && (!winner || change.gain > winner.change.gain)) winner = { day, change };
    }
    if (!winner) break;
    const { day, change } = winner;
    used.add(identity(change.id));
    day.current = change.route;
    available.set(day, additions(day, change.route));
  }
  return days.map(d => {
    let reordered = false;
    if (d.current && d.current.order.every(s => movable(d,s.id))) {
      const ordered = d.recoverTime(d.current,identity);
      if (ordered !== d.current) {
        reordered = true;
        d.current = ordered;
        additions(d,ordered); // Learn needs insertion evidence for the final order.
      }
    }
    const result = { day: d.day.day, order: d.original, skipped: d.skipped(d.current) };
    // A base rebuild can leave a long estimated transfer. When the measured
    // schedule meets the target, verify it even if the visit order is unchanged.
    const retime = d.day.saved.arrival != null && d.day.saved.arrival > d.base.policy.target &&
      d.original.some(s => !d.locked.has(s.id)) && !options.onlyAdd && !options.requestedId;
    if (!d.current || (!retime && key(d.current.order) === key(d.original))) {
      const {direct,policy} = d.base;
      const blocked = d.base.skipped[0];
      const visit = blocked && d.day.candidates.find(c => c.id === blocked.id);
      const savedConflict = blocked && ('The saved visit ' + (visit?.name ?? '#' + blocked.id) +
        ' needs review before adding stops. ' + blocked.reason);
      const impossible = direct && direct.arrival > policy.target ?
        'Even a direct transfer would reach at ' + Math.floor(direct.arrival/60) + ':' +
        String(direct.arrival%60).padStart(2,'0') + ', ' + (direct.arrival - policy.target) +
        ' min past the target. Review the pickup or transport time.' : undefined;
      return { ...result, reason: d.reason && !d.reason.startsWith('The required transfer') ? d.reason :
        impossible || d.reason || savedConflict ||
        (!d.saved ? 'The route cannot meet the arrival margin or daily distance limit.' :
          'No additional visit improved the trip within the available time and road limits.') };
    }
    const order = d.current.order;
    const validation = validateDailyDraft(d.context, order, undefined, !reordered);
    return { ...result, order, validation, reordered };
  });
}

// A placement can make a later cross-day swap possible. Rebuild the search state in
// memory until stable. Keep only the final order and validate it against the original facts.
export function optimizeWholeTrip(inputs: WholeTripInput[], options: Parameters<typeof planPass>[1] = {}): WholeTripDay[] {
  const first = planPass(inputs,options);
  if (options.onlyAdd || options.requestedId || inputs.length < 2) return first;
  let working = inputs;
  let pass = first;
  const result = first.slice();
  for (let round = 1; round < 8 && pass.some(d => d.validation); round++) {
    working = working.map((input,i) => {
      const next = pass[i].validation?.proposed;
      if (!next) return input;
      const day = input.context.day;
      const stops = next.stops.flatMap(s => s.kind === 'end' ? [] : [{
        ref:s.ref, name:s.name, start:s.start, end:s.end, kind:s.kind,
      }]);
      return {...input,context:{...input.context,day:{...day,saved:{...day.saved,stops,arrival:next.arrival}}}};
    });
    pass = planPass(working,options,inputs);
    for (const [i,d] of pass.entries()) if (d.validation) {
      const reordered = d.reordered || result[i].reordered;
      result[i] = {...d,reordered,validation:validateDailyDraft(inputs[i].context,d.order,undefined,!reordered)};
    }
  }
  return result;
}
