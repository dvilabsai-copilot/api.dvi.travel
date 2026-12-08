import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, HttpException, Injectable, Logger, NotFoundException,
  OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma.service';
import { SystemRole } from '../../auth/constants/system-role.constants';
import { lockItineraryForRebuild, withRebuildTransactionRetry } from '../utils/rebuild-transaction.util';
import { approvalHash, automaticHotspotAiDisabled, itineraryApprovalBaseline, itineraryAutomaticHotspotAiEnabled,
  itineraryAutomaticOptimizationEnabled } from './itinerary-approval-state';
import { ItineraryApprovalService, type ApprovalDraft } from './itinerary-approval.service';
import { ItineraryAccessService, type ItineraryViewer } from './itinerary-access.service';
import { DailyOptimizationService } from './daily-optimization.service';
import { DestinationStayService, destinationStayIndexes } from './destination-stay.service';
import { destinationJson } from './destination-intelligence.service';
import { TripAdvisorContextService } from './trip-advisor-context';
import type { OptimizationSource, OptimizationTrigger } from './itinerary-optimization-evidence';

const kind = 'auto-job';
const policyVersion = 4;
const leaseMs = 5 * 60_000;
const heartbeatMs = 30_000;
const dayMs = 24 * 60 * 60_000;

export function sightseeingAiLimit(name: string, fallback: number, maximum: number) {
  const raw = process.env[name];
  return raw && /^\d+$/.test(raw) ? Math.min(Number(raw), maximum) : fallback;
}
type Viewer = ItineraryViewer & { userId?: unknown; isImpersonating?: boolean };
type Request = { planId: number; trigger: OptimizationTrigger; routeId?: number; requested: number[]; baseline: string; policyVersion: number };
type Outcome = { days: number[]; state: string; source?: OptimizationSource; reason?: string; application?: number; apiRequests: number;
  estimatedCostUsd?: number | null;
  omissions?: { id: number; name?: string; reason: string }[] };
type State = { state: 'queued' | 'running' | 'finished' | 'blocked'; lease?: number; owner?: string; activeScope?: number[]; outcomes?: Outcome[]; reason?: string;
  afterBaseline?: string; placed?: number[]; missing?: number[] };
