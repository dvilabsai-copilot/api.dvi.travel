import { BadRequestException } from '@nestjs/common';
import { requiresLunch } from '../engines/helpers/timeline-lunch-policy';
import { dailyRoadEligibility } from './daily-optimization-scheduler';
import type { DraftRoadContext } from './daily-optimization.types';
import { venueKey } from './smart-add-remaining';
import { arrangementsEnabled, fitRequested, type Batch, type Part, type Policy } from './smart-arrangement';

export type StayTarget = {
  context: DraftRoadContext;
  /** Actual entrance IDs, including permitted destinations of existing visits. */
  allowed: number[];
  canStartEarlier: boolean;
  earliestStart?: number;
};
export type StaySearchOptions = {
  allowProposedMoves?: boolean;
  allowAutoReplacement?: boolean;
  allowedReleaseRowIds?: number[];
  exploreEarlierStart?: boolean;
  maxChecks?: number;
  maxAssignments?: number;
  /** Internal ranking only. The comparison endpoint always returns every subset. */
  fullGroupOnly?: boolean;
  /** Absolute server deadline in milliseconds. */
  deadlineMs?: number;
};
type Move = { id: number; rowId: number; fromRouteId: number; toRouteId: number };
type Start = { routeId: number; from: number; to: number };
export type StayResult = {
  included: number[];
  missing: number[];
  status: 'provisional' | 'conditional' | 'limited' | 'unavailable' | 'no-fit';
  reasons: string[];
  batch?: Batch;
  moves: Move[];
  removedRowIds: number[];
  starts: Start[];
  limited: boolean;
  variant?: 'shorter-drive' | 'earlier-arrival';
};

type Assignment = { visits: Map<number, number[]>; moves: Move[]; removed: number[] };
type Destination = { route: number; entrance: number };
type Winner = { batch: Batch; moves: Move[]; starts: Start[]; score: number[] };
const sorted = (ids: number[]) => [...ids].sort((a, b) => a - b);
const better = (a: number[], b: number[]) => {
  const i = a.findIndex((value, index) => value !== b[index]);
  return i !== -1 && a[i] < b[i];
};
const duplicate = (ids: number[]) => new Set(ids).size !== ids.length;

// Whole groups, then spread the first split trials over different dates before
// enumerating the remaining Cartesian product. Stop consuming at the shared cap.
function* allocate(choices: Destination[][]): Generator<Assignment> {
  if (!choices.length || choices.some(c => !c.length)) return;
  const seen = new Set<string>();
  function* emit(picks: Destination[]) {
    const key = picks.map(p => p.route).join(',');
    if (seen.has(key)) return;
    seen.add(key);
    const visits = new Map<number, number[]>();
    for (const { route, entrance } of picks) visits.set(route, [...(visits.get(route) ?? []), entrance]);
    yield { visits, moves: [], removed: [] };
  }
  for (const { route } of choices[0]) {
    const same = choices.flatMap(list => list.filter(c => c.route === route));
    if (same.length === choices.length) yield* emit(same);
  }
  const count = Math.max(...choices.map(list => list.length));
  for (let shift = 0; shift < count; shift++) yield* emit(choices.map((list, i) => list[(shift + i) % list.length]));
  function* next(prefix: Destination[]): Generator<Assignment> {
    if (prefix.length === choices.length) yield* emit(prefix);
    else for (const option of choices[prefix.length]) yield* next([...prefix, option]);
  }
  yield* next([]);
}

// Operators can tighten the preview floor, never authorize an earlier pickup.
export function stayStartFloor() {
  const value = Number(process.env.SMART_STAY_EARLIEST_START_MINUTES);
  return Number.isInteger(value) && value >= 300 && value < 1440 ? value : 300;
}

export const earlierAllowed = (day: DraftRoadContext['day']) => day.day > 1 && day.arrival == null &&
  !day.departureKind && !day.fixed.length && day.sightseeingAllowed && day.vehicle === 'active' &&
  day.start > stayStartFloor() && !day.blockers.length;

