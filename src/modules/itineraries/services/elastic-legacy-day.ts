import { admissionUnconfirmed, dailyRoadEligibility, validateDailyDraft } from './daily-optimization-scheduler';
import { venueRef, type DraftRoadContext } from './daily-optimization.types';
import { elasticAtBounds, elasticDayVariant, type ElasticPart } from './elastic-policy';

type LegacyVisit = { rowId: number; id: number };

/** The caller must resolve every row against the current legacy visit policy. */
export function legacyChangeDay(context: DraftRoadContext, retime: LegacyVisit[], remove: LegacyVisit[]) {
  const { day } = context;
  const changed = new Set([...retime, ...remove].map(visit => visit.id));
  const durations = new Map(retime.map(visit => {
    const stop = day.fixed.find(item => item.id === visit.id);
    return [visit.id, stop ? stop.end - stop.start : 0];
  }));
  if (changed.size !== retime.length + remove.length || [...changed].some(id =>
    !day.fixed.some(stop => stop.id === id) || !day.candidates.some(venue => venue.id === id &&
      !venue.bookedAdmission && !venue.routingHold && (!durations.has(id) || !admissionUnconfirmed(venue))))) return;
  const refs = new Set([...changed].map(venueRef));
  return {
    ...day,
    fixed: day.fixed.filter(stop => !changed.has(stop.id)),
    // Keep the actual saved road path as the comparison baseline.
    saved: { ...day.saved, stops: day.saved.stops.map(stop => refs.has(stop.ref)
      ? { ...stop, kind: 'visit' as const } : stop) },
    candidates: day.candidates.map(venue => durations.has(venue.id) ? { ...venue, duration: durations.get(venue.id)! } : venue),
  };
}

function* combinations<T>(values: T[], size: number, from = 0): Generator<T[]> {
  if (!size) { yield []; return; }
  for (let i = from; i <= values.length - size; i++) {
    for (const rest of combinations(values, size - 1, i + 1)) yield [values[i], ...rest];
  }
}

function* orders(ids: number[]): Generator<number[]> {
  if (ids.length < 2) { yield ids; return; }
  for (const id of ids) for (const rest of orders(ids.filter(other => other !== id))) yield [id, ...rest];
}

export function searchLegacyDay({ context, visits, manual, start, cutoff, maxKm, deadline, maxChecks, keepAll, accepts, inOrder }: {
  context: DraftRoadContext; visits: LegacyVisit[]; manual: number[]; start: number; cutoff: number;
  maxKm: number; deadline: number; maxChecks: number; keepAll: boolean;
  accepts: (part: ElasticPart) => boolean; inOrder: (order: number[]) => boolean;
}) {
  const { day, roads } = context;
  const mandatory = day.fixed.filter(stop => day.candidates.some(venue => venue.id === stop.id && admissionUnconfirmed(venue)));
  const pending = visits.filter(visit => mandatory.some(stop => stop.id === visit.id));
  const flexible = visits.filter(visit => !pending.includes(visit));
  let checks = 0;
  const exhausted = () => Date.now() >= deadline || ++checks > maxChecks;
  if (!roads || !manual.length || pending.length !== mandatory.length || (pending.length && keepAll)) return { checks };
  const reserve = new Set(manual);
  // First minimize removals, then minimize saved times changed. Finish the tier before claiming the best route.
  for (let removes = 0; removes <= (keepAll ? 0 : flexible.length); removes++) {
    for (let moves = 0; moves <= flexible.length - removes; moves++) {
      let best: { part: ElasticPart; retime: LegacyVisit[]; remove: LegacyVisit[]; arrival: number; km: number } | undefined;
      for (const removed of combinations(flexible, removes)) {
        const remove = [...pending, ...removed];
        for (const retime of combinations(flexible.filter(visit => !removed.includes(visit)), moves)) {
          if (exhausted()) return { checks, limited: true };
          const changed = legacyChangeDay(context, retime, remove);
          if (!changed) continue;
          const variant = dailyRoadEligibility(elasticDayVariant(changed, start, cutoff), roads, undefined, false, true, true, reserve);
          const wanted = [...manual, ...retime.map(visit => visit.id)];
          if (wanted.some(id => !variant.eligible.some(venue => venue.id === id)) ||
            validateDailyDraft(variant, [], reserve).blockers.length) continue;
          for (const ordered of orders(wanted)) {
            if (exhausted()) return { checks, limited: true };
            if (!inOrder(ordered)) continue;
            const evaluated = elasticAtBounds(variant, changed, ordered, manual, manual,
              { earliest: start, exactStart: start, latest: cutoff }, maxKm, false, deadline);
            if (evaluated.status === 'limited') return { checks, limited: true };
            if (evaluated.status !== 'fit') continue;
            const { data: part, km } = evaluated.value;
            const proposed = part.validation.proposed!;
            if (!accepts(part) || retime.some(visit => proposed.stops.find(stop => stop.id === visit.id)?.start ===
              day.fixed.find(stop => stop.id === visit.id)?.start)) continue;
            if (!best || proposed.arrival < best.arrival || (proposed.arrival === best.arrival && km < best.km)) {
              best = { part, retime, remove, arrival: proposed.arrival, km };
            }
          }
        }
      }
      if (best) return { checks, best };
    }
  }
  return { checks };
}
