import { approvedWallClock, type ApprovedDay, type RebuildRows } from '../engines/helpers/approved-hotspot-rebuild';
import type { validateDailyDraft } from './daily-optimization-scheduler';
import type { DraftRoadContext } from './daily-optimization.types';

export type OptimizationTrigger = 'save' | 'hotel' | 'route' | 'reset' | 'manual' | 'improve';
export type OptimizationSource = 'ai' | 'reuse' | 'rules' | 'manual';
export type AutomaticApplyEvidence = {
  runId: number;
  trigger: OptimizationTrigger;
  source: OptimizationSource;
  requested: number[];
  apiRequests: number;
  baseline: string;
  owner?: string;
};

type Validation = ReturnType<typeof validateDailyDraft>;
type ValidatedDay = ApprovedDay & { validation: Validation; roads: DraftRoadContext };
export type AutomaticCandidateDay = { day: DraftRoadContext['day']; roads: DraftRoadContext; validation: Validation };
export type AutomaticCandidate = { source: OptimizationSource; days: AutomaticCandidateDay[]; issue: string | null };

export function selectAutomaticSightseeing(rules: AutomaticCandidate, candidate: AutomaticCandidate,
  baselineIssue: string | null, requested: number[]) {
  const beforeProposal = (entry: AutomaticCandidateDay): ValidatedDay => ({
    ...entry, proposed: entry.validation.proposed!, policy: entry.validation.policy, warnings: entry.validation.warnings,
  });
  let choice = candidate.issue ? rules : candidate;
  let reason = candidate.issue && !rules.issue ? 'DVi rules passed current validation. The other proposal did not.' : '';
  if (!rules.issue && !candidate.issue) {
    const against = (left: AutomaticCandidate, right: AutomaticCandidate) => left.days.map((entry, index) => {
      const day = beforeProposal(entry);
      const previous = right.days[index].validation.proposed!;
      return {
        ...day,
        day: { ...day.day, saved: { ...day.day.saved, stops: previous.stops.flatMap(({ kind, ...stop }) =>
          kind === 'end' ? [] : [{ ...stop, kind }]) } },
        validation: { ...day.validation, saved: { ...day.validation.saved, road: previous.road } },
      };
    });
    const prefersCandidate = compareSavedSightseeing(against(candidate, rules), requested);
    if (!prefersCandidate.improved &&
        (candidate.source === 'ai' || compareSavedSightseeing(against(rules, candidate), requested).improved)) {
      choice = rules;
      reason = 'DVi rules ranked at least as well as the other proposal.';
    } else if (prefersCandidate.improved) {
      reason = prefersCandidate.reason;
    }
  }
  if (choice.issue) return { winner: 'saved' as const, choice: null, blocked: Boolean(baselineIssue),
    reason: `No proposal passed current validation. ${baselineIssue ?? 'The saved itinerary passed current checks.'}` };
  const comparison = compareSavedSightseeing(choice.days.map(beforeProposal), requested);
  if (!baselineIssue && !comparison.improved) {
    return { winner: 'saved' as const, choice: null, blocked: false, reason: comparison.reason };
  }
  return { winner: choice.source, choice, blocked: false,
    reason: [reason, baselineIssue || comparison.reason].filter(Boolean).join(' ') };
}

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
export function compareSavedSightseeing(days: ValidatedDay[], requested: number[] = []) {
  const before = new Map<number, number>();
  const after = new Map<number, number>();
  const beforeIds = new Set<number>();
  const afterIds = new Set<number>();
  const beforeAliases = new Map<number, number>();
  const afterAliases = new Map<number, number>();
  const count = (map: Map<number, number>, id: number, priority: number) => {
    const rank = priority > 0 ? priority : Infinity;
    map.set(id, Math.min(rank, map.get(id) ?? Infinity));
  };
  for (const { day, proposed, roads } of days) {
    const eligible = new Map(roads.eligible.map(venue => [venue.id, venue]));
    const visitId = (ref: string) => /^h\d+$/.test(ref) ? Number(ref.slice(1)) : 0;
    for (const stop of day.saved.stops) {
      const venue = eligible.get(visitId(stop.ref));
      if (stop.kind !== 'visit' || !venue) continue;
      beforeIds.add(venue.id);
      count(before, venue.physicalVenueId ?? venue.id, venue.priority);
      if (venue.physicalVenueId !== undefined) {
        beforeAliases.set(venue.physicalVenueId, (beforeAliases.get(venue.physicalVenueId) ?? 0) + 1);
      }
    }
    for (const stop of proposed.stops) {
      const venue = stop.id === null ? undefined : eligible.get(stop.id);
      if (stop.kind !== 'visit' || !venue) continue;
      afterIds.add(venue.id);
      count(after, venue.physicalVenueId ?? venue.id, venue.priority);
      if (venue.physicalVenueId !== undefined) {
        afterAliases.set(venue.physicalVenueId, (afterAliases.get(venue.physicalVenueId) ?? 0) + 1);
      }
    }
  }
  const beforeRanks = [...before.values()], afterRanks = [...after.values()];
  const ranks = [...new Set([...beforeRanks, ...afterRanks])].sort((a, b) => a - b);
  for (const priority of ranks) {
    const difference = afterRanks.filter(rank => rank === priority).length - beforeRanks.filter(rank => rank === priority).length;
    if (difference) {
      const group = Number.isFinite(priority) ? `DVi priority ${priority}` : 'unranked';
      return { improved: difference > 0, reason: difference > 0
        ? `The proposal fits more ${group} visits.` : `The proposal fits fewer ${group} visits.` };
    }
  }
  if (requested.some(id => afterIds.has(id) && !beforeIds.has(id))) {
    return { improved: true, reason: 'The proposal fits a requested visit and keeps the same sightseeing priority coverage.' };
  }
  if ([...beforeAliases].some(([venue, count]) => count > 1 && afterAliases.get(venue) === 1)) {
    return { improved: true, reason: 'The proposal removes a duplicate physical attraction and keeps the same sightseeing priority coverage.' };
  }
  if (days.some(({ day, proposed, roads }) => {
    const eligibleRefs = new Set(roads.eligible.map(item => `h${item.id}`));
    return day.saved.stops.some(item => item.kind === 'visit' && !eligibleRefs.has(item.ref)) &&
      !proposed.stops.some(stop => stop.kind === 'visit' && !eligibleRefs.has(stop.ref));
  })) return { improved: true, reason: 'The proposal removes an ineligible visit and keeps the same sightseeing priority coverage.' };
  let minutes = 0, km = 0;
  for (const { proposed, validation } of days) {
    if (!proposed.road || !validation.saved.road) {
      return { improved: false, reason: 'The road estimates for the two schedules could not be compared.' };
    }
    minutes += proposed.road.minutes - validation.saved.road.minutes;
    km += proposed.road.km - validation.saved.road.km;
  }
  const improved = minutes < 0 || (minutes === 0 && km < 0);
  const reason = minutes < 0 ? 'The proposal keeps sightseeing priority coverage and reduces estimated driving time.' :
    minutes > 0 ? 'The proposal takes longer to drive with the same sightseeing priority coverage.' :
    km < 0 ? 'Estimated driving time ties and the proposal shortens the route.' :
    km > 0 ? 'Estimated driving time ties and the proposal increases driving distance.' :
    'The proposal ties the saved itinerary on sightseeing priority, driving time and distance.';
  return { improved, reason };
}

export function improvesSavedSightseeing(days: ValidatedDay[], requested: number[] = []) {
  return compareSavedSightseeing(days, requested).improved;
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
      const physical = day.candidates.find(venue => venue.id === id)?.physicalVenueId;
      const sameVenueKept = physical !== undefined && days.some(scope => scope.day.candidates.some(venue =>
        venue.id !== id && venue.physicalVenueId === physical && selected.has(venue.id)));
      const reason = type === 'omitted' ? eligibility?.reason ?? (sameVenueKept ? 'Another route record for this physical attraction was retained.' :
        'Outside the selected, validated DVi priority and timing schedule.') :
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
