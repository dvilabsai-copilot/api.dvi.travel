import type { ElasticCoverage, ElasticPreference } from './elastic-contract';

export type ElasticVisit = {
  venueId: number;
  rowId?: number;
  routeId?: number;
  source: 'auto' | 'manual' | 'protected';
  manualSequence?: number;
  /** Priority 1 is highest. Missing priorities are ordered last. */
  priority: number;
  entrances: ReadonlyMap<number, number>;
};
export type ElasticSequence = { routeId: number; stops: ElasticVisit[] };
export type ElasticReplacement = { incumbent: ElasticVisit; candidates: ElasticVisit[] };
export function automaticRemovalOrder(a: { priority: number; rowId?: number }, b: { priority: number; rowId?: number }) {
  return (b.priority || Infinity) - (a.priority || Infinity) || (a.rowId ?? 0) - (b.rowId ?? 0);
}
export type ElasticDayResult<T> = { data: T; extraMinutes: number; earlyMinutes: number; lateMinutes: number;
  waiting: number; driving: number; km: number };
type Outcome<T> = { status: 'fit'; value: ElasticDayResult<T> } | { status: 'no_fit' | 'limited' | 'missing_data' };
type Solution<T> = { days: ElasticDayResult<T>[]; order: ElasticSequence[]; omitted: number[];
  removed: ElasticVisit[]; tier: number; fifoAlternative: boolean; disruption: number };
type Input<T> = {
  routeIds: number[];
  saved: ElasticVisit[];
  requested: ElasticVisit[];
  evaluate: (sequence: ElasticSequence, normalOnly: boolean, differentHours?: boolean) => Outcome<T>;
  deadline: number;
  maxChecks: number;
  preference: ElasticPreference;
  alternatives?: boolean;
  compareTiming?: boolean;
  keepAllOnly?: boolean;
  /** Explore smaller requests while retaining every saved visit. */
  keepSavedOnly?: boolean;
  replacements?: ElasticReplacement[];
  accept?: (parts: T[]) => boolean;
  canAllocate?: (routeId: number, stops: readonly ElasticVisit[]) => boolean;
};
const compare = (a: readonly number[], b: readonly number[]) => {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const difference = (a[i] ?? 0) - (b[i] ?? 0);
    if (difference) return difference;
  }
  return 0;
};
function score<T>(solution: Solution<T>, preference: ElasticPreference) {
  const sum = (key: keyof Omit<ElasticDayResult<T>, 'data'>) =>
    solution.days.reduce((amount, day) => amount + day[key], 0);
  const preferred = preference === 'earlier-return' ? sum('lateMinutes') :
    preference === 'avoid-early' ? sum('earlyMinutes') :
    preference === 'less-waiting' ? sum('waiting') :
    preference === 'less-driving' ? sum('driving') : 0;
  return [solution.omitted.length, solution.tier, Number(!solution.fifoAlternative), solution.removed.length, sum('extraMinutes'), preferred,
    solution.disruption, sum('waiting'), sum('driving'), sum('km'),
    ...solution.order.flatMap(day => [day.routeId, ...day.stops.map(stop => stop.venueId)])];
}

/** Complete one day at a time so an impossible day never multiplies later permutations. */
function* allocations(routeIds: number[], visits: ElasticVisit[], takeNode: () => boolean,
  canAllocate: Input<unknown>['canAllocate'],
  isImpossible: (day: ElasticSequence) => boolean): Generator<ElasticSequence[]> {
  const ordered = [...visits].sort((a, b) => a.entrances.size - b.entrances.size ||
    Number(b.source === 'manual') - Number(a.source === 'manual'));
  const slots: ElasticSequence[] = routeIds.map(routeId => ({ routeId, stops: [] }));
  const lastDay = new Map(ordered.map(visit => [visit, routeIds.reduce((last, id, index) =>
    visit.entrances.has(id) ? index : last, -1)]));
  function* allocateDay(index: number, remaining: ElasticVisit[]): Generator<ElasticSequence[]> {
    if (index === slots.length) {
      if (!remaining.length) yield slots.map(day => ({ routeId: day.routeId, stops: [...day.stops] }));
      return;
    }
    if (remaining.some(visit => lastDay.get(visit)! < index)) return;
    const day = slots[index];
    const eligible = remaining.filter(visit => visit.entrances.has(day.routeId));
    function* place(position: number): Generator<ElasticSequence[]> {
      if (position === eligible.length) {
        if (!isImpossible(day)) yield* allocateDay(index + 1, remaining.filter(visit => !day.stops.includes(visit)));
        return;
      }
      const visit = eligible[position];
      const here = visit.routeId === day.routeId;
      for (const insert of lastDay.get(visit) === index ? [true] : [here, !here]) {
        if (!insert) {
          if (!takeNode()) return;
          yield* place(position + 1);
          continue;
        }
        for (let i = day.stops.length; i >= 0; i--) {
          if (!takeNode()) return;
          day.stops.splice(i, 0, visit);
          if (!canAllocate || canAllocate(day.routeId, day.stops)) yield* place(position + 1);
          day.stops.splice(i, 1);
        }
      }
    }
    yield* place(0);
  }
  yield* allocateDay(0, ordered);
}

