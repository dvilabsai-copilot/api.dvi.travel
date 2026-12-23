import { randomUUID } from 'node:crypto';
import { elasticComparisonCards } from './elastic-comparison';
import { BadRequestException } from '@nestjs/common';
import type { PrismaService } from '../../../prisma.service';
import type { DailyOptimizationContextService } from './daily-optimization-context';
import { destinationJson } from './destination-intelligence.service';
import { decodeElasticPlacement, decodeElasticRank, elasticAiMode, requestElasticAi, recordElasticAdoption, recordElasticUnused, type Placement } from './elastic-ai-provider';
import { readElasticPreview } from './elastic-approval';
import type { ElasticBoundary, ElasticDraft, ElasticProofInput, ElasticSource } from './elastic-contract';
import { elasticContext, elasticDraftId, elasticDraftView, elasticOnly, readElasticDraft, type ElasticDraftState } from './elastic-draft';
import { elasticContextHash, elasticHash, elasticInitialDays, elasticPreviewKind, elasticStale, prepareElasticSchedule, showElasticDay, type StoredOption } from './elastic-preview';
import type { ElasticPart } from './elastic-policy';
import { approvalHash, protectedItineraryState } from './itinerary-approval-state';
import { readApprovedRebuildRows } from '../engines/helpers/approved-hotspot-rebuild';
import type { Scope } from './smart-add.service';
import type { prepareStay } from './smart-stay';

type Stay = Awaited<ReturnType<typeof prepareStay>>;
type State = Awaited<ReturnType<typeof protectedItineraryState>>;
type Prepared = Awaited<ReturnType<typeof prepareElasticSchedule>>;
type RecommendationInput = ElasticProofInput & { previewId: string };
export function parseElasticRecommendation(body: unknown): RecommendationInput {
  if (!elasticOnly(body, ['previewId', 'version', 'stateHash']) || !elasticDraftId(body.previewId) ||
      !Number.isSafeInteger(body.version) || Number(body.version) < 0 || !elasticHash(body.stateHash)) {
    throw new BadRequestException('Invalid Elastic recommendation request.');
  }
  return body as RecommendationInput;
}

function placementInput(prepared: Prepared, draft: ElasticDraft) {
  const visits = [...prepared.scheduled.filter(item => !prepared.requested.some(wanted => wanted.venueId === item.venueId)),
    ...prepared.requested];
  if (!visits.length || visits.length > 12 || !prepared.routeIds.length || prepared.routeIds.length > 4 ||
      prepared.withdrawn.length || prepared.incomplete) return null;
  const tokens = new Map(visits.map((visit, index) => ['v' + index.toString(36), visit]));
  const routes = new Map(prepared.routeIds.map((id, index) => [index, id]));
  const options = new Map<string, number[]>();
  const validModes = new Map<number, string[]>();
  const days = [];
  for (const [index, route] of routes) {
    const { context, bounds } = prepared.contextsByRoute.get(route)!;
    const { day, roads } = context;
    if (!roads) return null;
    const modes = ['normal'];
    if (bounds.earliest < day.start) modes.push('early');
    if (bounds.latest > day.deadline) modes.push('late');
    if (modes.length === 3) modes.push('both');
    validModes.set(index, modes);
    const points = [['S', 'start'], ['E', 'end'], ...day.fixed.map((item, i) => ['F' + i, item.ref]),
      ...day.vias.map((item, i) => ['P' + i, item.ref])];
    const venues = [];
    for (const [token, visit] of tokens) {
      const id = visit.entrances.get(route);
      const candidate = day.candidates.find(item => item.id === id);
      if (!candidate?.duration || !candidate.windows.length) continue;
      const dates = options.get(token) ?? [];
      dates.push(index);
      options.set(token, dates);
      points.push([token, 'h' + id]);
      venues.push({ token, source: visit.source, sequence: visit.manualSequence ?? null, duration: candidate.duration,
        windows: candidate.windows.map(({ start, end, lastEntry }) => [start, end, lastEntry ?? null]) });
    }
    const refs = points.map(([, ref]) => roads.refs.indexOf(ref));
    const matrix = refs.map(from => refs.map(to => from === to ? 0 : roads.matrix[from]?.[to]?.[0] ?? null));
    if (refs.some(index => index < 0) || matrix.some(row => row.includes(null))) return null;
    days.push({ day: index, order: points.map(([label]) => label), venues, matrix, modes, start: day.start,
      cutoff: day.deadline, earliest: bounds.earliest, latest: bounds.latest,
      fixed: day.fixed.map(({ start, end }, i) => ['F' + i, start, end]),
      via: day.vias.map((_, i) => 'P' + i), lunch: day.lunch ? [780, 825] : null });
  }
  if (options.size !== tokens.size) return null;
  return { anonymous: { preference: draft.preference, days }, tokens, routes, options, validModes };
}

