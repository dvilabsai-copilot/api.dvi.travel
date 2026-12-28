/**
 * Keep intercity candidates in route order while the source phase is active.
 * Source candidates must be tried first, but strict movement/destination
 * candidates must remain queued so they can be tried after the source phase.
 */
export function buildIntercityPhaseCandidateQueue<T>(
  candidates: T[],
  isSourcePhaseEligible: (candidate: T) => boolean,
  priorityCandidate?: T | null,
): T[] {
  const sourceCandidates = candidates.filter(isSourcePhaseEligible);
  const postSourceCandidates = candidates.filter((candidate) => !isSourcePhaseEligible(candidate));
  if (priorityCandidate && candidates.includes(priorityCandidate)) {
    return [
      priorityCandidate,
      ...sourceCandidates,
      ...postSourceCandidates.filter((candidate) => candidate !== priorityCandidate),
    ];
  }
  return [...sourceCandidates, ...postSourceCandidates];
}

export function shouldAdvanceToPostSourceCandidate<T>(
  candidates: T[],
  currentIndex: number,
  isSourcePhaseEligible: (candidate: T) => boolean,
  isAlreadyPlanned: (candidate: T) => boolean,
): boolean {
  return candidates.slice(currentIndex + 1).every((candidate) => {
    return isAlreadyPlanned(candidate) || !isSourcePhaseEligible(candidate);
  });
}

/** Automatic intercity visits follow the journey, not a global priority list. */
export const INTERCITY_SOURCE_CUTOFF_SECONDS = 13 * 60 * 60;
export type AutomaticIntercityPhase = 'source' | 'en_route' | 'destination';

type IntercityCandidate = {
  hotspot_ID: number;
  hotspot_priority?: number;
  hotspot_distance?: number;
  matched_bucket?: string;
  __bucket?: string;
};

export function classifyAutomaticIntercityPhase(input: {
  from: string;
  to: string;
  source: string;
  destination: string;
  matchesCity: (locations: string, city: string) => boolean;
  matchesCorridor: boolean;
  allowSource: boolean;
}): AutomaticIntercityPhase | null {
  const { from, to, source, destination, matchesCity, matchesCorridor, allowSource } = input;
  if (!from.trim() || !to.trim()) return null;
  // A directional mapping takes precedence over endpoint/local classification.
  if (matchesCorridor) return 'en_route';
  if (matchesCity(from, source) && matchesCity(to, source)) return allowSource ? 'source' : null;
  if (matchesCity(from, destination) && matchesCity(to, destination)) return 'destination';
  return null;
}

export function automaticIntercityPhaseRank(bucket: string | undefined): number {
  switch (String(bucket || '').toLowerCase()) {
    case 'source': case 'source_fallback': return 0;
    case 'en_route': case 'source_to_destination': return 1;
    case 'destination': case 'dest': return 2;
    default: return 3;
  }
}

export function orderAutomaticIntercityCandidates<T extends IntercityCandidate>(candidates: readonly T[]): T[] {
  const rank = (candidate: T) => automaticIntercityPhaseRank(candidate.matched_bucket || candidate.__bucket);
  const priority = (candidate: T) => {
    const p = Number(candidate.hotspot_priority);
    return Number.isFinite(p) && p > 0 ? p : Number.MAX_SAFE_INTEGER;
  };
  const distance = (candidate: T) => {
    const d = Number(candidate.hotspot_distance);
    return Number.isFinite(d) && d >= 0 ? d : Number.MAX_SAFE_INTEGER;
  };
  return [...candidates].sort((a, b) => {
    const phase = rank(a) - rank(b);
    if (phase) return phase;
    // Corridor distance is the existing coordinate-based distance from the route source;
    // visiting closer corridor stops first avoids priority-induced backtracking.
    return (rank(a) === 1 ? distance(a) - distance(b) : priority(a) - priority(b)) ||
      (rank(a) === 1 ? priority(a) - priority(b) : distance(a) - distance(b)) ||
      a.hotspot_ID - b.hotspot_ID;
  });
}

export function fitsIntercitySourceWindow(bucket: string | undefined, visitEndSeconds: number): boolean {
  return automaticIntercityPhaseRank(bucket) !== 0 ||
    (Number.isFinite(visitEndSeconds) && visitEndSeconds <= INTERCITY_SOURCE_CUTOFF_SECONDS);
}
