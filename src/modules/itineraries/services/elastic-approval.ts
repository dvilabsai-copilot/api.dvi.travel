import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../../../prisma.service';
import type { HotspotEngineService } from '../engines/hotspot-engine.service';
import {
  approvedRowsEvidence, approvedWallClock, planApprovedHotspotRebuild, readApprovedRebuildRows,
  type ApprovedDay, type PlannedRebuild, type RebuildRows,
} from '../engines/helpers/approved-hotspot-rebuild';
import { TimeConverter } from '../engines/helpers/time-converter';
import { lockItineraryForRebuild, withRebuildTransactionRetry } from '../utils/rebuild-transaction.util';
import type { DailyOptimizationContextService } from './daily-optimization-context';
import { dailyRoadEligibility } from './daily-optimization-scheduler';
import { destinationJson } from './destination-intelligence.service';
import type { ElasticApproval, ElasticConfirmInput, ElasticReviewInput, ElasticReviewResponse } from './elastic-contract';
import { elasticContext, elasticDraftId, elasticDraftView, elasticId, elasticOnly, elasticSmartAddEnabled, readElasticDraft, type ElasticDraftState } from './elastic-draft';
import { omissionReasons } from './elastic-option-evidence';
import { elasticContextHash, elasticHash, elasticInitialDays, elasticPreviewKind, elasticStale, measuredLegacyRetiming, prepareElasticSchedule, respectsRest, retimableLegacyVisits, showElasticDay, type PreviewSnapshot } from './elastic-preview';
import { canCheckRetainedLunch, retainedLunch } from './elastic-retained-lunch';
import { legacyChangeDay } from './elastic-legacy-day';
import { elasticDayVariant, evaluateElasticPart, type ElasticPart } from './elastic-policy';
import { readReplacementHistory, replacementGroups } from './elastic-replacement-history';
import { captureSelection, persistSelection } from './hotspot-selection-evidence';
import { approvalHash, approvedTimelineHash, protectedItineraryState, quoteVenuePrices } from './itinerary-approval-state';
import { venueKey } from './smart-add-remaining';
import type { Scope } from './smart-add.service';
import { policyHash, stayReservations, type prepareStay } from './smart-stay';
import { proposedSmartAddRoadShapes, type RoutedLeg } from './trip-advisor-road';
import { measuredLunchDay } from './en-route-lunch';
import { planElasticVehiclePrices, writeElasticVehiclePrices, type ElasticVehiclePrices } from './elastic-vehicle-policy';
import { changesPolicy } from './smart-arrangement';

type Stay = Awaited<ReturnType<typeof prepareStay>>;
type State = Awaited<ReturnType<typeof protectedItineraryState>>;
type Plan = NonNullable<State['plan']>;
const reviewKind = 'elastic-review';
const reviewDuration = 5 * 60_000;
const malformed = () => new BadRequestException('Invalid Smart Add review or approval.');
const keyed = (values: ElasticApproval[]) => values.map(approvalHash).sort();
export const elasticConsentMatches = (expected: ElasticApproval[], received: ElasticApproval[]) =>
  approvalHash(keyed(expected)) === approvalHash(keyed(received));
const version = (value: unknown): value is number => value === 0 || elasticId(value);
const wallTime = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < 1440;

export function parseElasticReview(body: unknown): ElasticReviewInput {
  if (!elasticOnly(body, ['draftId', 'previewId', 'version', 'stateHash']) ||
      !elasticDraftId(body.draftId) || !elasticDraftId(body.previewId) || !version(body.version) ||
      !elasticHash(body.stateHash)) throw malformed();
  return body as ElasticReviewInput;
}

function approval(value: unknown): value is ElasticApproval {
  if (!elasticOnly(value, ['type', 'routeId', 'value', 'rowId', 'toRouteId', 'venueId', 'hash', 'start', 'end'])) return false;
  switch (value.type) {
    case 'EARLY_START':
    case 'LATE_START':
    case 'LATE_RETURN': return elasticOnly(value, ['type', 'routeId', 'value']) && elasticId(value.routeId) && wallTime(value.value);
    case 'RETIME_LEGACY': return elasticOnly(value, ['type', 'rowId', 'routeId', 'start', 'end']) &&
      elasticId(value.rowId) && elasticId(value.routeId) && wallTime(value.start) && wallTime(value.end) &&
      Number(value.start) < Number(value.end);
    case 'TIMELINE': return elasticOnly(value, ['type', 'routeId', 'hash']) && elasticId(value.routeId) && elasticHash(value.hash);
    case 'MOVE': return elasticOnly(value, ['type', 'rowId', 'toRouteId']) && elasticId(value.rowId) && elasticId(value.toRouteId);
    case 'REMOVE': return elasticOnly(value, ['type', 'rowId']) && elasticId(value.rowId);
    case 'OMIT': return elasticOnly(value, ['type', 'venueId']) && elasticId(value.venueId);
    case 'PRICE': return elasticOnly(value, ['type', 'hash']) && elasticHash(value.hash);
    default: return false;
  }
}

