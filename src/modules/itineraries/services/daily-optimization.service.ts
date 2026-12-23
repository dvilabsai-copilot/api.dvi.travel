import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { BadRequestException, ConflictException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { Prisma, type dvi_daily_optimization_drafts } from '@prisma/client';
import { PrismaService } from '../../../prisma.service';
import { DailyOptimizationContextService } from './daily-optimization-context';
import { DAILY_OPTIMIZER_PROMPT, dailyOptimizationAdvice, dailyOptimizationRequest, emptyOptimizationAdvice, type OptimizationAdvice } from './daily-optimization-luna';
import { dailyRoadEligibility, loadDailyRoadContext, optimizeDailyDraft, validateDailyDraft } from './daily-optimization-scheduler';
import { type DraftRoadContext, type DraftStop, type SavedDay } from './daily-optimization.types';
import { itineraryAiModel, tripAdvisorUsage, type TripAdvisorProviderResponse } from './trip-advisor-luna';
import { adaptTemplate, resolveTemplateOrder, reusableStopIds, SightseeingTemplatesService } from './sightseeing-templates.service';
import { draftApprovalBaseline, quoteVenuePrices } from './itinerary-approval-state';
import { findAutomaticSequence } from './itinerary-automatic-reuse';
import { flexibleLunchWindow } from '../engines/helpers/timeline-lunch-policy';

const endpoint = 'https://api.openai.com/v1/responses';
const lifetime = 24 * 60 * 60 * 1000;
const validationVersion = 2;
type DraftRow = dvi_daily_optimization_drafts;
type Source = 'ai' | 'approved' | 'template' | 'rules' | 'edit' | 'optimize' | 'reuse';
type TemplateMatch = Awaited<ReturnType<SightseeingTemplatesService['matches']>>[number];
type BuildResult = { draft: DraftRow; reused: boolean };
type DraftValidation = ReturnType<typeof validateDailyDraft>;
type Result = { recommendation: OptimizationAdvice; validation: DraftValidation; autoAdded: number[]; rejectedSuggestions: DraftValidation['skipped'];
  providerFallback?: boolean; attemptedRequests?: number; rulesProposal?: DraftValidation['proposed'];
  template?: { versionId: number; version: number; mode: 'approved-order' | 'adapted' } };

const hash = (day: SavedDay, model: string) => createHash('sha256')
  .update(JSON.stringify([validationVersion, DAILY_OPTIMIZER_PROMPT, model, day, day.lunch && flexibleLunchWindow()])).digest('hex');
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

function view(draft: DraftRow, root: DraftRow, reused: boolean, apiRequests: number, currentTemplate = false) {
  const { day, roads } = root.road_context as unknown as DraftRoadContext;
  const { eligible, ineligible } = dailyRoadEligibility(day, roads);
  return { id: draft.id, rootId: root.id, source: root.source, revision: draft.source === 'edit', recalculated: draft.source === 'optimize', reused, apiRequests,
    validationMode: currentTemplate ? 'current-data' : reused || draft.id !== root.id ? 'stored-evidence' : 'current-data',
    generatedAt: root.created_at, expiresAt: new Date(root.created_at.getTime() + lifetime),
    quoteId: day.quoteId, day: day.day, date: day.date, savedDate: day.savedDate, route: day.route,
    start: day.start, deadline: day.deadline, departureKind: day.departureKind, departure: day.departure,
    origin: day.points.find(point => point.ref === 'start')?.name, destination: day.points.find(point => point.ref === 'end')?.name,
    via: day.vias.map(via => via.name), fixed: day.fixed, lunch: day.lunch, vehicle: day.vehicle,
    eligible, ineligible, usage: root.usage, ...(draft.result as unknown as Result) };
}

@Injectable()
export class DailyOptimizationService {
  private readonly running = new Map<string, Promise<BuildResult>>();

  constructor(private readonly db: PrismaService, private readonly contexts: DailyOptimizationContextService,
    private readonly templates?: SightseeingTemplatesService) {}

  async generate(quoteId: string, number: number, date: string | undefined, regenerate: boolean, actorId: number, automatic = false, allowAi = true) {
    const { planId, day, profile } = await this.contexts.load(quoteId, number, date);
    const baseline = await draftApprovalBaseline(this.db, planId);
    const model = itineraryAiModel();
    const fingerprint = hash(day, model);
    const matches = !regenerate && profile && this.templates ? await this.templates.matches(profile, day) : [];
    const cacheKey = `${planId}:${day.routeId}:${fingerprint}:${baseline ?? ''}:${matches.map(match => match.row.id).join(',')}:${automatic}:${regenerate}:${allowAi}`;
    if (!regenerate && !matches.length) {
      const prior = await this.cachedDraft(planId, day.routeId, fingerprint, baseline);
      if (prior) {
        const latest = automatic ? null : await this.db.dvi_daily_optimization_drafts.findFirst({ where: { root_id: prior.id }, orderBy: { id: 'desc' } });
        return view(latest ?? prior, prior, true, 0);
      }
    }
    const running = this.running.get(cacheKey);
    if (running) {
      const { draft } = await running;
      return view(draft, draft, true, 0, draft.source === 'template');
    }
    const promise = this.build(planId, day, fingerprint, model, regenerate, actorId, matches, baseline, automatic, allowAi);
    this.running.set(cacheKey, promise);
    try {
      const { draft, reused } = await promise;
      const latest = reused && !automatic ? await this.db.dvi_daily_optimization_drafts.findFirst({ where: { root_id: draft.id }, orderBy: { id: 'desc' } }) : null;
      const fallback = (draft.result as unknown as Result).attemptedRequests ?? 0;
      return view(latest ?? draft, draft, reused, reused ? 0 : draft.source === 'ai' ? 1 : fallback, draft.source === 'template' && !latest);
    } finally {
      this.running.delete(cacheKey);
    }
  }

  private async cachedDraft(planId: number, routeId: number, fingerprint: string, baseline?: string) {
    const row = await this.db.dvi_daily_optimization_drafts.findFirst({ where: {
      plan_id: planId, route_id: routeId, context_hash: fingerprint, root_id: null, status: 'complete',
      ...(this.templates && { source: { not: 'template' } }),
      cacheable: true, created_at: { gt: new Date(Date.now() - lifetime) },
    }, orderBy: { id: 'desc' } });
    if (!row || !baseline) return row;
    const context = row.road_context as unknown as DraftRoadContext;
    return context?.approval?.baseline === baseline &&
      context.approval.prices === await quoteVenuePrices(this.db, context.day.candidates.map(stop => stop.id)) ? row : null;
  }

  private async build(planId: number, day: SavedDay, fingerprint: string, model: string, regenerate: boolean, actorId: number,
    matches: TemplateMatch[], baseline?: string, automatic = false, allowAi = true): Promise<BuildResult> {
    const templateIds = [...new Set(matches.flatMap(match => reusableStopIds(match.stops)))];
    const draftDay = templateIds.some(id => !day.candidates.some(stop => stop.id === id))
      ? (await this.contexts.load(day.quoteId, day.day, day.date, templateIds)).day : day;
    const context = await loadDailyRoadContext(draftDay);
    if (baseline) context.approval = { baseline, preferredIds: draftDay === day ? [] : templateIds,
      prices: await quoteVenuePrices(this.db, draftDay.candidates.map(stop => stop.id)) };
    for (const match of matches) {
      const order = resolveTemplateOrder(context, match.stops);
      if (!order) continue;
      const saved = await this.saveTemplate(planId, fingerprint, actorId, context, match,
        { mode: 'approved-order', validation: order, autoAdded: [], rejectedSuggestions: [] });
      if (saved) return saved;
    }
    for (const match of matches) {
      const adapted = adaptTemplate(context, match.stops);
      if (!adapted) continue;
      const saved = await this.saveTemplate(planId, fingerprint, actorId, context, match, adapted);
      if (saved) return saved;
    }
    const validation = validateDailyDraft(context, []);
    const base = { plan_id: planId, route_id: day.routeId, quote_id: day.quoteId, context_hash: fingerprint,
      requested_by: actorId, road_context: json(context), cacheable: Boolean(context.roads) || day.blockers.length > 0 };
    const save = async (source: Source, result: Result) => ({ draft: await this.db.dvi_daily_optimization_drafts.create({
      data: { ...base, source, status: 'complete', result: json(result) },
    }), reused: false });
    const approved = regenerate ? null : freshApproval(context);
    if (approved) {
      const recommendation = { ...emptyOptimizationAdvice,
        sequence: approved.map(stop => ({ ...stop, reason: 'Reused from a previously approved order and validated against this day.' })) };
      return save('approved', { recommendation, validation: validateDailyDraft(context, approved), autoAdded: [], rejectedSuggestions: [] });
    }
    const reusedOrder = automatic && !regenerate ? (await findAutomaticSequence(this.db, 'daily', [context], []))?.[0] : undefined;
    if (reusedOrder) {
      const validOrder = validateDailyDraft(context, reusedOrder);
      if (validOrder.proposed?.road && !validOrder.blockers.length && !validOrder.skipped.length) {
        return save('reuse', { recommendation: emptyOptimizationAdvice, validation: validOrder, autoAdded: [], rejectedSuggestions: [] });
      }
    }
    if (!context.roads || !context.eligible.length || !validation.proposed || validation.status === 'tight') {
      return save('rules', buildModelDraft(context, emptyOptimizationAdvice));
    }
    if (matches.length) {
      const prior = await this.cachedDraft(planId, day.routeId, fingerprint, baseline);
      if (prior) return { draft: prior, reused: true };
    }
    if (!allowAi) return save('rules', buildModelDraft(context, emptyOptimizationAdvice));
    const key = process.env.OPENAI_API_KEY?.trim();
    if (!key) {
      if (automatic) return save('rules', { ...buildModelDraft(context, emptyOptimizationAdvice), providerFallback: true });
      throw new ServiceUnavailableException('The server is missing the OpenAI credential for daily optimization.');
    }
    const request = JSON.stringify(dailyOptimizationRequest(context, model));
    const run = await this.db.dvi_daily_optimization_drafts.create({
      data: { ...base, source: 'ai', status: 'requested', request_payload: request },
    });
    let providerRequestId: string | null = null;
    let raw: string | null = null;
    let usage: ReturnType<typeof tripAdvisorUsage> | undefined;
    try {
      const response = await fetch(endpoint, { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: request, signal: AbortSignal.timeout(automatic && !regenerate ? 25_000 : 75_000), redirect: 'error' });
      providerRequestId = response.headers.get('x-request-id');
      if (!response.ok) throw new Error(`Provider HTTP ${response.status}`);
      raw = await response.text();
      const reply = JSON.parse(raw) as TripAdvisorProviderResponse;
      usage = tripAdvisorUsage(reply, model);
      const recommendation = dailyOptimizationAdvice(reply, new Set(context.eligible.map(stop => stop.id)));
      const result = buildModelDraft(context, recommendation);
      if (automatic && regenerate) result.rulesProposal = buildModelDraft(context, emptyOptimizationAdvice).validation.proposed;
      return { draft: await this.db.dvi_daily_optimization_drafts.update({ where: { id: run.id },
        data: { status: 'complete', provider_request_id: providerRequestId, provider_response: raw, usage: json(usage), result: json(result) } }), reused: false };
    } catch {
      await this.db.dvi_daily_optimization_drafts.update({ where: { id: run.id }, data: {
        status: 'failed', provider_request_id: providerRequestId, provider_response: raw, usage: usage ? json(usage) : undefined,
      } });
      if (automatic) return save('rules', { ...buildModelDraft(context, emptyOptimizationAdvice), providerFallback: true, attemptedRequests: 1 });
      throw new ServiceUnavailableException('Luna did not return a usable daily recommendation. Try again.');
    }
  }

  private async saveTemplate(planId: number, fingerprint: string, actor: number, context: DraftRoadContext, match: TemplateMatch,
    adapted: NonNullable<ReturnType<typeof adaptTemplate>>): Promise<BuildResult | null> {
    const { day } = context;
    const key = { version_id: match.row.id, plan_id: planId, route_id: day.routeId, visit_date: day.date };
    const cost = await this.templates!.estimatedCallCost();
    const recommendation = { ...emptyOptimizationAdvice, sequence: match.stops.map(stop => ({ id: stop.id,
      preference: stop.preference ?? null, reason: 'From the approved sightseeing version.' })) };
    const { mode, ...evaluation } = adapted;
    const result: Result = { ...evaluation, recommendation, template: { versionId: match.row.id, version: match.row.version, mode } };
    const normalizedRoad = JSON.parse(JSON.stringify(context)) as DraftRoadContext;
    const normalizedResult = JSON.parse(JSON.stringify(result)) as Result;
    return this.db.$transaction(async tx => {
      const active = await tx.dvi_hotspot_day_plan_versions.findFirst({ where: { id: match.row.id, active_key: { not: null } } });
      if (!active) return null;
      const where = { version_id_plan_id_route_id_visit_date: key };
      const used = await tx.dvi_hotspot_day_plan_uses.findUnique({ where });
      if (used) {
        const prior = await tx.dvi_daily_optimization_drafts.findUnique({ where: { id: used.draft_id } });
        if (prior?.context_hash === fingerprint && isDeepStrictEqual(prior.road_context, normalizedRoad) && isDeepStrictEqual(prior.result, normalizedResult)) {
          await tx.dvi_hotspot_day_plan_uses.update({ where, data: { cache_hits: { increment: 1 } } });
          return { draft: prior, reused: true };
        }
      }
      const draft = await tx.dvi_daily_optimization_drafts.create({ data: {
        plan_id: planId, route_id: day.routeId, quote_id: day.quoteId, context_hash: fingerprint,
        requested_by: actor, road_context: json(normalizedRoad), source: 'template', status: 'complete', result: json(normalizedResult),
      } });
      await tx.dvi_hotspot_day_plan_uses.upsert({ where, create: { ...key, draft_id: draft.id, avoided_cost_usd: cost },
        update: { draft_id: draft.id } });
      return { draft, reused: false };
    });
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
    const { day } = await this.contexts.load(quoteId, number, context.day.date);
    if (hash(day, itineraryAiModel()) !== root.context_hash) throw new ConflictException('The saved day has changed. Generate a fresh draft before recalculating.');
    const latest = await this.db.dvi_daily_optimization_drafts.findFirst({ where: { root_id: root.id }, orderBy: { id: 'desc' } });
    const previousResult = row.result as unknown as Result;
    const checked = dailyRoadEligibility(context.day, context.roads);
    const result = { ...buildModelDraft(checked, previousResult.recommendation), ...(previousResult.template && { template: previousResult.template }) };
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
