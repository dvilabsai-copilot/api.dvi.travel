import type { PrismaService } from '../../../prisma.service';
import type { DraftRoadContext } from './daily-optimization.types';
import type { validateDailyDraft } from './daily-optimization-scheduler';
import type { AutomaticDecisionDay, OptimizationSource } from './itinerary-optimization-evidence';

type Validation = ReturnType<typeof validateDailyDraft>;
type Proposal = Validation['proposed'];
type Road = NonNullable<Proposal>['road'];
type StoredDay = { day: number; proposed: Proposal; savedRoad?: Road; rules?: Proposal; candidate?: Proposal };
type Decision = { id: number; saved: boolean; rolledBack: boolean; draft?: { kind: 'daily' | 'stay'; id: number };
  days: AutomaticDecisionDay[]; comparison?: { reason: string; days: StoredDay[]; winner?: OptimizationSource | 'saved';
    candidateSource?: OptimizationSource; baselineIssue?: string | null; rulesIssue?: string | null; candidateIssue?: string | null } };
type DraftDay = { day: number; validation: Validation };
type StayDraft = { days: DraftDay[]; rulesProposal?: StoredDay[] };
type DailyDraft = { validation: Validation; rulesProposal?: Proposal };
type Stop = { id: number | null; name: string; kind: string; start: number | null; end: number | null;
  priority: number | null; fixed: boolean };
type Timeline = { stops: (Stop & { windows?: { start: number; end: number }[] })[]; road: Road };

function timeline(stops: Stop[], road: Road, context?: DraftRoadContext): Timeline {
  const venues = new Map(context?.day?.candidates.map(venue => [venue.id, venue]) ?? []);
  return { road, stops: stops.slice().sort((a, b) => (a.start ?? Infinity) - (b.start ?? Infinity) ||
    (a.end ?? Infinity) - (b.end ?? Infinity)).map(({ id, name, kind, start, end, priority, fixed }) => ({
    id, name, kind, start, end, priority, fixed, windows: id ? venues.get(id)?.windows?.map(({ start, end }) => ({ start, end })) : undefined,
  })) };
}

function proposedTimeline(proposed: NonNullable<Proposal>, context?: DraftRoadContext, saved: Stop[] = []): Timeline {
  const candidates = new Map(context?.day?.candidates.map(venue => [venue.id, venue]) ?? []);
  const stops: Stop[] = proposed.stops.flatMap(stop => {
    const leg = { id: null, name: `Travel to ${stop.name}`, kind: 'drive', start: stop.departPrevious, end: stop.arrive,
      priority: null, fixed: false };
    return [...(stop.arrive > stop.departPrevious ? [leg] : []), {
      id: stop.id, name: stop.name, kind: stop.kind, start: stop.start, end: stop.end,
      priority: candidates.get(stop.id ?? 0)?.priority ?? null, fixed: stop.kind === 'fixed',
    }];
  });
  if (!stops.some(stop => stop.kind === 'lunch') && proposed.lunchMinutes > 0) {
    const lunch = saved.find(stop => /lunch/i.test(stop.name) && stop.kind === 'break');
    if (proposed.lunch) stops.push({ id: null, name: 'Lunch Break', kind: 'break',
      ...proposed.lunch, priority: null, fixed: false });
    else if (lunch) stops.push(lunch);
  }
  return timeline(stops, proposed.road, context);
}

function totalRoad(roads: Road[]): Road {
  if (!roads.length || roads.some(road => !road)) return null;
  return roads.reduce<NonNullable<Road>>((total, road) => ({
    km: total.km + road!.km, minutes: total.minutes + road!.minutes,
  }), { km: 0, minutes: 0 });
}

