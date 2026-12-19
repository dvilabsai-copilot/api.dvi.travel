import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { DailyOptimizationContextService } from './daily-optimization-context';
import { arrivalPolicy, loadDailyRoadContext } from './daily-optimization-scheduler';
import { bufferedRoadMinutes, sightseeingDriveMinutes } from './arrival-time-policy';
import { END, MAX_DRAFT_STOPS, venueRef, type DraftRoadContext } from './daily-optimization.types';
import { destinationJson } from './destination-intelligence.service';
import type { ElasticBoundary, ElasticDraft, ElasticPreviewDay, ElasticPreviewInput, ElasticPreviewResponse } from './elastic-contract';
import { elasticContext, elasticDraftView, elasticOnly, readElasticDraft, type ElasticDraftState } from './elastic-draft';
import { elasticAtBounds, permittedElasticBounds, type ElasticBounds, type ElasticPart } from './elastic-policy';
import { solveElasticStay, type ElasticSequence, type ElasticVisit } from './elastic-stay-search';
import { approvalHash } from './itinerary-approval-state';
import { venueKey } from './smart-add-remaining';
import type { Scope } from './smart-add.service';
import { policyHash, routingHash, type prepareStay } from './smart-stay';
import { tripDay } from './whole-trip-policy';

type Stay = Awaited<ReturnType<typeof prepareStay>>;
type InitialDay = { routeId: number; start: number; deadline: number };
export function elasticInitialDays(snapshot: unknown): InitialDay[] {
  return (snapshot as { routes?: InitialDay[] } | null)?.routes ?? [];
}
const duration = 15 * 60_000;
export const elasticPreviewKind = 'elastic-preview';
export const elasticStale = () => new ConflictException('The saved route or Elastic draft changed. Check the selection again.');
export const elasticHash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const minute = (time?: string | null) => {
  const match = time?.match(/^(\d{2}):(\d{2})/);
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
};
export function parseElasticPreview(body: unknown): ElasticPreviewInput {
  if (!elasticOnly(body, ['version', 'stateHash', 'mode', 'alternatives', 'deeper']) ||
      !Number.isSafeInteger(body.version) || Number(body.version) < 0 || !elasticHash(body.stateHash) ||
      (body.mode !== 'stay' && body.mode !== 'day') ||
      (body.alternatives !== undefined && typeof body.alternatives !== 'boolean') ||
      (body.deeper !== undefined && typeof body.deeper !== 'boolean')) throw new BadRequestException('Invalid Elastic preview request.');
  return body as ElasticPreviewInput;
}

type PreviewResponse = ElasticPreviewResponse;
export type StoredOption = { option: PreviewResponse['options'][number]; parts: ElasticPart[] };
export type PreviewSnapshot = {
  response: PreviewResponse;
  planId: number;
  anchorRouteId: number;
  savedHash: string;
  contextHash: string;
  options: StoredOption[];
};

function timingBounds(stay: Stay, day: DraftRoadContext['day'], draft: ElasticDraft): ElasticBounds {
  const at = day.day - 1;
  const endpoint = stay.trip.endpointSources[at];
  const before = stay.trip.context.travelDays[at - 1];
  const following = stay.trip.context.travelDays[at + 1];
  const last = before?.timeline.at(-1);
  const previousArrival = minute(last?.end);
  const bounds = permittedElasticBounds(day, Boolean(endpoint?.pickupHotelId && endpoint.pickupHotelPoint),
    Boolean(endpoint?.overnightHotelId && endpoint.overnightHotelPoint), previousArrival, minute(following?.routeStart));
  for (const decision of draft.declined.filter(item => item.routeId === day.routeId)) {
    if (decision.boundary === 'EARLY_START') bounds.earliest = day.start;
    else bounds.latest = day.deadline;
  }
  return bounds;
}

