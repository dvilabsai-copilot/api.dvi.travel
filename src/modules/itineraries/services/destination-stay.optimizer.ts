import { createDailyScheduleEvaluator, validateDailyDraft } from './daily-optimization-scheduler';
import { visitsRepeatVenue } from './sightseeing-venue-identity';
import { MAX_DRAFT_STOPS, type DraftRoadContext, type DraftStop } from './daily-optimization.types';

export type StayPreference = 'general' | 'family' | 'pilgrimage' | 'heritage' | 'adventure';
export type StayRating = { id: number; rank: number; importance: number; classification: 'essential' | 'recommended' | 'optional';
  preference: DraftStop['preference']; family: number; pilgrimage: number; heritage: number; adventure: number;
  categories: string[]; cluster: string; suggestedMinutes: number | null; admission: 'unknown' | 'walk-in' | 'reservation';
  confidence: number; reason: string; warnings: string[] };
const number = (name: string, fallback: number) => {
  const value = process.env[`DVI_STAY_${name}`];
  return value && /^\d{1,2}(?:\.\d{1,2})?$/.test(value) ? Number(value) : fallback;
};
export function stayScoringPolicy() {
  return { beam: Math.max(2, Math.min(28, Math.floor(number('BEAM', 12)))), drive: number('DRIVE_WEIGHT', 0.75),
    distance: number('DISTANCE_WEIGHT', 0.35), wait: number('WAIT_WEIGHT', 0.2),
    fallback: number('FALLBACK_WEIGHT', 10), recovery: number('RECOVERY_MIN', 15), profile: number('PROFILE_WEIGHT', 0.4) };
}

type Input = { days: DraftRoadContext[]; ratings: StayRating[]; preference: StayPreference; required: number[]; mustVisit?: number[];
  templateSeeds?: DraftStop[][][] };
type Schedule = ReturnType<ReturnType<typeof createDailyScheduleEvaluator>>;
type Option = { orders: DraftStop[][]; schedules: Schedule[]; key: string; score: number[] };

const masterPriority = (priority: number) => priority > 0 ? priority : Infinity;