function recheckPlacement(prepared: Prepared, placements: Placement[], facts: NonNullable<ReturnType<typeof placementInput>>,
  draft: ElasticDraft): StoredOption | null {
  const verified = [];
  for (const proposal of placements) {
    const parts: ElasticPart[] = [];
    const moves: StoredOption['option']['moves'] = [];
    let extra = 0;
    let evaluated = 0;
    for (const day of proposal.days) {
      const routeId = facts.routes.get(day.day)!;
      const stops = day.order.map(token => facts.tokens.get(token)!);
      const result = prepared.evaluate({ routeId, stops }, day.mode === 'normal');
      if (result.status !== 'fit') break;
      if ((day.mode === 'early' && result.value.lateMinutes) || (day.mode === 'late' && result.value.earlyMinutes)) break;
      evaluated++;
      if (result.value.data) parts.push(result.value.data);
      extra += result.value.extraMinutes;
      stops.forEach(stop => {
        if (stop.rowId && stop.routeId && stop.routeId !== routeId) {
          moves.push({ venueId: stop.venueId, rowId: stop.rowId, fromRouteId: stop.routeId, toRouteId: routeId });
        }
      });
    }
    if (!parts.length || evaluated !== facts.routes.size || !prepared.accept(parts)) continue;
    const timeChanges = parts.flatMap(({ context: { day }, validation, originalStart, originalCutoff }) => {
      const required: ElasticBoundary[] = [];
      if (day.start < originalStart) required.push('EARLY_START');
      if (day.start > originalStart && draft.hours?.some(h => h.routeId === day.routeId && h.start === day.start)) {
        required.push('LATE_START');
      }
      if (day.deadline > originalCutoff) required.push('LATE_RETURN');
      return day.start !== originalStart || day.deadline !== originalCutoff ? [{ routeId: day.routeId, required, oldStart: originalStart, newStart: day.start,
        oldArrival: day.saved.arrival, newArrival: validation.proposed!.arrival, oldCutoff: originalCutoff, newCutoff: day.deadline }] : [];
    });
    const option: StoredOption['option'] = {
      optionId: randomUUID(), status: timeChanges.length || moves.length ? 'needs_consent' : 'verified', removed: [], omitted: [],
      included: prepared.requested.map(item => item.venueId), timeChanges, moves, days: parts.map(showElasticDay),
      evidenceCodes: ['KEEP_ALL_MANUAL', 'VERIFIED_AI_PLACEMENT', ...(moves.length ? ['MOVED_VISIT'] : []),
        ...(timeChanges.length ? ['BOUNDARY_CHANGE'] : [])],
    };
    verified.push({ option, parts, extra });
  }
  return verified.sort((a,b) => a.extra - b.extra || a.option.moves.length - b.option.moves.length)[0] ?? null;
}

export function elasticPeers(options: StoredOption[], recommendedId: string | null) {
  const first = options.find(item => item.option.optionId === recommendedId)?.option;
  if (!first || first.status === 'provisional') return [];
  const business = (option: StoredOption['option']) => approvalHash([
    option.included, option.omitted, option.removed.map(item => [item.rowId, item.source]),
    option.timeChanges.reduce((sum, item) => sum + item.oldStart - item.newStart + (item.newCutoff ?? 0) - (item.oldCutoff ?? 0), 0),
  ]);
  return options.filter(item => item.option.status !== 'provisional' && business(item.option) === business(first)).slice(0, 8);
}

