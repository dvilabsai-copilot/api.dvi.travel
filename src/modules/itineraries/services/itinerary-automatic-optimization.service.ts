import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma.service';
import { lockItineraryForRebuild, withRebuildTransactionRetry } from '../utils/rebuild-transaction.util';
import { approvalHash, itineraryApprovalBaseline, itineraryAutomaticOptimizationEnabled } from './itinerary-approval-state';
import { ItineraryApprovalService, type ApprovalDraft } from './itinerary-approval.service';
import { ItineraryAccessService, type ItineraryViewer } from './itinerary-access.service';
import { DailyOptimizationService } from './daily-optimization.service';
import { DestinationStayService, destinationStayIndexes } from './destination-stay.service';
import { destinationJson } from './destination-intelligence.service';
import { TripAdvisorContextService } from './trip-advisor-context';
import type { OptimizationSource, OptimizationTrigger } from './itinerary-optimization-evidence';

const kind = 'auto-job';
const policyVersion = 3;
const leaseMs = 5 * 60_000;
type Viewer = ItineraryViewer & { userId?: unknown; isImpersonating?: boolean };
type Request = { planId: number; trigger: OptimizationTrigger; routeId?: number; requested: number[]; baseline: string; policyVersion: number };
type Outcome = { days: number[]; state: string; source?: OptimizationSource; reason?: string; application?: number; apiRequests: number;
  omissions?: { id: number; name?: string; reason: string }[] };
type State = { state: 'queued' | 'running' | 'finished' | 'blocked'; lease?: number; outcomes?: Outcome[]; reason?: string;
  afterBaseline?: string; placed?: number[]; missing?: number[] };
type DB = Prisma.TransactionClient;
const view = (row: { id: number; result: Prisma.JsonValue | null }) => {
  const { state, placed, missing, reason, outcomes } = row.result as State;
  const unresolved = outcomes?.flatMap(scope => scope.state === 'blocked' &&
    scope.reason && /unresolved schedule constraint|needs verified start and end coordinates|actual pickup and overnight locations are needed/i.test(scope.reason) ? [{ days: scope.days, reason: scope.reason }] : []);
  return { id: row.id, state, placed, missing, reason, unresolved,
    applied: outcomes?.some(scope => scope.state === 'applied'),
    usedAi: outcomes?.some(scope => scope.source === 'ai'),
    issue: outcomes?.find(scope => scope.reason)?.reason };
};

export function automaticStayScopes(facts: { from: string; to: string }[], day?: number) {
  if (day !== undefined) return [destinationStayIndexes(facts, day - 1).map(index => index + 1)];
  const used = new Set<number>();
  return facts.flatMap((_item, index) => {
    if (used.has(index)) return [];
    const stay = destinationStayIndexes(facts, index);
    const scope = stay.some(position => used.has(position)) ? [index] : stay;
    scope.forEach(position => used.add(position));
    return [scope.map(position => position + 1)];
  });
}