export async function prepareElasticSchedule(contexts: DailyOptimizationContextService, scope: Scope, quote: string, stay: Stay,
  draft: ElasticDraft, input: ElasticPreviewInput, deadline: number, fresh = false, ledger?: ElasticDraftState,
  baseline: InitialDay[] = []) {
  const scoped = stay.days.filter(({ day, protectedBy }) =>
    !protectedBy.length && (input.mode === 'stay' || day.routeId === scope.routeId));
  const isManaged = (control: Stay['policy']['controls'][number]) =>
    control.source === 'elastic-manual' && draft.confirmed?.includes(venueKey(control.id));
  const movable = stay.policy.controls.filter(c => !c.locked && (c.auto || isManaged(c)) && scoped.some(({ day }) => day.routeId === c.route));
  const wanted = new Set(draft.requests.map(item => item.venueId));
  const displaced = (ledger?.displaced ?? []).filter(item => !wanted.has(item.venueId) && !stay.policy.excluded.has(item.venueId) &&
    !stay.policy.controls.some(control => venueKey(control.id) === item.venueId) &&
    scoped.some(({ day }) => day.routeId === item.routeId));
  const preferred = [...new Set([...movable.map(item => item.id), ...displaced.map(item => item.entranceId),
    ...stay.all.filter(item => wanted.has(item.id)).flatMap(item => item.availability.map(slot => slot.entranceId))])];
  const contextsByRoute = new Map<number, { context: DraftRoadContext; bounds: ElasticBounds }>();
  let incomplete = false;
  for (const { day: original, graph } of scoped) {
    if (Date.now() >= deadline) { incomplete = true; break; }
    const corridor = stay.snapshot.corridors.find(value => value.route === original.routeId)?.ids;
    const loaded = await contexts.load(quote, original.day, undefined, preferred, undefined, undefined, true,
      stay.trip, preferred, undefined, corridor);
    if (loaded.planId !== scope.planId || loaded.day.routeId !== original.routeId || loaded.day.date !== original.date) throw elasticStale();
    const base = tripDay(loaded.day, stay.policy.rules);
    const locked = stay.policy.controls.filter(control => control.route === base.routeId && (control.locked || (!control.auto && !isManaged(control))));
    const fixed = locked.flatMap(row => {
      const originalStop = base.saved.stops.find(stop => stop.ref === 'h' + row.id && stop.kind === 'visit');
      if (!originalStop || originalStop.start === null || originalStop.end === null) return [];
      return [{ ...originalStop, start: originalStop.start, end: originalStop.end, id: row.id }];
    });
    const fixedRefs = new Set(fixed.map(stop => stop.ref));
    const day = { ...base, fixed: [...base.fixed, ...fixed].sort((a,b) => a.start - b.start),
      saved: { ...base.saved, stops: base.saved.stops.map(stop => fixedRefs.has(stop.ref) ? { ...stop, kind: 'fixed' as const } : stop) } };
    const context = await loadDailyRoadContext(day, fresh, { stayGraph: graph ?? 'auto', smartAdd: true, explainAll: true, deadlineMs: deadline });
    contextsByRoute.set(day.routeId, { context, bounds: timingBounds(stay, day, draft) });
  }
  const routeIds = [...contextsByRoute.keys()];
  const scheduled: ElasticVisit[] = movable.flatMap(control => {
    const original = contextsByRoute.get(control.route)?.context.day;
    const saved = original?.saved.stops.some(stop => stop.kind === 'visit' && stop.ref === 'h' + control.id);
    if (!original || !saved) return [];
    const venueId = venueKey(control.id);
    const entrances = new Map<number, number>([[control.route, control.id]]);
    for (const [routeId, target] of contextsByRoute) {
      if (routeId === control.route || stay.policy.excluded.has(venueId)) continue;
      const candidate = target.context.day.candidates.find(visit => venueKey(visit.id) === venueId &&
        visit.membership.length && !visit.routingHold);
      if (candidate) entrances.set(routeId, candidate.id);
    }
    return [{ venueId, routeId: control.route, rowId: control.rowId, source: control.auto ? 'auto' as const : 'manual' as const,
      priority: original.candidates.find(item => item.id === control.id)?.priority ?? 0, entrances }];
  });
  const withdrawn = scheduled.filter(item => item.source === 'manual' && !wanted.has(item.venueId));
  const existingRequested = scheduled.filter(item => item.source === 'manual' && wanted.has(item.venueId));
  const restore = displaced.flatMap<ElasticVisit>(item => {
    const target = contextsByRoute.get(item.routeId)?.context;
    if (!target?.eligible.some(venue => venue.id === item.entranceId)) return [];
    return [{ ...item, source: 'auto' as const, entrances: new Map([[item.routeId, item.entranceId]]) }];
  });
  const requested: ElasticVisit[] = draft.requests.map(item => {
    const existing = existingRequested.find(visit => visit.venueId === item.venueId);
    if (existing) return { ...existing, manualSequence: item.sequence };
    const candidate = stay.all.find(venue => venue.id === item.venueId);
    return { venueId: item.venueId, source: 'manual', manualSequence: item.sequence, priority: candidate?.priority ?? 0,
      entrances: new Map(candidate?.availability.filter(slot => slot.requestable && contextsByRoute.has(slot.routeId))
        .map(slot => [slot.routeId, slot.entranceId])) };
  });
  const evaluate = (sequence: ElasticSequence, normalOnly: boolean) => {
    const target = contextsByRoute.get(sequence.routeId)!;
    const chosen = sequence.stops.map(visit => visit.entrances.get(sequence.routeId)!);
    const manual = chosen.filter((_, index) => sequence.stops[index].source === 'manual');
    const selected = chosen.filter((_, index) => sequence.stops[index].source === 'manual' ||
      sequence.stops[index].routeId !== sequence.routeId);
    const saved = target.context.day;
    const initial = baseline.find(day => day.routeId === sequence.routeId);
    if (initial && (initial.start > saved.start || initial.deadline < saved.deadline)) {
      const ordinary = { ...saved, start: Math.max(saved.start, initial.start), deadline: Math.min(saved.deadline, initial.deadline) };
      const contracted = elasticAtBounds(target.context, ordinary, chosen, selected, manual,
        { earliest: ordinary.start, latest: ordinary.deadline }, stay.policy.rules.maxKm, true, deadline);
      if (contracted.status === 'fit') {
        contracted.value.data.originalStart = saved.start;
        contracted.value.data.originalCutoff = saved.deadline;
        return contracted;
      }
    }
    return elasticAtBounds(target.context, target.context.day, chosen, selected, manual, target.bounds,
      stay.policy.rules.maxKm, normalOnly, deadline);
  };
  const inboundByRoute = new Map([...contextsByRoute].map(([routeId, target]) => {
    const table = target.context.roads;
    return [routeId, new Map(table?.refs.map((ref, index) => {
      const values = table.matrix.flatMap((row, from) => from === index ? [] : [row[index] ?
        (ref === END ? bufferedRoadMinutes(row[index][0], true) : sightseeingDriveMinutes(row[index][0], row[index][1])) : 0]);
      return [ref, values.length ? Math.min(...values) : 0];
    }))];
  }));
  const canAllocate = (routeId: number, stops: readonly ElasticVisit[]) => {
    const target = contextsByRoute.get(routeId)!;
    const day = target.context.day;
    const dwell = stops.reduce((minutes, visit) => minutes +
      (day.candidates.find(candidate => candidate.id === visit.entrances.get(routeId))?.duration ?? 0), 0);
    const fixed = day.fixed.reduce((minutes, stop) => minutes + stop.end - stop.start, 0);
    if (stops.length + day.fixed.length > MAX_DRAFT_STOPS) return false;
    const inbound = (ref: string) => inboundByRoute.get(routeId)?.get(ref) ?? 0;
    const driving = inbound(END) + stops.reduce((minutes, visit) => minutes + inbound(venueRef(visit.entrances.get(routeId)!)), 0);
    const targetTime = arrivalPolicy({ ...day, deadline: target.bounds.latest }).target;
    return dwell + fixed + driving <= targetTime - target.bounds.earliest;
  };
  return { requested, scheduled: [...scheduled.filter(item => item.source !== 'manual'), ...existingRequested, ...restore],
    withdrawn, routeIds, evaluate, canAllocate, incomplete, contextsByRoute };
}