type DB = Prisma.TransactionClient;
const view = (row: { id: number; result: Prisma.JsonValue | null }) => {
  const { state, placed, missing, reason, outcomes } = row.result as State;
  const unresolved = outcomes?.flatMap(scope => scope.state === 'blocked' &&
    scope.reason && /unresolved schedule constraint|needs verified start and end coordinates|actual pickup and overnight locations are needed/i.test(scope.reason) ? [{ days: scope.days, reason: scope.reason }] : []);
  return { id: row.id, state, placed, missing, reason, unresolved,
    applied: outcomes?.some(scope => scope.state === 'applied'),
    usedAi: outcomes?.some(scope => scope.apiRequests > 0 || scope.source === 'ai'),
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
      if (!await itineraryAutomaticHotspotAiEnabled(this.db)) return;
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
    const run = await this.enqueue(planId, viewer, 'manual', routeId, requested);
    if (!run) throw new ConflictException(automaticHotspotAiDisabled);
    return run;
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
      const fresh = trigger === 'improve';
      if (fresh) await tx.$queryRaw`SELECT userID FROM dvi_users WHERE userID = ${actor} FOR UPDATE`;
      await lockItineraryForRebuild(tx, planId);
      if (!fresh && !await itineraryAutomaticHotspotAiEnabled(tx)) return null;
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
      const key = approvalHash([policyVersion, planId, baseline, routeId ?? null, requested, ...(fresh ? [trigger] : [])]);
      const recent = await tx.dvi_destination_planning_runs.findMany({ where: { kind, scope: quoteId },
        orderBy: { id: 'desc' }, take: 30, select: { context_hash: true, id: true, request: true, result: true } });
      const duplicate = recent.find(row => {
        const previous = row.request as Request;
        const state = row.result as State;
        if (fresh) return previous.trigger === 'improve' && previous.planId === planId &&
          (state.state === 'queued' || state.state === 'running');
        if (previous.trigger === 'improve') return false;
        if (state.reason === automaticHotspotAiDisabled || state.outcomes?.some(outcome => outcome.reason === automaticHotspotAiDisabled)) {
          return false;
        }
        return row.context_hash === key || (previous.policyVersion === policyVersion && previous.planId === planId && previous.routeId === routeId &&
          previous.requested.join(',') === requested.join(',') && state.afterBaseline === baseline);
      });
      if (duplicate) return duplicate;
      if (fresh) await this.checkImproveBudget(tx, quoteId, actor);
      const request: Request = { planId, routeId, trigger, requested, baseline, policyVersion };
      return tx.dvi_destination_planning_runs.create({ data: {
        kind, scope: quoteId, context_hash: key, actor_id: actor, request: destinationJson(request),
        result: destinationJson({ state: 'queued' } satisfies State),
      } });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
    if (!result) return;
    this.wake();
    return view(result);
  }

  private async checkImproveBudget(tx: DB, quote: string, actor: number) {
    const since = new Date(Date.now() - dayMs);
    const where = { kind, created_at: { gte: since }, request: { path: '$.trigger', equals: 'improve' } };
    const quoteMax = sightseeingAiLimit('ITINERARY_IMPROVE_MAX_PER_QUOTE_DAY', 3, 100);
    const actorMax = sightseeingAiLimit('ITINERARY_IMPROVE_MAX_PER_ACTOR_DAY', 12, 500);
    const cooldown = sightseeingAiLimit('ITINERARY_IMPROVE_COOLDOWN_SECONDS', 120, 86400);
    const [quoteRuns, actorRuns, recent] = await Promise.all([
      tx.dvi_destination_planning_runs.count({ where: { ...where, scope: quote } }),
      tx.dvi_destination_planning_runs.count({ where: { ...where, actor_id: actor } }),
      tx.dvi_destination_planning_runs.findFirst({ where: { ...where, scope: quote,
        created_at: { gte: new Date(Date.now() - cooldown * 1000) } }, select: { id: true } }),
    ]);
    if (quoteRuns >= quoteMax || actorRuns >= actorMax) {
      throw new HttpException('The daily Improve with AI limit has been reached. The saved itinerary is still available.', 429);
    }
    if (recent) throw new HttpException('Wait before requesting another AI review for this quotation.', 429);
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

  async detailsStatus(quote: string) {
    if (!itineraryAutomaticOptimizationEnabled()) return { enabled: false, selectionEnabled: false, run: null };
    const [selectionEnabled, run] = await Promise.all([itineraryAutomaticHotspotAiEnabled(this.db), this.status(quote)]);
    return { enabled: true, selectionEnabled, run };
  }

  private wake() {
    if (this.busy || !itineraryAutomaticOptimizationEnabled()) return;
    this.busy = true;
    void this.processNext().catch(error => {
      this.log.warn(`Optimization queue failed: ${error instanceof Error ? error.name : 'Error'}`);
    }).finally(() => { this.busy = false; });
  }

  private async processNext() {
    const [candidate] = await this.db.$queryRaw<{ id: number }[]>`
      SELECT id FROM dvi_destination_planning_runs
      WHERE kind = ${kind} AND (
        JSON_UNQUOTE(JSON_EXTRACT(result, '$.state')) = 'queued'
        OR (JSON_UNQUOTE(JSON_EXTRACT(result, '$.state')) = 'running'
          AND COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(result, '$.lease')) AS UNSIGNED), 0) < ${Date.now()})
      )
      ORDER BY id LIMIT 1
    `;
    const next = candidate && await this.db.dvi_destination_planning_runs.findUnique({ where: { id: candidate.id } });
    if (!next) return;
    const request = next.request as Request;
    const claim = await withRebuildTransactionRetry(() => this.db.$transaction(async tx => {
      await lockItineraryForRebuild(tx, request.planId);
      const current = await tx.dvi_destination_planning_runs.findUniqueOrThrow({ where: { id: next.id } });
      const state = current.result as State;
      if (state.state !== 'queued' && (state.state !== 'running' || (state.lease ?? 0) >= Date.now())) return null;
      if (state.state === 'running' && (!state.owner || state.activeScope)) {
        await this.saveState(tx, next.id, { state: 'blocked', outcomes: state.outcomes,
          reason: 'The worker stopped during a scheduling step. The saved itinerary was kept. Start a new review if needed.' });
        return null;
      }
      if (request.trigger !== 'improve' && !await itineraryAutomaticHotspotAiEnabled(tx)) {
        await this.saveState(tx, next.id, { state: 'blocked', outcomes: state.outcomes, reason: automaticHotspotAiDisabled });
        return null;
      }
      const owner = randomUUID();
      const claimed = { ...state, state: 'running' as const, owner, lease: Date.now() + leaseMs, outcomes: state.outcomes ?? [] };
      await this.saveState(tx, next.id, claimed);
      return claimed;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
    if (!claim) return;
    const setState = (state: State) => this.writeClaim(next.id, claim.owner, state);
    const heartbeat = setInterval(() => {
      void this.renewClaim(next.id, claim.owner).catch(error =>
        this.log.warn(`Optimization lease renewal failed: ${error instanceof Error ? error.name : 'Error'}`));
    }, heartbeatMs);
    heartbeat.unref();
    const outcomes = [...claim.outcomes];
    let baseline = claim.afterBaseline ?? request.baseline;
    try {
      const { actor_id: actor } = next;
      const user = await this.db.dvi_users.findUnique({ where: { userID: BigInt(actor) },
        select: { roleID: true, agent_id: true, staff_id: true, guide_id: true, vendor_id: true, status: true, deleted: true, userbanned: true, userapproved: true } });
      if (!user || user.status !== 1 || user.deleted || user.userbanned ||
          ((user.roleID === SystemRole.AGENT || user.roleID === SystemRole.VEHICLE_AGENT) && user.userapproved !== 1)) {
        throw new ForbiddenException();
      }
      await this.access.assertCanEditPlan(request.planId, user);
      if (baseline !== await itineraryApprovalBaseline(this.db, request.planId)) {
        await setState({ state: 'blocked', reason: 'The quotation changed before optimization. The newer itinerary was kept.' });
        return;
      }
      const trip = await this.advisor.load(next.scope);
      if (trip.planId !== request.planId) throw new NotFoundException();
      const facts = trip.context.travelDays;
      const routeDay = request.routeId ? trip.endpointSources.findIndex(fact => fact.routeId === request.routeId) + 1 : undefined;
      if (routeDay === 0) throw new NotFoundException();
      const scopes = automaticStayScopes(facts, routeDay);
      const jobLimit = sightseeingAiLimit('ITINERARY_AI_MAX_REQUESTS_PER_JOB', 1, 60);
      for (const days of scopes.slice(outcomes.length)) {
        if (request.trigger !== 'improve' && !await itineraryAutomaticHotspotAiEnabled(this.db)) {
          await setState({ state: 'blocked', outcomes, afterBaseline: baseline, reason: automaticHotspotAiDisabled });
          return;
        }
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
          await setState({ state: 'running', outcomes, afterBaseline: baseline });
          continue;
        }
        const remaining = jobLimit - outcomes.reduce((total, scope) => total + scope.apiRequests, 0);
        await setState({ state: 'running', activeScope: days, outcomes, afterBaseline: baseline });
        const outcome = await this.optimizeScope(next.scope, next.id, actor, baseline, request, days, remaining > 0, claim.owner);
        outcomes.push(outcome.evidence);
        baseline = outcome.baseline ?? baseline;
        await setState({ state: 'running', outcomes, afterBaseline: baseline });
      }
      const placed = await this.placed(request.planId, request.requested);
      await setState({ state: 'finished', outcomes, afterBaseline: baseline, placed,
        missing: request.requested.filter(id => !placed.includes(id)) });
    } catch (error) {
      this.log.warn(`Optimization run ${next.id} ended: ${error instanceof Error ? error.name : 'Error'}`);
      await setState({ state: 'blocked', outcomes, afterBaseline: baseline, reason: error instanceof ForbiddenException
        ? 'The original editor no longer has access to this quotation.' : 'Optimization could not finish. The last saved itinerary is available.' });
    } finally {
      clearInterval(heartbeat);
    }
  }

  private async optimizeScope(quote: string, runId: number, actor: number, baseline: string, request: Request, days: number[],
    allowAi = true, owner?: string) {
    const evidence: Outcome = { days, state: 'blocked', apiRequests: 0 };
    const fresh = request.trigger === 'improve' && allowAi;
    if (!allowAi && request.trigger === 'improve') evidence.reason = 'The AI request limit was reached. DVi continued with reusable or rules-based schedules.';
    let draft: ApprovalDraft;
    let usage: unknown;
    try {
      if (days.length === 1 && !request.requested.length) {
        const result = allowAi ? await this.daily.generate(quote, days[0], undefined, fresh, actor, true) :
          await this.daily.generate(quote, days[0], undefined, false, actor, true, false);
        draft = { kind: 'daily', day: days[0], id: result.id };
        evidence.source = result.reused || ['template', 'approved', 'reuse'].includes(result.source) ? 'reuse' :
          result.source === 'ai' ? 'ai' : 'rules';
        evidence.apiRequests = result.apiRequests;
        usage = result.usage;
        if (result.providerFallback) evidence.reason = 'AI did not return a usable recommendation. DVi rules evaluated the schedule.';
      } else {
        const result = await this.stay.preview(quote, { day: days[0], singleDay: days.length === 1, preference: 'general',
          required: request.requested, ai: fresh ? 'refresh' : allowAi ? 'auto' : 'rules', automatic: true }, actor);
        draft = { kind: 'stay', id: result.id };
        evidence.source = result.source as OptimizationSource;
        evidence.apiRequests = result.apiRequests;
        usage = result.usage;
        if (result.providerFallback) evidence.reason = 'AI did not return a usable recommendation. DVi rules evaluated the schedule.';
        evidence.omissions = result.omissions;
        if (request.requested.length && request.requested.every(id => result.required.missing.includes(id))) {
          return { evidence: { ...evidence, reason: 'None of the requested visits fit this stay.' } };
        }
      }
      if (evidence.apiRequests) {
        const estimated = (usage as { estimatedCostUsd?: number } | null)?.estimatedCostUsd;
        evidence.estimatedCostUsd = typeof estimated === 'number' && Number.isFinite(estimated) ? estimated : null;
      }
      const applied = await this.approval.applyAutomatically(quote, draft, request.planId, actor, {
        runId, trigger: request.trigger, source: evidence.source ?? 'rules', requested: request.requested, apiRequests: evidence.apiRequests, baseline, owner,
      });
      return { evidence: { ...evidence, state: applied.state, application: applied.id,
        source: applied.source ?? evidence.source, reason: applied.state === 'blocked' ? applied.reason : evidence.reason }, baseline: applied.baseline };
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

  private async renewClaim(id: number, owner: string) {
    const now = Date.now();
    await this.db.$executeRaw`
      UPDATE dvi_destination_planning_runs SET result = JSON_SET(result, '$.lease', ${now + leaseMs})
      WHERE id = ${id} AND JSON_UNQUOTE(JSON_EXTRACT(result, '$.owner')) = ${owner}
        AND JSON_UNQUOTE(JSON_EXTRACT(result, '$.state')) = 'running'
        AND CAST(JSON_UNQUOTE(JSON_EXTRACT(result, '$.lease')) AS UNSIGNED) >= ${now}
    `;
  }

  private async writeClaim(id: number, owner: string, state: State) {
    const now = Date.now();
    const current = state.state === 'running' ? { ...state, owner, lease: now + leaseMs } : state;
    const count = await this.db.$executeRaw`
      UPDATE dvi_destination_planning_runs SET result = CAST(${JSON.stringify(current)} AS JSON)
      WHERE id = ${id} AND JSON_UNQUOTE(JSON_EXTRACT(result, '$.owner')) = ${owner}
        AND JSON_UNQUOTE(JSON_EXTRACT(result, '$.state')) = 'running'
        AND CAST(JSON_UNQUOTE(JSON_EXTRACT(result, '$.lease')) AS UNSIGNED) >= ${now}
    `;
    if (count !== 1) throw new Error('The optimization worker no longer owns this run.');
  }

  private saveState(db: DB, id: number, state: State) {
    return db.dvi_destination_planning_runs.update({ where: { id }, data: { result: destinationJson(state) } });
  }
}
