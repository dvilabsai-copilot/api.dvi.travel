import { createHash } from 'node:crypto';
import { Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { dvi_itinerary_trip_advice_runs } from '@prisma/client';
import { PrismaService } from '../../../prisma.service';
import { TripAdvisorContextService } from './trip-advisor-context';
import { tripAdvisorMarkdown, tripAdvisorRequest, tripAdvisorUsage, type TripAdvisorProviderResponse } from './trip-advisor-luna';

const endpoint = 'https://api.openai.com/v1/responses';
type AdviceView = ReturnType<typeof adviceView>;

function adviceView(run: dvi_itinerary_trip_advice_runs, reused: boolean, apiRequests: number) {
  return { id: run.id, quoteId: run.quote_id, generatedAt: run.completed_at, markdown: run.response_markdown,
    model: JSON.parse(run.request_payload).model as string, reused, apiRequests, usage: run.usage };
}

@Injectable()
export class TripAdvisorService {
  private readonly running = new Map<string, Promise<AdviceView>>();

  constructor(private readonly db: PrismaService, private readonly contexts: TripAdvisorContextService) {}

  async recommend(quoteId: string, regenerate: boolean, actorId: number) {
    const { planId, context } = await this.contexts.load(quoteId);
    const contextHash = createHash('sha256').update(JSON.stringify(tripAdvisorRequest(context))).digest('hex');
    if (!regenerate) {
      const saved = await this.db.dvi_itinerary_trip_advice_runs.findFirst({
        where: { plan_id: planId, context_hash: contextHash, status: 'completed' }, orderBy: { id: 'desc' },
      });
      if (saved) return adviceView(saved, true, 0);
    }
    const runKey = `${planId}:${contextHash}`;
    const existing = this.running.get(runKey);
    if (existing) return { ...await existing, apiRequests: 0 };
    const key = process.env.OPENAI_API_KEY?.trim();
    if (!key) throw new ServiceUnavailableException('The Trip Advisor is unavailable because the server credential is missing.');
    const run = this.generate({ planId, quoteId, contextHash, actorId, context, key });
    this.running.set(runKey, run);
    try { return await run; }
    finally { this.running.delete(runKey); }
  }

  private async generate(args: { planId: number; quoteId: string; contextHash: string; actorId: number;
    context: Awaited<ReturnType<TripAdvisorContextService['load']>>['context']; key: string }) {
    const payload = JSON.stringify(tripAdvisorRequest(await this.contexts.addRoadFacts(args.context)));
    const run = await this.db.dvi_itinerary_trip_advice_runs.create({ data: {
      plan_id: args.planId, quote_id: args.quoteId, context_hash: args.contextHash, requested_by: args.actorId,
      status: 'requested', request_payload: payload,
    } });
    let providerResponse: string | null = null;
    let providerRequestId: string | null = null;
    let usage: ReturnType<typeof tripAdvisorUsage> | undefined;
    try {
      const response = await fetch(endpoint, { method: 'POST', headers: {
        Authorization: `Bearer ${args.key}`, 'Content-Type': 'application/json',
      }, body: payload, signal: AbortSignal.timeout(95000), redirect: 'error' });
      providerRequestId = response.headers.get('x-request-id');
      if (!response.ok) throw new Error('The provider rejected the request');
      const raw = await response.text();
      // Gateway errors need no body in the audit. Provider JSON is the original response.
      const data = JSON.parse(raw) as TripAdvisorProviderResponse;
      if (!data || typeof data !== 'object') throw new Error('Invalid response');
      providerResponse = raw;
      usage = tripAdvisorUsage(data);
      const markdown = tripAdvisorMarkdown(data);
      if (data.status !== 'completed' || !markdown) throw new Error('No completed advice returned');
      const saved = await this.db.dvi_itinerary_trip_advice_runs.update({ where: { id: run.id }, data: {
        status: 'completed', completed_at: new Date(), response_markdown: markdown, provider_response: providerResponse,
        provider_request_id: providerRequestId, usage, estimated_cost_usd: usage.estimatedCostUsd,
      } });
      return adviceView(saved, false, 1);
    } catch {
      await this.db.dvi_itinerary_trip_advice_runs.update({ where: { id: run.id }, data: {
        status: 'failed', completed_at: new Date(), provider_response: providerResponse, provider_request_id: providerRequestId,
        usage, estimated_cost_usd: usage?.estimatedCostUsd,
      } });
      throw new ServiceUnavailableException('Luna could not finish reviewing this itinerary. Try again.');
    }
  }

  async audit(quoteId: string, runId: number) {
    const run = await this.db.dvi_itinerary_trip_advice_runs.findFirst({ where: { id: runId, quote_id: quoteId } });
    if (!run) throw new NotFoundException('Trip Advisor run not found.');
    return { id: run.id, quoteId: run.quote_id, status: run.status, createdAt: run.created_at, completedAt: run.completed_at,
      openAIEndpoint: endpoint, providerRequestId: run.provider_request_id, requestPayload: JSON.parse(run.request_payload),
      response: run.provider_response ? JSON.parse(run.provider_response) : null, responseMarkdown: run.response_markdown,
      usage: run.usage, estimatedCostUsd: run.estimated_cost_usd?.toNumber() ?? null };
  }
}