function optionsForStay({ days, ratings, preference, required, mustVisit = [], templateSeeds = [] }: Input) {
  const weights = stayScoringPolicy();
  const rated = new Map(ratings.map(item => [item.id, item]));
  const essential = new Set(mustVisit);
  const protectedIds = new Set([...required, ...essential]);
  const fixedIds = new Set(days.flatMap(context => context.day.fixed.map(stop => stop.id)));
  const catalogue = new Map(days.flatMap(context => context.day.candidates.map(venue => [venue.id, venue] as const)));
  const occupiedVenues = [...fixedIds, ...required].flatMap(id => catalogue.get(id)?.physicalVenueId ?? []);
  const markets = days.map(context => new Map(context.eligible.map(stop => [stop.id, stop])));
  const priorities = [...new Set(days.flatMap(context => context.eligible.map(stop => masterPriority(stop.priority))))]
    .sort((a, b) => a - b);
  const fitters = days.map(day => createDailyScheduleEvaluator(day, protectedIds));
  const caches = days.map(() => new Map<string, Schedule>());
  const direct = days.map(day => validateDailyDraft(day, []).direct);
  const keyOf = (stops: DraftStop[]) => stops.map(stop => `${stop.id}:${stop.preference ?? ''}`).join(',');
  const fit = (index: number, stops: DraftStop[]) => {
    const key = keyOf(stops);
    if (!caches[index].has(key)) caches[index].set(key, fitters[index](stops));
    return caches[index].get(key) ?? null;
  };
  function evaluate(orders: DraftStop[][], supplied?: Schedule[]): Option | null {
    if (visitsRepeatVenue(orders.flatMap(order => order.map(stop => stop.id)), catalogue, occupiedVenues)) return null;
    const schedules = supplied ?? orders.map((stops, index) => fit(index, stops));
    const selected = new Set(fixedIds);
    const coverage = new Map<number, number>();
    let fitToPreference = 0;
    let totalDrive = 0;
    let totalKm = 0;
    let totalWaiting = 0;
    let totalFallbacks = 0;
    let recoveryShortfall = 0;
    let arrivalSlack = 0;
    for (const [index, order] of orders.entries()) {
      const schedule = schedules[index];
      if (!schedule) {
        if (order.length) return null;
        continue;
      }
      const optionalCount = order.filter(stop => !protectedIds.has(stop.id)).length;
      // The daily feasibility check already preserves the hotel or terminal margin.
      recoveryShortfall += Math.max(0, Math.max(0, optionalCount - 3) * weights.recovery - schedule.freeMinutes);
      totalDrive += Math.max(0, schedule.bufferedDriveMinutes - (direct[index]?.bufferedDriveMinutes ?? 0));
      totalKm += Math.max(0, (schedule.road?.km ?? 0) - (direct[index]?.km ?? 0));
      totalWaiting += schedule.waitingMinutes;
      totalFallbacks += schedule.fallbacks;
      arrivalSlack += schedule.arrivalMarginMinutes;
      for (const stop of order) {
        if (selected.has(stop.id)) return null;
        selected.add(stop.id);
        const candidate = markets[index].get(stop.id);
        if (!candidate) return null;
        const priority = masterPriority(candidate.priority);
        coverage.set(priority, (coverage.get(priority) ?? 0) + 1);
        const context = rated.get(stop.id);
        if (context && preference !== 'general') fitToPreference += context[preference] * weights.profile;
      }
    }
    const utility = fitToPreference - totalDrive * weights.drive - totalKm * weights.distance - (totalWaiting + recoveryShortfall) * weights.wait - totalFallbacks * weights.fallback;
    return { orders, schedules, key: orders.map(keyOf).join('|'), score: [[...protectedIds].filter(id => selected.has(id)).length,
      ...priorities.map(priority => coverage.get(priority) ?? 0), Math.round(utility * 100), -totalDrive, -Math.round(totalKm * 10), arrivalSlack] };
  }
  const compare = (a: Option, b: Option) => {
    for (let index = 0; index < a.score.length; index++) if (b.score[index] !== a.score[index]) return b.score[index] - a.score[index];
    return a.key.localeCompare(b.key, 'en');
  };
  const empty = evaluate(days.map(() => []))!;
  const feasibleSeeds = templateSeeds.flatMap(order => evaluate(order) ?? []);
  let winner = [empty, ...feasibleSeeds].sort(compare)[0];
  let frontier = [empty];
  const alternate = new Map<string, Option>();
  let evaluated = 0;
  for (let step = 0; step < Math.min(48, days.length * MAX_DRAFT_STOPS) && frontier.length; step++) {
    const next = new Map<string, Option>();
    for (const option of frontier) {
      const already = new Set([...fixedIds, ...option.orders.flatMap(stops => stops.map(stop => stop.id))]);
      for (const [index, order] of option.orders.entries()) {
        if (!option.schedules[index] || order.length >= MAX_DRAFT_STOPS) continue;
        for (const candidate of markets[index].values()) {
          if (already.has(candidate.id)) continue;
          const stop = { id: candidate.id, preference: rated.get(candidate.id)?.preference ?? candidate.preference };
          for (let pos = 0; pos <= order.length; pos++) {
            const insert = [...order.slice(0, pos), stop, ...order.slice(pos)];
            const planned = fit(index, insert);
            if (!planned) continue;
            const orders = option.orders.map((value, day) => day === index ? insert : value);
            const key = orders.map(keyOf).join('|');
            if (next.has(key)) continue;
            const candidatePlan = evaluate(orders, option.schedules.map((value, day) => day === index ? planned : value));
            evaluated++;
            if (candidatePlan) next.set(key, candidatePlan);
          }
        }
      }
    }
    // Preserve different allocations rather than letting permutations of one visit set occupy the beam.
    const seen = new Map<string, number>();
    frontier = [];
    for (const option of [...next.values()].sort(compare)) {
      const allocation = option.orders.map(order => order.map(stop => stop.id).sort((a, b) => a - b).join(',')).join('|');
      const count = seen.get(allocation) ?? 0;
      if (count >= 2) continue;
      seen.set(allocation, count + 1);
      frontier.push(option);
      if (frontier.length >= weights.beam) break;
    }
    for (const option of frontier.slice(0, 2)) alternate.set(option.key, option);
    if (frontier[0] && compare(frontier[0], winner) < 0) winner = frontier[0];
  }

  const runner = [...alternate.values(), ...feasibleSeeds].filter(option => option.key !== winner.key).sort(compare)[0];
  return { winner, runner, evaluated, essential, protectedIds, fixedIds, fit, weights };
}

