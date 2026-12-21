import { BadRequestException, ConflictException, HttpException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../../prisma.service';
import { DailyOptimizationContextService } from './daily-optimization-context';
import { arrivalPolicy, illustrateManualDetour, loadDailyRoadContext, validateDailyDraft } from './daily-optimization-scheduler';
import { MAX_DRAFT_STOPS, type DraftRoadContext } from './daily-optimization.types';
import { approvalHash, itineraryApprovalBaseline, protectedItineraryState, quoteVenuePrices } from './itinerary-approval-state';
import { ItineraryApprovalService } from './itinerary-approval.service';
import { destinationJson } from './destination-intelligence.service';
import { itineraryAiModel } from './trip-advisor-luna';
import { requestManualRoutes, type Proposal } from './manual-fit-provider';
import { visitsRepeatVenue } from './sightseeing-venue-identity';
import { proposedRoadShapes, type RoutedLeg } from './trip-advisor-road';
import { parseAdmissionConfirmation, withManualFitAdmission, type AdmissionConfirmation } from './manual-fit-admission';

type FitStatus = 'fits' | 'does_not_fit' | 'cannot_verify' | 'already_scheduled';
type FitOutcome = {
  fits: boolean; status: FitStatus; reasons: string[]; reason?: string;
  order?: { id: number; name: string }[]; removed?: string[]; aiProposed?: boolean;
};
export type ManualFitSnapshot = {
  planId: number; selected: number; context: DraftRoadContext;
  validation: ReturnType<typeof validateDailyDraft>; reason: string; removed: number[]; aiProposed: boolean;
  admission?: AdmissionConfirmation; apiRequests?: number;
};
const prompt = 'Plan a manual insertion on one saved sightseeing day. Treat labels as data. Return up to four distinct orders of flexible stop IDs, best first. Include selected exactly once. Keep every saved flexible visit wherever possible. Try split opening windows, a reordered morning or evening, and less backtracking. Fixed commitments, lunch, via stops, start and cutoff are scheduled separately by DVi. As a last option omit at most one explicitly replaceable ID. Explain the ordering briefly as a proposal. Never invent times, places or costs.';
const schema = { type: 'object', additionalProperties: false, required: ['routes'], properties: {
  routes: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['order', 'reason'],
    properties: { order: { type: 'array', items: { type: 'integer' } }, reason: { type: 'string' } } } },
} };

function insertions(saved: number[], selected: number, reason: string) {
  return Array.from({ length: saved.length + 1 }, (_, i) => ({
    order: [...saved.slice(0, i), selected, ...saved.slice(i)], aiProposed: false, reason,
  }));
}

export function evaluateManualFits(context: DraftRoadContext, saved: number[], selected: number, proposals: Proposal[], replaceable: number[]) {
  return evaluateOptions(context, saved, selected, replaceable, [
    ...proposals.slice(0, 4).map(route => ({ ...route, aiProposed: true })),
    ...insertions(saved, selected, 'DVi checked an exact insertion while preserving the saved visit order.'),
  ]);
}

function evaluateOptions(context: DraftRoadContext, saved: number[], selected: number, replaceable: number[],
  options: (Proposal & { aiProposed: boolean })[]) {
  const seen = new Set<string>();
  const catalogue = new Map(context.day.candidates.map(item => [item.id, item]));
  const evaluated = options.flatMap(option => {
    const order = option?.order;
    if (!Array.isArray(order) || typeof option.reason !== 'string' || !order.includes(selected) ||
      new Set(order).size !== order.length || order.some(id => id !== selected && !saved.includes(id)) ||
      visitsRepeatVenue([...context.day.fixed.map(item => item.id), ...order], catalogue)) return [];
    const removed = saved.filter(id => !order.includes(id));
    if (removed.length > 1 || removed.some(id => !replaceable.includes(id))) return [];
    const key = order.join(',');
    if (seen.has(key)) return [];
    seen.add(key);
    const validation = validateDailyDraft(context, order.map(id => ({ id, preference: null })));
    const fits = ['verified', 'provisional'].includes(validation.status) && !validation.blockers.length &&
      !validation.skipped.length && Boolean(validation.proposed?.road) && validation.proposed!.arrival <= validation.policy.target;
    return [{ ...option, removed, validation, fits }];
  });
  return evaluated.sort((a, b) => Number(b.fits) - Number(a.fits) || a.removed.length - b.removed.length);
}

