import { approvedWallClock, type ApprovedDay, type RebuildRows } from '../engines/helpers/approved-hotspot-rebuild';
import type { validateDailyDraft } from './daily-optimization-scheduler';
import type { DraftRoadContext } from './daily-optimization.types';

export type OptimizationTrigger = 'save' | 'hotel' | 'route' | 'reset' | 'manual';
export type OptimizationSource = 'ai' | 'reuse' | 'rules' | 'manual';
export type AutomaticApplyEvidence = {
  runId: number;
  trigger: OptimizationTrigger;
  source: OptimizationSource;
  requested: number[];
  apiRequests: number;
  baseline: string;
};

type ValidatedDay = ApprovedDay & { validation: ReturnType<typeof validateDailyDraft>; roads: DraftRoadContext };

export function sightseeingOrderChanged(before: { id: number | null; position: number }[],
  after: { id: number | null; position: number }[], id: number) {
  const previous = before.find(stop => stop.id === id);
  const current = after.find(stop => stop.id === id);
  if (!previous || !current) return false;
  const positions = new Map(after.filter(stop => stop.id !== null).map(stop => [stop.id, stop.position]));
  return before.some(stop => {
    const position = positions.get(stop.id);
    return stop.id !== null && stop.id !== id && position !== undefined &&
      (stop.position < previous.position) !== (position < current.position);
  });
}

/** Compare feasible master priorities before comparing travel on the same matrix. */
export function improvesSavedSightseeing(days: ValidatedDay[], requested: number[] = []) {
  const before = new Map<number, Set<number>>();
  const after = new Map<number, Set<number>>();
  const count = (map: Map<number, Set<number>>, id: number, priority: number) => {
    const rank = priority > 0 ? priority : Infinity;
    const ids = map.get(rank) ?? new Set<number>();
    ids.add(id);
    map.set(rank, ids);
  };
  for (const { day, proposed, roads } of days) {
    const eligible = new Map(roads.eligible.map(venue => [venue.id, venue]));
    const visitId = (ref: string) => /^h\d+$/.test(ref) ? Number(ref.slice(1)) : 0;
    for (const stop of day.saved.stops) {
      const venue = eligible.get(visitId(stop.ref));
      if (stop.kind === 'visit' && venue) count(before, venue.id, venue.priority);
    }
    for (const stop of proposed.stops) {
      const venue = stop.id === null ? undefined : eligible.get(stop.id);
      if (stop.kind === 'visit' && venue) count(after, venue.id, venue.priority);
    }
  }
  const ranks = [...new Set([...before.keys(), ...after.keys()])].sort((a, b) => a - b);
  for (const priority of ranks) {
    const difference = (after.get(priority)?.size ?? 0) - (before.get(priority)?.size ?? 0);
    if (difference) return difference > 0;
  }
  if (requested.some(id => [...after.values()].some(ids => ids.has(id)) &&
      ![...before.values()].some(ids => ids.has(id)))) return true;
  if (days.some(({ day, proposed, roads }) => {
    const eligibleRefs = new Set(roads.eligible.map(item => `h${item.id}`));
    return day.saved.stops.some(item => item.kind === 'visit' && !eligibleRefs.has(item.ref)) &&
      !proposed.stops.some(stop => stop.kind === 'visit' && !eligibleRefs.has(stop.ref));
  })) return true;
  let minutes = 0, km = 0;
  for (const { proposed, validation } of days) {
    if (!proposed.road || !validation.saved.road) return false;
    minutes += proposed.road.minutes - validation.saved.road.minutes;
    km += proposed.road.km - validation.saved.road.km;
  }
  return minutes < 0 || (minutes === 0 && km < 0);
}

export function automaticDecisionDays(before: RebuildRows, after: RebuildRows, days: ValidatedDay[], applied: boolean, requested: number[]) {
  const schedule = (rows: RebuildRows, { day }: ValidatedDay) => {
    const venues = new Map(day.candidates.map(venue => [venue.id, venue]));
    return rows.timeline.filter(row => row.itinerary_route_ID === day.routeId && row.status === 1 && row.deleted === 0)
      .sort((a, b) => a.hotspot_order! - b.hotspot_order!)
      .map((row, index) => {
        const id = row.item_type === 4 ? row.hotspot_ID : null;
        const venue = id ? venues.get(id) : undefined;
        const kind = id ? 'visit' : row.allow_via_route ? 'required via' : row.item_type === 6 ? 'hotel arrival' :
          row.item_type === 7 ? 'departure transfer' : row.item_type === 5 ? 'hotel transfer' :
            row.item_type === 3 && !row.allow_break_hours ? 'drive' : 'break';
        return { id, position: index + 1, kind, name: venue?.name ?? day.saved.stops.find(stop => stop.ref === `h${id}`)?.name ??
          row.via_location_name ?? (id ? `Hotspot #${id}` : kind),
          priority: venue?.priority || null, fixed: Boolean(id && day.fixed.some(stop => stop.id === id)),
          start: row.hotspot_start_time ? approvedWallClock(row.hotspot_start_time) : null,
          end: row.hotspot_end_time ? approvedWallClock(row.hotspot_end_time) : null };
      });
  };
  const result = days.map(entry => ({ day: entry.day.day, date: entry.day.date,
    before: schedule(before, entry), after: schedule(after, entry) }));
  const occurrences = (id: number, side: 'before' | 'after') => result.flatMap(day => day[side]
    .filter(stop => stop.id === id).map(stop => ({ day: day.day, ...stop })));
  return result.map((saved, index) => {
    const { day, roads, validation, policy, proposed, warnings } = days[index];
    const selected = new Set(result.flatMap(scope => scope.after.flatMap(stop => stop.id ?? [])));
    const changes = [...new Set([...saved.before, ...saved.after].flatMap(stop => stop.id ?? []))].flatMap(id => {
      const previous = occurrences(id, 'before');
      const next = occurrences(id, 'after');
      const old = previous.find(item => item.day === day.day) ?? (previous.length === 1 ? previous[0] : undefined);
      const current = next.find(item => item.day === day.day) ?? (next.length === 1 ? next[0] : undefined);
      const retimed = old && current && (old.start !== current.start || old.end !== current.end);
      if (old && current && old.day === current.day && !retimed && !sightseeingOrderChanged(saved.before, saved.after, id)) return [];
      const eligibility = roads.ineligible.find(item => item.id === id);
      const type = !old ? 'added' : !current ? 'omitted' : old.day !== current.day ? 'moved' : retimed ? 'retimed' : 'reordered';
      const reason = type === 'omitted' ? eligibility?.reason ?? 'Outside the selected, validated DVi priority and timing schedule.' :
        type === 'added' && requested.includes(id) ? 'Requested visit fits the validated schedule.' :
          type === 'added' ? 'Eligible DVi visit fits the priority and timing schedule.' :
            'Scheduled with the selected visits, opening windows and arrival cutoff.';
      return [{ id, name: (current ?? old)!.name, type, reason, previous: old ?? null, current: current ?? null }];
    });
    return { ...saved, changes, requested: requested.map(id => ({ id, scheduled: selected.has(id) })),
      excluded: roads.ineligible.filter(item => !selected.has(item.id)).map(({ id, name, reason }) => ({ id, name, reason })),
      blockers: validation.blockers, warnings, cutoff: policy.target,
      travel: applied && validation.saved.road && proposed.road ? {
        before: validation.saved.road, after: proposed.road, basis: 'Same current directional road matrix',
      } : null };
  });
}

export type AutomaticDecisionDay = ReturnType<typeof automaticDecisionDays>[number];