function earlierContexts(target: StayTarget) {
  const { day, roads } = target.context;
  const variants: DraftRoadContext[] = [];
  if (!target.canStartEarlier || !earlierAllowed(day) || !roads) return variants;
  const floor = Math.max(stayStartFloor(), target.earliestStart ?? 300);
  for (let start = day.start - 30; start >= floor; start -= 30) {
    const lunch = requiresLunch({ isArrivalDay: false, isDepartureDay: false, arrivalSeconds: 0,
      routeStartSeconds: start * 60, routeEndSeconds: day.deadline * 60 });
    variants.push(dailyRoadEligibility({ ...day, start, lunch }, roads, undefined, false, true, true));
  }
  return variants;
}

// Recheck a single venue with exactly the same order, commitment, road and
// protected-arrival rules as the stay comparison. No movement or replacement.
export function individualStayFit(context: DraftRoadContext, policy: Policy, entranceId: number,
  deadlineMs?: number, options?: Pick<StaySearchOptions, 'maxChecks' | 'maxAssignments' | 'exploreEarlierStart'>): {
    checks: number; assignments: number; status: StayResult['status']; reason: string;
    detourMinutes?: number; detourKm?: number;
  } {
  const key = venueKey(entranceId);
  if (policy.controls.some(c => venueKey(c.id) === key) || policy.excluded.has(key)) {
    return { checks: 0, assignments: 0, status: 'unavailable', reason: 'This venue is already scheduled or explicitly excluded.' };
  }
  const stop = context.eligible.find(c => c.id === entranceId);
  const target = { context, allowed: [entranceId], canStartEarlier: earlierAllowed(context.day) };
  const { results, checks, assignments } = searchStay([target], policy, [key], { exploreEarlierStart: true, ...options, deadlineMs });
  const best = results[0];
  const reason = best.status === 'provisional' ? 'Fits individually with the saved visits and arrival margin.' :
    best.status === 'conditional' ? 'Requires an earlier pickup. Check driver and hotel availability.' :
    best.reasons.find(r => r.includes(' · ')) ?? best.reasons[0] ?? 'No verified fit for this day.';
  return { status: best.status, reason, checks, assignments,
    ...(stop && { detourMinutes: stop.detourMinutes, detourKm: stop.detourKm }) };
}