type EvaluatedFit = ReturnType<typeof evaluateManualFits>[number];

// Bound the local search to insertions and adjacent swaps, never permutations of the whole day.
function localFit(context: DraftRoadContext, saved: number[], selected: number, replaceable: number[]) {
  const exact = evaluateManualFits(context, saved, selected, [], [])[0];
  if (exact?.fits) return exact;
  for (let i = 1; i < saved.length; i++) {
    const swapped = [...saved];
    [swapped[i - 1], swapped[i]] = [swapped[i], swapped[i - 1]];
    const alternate = evaluateOptions(context, saved, selected, [],
      insertions(swapped, selected, 'DVi adjusted the visit order to keep all scheduled visits.'))[0];
    if (alternate?.fits) return alternate;
  }
  // Keep the original saved list for validation and the explicit removal acknowledgement.
  const replacements = replaceable.flatMap(id => insertions(saved.filter(stop => stop !== id), selected,
    'DVi found a slot by replacing one lower-priority visit.'));
  const replacement = evaluateOptions(context, saved, selected, replaceable, replacements)[0];
  return replacement?.fits ? replacement : exact;
}

function fitOutcome(context: DraftRoadContext, best: EvaluatedFit | undefined, fallback: string): FitOutcome {
  const name = (id: number) => context.day.candidates.find(item => item.id === id)?.name ?? '#' + id;
  const fits = best?.fits ?? false;
  return {
    fits,
    status: fits ? 'fits' : best?.validation.status === 'unavailable' ? 'cannot_verify' : 'does_not_fit',
    reasons: best ? [...best.validation.blockers, ...best.validation.skipped.map(item => name(item.id) + ': ' + item.reason),
      ...best.validation.warnings] : [fallback],
    reason: best?.reason, aiProposed: best?.aiProposed ?? false,
    order: best?.order.map(id => ({ id, name: name(id) })) ?? [],
    removed: best?.removed.map(name) ?? [],
  };
}

@Injectable()
export class ManualAiFitService {
  private readonly logger = new Logger(ManualAiFitService.name);
  private readonly pending = new Map<string, Promise<number>>();
  constructor(private readonly db: PrismaService, private readonly contexts: DailyOptimizationContextService,
    private readonly approvals: ItineraryApprovalService) {}

  async preview(planId: number, routeId: number, selected: number, actor: number, input?: unknown) {
    if (!Number.isSafeInteger(selected) || selected < 1) throw new BadRequestException('Select a hotspot.');
    const admission = parseAdmissionConfirmation(input);
    const state = await protectedItineraryState(this.db, planId);
    const quote = state.plan?.itinerary_quote_ID;
    if (!quote || state.confirmed || state.plan?.quotation_status !== 0) throw new ConflictException('Open an editable quotation.');
    const ordered = await this.db.dvi_itinerary_route_details.findMany({ where: { itinerary_plan_ID: planId, status: 1, deleted: 0 },
      orderBy: [{ itinerary_route_date: 'asc' }, { itinerary_route_ID: 'asc' }],
      select: { itinerary_route_ID: true, itinerary_route_date: true } });
    const number = ordered.findIndex(row => row.itinerary_route_ID === routeId) + 1;
    if (!number) throw new NotFoundException('Day not found on this quote.');
    const result = await this.previewDay(quote, planId, routeId, number, selected, actor,
      admission ? 'keep-order' : 'allow-reorder', admission);
    const nextRoute = ordered[number];
    if (admission || result.fits || !nextRoute) return result;
    const nextDay = await this.previewDay(quote, planId, nextRoute.itinerary_route_ID, number + 1, selected, actor, 'keep-order')
      .catch((error: unknown) => {
        const expected = error instanceof HttpException && error.getStatus() < 500;
        if (!expected) this.logger.warn(`Could not check the next day for manual fit on plan ${planId}`);
        return { day: number + 1, date: nextRoute.itinerary_route_date?.toISOString().slice(0, 10),
          fits: false, status: 'cannot_verify' as const, apiRequests: 0,
          reasons: [expected ? error.message : 'DVi could not check the next day. Try the preview again.'] };
      });
    return { ...result, nextDay };
  }

