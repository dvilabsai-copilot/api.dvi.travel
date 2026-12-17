import { planPass, type WholeTripDay, type WholeTripInput } from './whole-trip-optimizer';
import { validateDailyDraft } from './daily-optimization-scheduler';
import type { DraftRoadContext } from './daily-optimization.types';

type Validation = ReturnType<typeof validateDailyDraft>;
type Meal = { start: number; end: number; stop: string };
export type FlexibleMealDay = WholeTripDay & { meal?: Meal; start?: number };
const mealMinutes = 45;

function allowed({ context: { day }, protectedReason }: WholeTripInput) {
  return !protectedReason && day.day > 1 && day.lunch && !day.departureKind && !day.fixed.length && !day.vias.length &&
    !day.saved.stops.some(s => s.kind !== 'visit') && day.vehicle === 'active' && day.sightseeingAllowed;
}

/** Only for the separate, conditional comparison. The normal route keeps its saved start and lunch. */
export function flexibleMealContext(input: WholeTripInput): DraftRoadContext {
  const { context } = input;
  if (!allowed(input)) return context;
  const { day } = context;
  return { ...context, day: { ...day, lunch: false, start: day.start >= 540 ? day.start - 30 : day.start } };
}

/** Stationary meal at a routed visit, subject to venue and breakfast confirmation.
 * Always run again on the mapped route. No saved duration or road leg is shortened. */
export function insertMeal(context: DraftRoadContext, validation: Validation, window = { earliestLunch: 720, latestLunch: 900 }): { validation: Validation; meal: Meal } | null {
  const { proposed, policy } = validation;
  const { day } = context;
  if (day.lunch || day.day === 1 || day.departureKind || day.fixed.length || day.vias.length ||
      validation.blockers.length || validation.skipped.length || !proposed?.road || proposed.arrival > policy.target) return null;

  const venues = new Map(context.eligible.map(c => [c.id, c]));
  const options: { meal: Meal; validation: Validation; score: number }[] = [];
  for (const [i, visit] of proposed.stops.entries()) {
    if (visit.kind !== 'visit') continue;
    for (const before of [true, false]) {
      const start = Math.max(window.earliestLunch, before ? visit.arrive : visit.end);
      if (start > window.latestLunch) continue;
      const end = start + mealMinutes;
      const delay = Math.max(0, end - (before ? visit.start : proposed.stops[i + 1].departPrevious));
      const arrival = proposed.arrival + delay;
      if (arrival > policy.target) continue;
      const stops = proposed.stops.map((s, j) => {
        if (j < i || (j === i && !before)) return s;
        const leg = j === i ? s : { ...s, departPrevious: s.departPrevious + delay, arrive: s.arrive + delay };
        return { ...leg, start: s.start + delay, end: s.end + delay };
      });
      if (!stops.every(s => {
        if (s.kind === 'end') return true;
        const venue = venues.get(s.id!);
        return s.kind === 'visit' && venue && (venue.admissionStart == null || venue.admissionStart === s.start) &&
          venue.windows.some(w => s.start >= w.start && s.end <= w.end &&
            s.start <= (w.lastEntry ?? w.end) && (!w.fixed || s.start === w.start));
      })) continue;
      const waitingMinutes = Math.max(0, proposed.waitingMinutes + delay - mealMinutes);
      const unallocatedMinutes = policy.target - arrival;
      options.push({ meal: { start, end, stop: visit.name }, score: waitingMinutes + Math.abs(start - 780) / 4,
        validation: { ...validation, status: 'provisional', warnings: [...validation.warnings,
          'Confirm meal availability at the stop and the revised departure before changing this schedule.'],
          proposed: { ...proposed, arrival, stops, waitingMinutes, unallocatedMinutes, lunchMinutes: mealMinutes,
            freeMinutes: waitingMinutes + unallocatedMinutes, arrivalMarginMinutes: day.deadline - arrival } } });
    }
  }
  return options.sort((a,b) => a.score - b.score)[0] ?? null;
}

export function optimizeFlexibleMeals(inputs: WholeTripInput[], options: Parameters<typeof planPass>[1] = {},
  window = { earliestLunch: 720, latestLunch: 900 }): FlexibleMealDay[] {
  const contexts = inputs.map(flexibleMealContext);
  // Reserve a complete meal while searching. Reevaluate every winner with its actual target.
  const trials = planPass(inputs.map((input, i): WholeTripInput => {
    if (!allowed(input)) return { ...input, protectedReason: 'Keep the saved meal and transfer.' };
    const ctx = contexts[i];
    // A fast order may leave no stationary lunch interval. Keep looking at
    // alternative positions and paired moves instead of discarding the entire day.
    const checked = new Map<string,boolean>();
    return { ...input, context: { ...ctx, day: { ...ctx.day, deadline: ctx.day.deadline - mealMinutes } },
      checkInsertion(order) {
        const key = order.map(s => s.id).join();
        if (!checked.has(key)) checked.set(key, !!insertMeal(ctx,validateDailyDraft(ctx,order,undefined,true),window));
        return checked.get(key)!;
      } };
  }), options);
  const results: FlexibleMealDay[] = trials.map((trial, i) => {
    if (!trial.validation) return trial;
    const context = contexts[i];
    const fitted = insertMeal(context, validateDailyDraft(context, trial.order, undefined, true),window);
    if (!fitted) return { ...trial, validation: undefined, reason: 'No verified meal window at a scheduled stop.' };
    return { ...trial, ...fitted, start: context.day.start };
  });

  // A move is indivisible. If one half lost its meal window, withdraw both halves.
  const originals = inputs.map(({ context }) => context.day.saved.stops.filter(s => s.kind === 'visit')
    .map(s => Number(s.ref.slice(1))));
  const rejected = new Set<number>();
  for (const [i, ids] of originals.entries()) {
    for (const id of ids) {
      if (trials[i].order.some(s => s.id === id)) continue;
      const j = trials.findIndex(candidate => candidate.order.some(s => s.id === id));
      if (!results[i].validation || !results[j]?.validation) {
        rejected.add(i);
        if (j >= 0) rejected.add(j);
      }
    }
  }
  return results.map((result, i) => rejected.has(i) || (trials[i].validation && !result.validation)
    ? { day: result.day, order: originals[i].map(id => ({ id, preference: null })),
      reason: 'The linked schedule cannot preserve a complete lunch break.' }
    : result);
}