export function parseElasticConfirm(body: unknown): ElasticConfirmInput {
  if (!elasticOnly(body, ['version', 'mutationId', 'fingerprint', 'confirmed', 'approvals']) ||
      !version(body.version) || !elasticDraftId(body.mutationId) || !elasticHash(body.fingerprint) ||
      body.confirmed !== true || !Array.isArray(body.approvals) || body.approvals.length > 120 ||
      !body.approvals.every(approval) || new Set(keyed(body.approvals)).size !== body.approvals.length) throw malformed();
  return body as ElasticConfirmInput;
}

export async function readElasticPreview(db: Prisma.TransactionClient, quote: string, scope: Scope, id: string) {
  if (!elasticDraftId(id)) throw malformed();
  const row = await db.dvi_destination_planning_runs.findFirst({
    where: { kind: elasticPreviewKind, scope: quote, actor_id: scope.actor, context_hash: approvalHash(id) },
    orderBy: { id: 'desc' },
  });
  const stored = row?.snapshot as unknown as PreviewSnapshot | null;
  if (!row || !stored || stored.planId !== scope.planId || stored.anchorRouteId !== scope.routeId) throw new NotFoundException();
  if (Date.parse(stored.response.expiresAt) <= Date.now()) throw elasticStale();
  return stored;
}

type Computed = Awaited<ReturnType<typeof computeElasticReview>>;
type Ticket = {
  response: ElasticReviewResponse; draftId: string; planId: number; anchorRouteId: number; contextHash: string;
  priceHash: string; changesHash: string; venueHash: string;
};
type SavedRouteTiming = { routeId: number; start: string | null; end: string | null };
export type ElasticUndoSnapshot = {
  draftId: string;
  state: ElasticDraftState;
  baselineId: string;
  draftVersion: number;
  appliedVersion: number;
  timeRows: SavedRouteTiming[];
  vehiclePrices?: ElasticVehiclePrices;
};

function onRoutes(all: RebuildRows, ids: number[], include = true): RebuildRows {
  return { timeline: all.timeline.filter(row => ids.includes(row.itinerary_route_ID) === include),
    parking: all.parking.filter(row => ids.includes(row.itinerary_route_ID) === include),
    entries: all.entries.filter(row => ids.includes(row.itinerary_route_id) === include) };
}
async function quotedPrices(db: Prisma.TransactionClient, state: State, parts: ElasticPart[], before: RebuildRows, after: PlannedRebuild) {
  const total = (rows: PlannedRebuild) => ({
    entry: rows.timeline.reduce((sum, row) => sum + (row.item_type === 4 && row.status === 1 && row.deleted === 0 ? Number(row.hotspot_amout ?? 0) : 0), 0),
    parking: rows.parking.reduce((sum, row) => sum + (row.status === 1 && row.deleted === 0 ? Number(row.parking_charges_amt ?? 0) : 0), 0),
  });
  const old = total(before), next = total(after);
  const vehicles = await planElasticVehiclePrices(db, state, parts, after);
  return { price: { entryBefore: old.entry, entryAfter: next.entry, parkingBefore: old.parking, parkingAfter: next.parking,
    vehicleBefore: vehicles.selectedBefore, vehicleAfter: vehicles.selectedAfter },
    vehicles, changed: old.entry !== next.entry || old.parking !== next.parking ||
      vehicles.vendors.some(row => row.before.vehicle_grand_total?.toFixed(2) !== row.after.vehicle_grand_total?.toFixed(2)) };
}

async function reviewedVenueFacts(db: Prisma.TransactionClient, ids: number[]) {
  return approvalHash(await Promise.all([
    db.dvi_hotspot_place.findMany({ where: { hotspot_ID: { in: ids } }, orderBy: { hotspot_ID: 'asc' },
      select: { hotspot_ID: true, status: true, deleted: true, hotspot_latitude: true, hotspot_longitude: true, hotspot_duration: true } }),
    db.dvi_hotspot_timing.findMany({ where: { hotspot_ID: { in: ids } }, orderBy: { hotspot_timing_ID: 'asc' } }),
    db.dvi_hotspot_verified_hours.findMany({ where: { hotspot_id: { in: ids } }, orderBy: { hotspot_id: 'asc' } }),
  ]));
}

const stopIds = (parts: ElasticPart[]) => [...new Set(parts.flatMap(part =>
  part.validation.proposed!.stops.flatMap(stop => stop.id === null ? [] : [stop.id])))];

function appliedDays(parts: ElasticPart[]): ApprovedDay[] {
  return parts.map(({ context, validation }) => ({
    day: context.day, proposed: validation.proposed!, warnings: validation.warnings, policy: validation.policy,
  }));
}