export async function recommendElastic(db: PrismaService, contexts: DailyOptimizationContextService, scope: Scope,
  quote: string, stay: Stay, state: State, draftId: string, input: RecommendationInput) {
  const stored = await readElasticPreview(db, quote, scope, input.previewId);
  const mode = elasticAiMode();
  if (mode === 'off' || stored.response.lunchOnly || stored.response.source !== 'rules' ||
      stored.options.some(item => item.option.legacyRetiming || item.option.evidenceCodes.includes('REPLACEMENT_HISTORY')) ||
      !process.env.OPENAI_API_KEY?.trim()) return stored.response;
  const context = elasticContext(stay);
  const row = await readElasticDraft(db, scope, context, draftId);
  const draft = elasticDraftView(row);
  if (row.discarded_at || row.expires_at <= new Date() || draft.version !== input.version || draft.stateHash !== input.stateHash ||
      stored.response.draftId !== draftId || stored.response.version !== draft.version || stored.response.stateHash !== draft.stateHash ||
      stored.contextHash !== elasticContextHash(stay) || stored.savedHash !== row.saved_hash) throw elasticStale();
  const deadline = Date.now() + 5000;
  const reservation = {
    family: state.revision?.original_plan_id ?? scope.planId, planId: scope.planId,
    groupHash: context.stayKey, key: [scope.actor, scope.costs, scope.routeId, context.stayKey, stored.contextHash,
      stored.savedHash, draft.id, draft.version, draft.stateHash, stored.response.mode, stored.response.coverage,
      draft.requests, draft.preference],
    expiresAt: stored.response.expiresAt,
  };
  let options = [...stored.options], recommended = stored.response.recommendedOptionId;
  let source: ElasticSource = 'rules';
  const adoption: { id: string; output: unknown; cached: boolean }[] = [];
  const alreadyFull = options.some(item => item.option.status !== 'provisional' && !item.option.removed.length && !item.option.omitted.length);
  if (draft.requests.length && !alreadyFull && stored.response.coverage !== 'missing_data') {
    const prepared = await prepareElasticSchedule(contexts, scope, quote, stay, draft, stored.response, deadline, false,
      row.state as unknown as ElasticDraftState, elasticInitialDays(row.baseline.snapshot));
    const placement = placementInput(prepared, draft);
    if (placement && Date.now() < deadline) {
      const answer = await requestElasticAi(db, 'placement', { ...reservation, anonymous: placement.anonymous }, deadline,
        data => decodeElasticPlacement(data, placement.options, placement.validModes));
      if (answer) {
        const verified = recheckPlacement(prepared, answer.result, placement, draft);
        if (verified) {
          adoption.push({ id: answer.id, output: { proposals: answer.result }, cached: answer.cached });
          options = [verified, ...options];
          recommended = verified.option.optionId;
          source = answer.cached ? 'cached' : 'ai_placement';
        } else if (!answer.cached) await recordElasticUnused(db, answer.id, 'rejected');
      }
    }
  }

  const comparable = elasticPeers(options, recommended);
  if (comparable.length >= 2 && draft.preference !== 'neutral' && Date.now() < deadline) {
    const aliases = new Map(comparable.map(({ option }, index) => ['option-' + index, option]));
    const allowed = new Map([...aliases].map(([id, option]) => [id, option.evidenceCodes]));
    const current = [...aliases].find(([, option]) => option.optionId === recommended)?.[0];
    const anonymous = { preference: draft.preference, defaultOption: current,
      options: [...aliases].map(([optionId, option]) => ({ optionId, evidenceCodes: option.evidenceCodes, moves: option.moves.length,
        waiting: option.days.reduce((sum, day) => sum + day.waiting, 0),
        driving: option.days.reduce((sum, day) => sum + day.roadMinutes, 0),
        pickupChange: option.timeChanges.map(item => item.oldStart - item.newStart),
        returnChange: option.timeChanges.map(item => item.newArrival - (item.oldArrival ?? item.newArrival)) })) };
    const peerFacts = [...aliases.values()].map(({ optionId: _optionId, ...facts }) => facts);
    const answer = await requestElasticAi(db, 'rank', { ...reservation, key: [reservation.key, peerFacts], anonymous },
      deadline, data => decodeElasticRank(data, allowed));
    if (answer && answer.result.optionId !== current) {
      recommended = aliases.get(answer.result.optionId)!.optionId;
      source = answer.cached ? 'cached' : 'ai_ranked';
      adoption.push({ id: answer.id, output: answer.result, cached: answer.cached });
    }
  }
  if (!adoption.length) return stored.response;
  const latest = await readElasticDraft(db, scope, context, draftId);
  const currentState = await protectedItineraryState(db, scope.planId);
  const currentRows = await readApprovedRebuildRows(db, scope.planId, currentState.routes.map(route => route.itinerary_route_ID));
  const stable = latest.version === draft.version && !latest.discarded_at &&
    elasticDraftView(latest).stateHash === draft.stateHash && latest.saved_hash === stored.savedHash &&
    approvalHash([currentState.hash, currentRows]) === stored.savedHash;
  if (!stable || mode === 'shadow' || Date.now() >= deadline) {
    for (const attempt of adoption) if (!attempt.cached) await recordElasticUnused(db, attempt.id, stable && mode === 'shadow' ? 'shadow' : 'stale');
    return stored.response;
  }
  const previewId = randomUUID();
  const response = { ...stored.response, previewId, source, recommendedOptionId: recommended, options: options.map(item => item.option) };
  response.comparisonCards = elasticComparisonCards(response);
  await db.dvi_destination_planning_runs.create({ data: { kind: elasticPreviewKind, scope: quote,
    actor_id: scope.actor, context_hash: approvalHash(previewId), snapshot: destinationJson({ ...stored, response, options }) } });
  for (const attempt of adoption) if (!attempt.cached) await recordElasticAdoption(db, attempt.id, attempt.output, true);
  return response;
}