export async function readLearnComparison(db: PrismaService, quoteId: string, planId: number, decision: Decision, dayNo?: number) {
  const contexts = new Map<number, DraftRoadContext>();
  let draftDays: DraftDay[] = [];
  let rules: StoredDay[] = [];
  if (decision.draft?.kind === 'stay') {
    const row = await db.dvi_destination_planning_runs.findFirst({ where: { id: decision.draft.id, scope: quoteId, kind: 'stay' },
      select: { result: true, snapshot: true } });
    const draft = row?.result as unknown as StayDraft | null;
    draftDays = draft?.days ?? [];
    rules = draft?.rulesProposal ?? [];
    for (const context of (row?.snapshot as unknown as { days: DraftRoadContext[] } | null)?.days ?? []) {
      contexts.set(context.day.day, context);
    }
  } else if (decision.draft?.kind === 'daily') {
    const row = await db.dvi_daily_optimization_drafts.findFirst({ where: { id: decision.draft.id, quote_id: quoteId, plan_id: planId },
      select: { road_context: true, result: true } });
    const draft = row?.result as unknown as DailyDraft | null;
    const context = row?.road_context as unknown as DraftRoadContext | null;
    if (context && draft) {
      const day = context.day.day;
      contexts.set(day, context);
      draftDays = [{ day, validation: draft.validation }];
      rules = [{ day, proposed: draft.rulesProposal ?? null }];
    }
  }

  const comparisons = decision.days.flatMap(day => {
    const context = contexts.get(day.day);
    const draft = draftDays.find(item => item.day === day.day)?.validation;
    const recorded = decision.comparison?.days.find(item => item.day === day.day);
    const originalRoad = recorded?.savedRoad ?? day.travel?.before ?? draft?.saved?.road ?? null;
    const candidate = recorded?.proposed ?? draft?.proposed;
    const proposedRoad = day.travel?.after ?? candidate?.road ?? null;
    const rulesPlan = rules.find(item => item.day === day.day)?.proposed;
    if (!decision.saved && !candidate && !decision.comparison?.winner) return [];
    return [{ day: day.day, date: day.date, savedRoad: originalRoad, proposedRoad,
      rules: Boolean(rulesPlan),
      baseline: rulesPlan ? proposedTimeline(rulesPlan, context, day.before) : timeline(day.before, originalRoad, context),
      reviewed: decision.saved ? timeline(day.after, proposedRoad, context) : candidate ? proposedTimeline(candidate, context, day.before) : timeline([], null, context),
      ...(decision.comparison?.winner && { savedBefore: timeline(day.before, originalRoad, context),
        deterministic: recorded?.rules ? proposedTimeline(recorded.rules, context, day.before) : null,
        candidate: recorded?.candidate ? proposedTimeline(recorded.candidate, context, day.before) : null,
        persisted: decision.saved ? timeline(day.after, proposedRoad, context) : timeline(day.before, originalRoad, context) }),
      changes: day.changes.map(({ name, type, reason }) => ({ name, type, reason })),
    }];
  });
  const days = comparisons.filter(day => dayNo === undefined || day.day === dayNo);
  if (!days.length) return null;
  const before = totalRoad(comparisons.map(day => day.savedRoad));
  const after = decision.comparison?.winner && !decision.saved ? before : totalRoad(comparisons.map(day => day.proposedRoad));
  const duplicate = decision.days.some(day => day.changes.some(change => change.reason.includes('this physical attraction was retained')));
  const legacyReason = duplicate ? 'A duplicate physical attraction was removed and another listing for the same place was retained.' :
    decision.saved ? 'The proposal passed DVi’s sightseeing priority and timing checks and was saved.' :
    before && after && before.minutes === after.minutes && after.km > before.km + 0.05
      ? 'Estimated driving time ties and the proposal increases driving distance.' : 'DVi kept the saved itinerary after comparing sightseeing priority and driving.';
  return { decisionId: decision.id, saved: decision.saved, rolledBack: decision.rolledBack,
    reason: decision.comparison?.reason ?? legacyReason, before, after, days,
    ...(decision.comparison?.winner && { winner: decision.comparison.winner, candidateSource: decision.comparison.candidateSource,
      baselineIssue: decision.comparison.baselineIssue, rulesIssue: decision.comparison.rulesIssue, candidateIssue: decision.comparison.candidateIssue }) };
}