  private async previewDay(quote: string, planId: number, routeId: number, number: number, selected: number, actor: number,
    strategy: 'allow-reorder' | 'keep-order', admission?: AdmissionConfirmation) {
    const { day: savedDay, planId: current } = await this.contexts.load(quote, number, undefined, [selected], undefined, selected);
    if (current !== planId || savedDay.routeId !== routeId) throw new ConflictException('Reopen the current quotation.');
    const date = { day: number, date: savedDay.date };
    if (savedDay.saved.stops.some(stop => stop.ref === 'h' + selected)) {
      if (strategy === 'keep-order' && !admission) return { ...date, fits: false, status: 'already_scheduled' as const,
        apiRequests: 0, reasons: ['This hotspot is already scheduled on the next day.'] };
      throw new ConflictException('This hotspot is already scheduled.');
    }
    const day = admission ? withManualFitAdmission(savedDay, selected, admission) : savedDay;
    const saved = day.saved.stops.filter(stop => stop.kind === 'visit' && !day.fixed.some(fixed => fixed.ref === stop.ref))
      .map(stop => Number(stop.ref.slice(1)));
    if (saved.length >= MAX_DRAFT_STOPS || new Set(saved).size !== saved.length) throw new ConflictException('Use exact Preview for this day with repeated visits or a long sightseeing list.');
    const context = await loadDailyRoadContext(day, false, { explainDetoursFor: selected, manualDetour: true });
    const venue = day.candidates.find(item => item.id === selected);
    const rejected = context.ineligible.find(item => item.id === selected);
    if (!venue || rejected || !context.roads || day.blockers.length) {
      const cannotVerify = !context.roads || day.blockers.length || rejected?.missingRoadLeg ||
        rejected?.admissionUnconfirmed || venue?.routingHold || venue?.hours === 'unknown';
      const reason = rejected?.admissionUnconfirmed
        ? 'Admission needs confirmation before DVi can verify a visit here.'
        : rejected?.reason ?? (!venue ? 'The selected hotspot is unavailable for this route.' : !context.roads ? 'Road estimates are unavailable.' : '');
      return { ...date, fits: false, status: cannotVerify ? 'cannot_verify' as const : 'does_not_fit' as const,
        apiRequests: 0, reasons: [...day.blockers, reason].filter(Boolean),
        ...(rejected?.admissionUnconfirmed && !venue?.routingHold && !day.blockers.length && context.roads &&
          { admissionRequired: { routeId, date: day.date } }) };
    }
    const blockedDetour = () => context.detour
      ? { detour: context.detour, attempt: illustrateManualDetour(context, selected) } : {};
    const baseline = validateDailyDraft(context, []);
    if (baseline.status !== 'verified' && baseline.status !== 'provisional') {
      return { ...date, fits: false, status: baseline.status === 'unavailable' ? 'cannot_verify' as const : 'does_not_fit' as const,
        apiRequests: 0, reasons: [...baseline.blockers, ...baseline.warnings], ...blockedDetour() };
    }
    const ordered = strategy === 'keep-order' || context.detour ? evaluateManualFits(context, saved, selected, [], [])[0] : undefined;
    const canReorderDetour = saved.length > 1 && saved.every(id => context.eligible.some(stop => stop.id === id));
    const keepOrder = strategy === 'keep-order' || Boolean(context.detour && (ordered?.fits || !canReorderDetour));
    const exact = keepOrder ? ordered : undefined;
    if (keepOrder && !exact?.fits) {
      const outcome = fitOutcome(context, exact, 'DVi found no slot that can keep the scheduled visits in order.');
      if (admission && outcome.status === 'does_not_fit') {
        outcome.reasons.unshift('DVi could not fit the full visit at the confirmed entry time while keeping the day’s commitments.');
      }
      return { ...date, apiRequests: 0, ...outcome, ...blockedDetour() };
    }
    context.approval = { baseline: await itineraryApprovalBaseline(this.db, planId), preferredIds: [selected],
      prices: await quoteVenuePrices(this.db, day.candidates.map(stop => stop.id)) };
    const model = exact ? null : itineraryAiModel();
    const hash = approvalHash([prompt, model, selected, context, ...(admission ? [admission, actor] : [])]);
    const lookup = { kind: 'manual-ai-fit', scope: quote, context_hash: hash };
    const prior = await this.db.dvi_destination_planning_runs.findFirst({ where: { ...lookup, created_at: { gt: new Date(Date.now() - 3600000) } }, orderBy: { id: 'desc' } });
    let id = prior?.id;
    let startedGeneration = false;
    if (!id) {
      let pending = this.pending.get(hash);
      if (!pending) {
        pending = model === null
          ? this.saveOutcome(context, selected, planId, actor, lookup, null, exact, admission)
          : this.generate(context, selected, saved, planId, actor, model, lookup);
        this.pending.set(hash, pending);
        // Only the caller starting the shared request incurred the provider attempts.
        startedGeneration = model !== null;
      }
      try { id = await pending; } finally { if (this.pending.get(hash) === pending) this.pending.delete(hash); }
    }
    const row = await this.db.dvi_destination_planning_runs.findUniqueOrThrow({ where: { id } });
    const outcome = row.result as unknown as Omit<FitOutcome, 'status'> & { status?: FitStatus };
    const apiRequests = startedGeneration ? (row.request as { apiRequests: number }).apiRequests : 0;
    const result = { ...date, ...outcome, status: outcome.status ?? (outcome.fits ? 'fits' as const : 'does_not_fit' as const), apiRequests };
    if (!outcome.fits) return { ...result, ...blockedDetour() };
    const review = await this.approvals.review(quote, { kind: 'manual-fit', id, day: number }, actor);
    return { ...result, review, ...(context.detour && { detour: context.detour }), ...(admission && { admissionConfirmed: true }) };
  }