@Injectable()
export class ItineraryAutomaticOptimizationService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(ItineraryAutomaticOptimizationService.name);
  private timer?: ReturnType<typeof setInterval>;
  private busy = false;

  constructor(private readonly db: PrismaService, private readonly access: ItineraryAccessService,
    private readonly advisor: TripAdvisorContextService, private readonly daily: DailyOptimizationService,
    private readonly stay: DestinationStayService, private readonly approval: ItineraryApprovalService) {}

  onModuleInit() {
    if (!itineraryAutomaticOptimizationEnabled()) return;
    this.timer = setInterval(() => this.wake(), 4000);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  /** Run only after an existing authorized write has persisted its baseline. */
  async afterSave(planId: number, viewer: Viewer | undefined, trigger: OptimizationTrigger, routeId?: number) {
    if (!itineraryAutomaticOptimizationEnabled() || !Number.isSafeInteger(planId) || planId <= 0) return;
    try {
      return await this.enqueue(planId, viewer, trigger, routeId);
    } catch (error) {
      this.log.warn(`Optimization could not be queued for itinerary ${planId}: ${error instanceof Error ? error.name : 'Error'}`);
    }
  }

  async addVisits(planId: number, routeId: number, input: unknown, viewer?: Viewer) {
    if (!itineraryAutomaticOptimizationEnabled()) throw new NotFoundException();
    if (!Array.isArray(input) || !input.length || input.length > 14 ||
        input.some(id => !Number.isSafeInteger(id) || id <= 0 || id > 2147483647)) {
      throw new BadRequestException('Select between 1 and 14 active hotspots.');
    }
    const requested = [...new Set<number>(input)].sort((a, b) => a - b);
    const active = await this.db.dvi_hotspot_place.count({ where: { hotspot_ID: { in: requested }, status: 1, deleted: 0 } });
    if (active !== requested.length) throw new BadRequestException('Select known active hotspots.');
    return this.enqueue(planId, viewer, 'manual', routeId, requested);
  }

  async improveWithAi(planId: number, viewer?: Viewer) {
    if (!itineraryAutomaticOptimizationEnabled()) throw new NotFoundException();
    return this.enqueue(planId, viewer, 'improve');
  }

  private async enqueue(planId: number, viewer: Viewer | undefined, trigger: OptimizationTrigger, routeId?: number, requested: number[] = []) {
    const actor = Number(viewer?.userId);
    if (!Number.isSafeInteger(actor) || actor <= 0 || viewer?.isImpersonating) throw new ForbiddenException();
    await this.access.assertCanEditPlan(planId, viewer);
    const result = await withRebuildTransactionRetry(() => this.db.$transaction(async tx => {
      await lockItineraryForRebuild(tx, planId);
      const plan = await tx.dvi_itinerary_plan_details.findUnique({ where: { itinerary_plan_ID: planId },
        select: { itinerary_quote_ID: true, quotation_status: true, itinerary_preference: true, status: true, deleted: true } });
      if (!plan?.itinerary_quote_ID || plan.deleted || plan.quotation_status !== 0 || plan.status !== 1 ||
          await tx.dvi_confirmed_itinerary_plan_details.count({ where: { itinerary_plan_ID: planId, deleted: 0 } })) {
        throw new ForbiddenException('Only editable quotations can be optimized.');
      }
      const quoteId = plan.itinerary_quote_ID;
      if (routeId && !await tx.dvi_itinerary_route_details.count({ where: {
        itinerary_plan_ID: planId, itinerary_route_ID: routeId, status: 1, deleted: 0 } })) {
        throw new NotFoundException('Itinerary day not found.');
      }
      const baseline = await itineraryApprovalBaseline(tx, planId);
      const fresh = trigger === 'improve';
      const key = approvalHash([policyVersion, planId, baseline, routeId ?? null, requested, ...(fresh ? [trigger] : [])]);
      const recent = await tx.dvi_destination_planning_runs.findMany({ where: { kind, scope: quoteId },
        orderBy: { id: 'desc' }, take: 30, select: { context_hash: true, id: true, request: true, result: true } });
      const duplicate = recent.find(row => {
        const previous = row.request as Request;
        const state = row.result as State;
        if (fresh) return previous.trigger === 'improve' && previous.planId === planId &&
          (state.state === 'queued' || state.state === 'running');
        if (previous.trigger === 'improve') return false;
        return row.context_hash === key || (previous.policyVersion === policyVersion && previous.planId === planId && previous.routeId === routeId &&
          previous.requested.join(',') === requested.join(',') && state.afterBaseline === baseline);
      });
      if (duplicate) return duplicate;
      const request: Request = { planId, routeId, trigger, requested, baseline, policyVersion };
      return tx.dvi_destination_planning_runs.create({ data: {
        kind, scope: quoteId, context_hash: key, actor_id: actor, request: destinationJson(request),
        result: destinationJson({ state: 'queued' } satisfies State),
      } });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
    this.wake();
    return view(result);
  }

  async latest(quote: string, planId: number, runId?: number) {
    const row = await this.db.dvi_destination_planning_runs.findFirst({ where: {
      id: runId, kind, scope: quote, request: { path: '$.planId', equals: planId },
    }, orderBy: { id: 'desc' }, select: { id: true, result: true } });
    return row ? view(row) : null;
  }

  async status(quote: string, runId?: number) {
    const plan = await this.db.dvi_itinerary_plan_details.findFirst({ where: { itinerary_quote_ID: quote, deleted: 0 },
      orderBy: { itinerary_plan_ID: 'desc' }, select: { itinerary_plan_ID: true, itinerary_quote_ID: true } });
    return plan?.itinerary_quote_ID ? this.latest(plan.itinerary_quote_ID, plan.itinerary_plan_ID, runId) : null;
  }

  private wake() {
    if (this.busy || !itineraryAutomaticOptimizationEnabled()) return;
    this.busy = true;
    void this.processNext().catch(error => {
      this.log.warn(`Optimization queue failed: ${error instanceof Error ? error.name : 'Error'}`);
    }).finally(() => { this.busy = false; });
  }

  private async processNext() {
    const queue = await this.db.dvi_destination_planning_runs.findMany({ where: { kind, OR: [
      { result: { path: '$.state', equals: 'queued' } }, { result: { path: '$.state', equals: 'running' } },
    ] }, orderBy: { id: 'asc' }, take: 30 });
    const next = queue.find(job => ((job.result as State).lease ?? 0) < Date.now());
    if (!next) return;
    const request = next.request as Request;
    const claim = await withRebuildTransactionRetry(() => this.db.$transaction(async tx => {
      await lockItineraryForRebuild(tx, request.planId);
      const current = await tx.dvi_destination_planning_runs.findUniqueOrThrow({ where: { id: next.id } });
      const state = current.result as State;
      if (state.state !== 'queued' && (state.state !== 'running' || (state.lease ?? 0) >= Date.now())) return null;
      const lease = Date.now() + leaseMs;
      await this.saveState(tx, next.id, { state: 'running', lease, outcomes: [] });
      return lease;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
    if (!claim) return;
    const setState = (state: State) => this.saveState(this.db, next.id, state);
    try {
      if (request.baseline !== await itineraryApprovalBaseline(this.db, request.planId)) {
        await setState({ state: 'blocked', reason: 'The quotation changed before optimization. The newer itinerary was kept.' });
        return;
      }
      const trip = await this.advisor.load(next.scope);
      if (trip.planId !== request.planId) throw new NotFoundException();
      const facts = trip.context.travelDays;
      const routeDay = request.routeId ? trip.endpointSources.findIndex(fact => fact.routeId === request.routeId) + 1 : undefined;
      if (routeDay === 0) throw new NotFoundException();
      const scopes = automaticStayScopes(facts, routeDay);
      const outcomes: Outcome[] = [];
      let baseline = request.baseline;
      for (const days of scopes) {
        if (!days.length || baseline !== await itineraryApprovalBaseline(this.db, request.planId)) {
          outcomes.push({ days, state: 'blocked', reason: 'The saved itinerary changed before this stay could be optimized.', apiRequests: 0 });
          break;
        }
        if (days.some(day => {
          const fact = facts[day - 1];
          return !fact || !fact.start.point || !fact.end.point || (!fact.departureDay && !fact.selectedHotel) ||
            (day > 1 && !fact.pickupHotel);
        })) {
          outcomes.push({ days, state: 'blocked', reason: 'The actual pickup and overnight locations are needed before optimizing this stay.', apiRequests: 0 });
          continue;
        }
        const outcome = await this.optimizeScope(next.scope, next.id, next.actor_id, baseline, request, days);
        outcomes.push(outcome.evidence);
        baseline = outcome.baseline ?? baseline;
        await setState({ state: 'running', lease: Date.now() + leaseMs, outcomes });
      }
      const placed = await this.placed(request.planId, request.requested);
      await setState({ state: 'finished', outcomes, afterBaseline: baseline, placed,
        missing: request.requested.filter(id => !placed.includes(id)) });
    } catch (error) {
      this.log.warn(`Optimization run ${next.id} ended: ${error instanceof Error ? error.name : 'Error'}`);
      await setState({ state: 'blocked', reason: 'Optimization could not finish. The last saved itinerary is available.' });
    }
  }

  private async optimizeScope(quote: string, runId: number, actor: number, baseline: string, request: Request, days: number[]) {
    const evidence: Outcome = { days, state: 'blocked', apiRequests: 0 };
    const fresh = request.trigger === 'improve';
    let draft: ApprovalDraft;
    try {
      if (days.length === 1 && !request.requested.length) {
        const result = await this.daily.generate(quote, days[0], undefined, fresh, actor, true);
        draft = { kind: 'daily', day: days[0], id: result.id };
        evidence.source = result.reused || ['template', 'approved', 'reuse'].includes(result.source) ? 'reuse' :
          result.source === 'ai' ? 'ai' : 'rules';
        evidence.apiRequests = result.apiRequests;
        if (result.providerFallback) evidence.reason = 'AI did not return a usable recommendation. DVi rules evaluated the schedule.';
      } else {
        const result = await this.stay.preview(quote, { day: days[0], singleDay: days.length === 1, preference: 'general',
          required: request.requested, ai: fresh ? 'refresh' : 'auto', automatic: true }, actor);
        draft = { kind: 'stay', id: result.id };
        evidence.source = result.source as OptimizationSource;
        evidence.apiRequests = result.apiRequests;
        if (result.providerFallback) evidence.reason = 'AI did not return a usable recommendation. DVi rules evaluated the schedule.';
        evidence.omissions = result.omissions;
        if (request.requested.length && request.requested.every(id => result.required.missing.includes(id))) {
          return { evidence: { ...evidence, reason: 'None of the requested visits fit this stay.' } };
        }
      }
      const applied = await this.approval.applyAutomatically(quote, draft, request.planId, actor, {
        runId, trigger: request.trigger, source: evidence.source ?? 'rules', requested: request.requested, apiRequests: evidence.apiRequests, baseline,
      });
      return { evidence: { ...evidence, state: applied.state, application: applied.id }, baseline: applied.baseline };
    } catch (error) {
      return { evidence: { ...evidence, reason: error instanceof Error &&
        ['ConflictException', 'BadRequestException', 'NotFoundException'].includes(error.name) ? error.message :
        'The schedule could not be validated. The saved itinerary was kept.' } };
    }
  }

  private async placed(planId: number, ids: number[]) {
    if (!ids.length) return [];
    const rows = await this.db.dvi_itinerary_route_hotspot_details.findMany({ where: { itinerary_plan_ID: planId,
      item_type: 4, hotspot_ID: { in: ids }, status: 1, deleted: 0 }, select: { hotspot_ID: true }, distinct: ['hotspot_ID'] });
    return rows.map(row => row.hotspot_ID);
  }

  private saveState(db: DB, id: number, state: State) {
    return db.dvi_destination_planning_runs.update({ where: { id }, data: { result: destinationJson(state) } });
  }
}