// Prefer a group that already passed the ordinary stay checks. Keep investigating
// lower priorities when a high-priority visit would make that group impossible.
// The result only controls button suggestions, never eligibility or approval.
export function recommendStay(targets: StayTarget[], policy: Policy, ranked: number[], deadlineMs: number) {
  const checks: (ReturnType<typeof individualStayFit> & { routeId: number; entranceId: number })[] = [];
  const costs = new Map<number,number>();
  let remainingChecks = 420, remainingAssignments = 256;
  const available = () => remainingChecks > 0 && remainingAssignments > 0 && Date.now() < deadlineMs;
  // Check ordinary fits across the list before spending the budget on earlier
  // starts for high priorities that cannot fit at the saved time.
  for (const id of ranked) {
    for (const target of targets) {
      const entranceId = target.allowed.find(value => venueKey(value) === id);
      if (entranceId === undefined || !available()) continue;
      const result = individualStayFit(target.context, policy, entranceId, deadlineMs,
        { maxChecks: remainingChecks, maxAssignments: remainingAssignments, exploreEarlierStart: false });
      checks.push({ routeId: target.context.day.routeId, entranceId, ...result });
      if (result.status === 'provisional') {
        const candidate = target.context.eligible.find(c => c.id === entranceId)!;
        const minutes = candidate.duration! + candidate.detourMinutes;
        costs.set(id, Math.min(costs.get(id) ?? Infinity, minutes));
      }
      remainingChecks -= result.checks;
      remainingAssignments -= result.assignments;
    }
  }
  const verified = [...costs.keys()];
  const grow = (order: number[], reserve: number) => {
    const selected = order.slice(0,1);
    for (const id of order.slice(1)) {
      if (selected.length === 5 || !available() || remainingChecks <= reserve || remainingAssignments <= reserve) break;
      const trial = searchStay(targets, policy, [...selected, id], { fullGroupOnly: true,
        maxChecks: Math.min(48, remainingChecks - reserve), maxAssignments: Math.min(24, remainingAssignments - reserve), deadlineMs });
      remainingChecks -= trial.checks;
      remainingAssignments -= trial.assignments;
      if (trial.results[0].status === 'provisional') selected.push(id);
    }
    return selected;
  };
  let group = grow(verified, Math.floor(Math.min(remainingChecks,remainingAssignments)/3));
  // A long first visit can block every other stop. Try the shorter measured
  // visits together too, preferring priority order when coverage is the same.
  if (group.length < Math.min(5,verified.length) && available()) {
    const compact = grow([...verified].sort((a,b) => costs.get(a)! - costs.get(b)!), 0);
    if (compact.length > group.length) group = compact;
  }
  for (const check of checks) {
    if (!available()) break;
    if (check.status !== 'no-fit') continue;
    const target = targets.find(t => t.context.day.routeId === check.routeId)!;
    if (!target.canStartEarlier) continue;
    const conditional = individualStayFit(target.context, policy, check.entranceId, deadlineMs,
      { maxChecks: remainingChecks, maxAssignments: remainingAssignments });
    remainingChecks -= conditional.checks;
    remainingAssignments -= conditional.assignments;
    if (conditional.status === 'conditional') Object.assign(check, conditional);
  }
  return { recommendedFitCount: group.length,
    recommendedIds: [...new Set([...group, ...verified, ...ranked])].slice(0, 5), checks };
}

