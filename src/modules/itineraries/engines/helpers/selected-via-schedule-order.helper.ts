/** Bounded, read-only scheduling search for user-selected Via Route hotspots.
 * The caller supplies its existing road-distance and operating-hour checks.
 * This helper never creates, deletes or persists timeline rows. */
export interface ViaSelectedCandidate { hotspot_ID: number }
export type ViaSelectedCheck<State> = {
  feasible: boolean;
  nextState?: State;
  reason?: string;
};

export async function chooseFeasibleViaSelectedOrder<
  Candidate extends ViaSelectedCandidate,
  State,
>(input: {
  candidates: Candidate[];
  initialState: State;
  evaluate: (candidate: Candidate, current: State) => Promise<ViaSelectedCheck<State>>;
  score?: (state: State) => number;
  maxEvaluations?: number;
  preferFeasiblePrefix?: boolean;
  priority?: (candidate: Candidate) => number;
}): Promise<{
  complete: boolean;
  ordered: Candidate[];
  evaluations: number;
  exhausted: boolean;
  rejectionReasons: string[];
}> {
  const candidates = input.candidates.slice();
  const requested = new Set<number>();
  for (const candidate of candidates) {
    const id = Number(candidate?.hotspot_ID || 0);
    if (!Number.isSafeInteger(id) || id <= 0 || requested.has(id)) {
      throw new Error('Via Route contains a duplicate or invalid selected hotspot ID.');
    }
    requested.add(id);
  }
  if (candidates.length < 2) {
    return { complete: true, ordered: candidates, evaluations: 0, exhausted: false, rejectionReasons: [] };
  }
  // Enough for at least one full greedy pass even with 25 candidates.
  const greedyChecks = candidates.length * (candidates.length + 1) / 2;
  const limit = Math.max(1, Math.min(400, Math.trunc(input.maxEvaluations ?? Math.max(48, greedyChecks + 56))));
  const errors = new Set<string>();
  let evaluations = 0;
  let completed: Candidate[] | null = null;
  const score = input.score ?? (() => 0);
  let best: Candidate[] = [];
  let bestCost = Number.POSITIVE_INFINITY;
  const priorityOf = (candidate: Candidate): number => {
    const value = Number(input.priority?.(candidate));
    return Number.isFinite(value) && value > 0 ? value : Number.MAX_SAFE_INTEGER;
  };
  // Count first, then prefer the subset with the stronger master priorities,
  // then earlier completion. Compare sorted priority vectors, not sums.
  const comparePriorities = (a: Candidate[], b: Candidate[]): number => {
    if (!input.preferFeasiblePrefix || !input.priority) return 0;
    const aa = a.map(priorityOf).sort((x, y) => x - y);
    const bb = b.map(priorityOf).sort((x, y) => x - y);
    for (let i = 0; i < Math.min(aa.length, bb.length); i++) {
      if (aa[i] !== bb[i]) return aa[i] - bb[i];
    }
    return 0;
  };
  const consider = (chosen: Candidate[], state: State): void => {
    const cost = score(state);
    const priorityOrder = comparePriorities(chosen, best);
    if (chosen.length > best.length || (chosen.length === best.length &&
        (priorityOrder < 0 || (priorityOrder === 0 && cost < bestCost)))) {
      best = chosen.slice();
      bestCost = cost;
    }
  };

  async function search(state: State, remaining: Candidate[], chosen: Candidate[]): Promise<void> {
    if (completed) return;
    // Record verified progress, including the exact evaluation limit.
    consider(chosen, state);
    // A complete path that uses the last allowed evaluation is still valid.
    if (remaining.length === 0) {
      completed = chosen.slice();
      return;
    }
    if (evaluations >= limit) return;
    const feasible: Array<{ candidate: Candidate; next: State; cost: number; index: number }> = [];
    for (let i = 0; i < remaining.length && evaluations < limit; i++) {
      const candidate = remaining[i];
      evaluations++;
      const result = await input.evaluate(candidate, state);
      if (result.feasible && result.nextState !== undefined) {
        if (input.preferFeasiblePrefix) consider([...chosen, candidate], result.nextState);
        feasible.push({ candidate, next: result.nextState, cost: score(result.nextState), index: i });
      } else if (errors.size < 12) {
        errors.add(`Hotspot ${candidate.hotspot_ID}: ${String(result.reason || 'cannot fit the available window')}`);
      }
    }
    // Explore earlier completion first. A closing-time-sensitive visit can be
    // considered first even when its master priority number is larger.
    feasible.sort((a, b) =>
      a.cost - b.cost ||
      (input.preferFeasiblePrefix && input.priority ? priorityOf(a.candidate) - priorityOf(b.candidate) : 0) || a.index - b.index);
    for (const option of feasible) {
      await search(
        option.next,
        remaining.filter(candidate => candidate.hotspot_ID !== option.candidate.hotspot_ID),
        [...chosen, option.candidate],
      );
      if (completed || evaluations >= limit) return;
    }
  }
  await search(input.initialState, candidates, []);
  const exhausted = completed === null && evaluations >= limit;
  if (exhausted) errors.add('Visit-order search budget exhausted; a feasible order has not been ruled out.');
  return {
    complete: completed !== null,
    ordered: completed ?? (input.preferFeasiblePrefix
      ? [...best, ...candidates.filter(candidate => !best.some(item => item.hotspot_ID === candidate.hotspot_ID))]
      : candidates),
    evaluations,
    exhausted,
    rejectionReasons: [...errors],
  };
}