async function computeElasticReview(db: Prisma.TransactionClient, contexts: DailyOptimizationContextService, quote: string,
  scope: Scope, stay: Stay, state: State, plan: Plan, optionId: string, input: ElasticReviewInput) {
  const stored = await readElasticPreview(db, quote, scope, input.previewId);
  const context = elasticContext(stay);
  const row = await readElasticDraft(db, scope, context, input.draftId);
  const draft = elasticDraftView(row);
  if (row.discarded_at || row.expires_at <= new Date() || row.saved_hash !== context.savedHash ||
      draft.version !== input.version || draft.stateHash !== input.stateHash || stored.response.draftId !== input.draftId ||
      stored.response.version !== input.version || stored.response.stateHash !== input.stateHash ||
      stored.savedHash !== context.savedHash || stored.contextHash !== elasticContextHash(stay)) throw elasticStale();
  const selected = stored.options.find(item => item.option.optionId === optionId);
  if (!selected || selected.option.status === 'provisional') throw elasticStale();
  const until = Date.now() + 19_000;
  const lunchOnly = stored.response.lunchOnly === true;
  const lunch = lunchOnly && canCheckRetainedLunch(draft, stored.response, scope.routeId) ? await retainedLunch(stay, scope.routeId, true) : undefined;
  if (lunchOnly && (!lunch?.legs || !respectsRest([lunch.part], stay.days.map(({ day }) => day)) ||
      approvalHash([showElasticDay(lunch.part)]) !== approvalHash(selected.option.days))) throw elasticStale();
  const schedule = lunchOnly ? undefined : await prepareElasticSchedule(contexts, scope, quote, stay, draft, stored.response, until, true,
    row.state as unknown as ElasticDraftState, elasticInitialDays(row.baseline.snapshot), selected.option.legacyRetiming);
  const legacyChanges = selected.option.legacyRetimings;
  const legacyRemovals = selected.option.removed.filter(item => item.source === 'legacy');
  const legacyControls = retimableLegacyVisits(stay, scope.routeId);
  const legacyRow = ({ routeId, rowId }: { routeId: number; rowId: number }) => {
    const control = legacyControls.find(item => item.route === routeId && item.rowId === rowId);
    if (!control || draft.declinedRetimings?.some(item => item.routeId === routeId && item.rowId === rowId)) throw elasticStale();
    return control;
  };
  const retimeRows = (legacyChanges ?? []).map(legacyRow);
  const removeRows = legacyRemovals.map(legacyRow);
  if ((legacyChanges || legacyRemovals.length) && (selected.parts.length !== 1 ||
    selected.parts[0].context.day.routeId !== scope.routeId || (draft.keepAll && removeRows.length))) throw elasticStale();
  const fresh: ElasticPart[] = lunch ? [lunch.part] : [];
  const maps: { routeId: number; legs: RoutedLeg[] }[] = lunch?.legs ? [{ routeId: scope.routeId, legs: lunch.legs }] : [];
  const shifted = selected.option.timeChanges.map(item => item.routeId);
  if (schedule) for (const old of selected.parts) {
    const target = schedule.contextsByRoute.get(old.context.day.routeId);
    if (!target || !target.context.roads) throw elasticStale();
    const saved = legacyChanges || legacyRemovals.length
      ? legacyChangeDay(target.context, retimeRows, removeRows) : target.context.day;
    if (!saved) throw elasticStale();
    const originalOrder = saved.saved.stops.filter(stop => stop.kind === 'visit').map(stop => Number(stop.ref.slice(1)));
    const proposedMeal = old.validation.proposed?.stops.find(stop => stop.kind === 'lunch');
    const changedLunch = proposedMeal && (proposedMeal.ref !== saved.lunchStop?.ref ||
      proposedMeal.start !== saved.lunchTime?.start || proposedMeal.end !== saved.lunchTime?.end);
    if (!schedule.legacy && !changedLunch && !saved.timelineEdits?.length && old.actual.join() === originalOrder.join() && !shifted.includes(saved.routeId)) continue;
    const start = old.context.day.start, cutoff = old.context.day.deadline;
    const initial = elasticInitialDays(row.baseline.snapshot).find(item => item.routeId === saved.routeId);
    const approvedLaterStart = selected.option.timeChanges.some(change => change.routeId === saved.routeId &&
      change.oldStart === saved.start && change.newStart === start && change.required.includes('LATE_START'));
    if (start < target.bounds.earliest || start > Math.max(saved.start, initial?.start ?? saved.start,
          approvedLaterStart ? target.bounds.latestStart ?? saved.start : saved.start) ||
        cutoff < Math.min(saved.deadline, initial?.deadline ?? saved.deadline) || cutoff > target.bounds.latest) throw elasticStale();
    const roads = target.context.roads;
    const ordinary = elasticDayVariant(saved, start, cutoff);
    const lunchRef = old.context.day.lunchStop?.ref;
    const day = lunchRef && ordinary.lunchStop?.ref !== lunchRef ? measuredLunchDay(ordinary, roads, lunchRef) : ordinary;
    if (!day) throw elasticStale();
    const manual = new Set(old.manual);
    const eligible = dailyRoadEligibility(day, roads, undefined, false, true, true, manual);
    const trial = evaluateElasticPart(eligible, old.actual, old.selected, old.manual, saved, stay.policy.rules.maxKm);
    if (!trial) throw elasticStale();

    const points = new Map(trial.context.day.points.map(item => [item.ref, item.point]));
    const refs = ['start', ...trial.validation.proposed!.stops.map(stop => stop.ref)];
    const legs = await proposedSmartAddRoadShapes(refs.map(ref => points.get(ref) ?? null), (url, init) =>
      fetch(url, { ...init, signal: AbortSignal.timeout(Math.max(1, Math.min(4500, until - Date.now()))) }), roads.graph);
    if (!legs || legs.length !== refs.length - 1) throw new ConflictException('Driving directions are incomplete. Refresh the preview and try again.');
    const matrix = roads.matrix.map(values => values.map(value => value && [...value] as typeof value));
    for (const [index, leg] of legs.entries()) {
      const from = roads.refs.indexOf(refs[index]), to = roads.refs.indexOf(refs[index + 1]);
      if (!matrix[from]?.[to]) throw elasticStale();
      matrix[from][to] = [leg.minutes, leg.km];
    }
    const measured = dailyRoadEligibility(day, { ...roads, matrix }, undefined, false, true, true, manual);
    const part = evaluateElasticPart(measured, old.actual, old.selected, old.manual, saved, stay.policy.rules.maxKm);
    if (!part || part.validation.proposed!.stops.map(stop => stop.ref).join() !== refs.slice(1).join()) throw elasticStale();
    fresh.push(part);
    maps.push({ routeId: day.routeId, legs });
  }
  const checked = selected.parts.map(old => fresh.find(p => p.context.day.routeId === old.context.day.routeId) ?? old);
  if (schedule && !schedule.accept(checked)) throw elasticStale();
  if (!fresh.length) throw new ConflictException('This option does not change the saved itinerary.');
  const routeIds = fresh.map(part => part.context.day.routeId);
  const final = new Map<number, number[]>();
  for (const part of fresh) for (const stop of part.validation.proposed!.stops) {
    if (stop.id === null) continue;
    const id = venueKey(stop.id);
    final.set(id, [...(final.get(id) ?? []), part.context.day.routeId]);
  }
  for (const control of stay.policy.controls) {
    const id = venueKey(control.id);
    const moved = selected.option.moves.find(item => item.rowId === control.rowId);
    const removed = selected.option.removed.some(item => item.rowId === control.rowId);
    if (control.locked && (moved || removed)) throw elasticStale();
    if (!routeIds.includes(control.route)) {
      if (moved || removed || final.has(id)) throw elasticStale();
      continue;
    }
    if (removed ? final.has(id) : final.get(id)?.join() !== String(moved?.toRouteId ?? control.route)) throw elasticStale();
  }
  for (const [venueId, assigned] of final) {
    const restored = selected.option.restored?.includes(venueId) && schedule?.replacements.some(link =>
      selected.option.removed.some(item => item.rowId === link.incumbent.rowId) &&
      link.candidates.some(visit => visit.venueId === venueId && visit.entrances.has(assigned[0])));
    if (assigned.length !== 1 || stay.policy.excluded.has(venueId) ||
        (!selected.option.included.includes(venueId) && !stay.policy.controls.some(c => venueKey(c.id) === venueId) &&
          !restored && !(row.state as unknown as ElasticDraftState).displaced?.some(item => item.venueId === venueId))) throw elasticStale();
  }
  if (selected.option.restored?.some(id => !final.has(id))) throw elasticStale();
  const legacyRetiming = schedule?.legacy && fresh.length === 1
    ? measuredLegacyRetiming(fresh[0], { routeId: schedule.legacy.route, rowId: schedule.legacy.rowId }, schedule.legacy.id)
    : undefined;
  if (selected.option.legacyRetiming && !legacyRetiming) throw elasticStale();
  const legacyRetimings = legacyChanges?.map((item, index) => {
    const retiming = measuredLegacyRetiming(fresh[0], item, retimeRows[index].id);
    if (!retiming) throw elasticStale();
    return retiming;
  });
  const before = onRoutes(stay.rows, routeIds);
  const planned = lunch?.planned ?? await planApprovedHotspotRebuild(db, plan, scope.actor, appliedDays(fresh), before);
  // Lunch inside a saved wait changes neither passenger movements nor service hours.
  const pricingParts = lunch?.lunchInOpeningWait ? [] : fresh;
  const costs = await quotedPrices(db, state, pricingParts, before, planned);
  if (costs.changed && !scope.costs) throw new ForbiddenException('An authorized staff member must approve the changed charges.');
  const exact = fresh.map(showElasticDay);
  const fifoLegacy = selected.option.evidenceCodes.includes('LEGACY_DAY_CHANGE') && selected.option.evidenceCodes.includes('FIFO');
  const selectedOption = {
    ...selected.option,
    ...(legacyRetimings && { legacyRetimings }),
    ...(selected.option.omitted.length && !fifoLegacy && { omissionReasons: omissionReasons(stay, exact, selected.option.omitted) }),
  };
  const required: ElasticApproval[] = [
    ...fresh.filter(part => part.context.day.timelineEdits?.length).map(part => ({
      type: 'TIMELINE' as const, routeId: part.context.day.routeId,
      hash: approvalHash([part.context.day.timelineEdits, showElasticDay(part)]),
    })),
    ...selectedOption.timeChanges.flatMap(change => change.required.map(type => ({
      type, routeId: change.routeId, value: type === 'LATE_RETURN' ? change.newCutoff! : change.newStart,
    }))),
    ...(legacyRetiming ? [{ type: 'RETIME_LEGACY' as const, routeId: legacyRetiming.routeId, rowId: legacyRetiming.rowId,
      start: legacyRetiming.start, end: legacyRetiming.end }] : []),
    ...(legacyRetimings ?? []).map(({ routeId, rowId, start, end }) => ({ type: 'RETIME_LEGACY' as const, routeId, rowId, start, end })),
    ...selectedOption.moves.map(({ rowId, toRouteId }) => ({ type: 'MOVE' as const, rowId, toRouteId })),
    ...selectedOption.removed.map(({ rowId }) => ({ type: 'REMOVE' as const, rowId })),
    ...selectedOption.omitted.map(venueId => ({ type: 'OMIT' as const, venueId })),
    ...(costs.changed ? [{ type: 'PRICE' as const, hash: approvalHash(costs) }] : []),
  ];
  const ids = stopIds(fresh);
  const priceHash = approvalHash(await quoteVenuePrices(db, ids));
  const venueHash = await reviewedVenueFacts(db, ids);
  const changesHash = approvalHash([exact, maps, selectedOption, required]);
  const fingerprint = approvalHash([scope, row.saved_hash, draft.stateHash, stored.contextHash, priceHash, venueHash,
    changesHash, approvedRowsEvidence(planned), costs]);
  return { draft, row, fresh, maps, costs, required, routeIds, before, planned, exact, changesHash, fingerprint, priceHash, venueHash,
    selectedOption, legacyRetiming, source: stored.response.source, contextHash: stored.contextHash, previewId: stored.response.previewId,
    state, stay, lunchOnly, pricingParts };
}