/** All matrices are supplied once. A trial never calls routing, AI, persistence or approval. */
export function searchStay(targets: StayTarget[], policy: Policy, requested: number[], options: StaySearchOptions = {}) {
  const wanted = sorted(requested.map(venueKey));
  const occupied = new Set(policy.controls.map(c => venueKey(c.id)));
  const days = [...targets].sort((a, b) => a.context.day.day - b.context.day.day ||
    a.context.day.routeId - b.context.day.routeId);
  const byRoute = new Map(days.map(d => [d.context.day.routeId, d]));
  if (!wanted.length || wanted.length > 5 || duplicate(wanted) || byRoute.size !== days.length ||
      wanted.some(id => !Number.isSafeInteger(id) || id <= 0 || occupied.has(id) || policy.excluded.has(id))) {
    throw new BadRequestException('Choose one to five distinct new attractions in this stay.');
  }
  const flexible = policy.controls.filter(c => {
    const day = byRoute.get(c.route)?.context.day;
    return day && c.auto && !c.locked && !policy.excluded.has(venueKey(c.id)) &&
      ['whole-trip', 'auto', 'automatic'].includes(c.source) &&
      day.saved.stops.some(s => s.ref === 'h' + c.id && s.kind === 'visit') &&
      !day.fixed.some(s => s.id === c.id) &&
      policy.controls.filter(other => venueKey(other.id) === venueKey(c.id)).length === 1;
  });
  const release = options.allowedReleaseRowIds ?? [];
  if (duplicate(release) || release.some(id => !flexible.some(c => c.rowId === id))) {
    throw new BadRequestException('Only unlocked automatic visits in this stay may be replaced.');
  }
  const swaps = arrangementsEnabled();
  const allowed = (t: StayTarget) => t.context.roads && !t.context.day.blockers.length &&
    t.context.day.sightseeingAllowed && ['active', 'own'].includes(t.context.day.vehicle);
  const earlier = new Map<number, DraftRoadContext[]>();
  if (options.exploreEarlierStart) for (const target of days) {
    const variants = allowed(target) ? earlierContexts(target) : [];
    if (variants.length) earlier.set(target.context.day.routeId, variants);
  }
  const maxChecks = Math.max(0, Math.min(420, options.maxChecks ?? 420));
  const maxAssignments = Math.max(0, Math.min(256, options.maxAssignments ?? 256));
  const deadline = Math.min(Date.now() + 20_000, options.deadlineMs ?? Infinity);
  const memo = new Map<string, Part | undefined>();
  const results: StayResult[] = [];
  let checks = 0, assignments = 0;
  const groups = Array.from({ length: (1 << wanted.length) - 1 }, (_, i) =>
    wanted.filter((_, bit) => (i + 1) & (1 << bit))).sort((a, b) => b.length - a.length);

  if (options.fullGroupOnly) groups.length = 1;
  for (const [index, included] of groups.entries()) {
    const missing = wanted.filter(id => !included.includes(id));
    // Reserve trials for every remaining subset. The full group gets extra
    // capacity to investigate moves and conditional pickup changes.
    const remaining = groups.length - index;
    const weight = index === 0 ? 3 : 1;
    const share = (left: number) => Math.ceil(left * weight / (remaining - 1 + weight));
    const stopChecks = checks + share(maxChecks - checks);
    const stopAssignments = assignments + share(maxAssignments - assignments);
    let limited = Date.now() >= deadline, truncated = false, unavailable = false;
    const diagnostics = new Set<string>();
    const trial = (ctx: DraftRoadContext, added: number[], removed: number[]) => {
      const key = [ctx.day.routeId, ctx.day.start, added.join(','), removed.join(',')].join('/');
      if (memo.has(key)) return memo.get(key);
      if (checks >= stopChecks || Date.now() >= deadline) { limited = true; return; }
      const budget = { left: stopChecks - checks };
      const part = fitRequested(ctx, added, removed, [], policy, budget);
      checks = stopChecks - Math.max(0, budget.left);
      if (budget.left < 0) { limited = true; return; }
      if (part?.reorder) {
        // V1 can reorder any flexible stop. Here only known automatic visits
        // can be rearranged around one another. Fixed commitments stay fixed.
        const retained = ctx.day.saved.stops.filter(s => s.kind === 'visit' && !removed.includes(Number(s.ref.slice(1))));
        const after = part.validation.proposed!.stops.filter(s => retained.some(r => r.ref === s.ref));
        if (retained.some((s, i) => s.ref !== after[i]?.ref &&
          !flexible.some(c => c.route === ctx.day.routeId && 'h' + c.id === s.ref))) {
          memo.set(key, undefined);
          return;
        }
      }
      memo.set(key, part);
      return part;
    };

    const choices = included.map(id => days.flatMap(t => {
      const { day, roads, eligible, ineligible } = t.context;
      const entrance = t.allowed.find(value => venueKey(value) === id);
      if (entrance === undefined) return [];
      if (!roads) unavailable = true;
      const issue = ineligible.find(c => c.id === entrance);
      if (issue?.missingRoadLeg || issue && /road.*(unavailable|missing)|missing.*road/i.test(issue.reason)) unavailable = true;
      if (issue) diagnostics.add('Day ' + day.day + ' · ' + issue.name + ' — ' + issue.reason);
      if (day.blockers.length) diagnostics.add('Day ' + day.day + ' · ' + day.blockers.join(' '));
      return allowed(t) && eligible.some(c => c.id === entrance) ? [{ route: day.routeId, entrance }] : [];
    }));
    let normal: Winner | undefined, conditional: Winner | undefined;
    // Keep the least-impact choice and a distinct, nondominated travel alternative.
    // Compare only the changed distance and arrival impact, not arrival clock sums
    // that would penalize a schedule solely because it spans more days.
    const frontier: Winner[] = [];
    const dominates = (a: Winner, b: Winner) => a.score.every((value,i) => value <= b.score[i]);

    const attempt = (assignment: Assignment, early: boolean) => {
      const { moves, removed, visits } = assignment;
      assignments++;
      const parts: Part[] = [], starts: Start[] = [];
      for (const { context } of days) {
        const route = context.day.routeId;
        const added = sorted(visits.get(route) ?? []);
        const forced = sorted(flexible.filter(c => c.route === route &&
          (removed.includes(c.rowId) || moves.some(m => m.rowId === c.rowId))).map(c => c.id));
        if (!added.length && !forced.length) continue;
        let part = trial(context, added, forced);
        if (early && !part) for (const variant of earlier.get(route) ?? []) {
          if (limited) break;
          part = trial(variant, added, forced);
          if (part) { starts.push({ routeId: route, from: context.day.start, to: variant.day.start }); break; }
        }
        if (!part) return route;
        parts.push(part);
      }
      const score = [removed.length, moves.length, parts.filter(p => p.reorder).length,
        starts.reduce((n, s) => n + s.from - s.to, 0),
        parts.reduce((n, p) => n + p.removed.reduce((m, id) => m + 1 / (p.context.day.candidates.find(c => c.id === id)?.priority || 9999), 0), 0),
        parts.reduce((n, p) => n + p.validation.proposed!.road!.km - p.validation.saved.road!.km, 0),
        parts.reduce((n, p) => n + p.validation.proposed!.arrival - (p.context.day.saved.arrival ?? p.validation.policy.target), 0)];
      const candidate = { batch: { parts, release: sorted(removed) }, moves, starts, score };
      if (starts.length) {
        if (!conditional || better(score, conditional.score)) conditional = candidate;
      } else if (!frontier.some(w => dominates(w, candidate))) {
        for (let i = frontier.length - 1; i >= 0; i--) {
          if (dominates(candidate, frontier[i])) frontier.splice(i, 1);
        }
        frontier.push(candidate);
        if (!normal || better(score, normal.score)) normal = candidate;
      }
    };

    // Explore edits only on the date that failed. A move removes the exact
    // original row and adds the same entrance to one different eligible date.
    const work: Assignment[] = [];
    const queued = new Set<string>();
    const actionOrder = (a: Assignment, b: Assignment) =>
      a.removed.length - b.removed.length || a.moves.length - b.moves.length;
    const capacity = stopAssignments - assignments;
    const enqueue = (a: Assignment) => {
      const key = JSON.stringify([[...a.visits].sort(([a], [b]) => a - b).map(([r, ids]) => [r, sorted(ids)]),
        sorted(a.removed), a.moves.map(m => [m.rowId, m.toRouteId]).sort(([a], [b]) => a - b)]);
      if (queued.has(key)) return;
      if (work.length >= capacity) {
        truncated = true;
        if (actionOrder(a, work.at(-1)!) >= 0) return;
        work.pop();
      }
      work.push(a);
      work.sort(actionOrder);
      queued.add(key);
    };
    const shifts = index === 0 && earlier.size > 0;
    const tryChanges = (a: Assignment, route: number) => {
      if (!swaps) return;
      for (const c of flexible) {
        if (c.route !== route || a.moves.some(m => m.rowId === c.rowId) || a.removed.includes(c.rowId)) continue;
        if (options.allowProposedMoves) for (const t of days) {
          const to = t.context.day.routeId;
          if (to === route || !allowed(t) || !t.allowed.includes(c.id)) continue;
          if (!t.context.eligible.some(v => v.id === c.id) &&
            !(shifts && earlier.get(to)?.some(ctx => ctx.eligible.some(v => v.id === c.id)))) continue;
          const next = new Map(a.visits);
          next.set(to, [...(next.get(to) ?? []), c.id]);
          enqueue({ ...a, visits: next, moves: [...a.moves, { id: c.id, rowId: c.rowId, fromRouteId: route, toRouteId: to }] });
        }
        if (options.allowAutoReplacement && release.includes(c.rowId)) enqueue({ ...a, removed: [...a.removed, c.rowId] });
      }
    };
    const out = () => limited || assignments >= stopAssignments || Date.now() >= deadline;
    const edits = swaps && flexible.length > 0 && (options.allowProposedMoves || options.allowAutoReplacement && release.length > 0);
    // Avoid exhausting this group's entire share on plain allocations
    // before checking whether a move or shifted departure changes the answer.
    const plainEnd = assignments + Math.ceil(capacity / (1 + Number(!!edits) + Number(shifts)));
    for (const a of allocate(choices)) {
      if (out()) { limited = true; break; }
      if (!normal && assignments >= plainEnd) { truncated = true; break; }
      const failed = attempt(a, false);
      if (edits && !normal && failed !== undefined && !limited) tryChanges(a, failed);
    }
    if (shifts && !normal && !limited) {
      const possible = included.map((id, i) => [...choices[i], ...days.flatMap(t => {
        const route = t.context.day.routeId;
        const entrance = t.allowed.find(value => venueKey(value) === id);
        return entrance !== undefined && !choices[i].some(d => d.route === route) &&
          earlier.get(route)?.some(ctx => ctx.eligible.some(v => v.id === entrance)) ? [{ route, entrance }] : [];
      })]);
      const shiftEnd = work.length ? assignments + Math.ceil((stopAssignments - assignments) / 2) : stopAssignments;
      for (const a of allocate(possible)) {
        if (out()) { limited = true; break; }
        if (assignments >= shiftEnd) { truncated = true; break; }
        const failed = attempt(a, true);
        if (edits && failed !== undefined && !limited) tryChanges(a, failed);
      }
    }
    if (!normal && !limited && edits) {
      while (work.length) {
        const a = work.shift()!;
        if (normal && (a.removed.length > normal.batch.release.length ||
          a.removed.length === normal.batch.release.length && a.moves.length > normal.moves.length)) break;
        if (out()) { limited = true; break; }
        const failed = attempt(a, shifts);
        if (failed !== undefined && !limited) tryChanges(a, failed);
      }
    }

    limited ||= truncated;
    const add = (winner?: Winner, variant?: StayResult['variant']) => {
      const status = winner ? winner.starts.length ? 'conditional' : 'provisional' :
        limited ? 'limited' : unavailable ? 'unavailable' : 'no-fit';
      const reasons = winner ? [] : [...diagnostics];
      if (limited) reasons.unshift('Search limit reached. Some arrangements remain unchecked.');
      if (winner?.starts.length) reasons.push('Confirm driver and hotel availability, edit the pickup time and request a fresh review.');
      if (!winner && !limited && unavailable) reasons.unshift('Some driving legs could not be verified.');
      if (!winner && !limited && !unavailable && (!reasons.length || choices.every(c => c.length))) {
        reasons.unshift('No tested order fits the visits, opening hours, driving limits and arrival margin.');
      }
      results.push({ included, missing, status, reasons, limited, ...(variant && {variant}), batch: winner?.batch,
        moves: winner?.moves ?? [], starts: winner?.starts ?? [], removedRowIds: winner?.batch.release ?? [] });
    };
    if (normal || !conditional) add(normal);
    if (normal && !options.fullGroupOnly && frontier.length > 1) {
      const byTravel = [...frontier].sort((a,b) => a.score[5]-b.score[5] || a.score[6]-b.score[6]);
      const faster = frontier.reduce((a,b) => a.score[6] <= b.score[6] ? a : b);
      if (byTravel[0].score[5] < normal.score[5] - 0.01) add(byTravel[0], 'shorter-drive');
      else if (faster.score[6] < normal.score[6]) add(faster, 'earlier-arrival');
    }
    if (conditional && (!normal || conditional.batch.release.length < normal.batch.release.length ||
      (conditional.batch.release.length === normal.batch.release.length && conditional.moves.length < normal.moves.length))) {
      add(conditional);
    }
  }
  return { results, checks, assignments, limited: results.some(r => r.limited) };
}