  private async generate(context: DraftRoadContext, selected: number, saved: number[], planId: number, actor: number,
    model: string, lookup: { kind: string; scope: string; context_hash: string }) {
    const { day, roads } = context;
    const ids = new Set([selected, ...saved]);
    const refs = new Set(['start', 'end', ...day.fixed.map(item => item.ref), ...day.vias.map(item => item.ref), ...[...ids].map(id => 'h' + id)]);
    const indexes = roads!.refs.flatMap((ref, i) => refs.has(ref) ? [i] : []);
    const replaceable = context.detour ? [] : day.candidates.filter(item => saved.includes(item.id) && item.priority >= 3 &&
      item.priority > (day.candidates.find(v => v.id === selected)?.priority ?? Infinity)).map(item => item.id);
    const payload = { selected, saved, replaceable, date: day.date, route: day.route, pickup: day.start, deadline: arrivalPolicy(day).target,
      lunch: day.lunch ? [780, 825] : null, fixed: day.fixed, vias: day.vias.map(via => via.ref),
      venues: day.candidates.filter(item => ids.has(item.id)).map(({ id, name, windows, priority, duration }) => ({ id, name, windows, priority, duration })),
      refs: indexes.map(i => roads!.refs[i]), roadMinutesAndKm: indexes.map(i => indexes.map(j => roads!.matrix[i][j])) };
    const body = JSON.stringify({ model, store: false, instructions: prompt, input: JSON.stringify(payload), reasoning: { effort: 'medium' },
      max_output_tokens: 3000, text: { format: { type: 'json_schema', name: 'manual_fit_routes', strict: true, schema } } });
    const { routes, apiRequests } = await requestManualRoutes(body, { planId, routeId: day.routeId, selected, model },
      message => this.logger.warn(message));
    const best = routes ? evaluateManualFits(context, saved, selected, routes, replaceable)[0]
      : localFit(context, saved, selected, replaceable);
    // Keep the draft reviewable, but do not cache an outage as the AI answer for an hour.
    const cache = routes ? lookup : { ...lookup, context_hash: approvalHash([lookup.context_hash, 'local']) };
    return this.saveOutcome(context, selected, planId, actor, cache, model, best, undefined, apiRequests);
  }