export const showElasticDay = ({ context: { day }, validation }: ElasticPart): ElasticPreviewDay => ({
  routeId: day.routeId, day: day.day, start: day.start, arrival: validation.proposed!.arrival, target: validation.policy.target,
  cutoff: day.deadline, waiting: validation.proposed!.waitingMinutes, roadKm: validation.proposed!.road!.km,
  roadMinutes: validation.proposed!.road!.minutes, previousKm: day.saved.recordedKm, previousMinutes: day.saved.recordedDriveMinutes,
  stops: validation.proposed!.stops.map(({ id, name, kind, start, end, departPrevious, arrive, km }) =>
    ({ id, name, kind, start, end, departPrevious, arrive, km })),
});

export const elasticContextHash = (stay: Stay) => approvalHash([
  stay.snapshot.baseline, stay.snapshot.evidence, stay.snapshot.prices, policyHash(stay.policy), routingHash(),
  process.env.ELASTIC_HOTEL_EARLIEST_MINUTE, process.env.ELASTIC_HOTEL_LATEST_CUTOFF_MINUTE,
  process.env.ELASTIC_HOTEL_MIN_REST_MINUTES,
]);

export async function createElasticPreview(db: Prisma.TransactionClient, contexts: DailyOptimizationContextService, scope: Scope,
  quote: string, stay: Stay, draftId: string, input: ElasticPreviewInput) {
  const context = elasticContext(stay);
  const row = await readElasticDraft(db, scope, context, draftId);
  const draft = elasticDraftView(row);
  if (row.discarded_at || row.expires_at <= new Date() || row.saved_hash !== context.savedHash ||
      draft.version !== input.version || draft.stateHash !== input.stateHash) throw elasticStale();
  const deadline = Date.now() + (input.deeper ? 19_000 : 8_000);
  const prepared = await prepareElasticSchedule(contexts, scope, quote, stay, draft, input, deadline, false,
    row.state as unknown as ElasticDraftState, elasticInitialDays(row.baseline.snapshot));
  const { requested, scheduled, routeIds } = prepared;
  const readFailure = prepared.incomplete || !routeIds.length;
  const result = readFailure ? { coverage: 'limited' as const, checks: { states: 0, evaluated: 0, cached: 0 }, options: [] }
    : solveElasticStay({ ...prepared, saved: scheduled, preference: draft.preference, alternatives: input.alternatives,
      deadline, maxChecks: input.deeper ? 12_000 : 1500 });
  const options: StoredOption[] = result.options.slice(0, 64).map(solution => {
    const parts = solution.days.map(day => day.data);
    const timeChanges = parts.flatMap(({ context: { day }, validation, originalStart, originalCutoff }) => {
      const required: ElasticBoundary[] = [];
      if (day.start < originalStart) required.push('EARLY_START');
      if (day.deadline > originalCutoff) required.push('LATE_RETURN');
      if (day.start === originalStart && day.deadline === originalCutoff) return [];
      return [{ routeId: day.routeId, oldStart: originalStart, newStart: day.start,
        oldArrival: day.saved.arrival, newArrival: validation.proposed!.arrival, oldCutoff: originalCutoff, newCutoff: day.deadline, required }];
    });
    const moves = solution.order.flatMap(day => day.stops.filter(stop => stop.rowId && stop.routeId && stop.routeId !== day.routeId)
      .map(stop => ({ venueId: stop.venueId, rowId: stop.rowId!, fromRouteId: stop.routeId!, toRouteId: day.routeId })));
    const removed = [...solution.removed, ...prepared.withdrawn].flatMap(stop => stop.rowId && stop.routeId ? [{
      rowId: stop.rowId, venueId: stop.venueId, routeId: stop.routeId, source: stop.source === 'auto' ? 'auto' as const : 'manual' as const,
      reason: prepared.withdrawn.includes(stop) ? 'Deselected in this draft.' :
        stop.source === 'auto' ? 'Lowest-priority automatic visit at this replacement stage.' : 'Oldest eligible manual selection.',
    }] : []);
    const omitted = solution.omitted;
    const status = result.coverage !== 'complete' && (removed.length || omitted.length) ? 'provisional' :
      timeChanges.length || moves.length || removed.length || omitted.length ? 'needs_consent' : 'verified';
    const evidenceCodes = [omitted.length ? 'PARTIAL_REQUEST' : 'KEEP_ALL_MANUAL'];
    if (timeChanges.length) evidenceCodes.push('BOUNDARY_CHANGE');
    if (moves.length) evidenceCodes.push('MOVED_VISIT');
    if (removed.length) evidenceCodes.push('REPLACED_VISIT');
    if (solution.tier === 2) evidenceCodes.push('FIFO');
    return { option: {
      optionId: randomUUID(), status, included: requested.filter(item => !omitted.includes(item.venueId)).map(item => item.venueId),
      omitted, removed, moves, timeChanges, evidenceCodes, days: parts.map(showElasticDay),
    }, parts };
  });
  if (options.some(option => option.option.days.length !== routeIds.length)) throw elasticStale();
  const reasons = requested.flatMap<PreviewResponse['reasons'][number]>(visit => {
    if (options.some(value => value.option.included.includes(visit.venueId))) return [];
    const known = stay.all.find(value => value.id === visit.venueId);
    const explanation = known?.availability.map(slot => slot.reason)[0];
    if (result.coverage === 'limited') return [{ venueId: visit.venueId, code: 'LIMITED', reason: 'The search budget ran out before the full result could be determined.' }];
    if (result.coverage === 'missing_data' || !visit.entrances.size) return [{
      venueId: visit.venueId, code: known ? 'MISSING_DATA' : 'UNAVAILABLE',
      reason: explanation ?? 'This venue is unavailable in the current scope.',
    }];
    return [{ venueId: visit.venueId, code: 'NO_FIT', reason: 'No measured itinerary fits this selection within the allowed schedule.' }];
  });
  const previewId = randomUUID();
  const response: PreviewResponse = { ...input, source: 'rules', draftId, previewId, requestedIds: requested.map(visit => visit.venueId),
    coverage: result.coverage, options: options.map(option => option.option), recommendedOptionId: options[0]?.option.optionId ?? null,
    expiresAt: new Date(Date.now() + duration).toISOString(), reasons, checks: result.checks };
  const snapshot: PreviewSnapshot = { response, savedHash: row.saved_hash, contextHash: elasticContextHash(stay),
    planId: scope.planId, anchorRouteId: scope.routeId, options };
  const latest = await readElasticDraft(db, scope, context, draftId);
  if (latest.version !== draft.version || latest.discarded_at) throw elasticStale();
  await db.dvi_destination_planning_runs.create({ data: {
    kind: elasticPreviewKind, scope: quote, actor_id: scope.actor, context_hash: approvalHash(previewId),
    snapshot: destinationJson(snapshot),
  } });
  return response;
}