export function planDestinationStay(input: Input, manualOrders?: DraftStop[][]) {
  const { days, ratings, required, mustVisit = [] } = input;
  const search = manualOrders ? null : optionsForStay(input);
  const reserved = search?.protectedIds ?? new Set([...required, ...mustVisit]);
  const order = manualOrders ?? search!.winner.orders;
  const results = days.map((context, index) => {
    const validation = validateDailyDraft(context, order[index], reserved);
    return { day: context.day.day, date: context.day.date, route: context.day.route, start: context.day.start,
      deadline: context.day.deadline, lunch: context.day.lunch, vehicle: context.day.vehicle,
      endpoints: context.day.points.filter(point => point.ref === 'start' || point.ref === 'end'),
      vias: context.day.vias, fixed: context.day.fixed, eligible: context.eligible.map(({ id, name, duration, windows, preference, priority, hours }) =>
        ({ id, name, duration, windows, preference, priority, hours })), validation };
  });
  const placed = results.flatMap(result => result.validation.proposed?.stops.flatMap(stop => stop.id === null ? [] : [stop.id]) ?? []);
  const selected = new Set(placed);
  const essentials = [...(search?.essential ?? new Set(mustVisit))];
  const all = new Map(days.flatMap(context => context.day.candidates.map(candidate => [candidate.id, candidate] as const)));
  const scopeIds = [...new Set([...reserved, ...all.keys()])];
  const omissions = scopeIds.filter(id => !selected.has(id)).map(id => {
    const feasibleAlone = search ? days.some((context, index) => Boolean(search.fit(index,
      [{ id, preference: ratings.find(item => item.id === id)?.preference ?? null }]))) : null;
    const reasons = [...new Set(days.flatMap(context => context.ineligible.filter(item => item.id === id).map(item => item.reason)))];
    return { id, name: all.get(id)?.name ?? `Hotspot ${id}`, priority: all.get(id)?.priority ?? null,
      required: required.includes(id), essential: essentials.includes(id),
      reason: all.get(id)?.physicalVenueId !== undefined && [...selected].some(other =>
        all.get(other)?.physicalVenueId === all.get(id)?.physicalVenueId) ? 'Another route record for this physical attraction is already scheduled.' :
        feasibleAlone ? 'A standalone visit fits. The selected combination protects mandatory visits and ranks higher on DVi priority or route fit.' :
        reasons.length ? reasons.join(' ') : 'No feasible full visit was found within the available route, opening windows and commitments.' };
  });
  const totals = results.reduce((sum, result) => {
    const { proposed, saved } = result.validation;
    return { km: sum.km + (proposed?.road?.km ?? 0), savedKm: sum.savedKm + (saved.road?.km ?? 0),
      savedRoadDays: sum.savedRoadDays + Number(Boolean(saved.road)), proposedRoadDays: sum.proposedRoadDays + Number(Boolean(proposed?.road)),
      savedDrive: sum.savedDrive + (saved.scheduledDriveMinutes ?? 0),
      drive: sum.drive + (proposed?.bufferedDriveMinutes ?? 0), waiting: sum.waiting + (proposed?.waitingMinutes ?? 0),
      sightseeing: sum.sightseeing + (proposed?.sightseeingMinutes ?? 0),
      fallbacks: sum.fallbacks + (proposed?.stops.filter(stop => stop.fallback).length ?? 0) };
  }, { km: 0, savedKm: 0, savedRoadDays: 0, proposedRoadDays: 0, savedDrive: 0, drive: 0, waiting: 0, sightseeing: 0, fallbacks: 0 });
  return { days: results, totals: { ...totals, km: Math.round(totals.km * 10) / 10, savedKm: Math.round(totals.savedKm * 10) / 10 },
    windowReservations: results.flatMap(day => day.validation.proposed?.stops.filter(stop => stop.id && reserved.has(stop.id))
      .map(stop => ({ id: stop.id!, name: stop.name, day: day.day, start: stop.start, end: stop.end, fallback: stop.fallback })) ?? []),
    required: { covered: required.filter(id => selected.has(id)), missing: required.filter(id => !selected.has(id)) },
    essential: { covered: essentials.filter(id => selected.has(id)), missing: essentials.filter(id => !selected.has(id)) },
    duplicates: [...selected].filter(id => placed.filter(visit => visit === id).length > 1), omissions,
    search: search && { evaluated: search.evaluated, selectedScore: search.winner.score, alternativeScore: search.runner?.score ?? null,
      policy: search.weights, scoreOrder: ['mandatory coverage', 'DVi master priority coverage', 'customer timing and route fit', 'less driving', 'less distance', 'arrival slack'] } };
}