function* combinations<T>(values: readonly T[], count: number, index = 0, chosen: T[] = []): Generator<T[]> {
  if (chosen.length === count) yield chosen;
  else {
    for (let i = index; i <= values.length - count + chosen.length; i++) {
      yield* combinations(values, count, i + 1, [...chosen, values[i]]);
    }
  }
}

export function solveElasticStay<T>(input: Input<T>) {
  const memo = new Map<string, Outcome<T>>();
  const checks = { states: 0, evaluated: 0, cached: 0 };
  let nodes = 0;
  const expired = () => checks.states >= input.maxChecks || nodes >= input.maxChecks * 32 || Date.now() >= input.deadline;
  const takeNode = () => { nodes++; return !expired(); };
  const byPreference = (a: Solution<T>, b: Solution<T>) => compare(score(a, input.preference), score(b, input.preference));
  let coverage: ElasticCoverage = 'complete';
  const options: Solution<T>[] = [];
  const updateCoverage = (status: ElasticCoverage) => {
    if (coverage === 'complete' || status === 'missing_data') coverage = status;
  };
  function evaluate(day: ElasticSequence, normalOnly: boolean, differentHours = false) {
    const key = [day.routeId, differentHours ? 'different' : normalOnly ? 'normal' : 'elastic',
      ...day.stops.map(stop => stop.venueId)].join(':');
    const cached = memo.get(key);
    if (cached) {
      checks.cached++;
      return cached;
    }
    const result = input.evaluate(day, normalOnly, differentHours);
    memo.set(key, result);
    checks.evaluated++;
    return result;
  }
  const impossible = (day: ElasticSequence) =>
    evaluate(day, true).status === 'no_fit' && evaluate(day, false).status === 'no_fit';

  function search(removed: ElasticVisit[], wanted: ElasticVisit[], tier: number, recordAlternatives = false, replaced?: number) {
    const compareBoundaries = recordAlternatives || (tier === 1 && input.compareTiming);
    const removedVenues = new Set(removed.map(visit => visit.venueId));
    const kept = input.saved.filter(visit => !removedVenues.has(visit.venueId));
    const wantedVenues = new Set(wanted.map(visit => visit.venueId));
    const visits = [...kept.filter(visit => !wantedVenues.has(visit.venueId)), ...wanted];
    const present = new Set(visits.map(visit => visit.venueId));
    const omitted = input.requested.filter(visit => visit.venueId !== replaced && !present.has(visit.venueId)).map(visit => visit.venueId);
    const fifoAlternative = input.requested.slice(0, omitted.length).every((visit, index) => visit.venueId === omitted[index]);
    const normalAndExpanded: [Solution<T>[], Solution<T>[]] = [[], []];
    let status: ElasticCoverage = 'complete';
    let timingChecks = 0;
    const seen = new Set<string>();
    for (const order of allocations(input.routeIds, visits, takeNode, input.canAllocate, impossible)) {
      if (expired()) { if (status === 'complete') status = 'limited'; break; }
      checks.states++;
      const allocation = order.map(day => day.routeId + ':' + day.stops.map(stop => stop.venueId).join(',')).join('|');
      if (seen.has(allocation)) continue;
      seen.add(allocation);
      for (const normalOnly of [true, false]) {
        const days: ElasticDayResult<T>[] = [];
        for (const day of order) {
          const outcome = evaluate(day, normalOnly);
          if (outcome.status !== 'fit') {
            if (outcome.status === 'missing_data') status = 'missing_data';
            else if (outcome.status === 'limited' && status === 'complete') status = 'limited';
            break;
          }
          days.push(outcome.value);
        }
        if (days.length !== order.length || (input.accept && !input.accept(days.map(d => d.data)))) continue;
        const disruption = order.reduce((sum, day) => sum + day.stops.reduce((count, visit, index) =>
          count + Number(visit.routeId !== undefined && (visit.routeId !== day.routeId ||
            kept.filter(v => v.routeId === day.routeId)[index]?.venueId !== visit.venueId)), 0), 0);
        const candidate = { days, order, omitted, removed, tier, fifoAlternative, disruption };
        const index = days.some(day => day.extraMinutes > 0) ? 1 : 0;
        const bucket = normalAndExpanded[index];
        const signature = (solution: Solution<T>) => solution.order.map(day =>
          day.routeId + ':' + day.stops.map(stop => stop.venueId).join(',')).join('|') + '/' +
          solution.days.map(day => day.extraMinutes + ',' + day.earlyMinutes).join(';');
        if (!bucket.some(existing => signature(existing) === signature(candidate))) {
          bucket.push(candidate);
          bucket.sort(byPreference);
          if (bucket.length > 3) bucket.pop();
        }
        if (normalOnly && recordAlternatives && wanted.length && timingChecks < 12) {
          for (const [dayIndex, day] of order.entries()) {
            if (timingChecks >= 12 || expired()) break;
            timingChecks++;
            const alternative = evaluate(day, false, true);
            if (alternative.status !== 'fit' || alternative.value.extraMinutes <= 0) continue;
            const changed = days.map((value, i) => i === dayIndex ? alternative.value : value);
            if (input.accept && !input.accept(changed.map(d => d.data))) continue;
            normalAndExpanded[1].push({ ...candidate, days: changed });
            normalAndExpanded[1].sort(byPreference);
            if (normalAndExpanded[1].length > 3) normalAndExpanded[1].pop();
          }
        }
        if (normalOnly && !compareBoundaries) break;
      }
      if (normalAndExpanded[0][0]?.disruption === 0 && !recordAlternatives) break;
    }
    if (status === 'complete' && expired()) status = 'limited';
    if (status !== 'complete') updateCoverage(status);
    options.push(...normalAndExpanded.flat());
    return { found: normalAndExpanded.some(bucket => bucket.length > 0), normal: normalAndExpanded[0].length > 0, status };
  }

  const result = search([], input.requested, 0, true);
  const removed: ElasticVisit[] = [];
  let fullRequestFits = result.found;
  if (!fullRequestFits && result.status === 'complete' && !input.keepAllOnly && !input.keepSavedOnly) {
    // Check the original replacement before dropping unrelated saved visits.
    for (const { incumbent, candidates } of input.replacements ?? []) {
      if (expired() || fullRequestFits) break;
      for (let count = candidates.length; count >= 0 && !fullRequestFits && !expired(); count--) {
        for (const restored of combinations(candidates, count)) {
          const requested = input.requested.filter(visit => visit.venueId !== incumbent.venueId);
          const next = search([incumbent], [...requested, ...restored], 1, false, incumbent.venueId);
          fullRequestFits ||= next.found;
          if (expired()) break;
        }
      }
    }
  }
  let exhausted = !input.keepAllOnly && !input.keepSavedOnly &&
    (!fullRequestFits || (result.found && input.compareTiming && !result.normal)) &&
    result.status === 'complete';
  if (exhausted) {
    const autos = input.saved.filter(visit => visit.source === 'auto')
      .sort(automaticRemovalOrder);
    for (let count = 1; count <= autos.length && exhausted; count++) {
      for (const candidates of combinations(autos, count)) {
        const next = search(candidates, input.requested, 1);
        fullRequestFits ||= next.found;
        exhausted = !(input.compareTiming ? next.normal : next.found) && next.status === 'complete';
        if (!exhausted) break;
      }
    }
    if (exhausted && !fullRequestFits) removed.push(...autos);
  }
  if (exhausted && !fullRequestFits) {
    // A previously confirmed Elastic request can also be in the saved set.
    const newest = input.requested.at(-1);
    const oldestFirst = input.requested.filter(visit => visit !== newest && visit.source === 'manual' && visit.manualSequence !== undefined)
      .sort((a, b) => a.manualSequence! - b.manualSequence!);
    const manual: ElasticVisit[] = [];
    for (const visit of oldestFirst) {
      manual.push(visit);
      const next = search([...removed, ...manual], input.requested.filter(item => !manual.includes(item)), 2);
      if (next.found || next.status !== 'complete') break;
    }
  }
  if (!input.keepAllOnly && (input.alternatives || !options.length)) {
    const savedIds = new Set(input.saved.map(visit => visit.venueId));
    const optional = input.requested.filter(visit => !savedIds.has(visit.venueId));
    const fixed = input.requested.filter(visit => savedIds.has(visit.venueId));
    let subsetCounter = 0;
    let matchedCount = 0;
    const subsets = function* () {
      for (let count = optional.length - 1; count > 0; count--) yield* combinations(optional, count);
    };
    for (const subset of subsets()) {
      // When explaining a blocked group, show different choices at the best measured coverage.
      if (input.keepSavedOnly && subset.length < matchedCount) break;
      if (expired() || ++subsetCounter > 31) {
        updateCoverage('limited');
        break;
      }
      const selectedIds = new Set([...fixed, ...subset].map(visit => visit.venueId));
      if (search([], input.requested.filter(visit => selectedIds.has(visit.venueId)), 3).found) {
        matchedCount = subset.length;
      }
    }
  }
  const unique = new Set<string>();
  return {
    coverage: coverage as ElasticCoverage, checks,
    options: options.sort(byPreference).filter(option => {
      const key = JSON.stringify([option.order.map(day => day.stops.map(stop => stop.venueId)), option.omitted,
        option.removed.map(visit => visit.venueId), option.days.map(day => [day.extraMinutes, day.earlyMinutes, day.lateMinutes])]);
      if (unique.has(key)) return false;
      unique.add(key);
      return true;
    }),
  };
}
