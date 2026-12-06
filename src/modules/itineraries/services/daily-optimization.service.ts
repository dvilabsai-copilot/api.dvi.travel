import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { BadRequestException, ConflictException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { Prisma, type dvi_daily_optimization_drafts } from '@prisma/client';
import { PrismaService } from '../../../prisma.service';
import { DailyOptimizationContextService } from './daily-optimization-context';
import { DAILY_OPTIMIZER_PROMPT, dailyOptimizationAdvice, dailyOptimizationRequest, emptyOptimizationAdvice, type OptimizationAdvice } from './daily-optimization-luna';
import { dailyRoadEligibility, optimizeDailyDraft, validateDailyDraft } from './daily-optimization-scheduler';
import { type DraftRoadContext, type DraftStop, type SavedDay } from './daily-optimization.types';
import { itineraryAiModel, tripAdvisorUsage, type TripAdvisorProviderResponse } from './trip-advisor-luna';
import { tripAdvisorRoadTable } from './trip-advisor-road';

const endpoint = 'https://api.openai.com/v1/responses';
const lifetime = 24 * 60 * 60 * 1000;
const validationVersion = 1;
type DraftRow = dvi_daily_optimization_drafts;
type Source = 'ai' | 'approved' | 'rules' | 'edit' | 'optimize';
type DraftValidation = ReturnType<typeof validateDailyDraft>;
type Result = { recommendation: OptimizationAdvice; validation: DraftValidation; autoAdded: number[]; rejectedSuggestions: DraftValidation['skipped'] };

const hash = (day: SavedDay, model: string) => createHash('sha256')
  .update(JSON.stringify([validationVersion, DAILY_OPTIMIZER_PROMPT, model, day])).digest('hex');
const json = <T>(value: T) => value as unknown as Prisma.InputJsonValue;

function freshApproval(context: DraftRoadContext): DraftStop[] | null {
  if (!context.day.approved.length || context.day.blockers.length) return null;
  const chosen: DraftStop[] = [];
  const eligible = new Set(context.eligible.map(candidate => candidate.id));
  for (const step of context.day.approved) {
    const options = [step.id, step.alternateId].flatMap(id =>
      id !== undefined && eligible.has(id) ? [{ id, preference: step.preference ?? null }] : []);
    const next = options.find(stop => {
      const result = validateDailyDraft(context, [...chosen, stop]);
      return result.status === 'verified' || result.status === 'provisional';
    });
    if (!next) return null;
    chosen.push(next);
  }
  return chosen;
}

function buildModelDraft(context: DraftRoadContext, recommendation: OptimizationAdvice): Result {
  return { recommendation, ...optimizeDailyDraft(context, recommendation.sequence,
    [...recommendation.alternatives.map(stop => ({ id: stop.id, preference: null })), ...recommendation.additional]) };
}

function view(draft: DraftRow, root: DraftRow, reused: boolean, apiRequests: number) {
  const { day, roads } = root.road_context as unknown as DraftRoadContext;
  const { eligible, ineligible } = dailyRoadEligibility(day, roads);
  return { id: draft.id, rootId: root.id, source: root.source, revision: draft.source === 'edit', recalculated: draft.source === 'optimize', reused, apiRequests,
    generatedAt: root.created_at, expiresAt: new Date(root.created_at.getTime() + lifetime),
    quoteId: day.quoteId, day: day.day, date: day.date, savedDate: day.savedDate, route: day.route,
    start: day.start, deadline: day.deadline, departureKind: day.departureKind, departure: day.departure,
    origin: day.points.find(point => point.ref === 'start')?.name, destination: day.points.find(point => point.ref === 'end')?.name,
    via: day.vias.map(via => via.name), fixed: day.fixed, lunch: day.lunch, vehicle: day.vehicle,
    eligible, ineligible, usage: root.usage, ...(draft.result as unknown as Result) };
}

@Injectable()
export class DailyOptimizationService {
  private readonly running = new Map<string, Promise<DraftRow>>();

  constructor(private readonly db: PrismaService, private readonly contexts: DailyOptimizationContextService) {}

  async generate(quoteId: string, number: number, date: string | undefined, regenerate: boolean, actorId: number) {
    const { planId, day } = await this.contexts.load(quoteId, number, date);
    const model = itineraryAiModel();
    const fingerprint = hash(day, model);
    const cacheKey = `${planId}:${day.routeId}:${fingerprint}`;
    if (!regenerate) {
      const prior = await this.db.dvi_daily_optimization_drafts.findFirst({ where: {
        plan_id: planId, route_id: day.routeId, context_hash: fingerprint, root_id: null, status: 'complete',
        cacheable: true, created_at: { gt: new Date(Date.now() - lifetime) },
      }, orderBy: { id: 'desc' } });
      if (prior) {
        const latest = await this.db.dvi_daily_optimization_drafts.findFirst({ where: { root_id: prior.id }, orderBy: { id: 'desc' } });
        return view(latest ?? prior, prior, true, 0);
      }
    }
    const running = this.running.get(cacheKey);
    if (running) {
      const draft = await running;
      return view(draft, draft, true, 0);
    }
    const promise = this.build(planId, day, fingerprint, model, regenerate, actorId);
    this.running.set(cacheKey, promise);
    try {
      const draft = await promise;
      return view(draft, draft, false, draft.source === 'ai' ? 1 : 0);
    } finally {
      this.running.delete(cacheKey);
    }
  }

  private async build(planId: number, day: SavedDay, fingerprint: string, model: string, regenerate: boolean, actorId: number) {
    const points = day.points.flatMap(item => item.point ? [{ ref: item.ref, point: item.point }] : []);
    const matrix = await tripAdvisorRoadTable(points.map(item => item.point));
    const context = dailyRoadEligibility(day, matrix ? { refs: points.map(item => item.ref), matrix } : null);
    const validation = validateDailyDraft(context, []);
    const base = { plan_id: planId, route_id: day.routeId, quote_id: day.quoteId, context_hash: fingerprint,
      requested_by: actorId, road_context: json(context), cacheable: Boolean(matrix) || day.blockers.length > 0 };
    const save = (source: Source, result: Result) => this.db.dvi_daily_optimization_drafts.create({
      data: { ...base, source, status: 'complete', result: json(result) },
    });
    const approved = regenerate ? null : freshApproval(context);
    if (approved) {
      const recommendation = { ...emptyOptimizationAdvice,
        sequence: approved.map(stop => ({ ...stop, reason: 'Reused from a previously approved order and validated against this day.' })) };
      return save('approved', { recommendation, validation: validateDailyDraft(context, approved), autoAdded: [], rejectedSuggestions: [] });
    }
    if (!matrix || !context.eligible.length || !validation.proposed || validation.status === 'tight') {
      return save('rules', buildModelDraft(context, emptyOptimizationAdvice));
    }
    const key = process.env.OPENAI_API_KEY?.trim();
    if (!key) throw new ServiceUnavailableException('The server is missing the OpenAI credential for daily optimization.');
    const request = JSON.stringify(dailyOptimizationRequest(context, model));
    const run = await this.db.dvi_daily_optimization_drafts.create({
      data: { ...base, source: 'ai', status: 'requested', request_payload: request },
    });
    let providerRequestId: string | null = null;
    let raw: string | null = null;
    let usage: ReturnType<typeof tripAdvisorUsage> | undefined;
    try {
      const response = await fetch(endpoint, { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: request, signal: AbortSignal.timeout(75_000), redirect: 'error' });
      providerRequestId = response.headers.get('x-request-id');
      if (!response.ok) throw new Error(`Provider HTTP ${response.status}`);
      raw = await response.text();
      const reply = JSON.parse(raw) as TripAdvisorProviderResponse;
      usage = tripAdvisorUsage(reply, model);
      const recommendation = dailyOptimizationAdvice(reply, new Set(context.eligible.map(stop => stop.id)));
      const result = buildModelDraft(context, recommendation);
      return await this.db.dvi_daily_optimization_drafts.update({ where: { id: run.id },
        data: { status: 'complete', provider_request_id: providerRequestId, provider_response: raw, usage: json(usage), result: json(result) } });
    } catch {
      await this.db.dvi_daily_optimization_drafts.update({ where: { id: run.id }, data: {
        status: 'failed', provider_request_id: providerRequestId, provider_response: raw, usage: usage ? json(usage) : undefined,
      } });
      throw new ServiceUnavailableException('Luna did not return a usable daily recommendation. Try again.');
    }
  }

  async saved(quoteId: string, number: number, date?: string) {
    const { planId, day } = await this.contexts.load(quoteId, number, date);
    const root = await this.db.dvi_daily_optimization_drafts.findFirst({ where: {
      plan_id: planId, route_id: day.routeId, context_hash: hash(day, itineraryAiModel()), root_id: null, status: 'complete',
    }, orderBy: { id: 'desc' } });
    if (!root) throw new NotFoundException('There is no saved draft for this day and date.');
    const latest = await this.db.dvi_daily_optimization_drafts.findFirst({ where: { root_id: root.id }, orderBy: { id: 'desc' } });
    return view(latest ?? root, root, true, 0);
  }

  async recalculate(quoteId: string, number: number, draftId: number, actorId: number) {
    const { row, root, context } = await this.loadDraft(quoteId, number, draftId);
    const latest = await this.db.dvi_daily_optimization_drafts.findFirst({ where: { root_id: root.id }, orderBy: { id: 'desc' } });
    const previousResult = row.result as unknown as Result;
    const checked = dailyRoadEligibility(context.day, context.roads);
    const result = buildModelDraft(checked, previousResult.recommendation);
    if (latest && latest.id !== row.id) {
      if (latest.source === 'optimize' && latest.previous_id === row.id && isDeepStrictEqual(latest.result, result)) {
        return view(latest, root, true, 0);
      }
      throw new ConflictException('A newer revision exists. Reopen this day to load it.');
    }
    if (isDeepStrictEqual(previousResult, result)) return view(row, root, true, 0);
    return this.saveRevision(row, root, result, actorId, 'optimize');
  }

  async revise(quoteId: string, number: number, draftId: number, stops: DraftStop[], actorId: number) {
    const { row, root, context: stored } = await this.loadDraft(quoteId, number, draftId);
    const context = dailyRoadEligibility(stored.day, stored.roads);
    const { day, planId } = await this.contexts.load(quoteId, number, context.day.date);
    if (planId !== root.plan_id || day.routeId !== root.route_id || hash(day, itineraryAiModel()) !== root.context_hash ||
        Date.now() - root.created_at.getTime() >= lifetime) {
      throw new ConflictException('The saved day or road review has changed. Generate a fresh draft before editing.');
    }
    const allowed = new Set(context.eligible.map(stop => stop.id));
    if (stops.some(stop => !allowed.has(stop.id))) throw new BadRequestException('Choose only eligible hotspots from this draft.');
    const previousResult = row.result as unknown as Result;
    if (previousResult.validation.policy && isDeepStrictEqual(previousResult.validation.requested, stops)) return view(row, root, true, 0);
    const result: Result = { ...previousResult, autoAdded: previousResult.autoAdded.filter(id => stops.some(stop => stop.id === id)),
      validation: validateDailyDraft(context, stops) };
    return this.saveRevision(row, root, result, actorId, 'edit');
  }

  private async saveRevision(row: DraftRow, root: DraftRow, result: Result, actorId: number, source: 'edit' | 'optimize') {
    try {
      const revision = await this.db.dvi_daily_optimization_drafts.create({ data: {
        plan_id: root.plan_id, route_id: root.route_id, quote_id: root.quote_id, context_hash: root.context_hash, requested_by: actorId,
        root_id: root.id, previous_id: row.id, source, status: 'complete', result: json(result),
      } });
      return view(revision, root, false, 0);
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') throw error;
      const newer = await this.db.dvi_daily_optimization_drafts.findUnique({ where: { previous_id: row.id } });
      if (newer?.source === source && isDeepStrictEqual(newer.result, result)) return view(newer, root, true, 0);
      throw new ConflictException('A newer revision exists. Reopen this day to load it.');
    }
  }

  async audit(quoteId: string, number: number, id: number) {
    const { row, root, context } = await this.loadDraft(quoteId, number, id);
    return { draftId: row.id, generatedDraftId: root.id, quoteId, day: number, date: context.day.date, source: root.source,
      request: root.request_payload ? JSON.parse(root.request_payload) : null,
      response: root.provider_response ? JSON.parse(root.provider_response) : null,
      providerRequestId: root.provider_request_id, usage: root.usage, result: row.result };
  }

  private async loadDraft(quoteId: string, number: number, id: number) {
    const row = await this.db.dvi_daily_optimization_drafts.findFirst({ where: { id, quote_id: quoteId, status: 'complete' } });
    const root = row?.root_id ? await this.db.dvi_daily_optimization_drafts.findUnique({ where: { id: row.root_id } }) : row;
    const context = root?.road_context as unknown as DraftRoadContext | null;
    if (!row || !root || !context || context.day.day !== number) throw new NotFoundException('Daily draft not found.');
    return { row, root, context };
  }
}