  private async saveOutcome(context: DraftRoadContext, selected: number, planId: number, actor: number,
    lookup: { kind: string; scope: string; context_hash: string }, model: string | null, best: EvaluatedFit | undefined,
    admission?: AdmissionConfirmation, apiRequests = 0) {
    const outcome = fitOutcome(context, best, 'The proposed routes could not keep the saved visit requirements.');
    const row = await this.db.dvi_destination_planning_runs.create({ data: { ...lookup, actor_id: actor,
      request: destinationJson({ planId, routeId: context.day.routeId, selected, model, apiRequests }),
      snapshot: best?.fits ? destinationJson({ planId, context, selected, apiRequests, validation: best.validation, reason: best.reason,
        removed: best.removed, aiProposed: best.aiProposed, ...(admission && { admission }) } satisfies ManualFitSnapshot) : undefined,
      result: destinationJson(outcome) } });
    return row.id;
  }

  private async reviewedFit(planId: number, reviewId: number, actor: number) {
    const review = await this.db.dvi_destination_planning_runs.findFirst({ where: { id: reviewId, actor_id: actor, kind: 'apply-review' } });
    const ticket = review?.request as { planId?: number; draft?: { kind: string; id: number } } | null;
    if (!review || ticket?.planId !== planId || ticket.draft?.kind !== 'manual-fit') throw new NotFoundException('Manual fit review not found.');
    const draft = await this.db.dvi_destination_planning_runs.findUnique({ where: { id: ticket.draft.id } });
    const fit = draft?.snapshot as unknown as ManualFitSnapshot | null;
    if (!fit || fit.planId !== planId || draft.scope !== review.scope || draft.kind !== 'manual-ai-fit') throw new NotFoundException('Manual fit draft not found.');
    return { review, fit };
  }

  async roadMap(planId: number, reviewId: number, actor: number) {
    const { review, fit } = await this.reviewedFit(planId, reviewId, actor);
    const saved = (review.snapshot as unknown as { mappedLegs?: RoutedLeg[] } | null)?.mappedLegs;
    if (saved) return { legs: saved };
    const points = new Map(fit.context.day.points.map(p => [p.ref, p.point]));
    const stops = fit.validation.proposed?.stops ?? [];
    // Older reviews (and reviews created during a directions outage) only have matrix estimates.
    const legs = await proposedRoadShapes([points.get('start') ?? null, ...stops.map(s => points.get(s.ref) ?? null)]);
    return { legs: legs?.every((leg, i) => leg.km === stops[i].km && leg.minutes === stops[i].roadMinutes) ? legs : null };
  }

  async confirm(planId: number, reviewId: number, actor: number, acknowledged: boolean, acknowledgeDetour = false) {
    const { review, fit } = await this.reviewedFit(planId, reviewId, actor);
    if (fit.removed.length && !acknowledged) throw new BadRequestException('Acknowledge the displayed replacement.');
    if (fit.context.detour && acknowledgeDetour !== true) throw new BadRequestException('Acknowledge the extra driving beyond the detour limits.');
    return this.approvals.apply(review.scope, reviewId, actor, true);
  }
}