export async function reviewElasticOption(db: PrismaService, contexts: DailyOptimizationContextService, quote: string,
  scope: Scope, stay: Stay, state: State, plan: Plan, optionId: string, input: ElasticReviewInput) {
  const computed = await computeElasticReview(db, contexts, quote, scope, stay, state, plan, optionId, input);
  const reviewId = randomUUID();
  const response: ElasticReviewResponse = {
    reviewId, optionId, previewId: input.previewId, version: input.version, stateHash: input.stateHash,
    required: computed.required, fingerprint: computed.fingerprint, days: computed.exact, maps: computed.maps,
    ...(computed.legacyRetiming && { legacyRetiming: computed.legacyRetiming }),
    ...(computed.selectedOption.legacyRetimings && { legacyRetimings: computed.selectedOption.legacyRetimings }),
    ...(computed.selectedOption.omissionReasons && { omissionReasons: computed.selectedOption.omissionReasons }),
    expiresAt: new Date(Date.now() + reviewDuration).toISOString(), ...(scope.costs && { price: computed.costs.price }),
  };
  const ticket: Ticket = { response, draftId: input.draftId, planId: scope.planId, anchorRouteId: scope.routeId,
    contextHash: computed.contextHash, changesHash: computed.changesHash, priceHash: computed.priceHash, venueHash: computed.venueHash };
  // Serialize review creation per draft so only the newest review is authoritative.
  await db.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM dvi_elastic_draft WHERE id = ${input.draftId} FOR UPDATE`;
    const row = await readElasticDraft(tx, scope, elasticContext(stay), input.draftId);
    if (row.version !== input.version || row.discarded_at) throw elasticStale();
    await tx.dvi_destination_planning_runs.create({ data: {
      kind: reviewKind, scope: quote, actor_id: scope.actor, context_hash: approvalHash(input.draftId),
      request: destinationJson({ reviewId }), snapshot: destinationJson(ticket),
    } });
  });
  return response;
}

function evidence(scope: Scope, computed: Computed) {
  const option = computed.selectedOption;
  const included = new Set(option.included);
  return { source: 'elastic-smart-add', version: 'elastic-v3', actor: scope.actor,
    days: computed.fresh.map(({ context: { day }, validation }) => {
      const plannedIds = new Set(validation.proposed!.stops.flatMap(stop => stop.id === null ? [] : [venueKey(stop.id)]));
      const changed = new Set([...option.omitted, ...option.removed.map(item => item.venueId), ...option.moves.map(move => move.venueId)]);
      return ({
      day: day.day,
      selected: validation.proposed!.stops.flatMap(stop => {
        if (stop.id === null) return [];
        const venue = venueKey(stop.id);
        const move = option.moves.find(item => item.venueId === venue);
        const existing = computed.stay.policy.controls.find(item => venueKey(item.id) === venue);
        const retiming = option.legacyRetimings?.find(item => item.rowId === existing?.rowId) ??
          (computed.legacyRetiming && existing?.rowId === computed.legacyRetiming.rowId ? computed.legacyRetiming : undefined);
        const requested = included.has(venue);
        const linkedRestore = option.restored?.includes(venue);
        const restored = linkedRestore || (computed.row.state as unknown as ElasticDraftState).displaced?.some(item => item.venueId === venue);
        return [{ id: stop.id, source: requested ? 'elastic-manual' : existing?.auto || restored ? 'automatic' : existing?.source ?? 'retained',
          reason: retiming ? 'The saved visit time changed with explicit approval to fit the requested hotspot.' :
            move ? 'Moved to another eligible day to preserve the requested itinerary.' :
            requested ? 'The requested visit fits the measured route and verified opening window.' :
            linkedRestore ? 'Restored from the earlier Smart Add replacement after verifying the new route.' :
            restored ? 'Restored from the original itinerary after replanning.' :
            'Kept within the measured route, verified timing bounds and saved commitments.',
          locked: existing?.locked ?? stop.kind === 'fixed',
          evidence: { code: retiming ? 'RETIME_LEGACY' : move ? 'MOVE' : requested ? 'REQUESTED' : restored ? 'RESTORE' : 'KEEP',
            start: stop.start, end: stop.end, routeId: day.routeId, source: computed.source,
            ...(retiming && { oldStart: retiming.oldStart, oldEnd: retiming.oldEnd }),
            ...(move && { fromRouteId: move.fromRouteId }) },
        }];
      }),
      rejected: [
        ...option.omitted.map(id => ({ id, name: computed.stay.all.find(venue => venue.id === id)?.name ?? 'Hotspot #' + id,
          reason: [option.omissionReasons?.find(item => item.venueId === id)?.reason,
            'Left out with explicit approval.'].filter(Boolean).join(' '), reasonCode: 'OMITTED' })),
        ...option.removed.filter(item => item.routeId === day.routeId).map(item => ({
          id: item.venueId, name: day.candidates.find(candidate => venueKey(candidate.id) === item.venueId)?.name ?? 'Hotspot #' + item.venueId,
          reason: item.reason, reasonCode: item.source === 'legacy' ? 'APPROVED_REPLACEMENT' :
            item.source === 'auto' ? 'PRIORITY_REPLACEMENT' : 'FIFO_REPLACEMENT',
        })),
        ...option.moves.filter(item => item.fromRouteId === day.routeId).map(item => ({
          id: item.venueId, name: day.candidates.find(venue => venueKey(venue.id) === item.venueId)?.name ?? 'Hotspot #' + item.venueId,
          reason: 'Scheduled on Day ' + computed.fresh.find(part => part.context.day.routeId === item.toRouteId)?.context.day.day +
            ' to preserve the requested visits and arrival margin.', reasonCode: 'MOVED',
        })),
        ...computed.stay.all.filter(item => !plannedIds.has(item.id) && !changed.has(item.id))
          .flatMap(item => {
            const availability = item.availability.find(slot => slot.routeId === day.routeId);
            if (!availability) return [];
            const otherDay = computed.fresh.find(part => part.context.day.routeId !== day.routeId &&
              part.validation.proposed!.stops.some(stop => stop.id !== null && venueKey(stop.id) === item.id))?.context.day.day;
            return [{ id: availability.entranceId, name: item.name,
              reason: otherDay ? 'Scheduled on Day ' + otherDay + ' in this review.' :
                availability.requestable ? 'Available to check. This hotspot was outside the reviewed selection.' : availability.reason,
              reasonCode: otherDay ? 'OTHER_DAY' : availability.requestable ? 'NOT_REQUESTED' : availability.code.toUpperCase() }];
          }),
      ],
    }); }),
  };
}

export async function confirmElasticReview(db: PrismaService, engine: HotspotEngineService, contexts: DailyOptimizationContextService,
  quote: string, scope: Scope, stay: Stay, state: State, plan: Plan, reviewId: string, input: ElasticConfirmInput) {
  if (!elasticDraftId(reviewId)) throw malformed();
  const applicationKey = approvalHash(['elastic-v3', reviewId]);
  const already = async (tx: Prisma.TransactionClient) => {
    const row = await tx.dvi_destination_planning_runs.findFirst({ where: { kind: 'apply', scope: quote,
      actor_id: scope.actor, context_hash: applicationKey } });
    if (!row) return null;
    const request = row.request as { planId?: number; draft?: { routeId?: number }; confirmHash?: string };
    if (request.planId !== scope.planId || request.draft?.routeId !== scope.routeId || request.confirmHash !== approvalHash(input)) throw elasticStale();
    if (await tx.dvi_destination_planning_runs.count({ where: { scope: quote, kind: 'apply-rollback', context_hash: approvalHash(row.id) } })) throw elasticStale();
    return { id: row.id, duplicate: true };
  };
  const duplicate = await already(db);
  if (duplicate) return duplicate;
  const row = await db.dvi_destination_planning_runs.findFirst({ where: { kind: reviewKind, scope: quote,
    actor_id: scope.actor, request: { path: '$.reviewId', equals: reviewId } } });
  const ticket = row?.snapshot as unknown as Ticket | null;
  if (!row || !ticket || ticket.planId !== scope.planId || ticket.anchorRouteId !== scope.routeId) throw new NotFoundException();
  const response = ticket.response;
  if (Date.parse(response.expiresAt) <= Date.now() || input.version !== response.version ||
      input.fingerprint !== response.fingerprint || !elasticConsentMatches(response.required, input.approvals)) throw elasticStale();
  const computed = await computeElasticReview(db, contexts, quote, scope, stay, state, plan, response.optionId, {
    previewId: response.previewId, draftId: ticket.draftId, version: response.version, stateHash: response.stateHash,
  });
  if (computed.fingerprint !== input.fingerprint || computed.changesHash !== ticket.changesHash ||
      computed.priceHash !== ticket.priceHash) throw elasticStale();

  return withRebuildTransactionRetry(() => db.$transaction(async tx => {
    await lockItineraryForRebuild(tx, scope.planId);
    if (!elasticSmartAddEnabled()) throw new NotFoundException();
    await tx.$queryRaw`SELECT id FROM dvi_elastic_draft WHERE id = ${ticket.draftId} FOR UPDATE`;
    const repeated = await already(tx);
    if (repeated) return repeated;
    const latest = await tx.dvi_destination_planning_runs.findFirst({ where: {
      kind: reviewKind, scope: quote, actor_id: scope.actor, context_hash: row.context_hash,
    }, orderBy: { id: 'desc' }, select: { id: true } });
    const draft = await readElasticDraft(tx, scope, elasticContext(stay), ticket.draftId);
    if (latest?.id !== row.id || draft.version !== input.version || draft.discarded_at ||
        draft.expires_at <= new Date() || Date.parse(response.expiresAt) <= Date.now()) throw elasticStale();
    const beforeState = await protectedItineraryState(tx, scope.planId);
    const allIds = beforeState.routes.map(route => route.itinerary_route_ID);
    const allBefore = await readApprovedRebuildRows(tx, scope.planId, allIds);
    if (computed.row.saved_hash !== approvalHash([beforeState.hash, allBefore])) throw elasticStale();
    const lockedPolicy = await changesPolicy(tx, beforeState, allBefore.timeline);
    stayReservations(beforeState, lockedPolicy, stay.trip.context.travelDays);
    if (policyHash(lockedPolicy) !== policyHash(stay.policy)) throw elasticStale();
    if (computed.selectedOption.evidenceCodes.includes('REPLACEMENT_HISTORY') &&
      approvalHash(await readReplacementHistory(tx, scope.planId, quote)) !== approvalHash(stay.replacementHistory)) throw elasticStale();
    const ids = stopIds(computed.fresh);
    const priceHash = approvalHash(await quoteVenuePrices(tx, ids));
    if (priceHash !== ticket.priceHash || await reviewedVenueFacts(tx, ids) !== ticket.venueHash) throw elasticStale();
    const oldSelection = computed.lunchOnly ? null : await captureSelection(tx, scope.planId, true);
    // Lunch-only keeps the exact row identities and costs from the already
    // rechecked timeline. The saved hash above also covers those rows.
    const currentRows = computed.lunchOnly ? computed.planned :
      await planApprovedHotspotRebuild(tx, plan, scope.actor, appliedDays(computed.fresh), computed.before);
    const lockedCosts = await quotedPrices(tx, beforeState, computed.pricingParts, computed.before, currentRows);
    if (approvalHash(approvedRowsEvidence(currentRows)) !== approvalHash(approvedRowsEvidence(computed.planned)) ||
      approvalHash(lockedCosts) !== approvalHash(computed.costs)) throw elasticStale();
    const timeRows: SavedRouteTiming[] = [];
    for (const change of computed.selectedOption.timeChanges) {
      const route = beforeState.routes.find(route => route.itinerary_route_ID === change.routeId);
      if (!route?.route_start_time || !route.route_end_time) throw elasticStale();
      timeRows.push({ routeId: change.routeId, start: route.route_start_time.toISOString(), end: route.route_end_time.toISOString() });
      const start = approvedWallClock(route.route_start_time) + change.newStart - change.oldStart;
      if (start < 0 || start >= 1440) throw elasticStale();
      await tx.dvi_itinerary_route_details.update({ where: { itinerary_route_ID: change.routeId }, data: {
        route_start_time: TimeConverter.secondsToDate(start * 60), route_end_time: TimeConverter.secondsToDate(change.newCutoff! * 60),
      } });
    }
    const { saved, expectedEntries } = await engine.rebuildApprovedHotspots(tx, scope.planId, computed.routeIds, currentRows);
    if (approvalHash(approvedRowsEvidence(saved)) !== approvalHash(approvedRowsEvidence({ ...currentRows, entries: expectedEntries }))) throw elasticStale();
    if (!computed.lunchOnly && !await persistSelection(tx, scope.planId, oldSelection!, evidence(scope, computed),
        computed.fresh.map(part => part.context.day.day))) throw elasticStale();
    await writeElasticVehiclePrices(tx, lockedCosts.vehicles, 'after');
    const allAfter = await readApprovedRebuildRows(tx, scope.planId, allIds);
    if (approvalHash(onRoutes(allBefore, computed.routeIds, false)) !== approvalHash(onRoutes(allAfter, computed.routeIds, false))) throw elasticStale();
    const afterState = await protectedItineraryState(tx, scope.planId);
    const prior = draft.state as unknown as ElasticDraftState;
    const next = structuredClone(prior);
    const removed = new Set(computed.selectedOption.removed.map(item => item.venueId));
    const omitted = new Set(computed.selectedOption.omitted.filter(id => removed.has(id) || !next.confirmed?.includes(id)));
    next.requests = next.requests.filter(item => !omitted.has(item.venueId) && !removed.has(item.venueId));
    // A day-only edit must retain the saved sequence of manual visits on untouched dates.
    for (const request of prior.savedRequests ?? []) {
      if (prior.confirmed?.includes(request.venueId) && !removed.has(request.venueId) &&
          !next.requests.some(item => item.venueId === request.venueId)) next.requests.push(request);
    }
    next.requests.sort((a,b) => a.sequence-b.sequence);
    next.confirmed = [...new Set([...(next.confirmed ?? []).filter(id => !removed.has(id)), ...computed.selectedOption.included])];
    delete next.hours;
    next.timeline = next.timeline?.filter(edit => !computed.routeIds.includes(edit.routeId));
    delete next.order;
    delete next.placements;
    next.savedRequests = next.requests.filter(item => next.confirmed!.includes(item.venueId));
    next.displaced = [...(next.displaced ?? []).filter(item => !computed.fresh.some(part =>
      part.validation.proposed!.stops.some(stop => stop.id && venueKey(stop.id) === item.venueId))),
      ...computed.selectedOption.removed.filter(item => item.source === 'auto').map(item => {
        const control = stay.policy.controls.find(control => control.rowId === item.rowId)!;
        const priority = stay.days.find(entry => entry.day.routeId === item.routeId)?.day.candidates.find(v => v.id === control.id)?.priority ?? 0;
        return { venueId: item.venueId, entranceId: control.id, routeId: item.routeId, priority };
      })];
    await tx.dvi_elastic_draft.update({ where: { id: draft.id }, data: {
      state: destinationJson(next), version: { increment: 1 }, saved_hash: approvalHash([afterState.hash, allAfter]),
    } });
    const elastic: ElasticUndoSnapshot = { draftId: draft.id,
      state: { ...prior, requests: prior.savedRequests ?? prior.requests,
        ...(prior.savedRequests && { hours: [], order: [], placements: {}, timeline: next.timeline }) }, baselineId: draft.baseline_id,
      draftVersion: draft.version, appliedVersion: draft.version + 1, timeRows, vehiclePrices: lockedCosts.vehicles };
    const result = await tx.dvi_destination_planning_runs.create({ data: {
      kind: 'apply', scope: quote, actor_id: scope.actor, context_hash: applicationKey,
      request: destinationJson({ planId: scope.planId, draft: { kind: 'smart-add', actor: scope.actor, routeId: scope.routeId },
        elasticReviewId: reviewId, confirmHash: approvalHash(input) }),
      snapshot: destinationJson({ before: computed.before, after: saved, afterHash: approvalHash(allAfter),
        protectedHash: afterState.hash, routeIds: computed.routeIds, elastic,
        replacementGroups: replacementGroups(allBefore.timeline, allAfter.timeline, computed.selectedOption.removed,
          computed.selectedOption.included) }),
      result: destinationJson({ days: computed.fresh.map(({ context: { day }, validation }) => ({
        day: day.day, routeId: day.routeId, date: day.date, policy: validation.policy, proposed: validation.proposed,
        roadKm: validation.proposed?.road?.km,
        timelineHash: approvedTimelineHash(allAfter.timeline.filter(row => row.itinerary_route_ID === day.routeId)),
        opening: day.candidates.filter(candidate => validation.placed.some(visit => visit.id === candidate.id))
          .map(({ id, windows }) => ({ id, windows })),
      })), apiRequests: 0 }),
    } });
    for (const change of computed.selectedOption.timeChanges) {
      const part = computed.fresh.find(part => part.context.day.routeId === change.routeId)!;
      await tx.dvi_elastic_time_approval.updateMany({ where: { plan_id: scope.planId, route_id: change.routeId, status: 'active' },
        data: { status: 'superseded' } });
      await tx.dvi_elastic_time_approval.create({ data: {
        plan_id: scope.planId, route_id: change.routeId, application_id: result.id, travel_date: new Date(part.context.day.date),
        actor_id: scope.actor, fingerprint: input.fingerprint, prior_start: change.oldStart, approved_start: change.newStart,
        prior_cutoff: change.oldCutoff!, approved_cutoff: change.newCutoff!, actual_arrival: part.validation.proposed!.arrival, status: 'active',
      } });
    }
    return { id: result.id, duplicate: false };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 30_000 }));
}

export async function restoreElasticApproval(tx: Prisma.TransactionClient, planId: number, application: number, undo: ElasticUndoSnapshot) {
  if (undo.vehiclePrices) await writeElasticVehiclePrices(tx, undo.vehiclePrices, 'before');
  for (const route of undo.timeRows) {
    await tx.dvi_itinerary_route_details.update({ where: { itinerary_route_ID: route.routeId }, data: {
      route_start_time: route.start === null ? null : new Date(route.start), route_end_time: route.end === null ? null : new Date(route.end),
    } });
  }
  const approvals = await tx.dvi_elastic_time_approval.findMany({ where: { plan_id: planId, application_id: application, status: 'active' } });
  for (const entry of approvals) {
    const previous = await tx.dvi_elastic_time_approval.findFirst({ where: { plan_id: planId, route_id: entry.route_id,
      status: 'superseded', id: { lt: entry.id } }, orderBy: { id: 'desc' } });
    if (previous) await tx.dvi_elastic_time_approval.update({ where: { id: previous.id }, data: { status: 'active' } });
  }
  await tx.dvi_elastic_time_approval.updateMany({ where: { plan_id: planId, application_id: application }, data: { status: 'undone' } });
  const state = await protectedItineraryState(tx, planId);
  const rows = await readApprovedRebuildRows(tx, planId, state.routes.map(route => route.itinerary_route_ID));
  await tx.dvi_elastic_draft.updateMany({ where: { id: undo.draftId, baseline_id: undo.baselineId, version: undo.appliedVersion },
    data: { version: { increment: 1 }, state: destinationJson(undo.state), discarded_at: null, saved_hash: approvalHash([state.hash, rows]) } });
}
