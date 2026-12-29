import { previewApprovedRouteParking, restoreApprovedRouteParking, savedRouteParking, syncApprovedRouteParking, type ParkingPriceSnapshot } from '../engines/helpers/approved-route-parking';
import { arrangementDay, arrangementEvidence, assertBatch, changesPolicy, exactPart } from './smart-arrangement';
import { recheckStay, type Consent } from './smart-stay-options';
import { tripDay } from './whole-trip-policy';
import { captureSelection, persistSelection, type SelectionInput } from './hotspot-selection-evidence';
import { commitmentConflict, exactAdditions, type SmartSnapshot } from './smart-add-planner';
import { smartAddEnabled, staySmartAddEnabled } from './itinerary-approval-state';
import { elasticSmartAddEnabled } from './elastic-draft';
import type { ManualFitSnapshot } from './manual-ai-fit.service';
import { withManualFitAdmission } from './manual-fit-admission';
import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma.service';
import { RouteVehicleRestrictionService } from '../../route-vehicle-restrictions/route-vehicle-restriction.service';
import { HotspotEngineService } from '../engines/hotspot-engine.service';
import { VEHICLE_ONLY_PREFERENCE } from '../policies/vehicle-agent.policy';
import { approvedRowsEvidence, approvedWallClock, planApprovedHotspotRebuild, readApprovedRebuildRows,
  type ApprovedDay, type PlannedRebuild, type RebuildRows } from '../engines/helpers/approved-hotspot-rebuild';
import { lockItineraryForRebuild, withRebuildTransactionRetry } from '../utils/rebuild-transaction.util';
import { DailyOptimizationContextService } from './daily-optimization-context';
import { loadDailyRoadContext, optimizeDailyDraft, savedSightseeingConflict, validateDailyDraft } from './daily-optimization-scheduler';
import { END, START, type DraftRoadContext, type ReuseProfile } from './daily-optimization.types';
import { approvedVenueRestrictions, cityKey, destinationJson, DestinationIntelligenceService } from './destination-intelligence.service';
import { approvedMustVisits, destinationStayIndexes, useReviewedHours, type DestinationStaySnapshot } from './destination-stay.service';
import { approvalHash, approvedTimelineHash, automaticHotspotAiDisabled, itineraryAiTemplatePublishingEnabled, itineraryApprovalEnabled, manualAiFitEnabled,
  itineraryAutomaticHotspotAiEnabled, itineraryAutomaticOptimizationEnabled, protectedItineraryState, quoteVenuePrices } from './itinerary-approval-state';
import { automaticDecisionDays, compareSavedSightseeing, selectAutomaticSightseeing, type AutomaticApplyEvidence, type AutomaticCandidateDay } from './itinerary-optimization-evidence';
import { invalidateAutomaticSequence, saveAutomaticSequence } from './itinerary-automatic-reuse';
import { SightseeingTemplatesService } from './sightseeing-templates.service';
import { isTerminalLocation, normalizeRouteCityKey } from './same-city-cross-day-optimizer.shared';
import { TripAdvisorContextService } from './trip-advisor-context';
import { planDestinationStay } from './destination-stay.optimizer';
import { visitsRepeatVenue } from './sightseeing-venue-identity';
import { proposedRoadShapes, proposedSmartAddRoadShapes, type RoutedLeg } from './trip-advisor-road';
import { validateMappedFit } from './mapped-sightseeing-fit';
import { confirmElasticReview, restoreElasticApproval, type ElasticUndoSnapshot } from './elastic-approval';
import { savedLunchVenue } from './en-route-lunch';

export { validateMappedFit } from './mapped-sightseeing-fit';

type Tx = Prisma.TransactionClient;
type Validation = ReturnType<typeof validateDailyDraft>;
type ApplyOutcome = { state: 'applied' | 'blocked' | 'no-change'; id: number; duplicate: boolean; apiRequests: number;
  baseline?: string; source?: AutomaticApplyEvidence['source']; reason?: string; templateIds?: number[] };
export type ApprovalDraft = { kind: 'smart-add'; id: number; day: number; routeId: number; actor: number } | { kind: 'manual-fit'; id: number; day: number } | { kind: 'daily'; id: number; day: number } | { kind: 'stay'; id: number };
type ReviewTicket = { staySessionId?: number; removals?: number[]; consent?: Consent; draft: ApprovalDraft; planId: number; fingerprint: string };
type SmartApprovalScope = { planId: number; routeId: number };
type SmartConfirmation = SmartApprovalScope & { approvedRemovals?: number[]; consent?: Consent };
type ApplicationSnapshot = { before: RebuildRows; after: RebuildRows; afterHash: string; protectedHash: string;
  routeIds: number[]; parkingPrices?: ParkingPriceSnapshot; elastic?: ElasticUndoSnapshot };
const REVIEW_MINUTES = 15;
const operation = { review: 'apply-review', applied: 'apply', rolledBack: 'apply-rollback' };
const stale = (message: string) => new ConflictException(message);

function assertSmartApprovalScope(draft: ApprovalDraft | undefined, planId: number, actor: number, scope?: SmartApprovalScope) {
  if (!scope && draft?.kind !== 'smart-add') return;
  if (!smartAddEnabled() || !scope || draft?.kind !== 'smart-add' || draft.actor !== actor ||
      planId !== scope.planId || draft.routeId !== scope.routeId) throw new NotFoundException();
}

function assertReviewConsent(ticket: ReviewTicket, confirmation?: SmartConfirmation) {
  if (ticket.staySessionId && !staySmartAddEnabled()) throw new NotFoundException();
  if (approvalHash(ticket.consent ?? null) !== approvalHash(confirmation?.consent ?? null) ||
      (ticket.removals ?? []).join() !== (confirmation?.approvedRemovals ?? []).join()) {
    throw stale('Approve the exact displayed removals and moves before confirming.');
  }
}
// V2 sessions can have several exact option previews with an identical plan
// baseline. Recheck the active ticket under the same lock as the rebuild.
export async function assertCurrentStayReview(db: Tx, quote: string, actor: number, sessionId: number, reviewId: number) {
  const latest = await db.dvi_destination_planning_runs.findFirst({
    where: { kind: operation.review, scope: quote, actor_id: actor,
      request: { path: '$.staySessionId', equals: sessionId } },
    orderBy: { id: 'desc' }, select: { id: true, created_at: true },
  });
  if (latest?.id !== reviewId || Date.now() - latest.created_at.getTime() >= REVIEW_MINUTES * 60000) {
    throw stale('This review was replaced or expired. Review your selected option again.');
  }
}

const valid = (result: Validation) => ['verified', 'provisional'].includes(result.status) &&
  !result.blockers.length && !result.skipped.length && result.proposed?.road && result.proposed.arrival <= result.policy.target;

/** Review and apply must mark the same new active visits, never deleted history. */
export function markNewManualVisits(planned: PlannedRebuild, before: RebuildRows, requested: readonly number[]) {
  const alreadySaved = new Set(before.timeline.filter(row => row.status === 1 && row.deleted === 0 && row.item_type === 4)
    .map(row => row.hotspot_ID));
  for (const row of planned.timeline) {
    if (row.status === 1 && row.deleted === 0 && row.item_type === 4 && row.hotspot_ID && requested.includes(row.hotspot_ID) &&
        !alreadySaved.has(row.hotspot_ID)) row.hotspot_plan_own_way = 1;
  }
}

function selectRebuildRows(all: RebuildRows, routeIds: number[], include: boolean): RebuildRows {
  return {
    timeline: all.timeline.filter(row => routeIds.includes(row.itinerary_route_ID) === include),
    parking: all.parking.filter(row => routeIds.includes(row.itinerary_route_ID) === include),
    entries: all.entries.filter(row => routeIds.includes(row.itinerary_route_id) === include),
  };
}

/** Stored drafts and fresh reads can differ by a binary rounding digit in this derived metric. */
function comparableDay(day: DraftRoadContext['day']) {
  const { recordedKm } = day.saved;
  return { ...day, saved: { ...day.saved, recordedKm: recordedKm === null ? null : Number(recordedKm.toFixed(2)) } };
}

export function assertEditable(state: Awaited<ReturnType<typeof protectedItineraryState>>) {
  if (!state.plan || state.plan.deleted || state.plan.status !== 1) throw new NotFoundException('Active quotation not found.');
  if (state.confirmed || state.plan.quotation_status !== 0 || (state.revision && (state.revision.superseded_at || state.revision.status !== 'READY'))) {
    throw stale('This quotation is read-only or has moved to booking. Open an editable quotation.');
  }
  return state.plan;
}

export function assertApprovalEndpoints(day: ApprovedDay['day'],
  fact: { pickupHotel: string | null; selectedHotel: string | null; departureDay: boolean },
  preference: number, kind: ApprovalDraft['kind'] | 'automatic', allowSavedHotelEndpoints = false) {
  const routeOnly = (kind === 'manual-fit' || kind === 'smart-add') && preference === VEHICLE_ONLY_PREFERENCE &&
    !fact.pickupHotel && !fact.selectedHotel;
  const needsHotel = (day.day > 1 && !fact.pickupHotel) || (!fact.departureDay && !fact.selectedHotel);
  if (!routeOnly && needsHotel && !allowSavedHotelEndpoints) {
    throw stale(`Set the actual pickup and overnight hotels for Day ${day.day} before applying.`);
  }
  const start = day.points[0], end = day.points.at(-1);
  if (start?.ref !== START || !start.point || end?.ref !== END || !end.point) {
    throw stale(`Day ${day.day} needs verified start and end coordinates.`);
  }
  return routeOnly || needsHotel;
}

export function proposedMapStops(day: ApprovedDay['day'], proposed: ApprovedDay['proposed'], pickupTime: number) {
  const points = new Map(day.points.map(point => [point.ref, point]));
  return [
    { kind: 'start', name: points.get('start')?.name || day.route.from, point: points.get('start')?.point ?? null,
      hotspotId: null, start: pickupTime, end: pickupTime, incoming: null },
    ...proposed.stops.map(stop => ({
      kind: stop.kind, name: stop.name, point: points.get(stop.ref)?.point ?? proposedLunchPoint(stop), hotspotId: stop.id,
      start: stop.start, end: stop.end,
      incoming: { start: stop.departPrevious, end: stop.arrive, km: Number(stop.km.toFixed(2)) },
    })),
  ];
}

function proposedLunchPoint(stop: ApprovedDay['proposed']['stops'][number]) {
  const venue = stop.kind === 'lunch' && savedLunchVenue(stop.name);
  return venue && venue.ref === stop.ref ? venue.point : null;
}

export function previewRows(rows: PlannedRebuild, days: (Omit<ApprovedDay, 'proposed'> & { proposed?: ApprovedDay['proposed'] | null; routeOnly: boolean })[], names: Map<number, string>,
  options: { includeMap?: boolean; fleet?: Awaited<ReturnType<typeof protectedItineraryState>>['fleet'] } = {}) {
  return days.map(({ day, policy, proposed, warnings, routeOnly }) => {
    const parking = rows.parking.filter(row => row.itinerary_route_ID === day.routeId && row.status === 1 && row.deleted === 0);
    const venues = new Map(day.candidates.map(venue => [venue.id, venue]));
    const timeline = rows.timeline.filter(row => row.itinerary_route_ID === day.routeId && row.status === 1 && row.deleted === 0)
      .sort((a, b) => a.hotspot_order! - b.hotspot_order!);
    const departure = day.departureKind !== null;
    const arrival = timeline.filter(row => row.item_type === (departure ? 7 : 6)).at(-1);
    return {
      day: day.day, date: day.date, route: day.route, deadline: day.deadline, target: policy.target, margin: policy.minutes,
      destination: day.points.at(-1)?.name, pickup: day.points[0]?.name, warnings,
      ...(options.includeMap && proposed && { mapStops: proposedMapStops(day, proposed,
        timeline[0]?.hotspot_start_time ? approvedWallClock(timeline[0].hotspot_start_time) : day.start) }),
      arrival: arrival ? approvedWallClock(arrival.hotspot_end_time!) : null, plannedArrival: proposed?.arrival,
      timeline: timeline.map(row => {
        const visit = row.item_type === 4;
        const venue = visit ? venues.get(row.hotspot_ID) : undefined;
        const isTravel = [3, 5, 7].includes(row.item_type!) && row.allow_break_hours !== 1;
        const routeLabel = routeOnly && row.item_type === 5 ? day.route.to :
          routeOnly && row.item_type === 6 ? `Arrival at ${day.route.to}` : null;
        const name = row.via_location_name || names.get(row.hotspot_ID ?? 0) || routeLabel ||
          (row.item_type === 4 ? `Hotspot #${row.hotspot_ID}` : row.item_type === 6 ? 'Hotel arrival' :
            row.item_type === 7 ? 'Departure transfer' : row.item_type === 5 ? 'Hotel transfer' :
              isTravel ? 'Travel' : row.item_type === 1 ? 'Arrival / rest' : row.allow_break_hours === 1 ? 'Waiting' : 'Transfer');
        return { kind: row.item_type === 4 ? 'Visit' : row.allow_via_route ? 'Required via' : isTravel ? 'Drive' :
          row.item_type === 6 ? 'Arrival' : 'Break', name,
        ...(visit && { hotspotId: row.hotspot_ID, openingWindows: venue?.windows ?? [], hoursStatus: venue?.hours ?? 'unknown' }),
        start: approvedWallClock(row.hotspot_start_time!), end: approvedWallClock(row.hotspot_end_time!),
        km: isTravel ? Number.parseFloat(row.hotspot_travelling_distance ?? '') || 0 : null,
        road: isTravel && row.hotspot_traveling_time ? approvedWallClock(row.hotspot_traveling_time) : null };
      }),
      entry: timeline.reduce((total, row) => total + (row.hotspot_amout ?? 0), 0),
      parking: options.fleet ? savedRouteParking(day.routeId, options.fleet, parking)
        : parking.reduce((total, row) => total + (row.parking_charges_amt ?? 0), 0),
    };
  });
}

@Injectable()
export class ItineraryApprovalService {
  constructor(private readonly db: PrismaService, private readonly engine: HotspotEngineService,
    private readonly intelligence: DestinationIntelligenceService, private readonly restrictions: RouteVehicleRestrictionService,
    private readonly templates: SightseeingTemplatesService) {}

  private guard(kind?: ApprovalDraft['kind']) {
    const enabled = kind === 'smart-add' ? smartAddEnabled()
      : kind === 'manual-fit' ? manualAiFitEnabled() : itineraryApprovalEnabled();
    if (!enabled) throw new NotFoundException();
  }

  /** Commit a freshly recalculated whole-trip proposal under the itinerary lock. */
  async applyWholeTrip(input: { quote: string; planId: number; actor: number; fingerprint: string;
    proposalHash: string; routeIds: number[]; planned: PlannedRebuild; day: number;
    approvedRemovals: number[]; requestedId?: number;
    daySummaries: { day: number; added: number[]; movedIn: number[]; movedOut: number[] }[];
    evidence: SelectionInput }) {
    const { quote, planId, actor, routeIds, planned } = input;
    if (!smartAddEnabled() || !routeIds.length || new Set(routeIds).size !== routeIds.length) throw new NotFoundException();
    return withRebuildTransactionRetry(() => this.db.$transaction(async tx => {
      await lockItineraryForRebuild(tx, planId);
      const state = await protectedItineraryState(tx, planId);
      const plan = assertEditable(state);
      if (plan.itinerary_quote_ID !== quote) throw stale('The quotation changed. Reopen Optimize Entire Trip.');
      const allIds = state.routes.map(route => route.itinerary_route_ID);
      if (routeIds.some(id => !allIds.includes(id))) throw stale('The itinerary days changed. Reopen the preview.');
      const all = await readApprovedRebuildRows(tx, planId, allIds);
      if (approvalHash([state.hash, all]) !== input.fingerprint ||
          approvalHash([routeIds, approvedRowsEvidence(planned)]) !== input.proposalHash)
        throw stale('The quotation or proposed route changed. Reopen the preview.');
      const before = selectRebuildRows(all, routeIds, true);
      const outside = approvalHash(selectRebuildRows(all, routeIds, false));
      const active = (rows: { timeline: { item_type?: number | null; status?: number | null;
        deleted?: number | null; hotspot_ID?: number | null }[] }) => rows.timeline.filter(row =>
        row.item_type === 4 && row.status === 1 && row.deleted === 0 && row.hotspot_ID).map(row => Number(row.hotspot_ID));
      const remaining = active(planned);
      const outsideIds = active(selectRebuildRows(all, routeIds, false));
      const missing = active(before).filter(id => !remaining.includes(id) && !outsideIds.includes(id));
      const removals = [...new Set(missing)].sort((a,b) => a-b);
      if (approvalHash(removals) !== approvalHash([...input.approvedRemovals].sort((a,b) => a-b)))
        throw stale('The removed visits changed. Review the proposed route again.');
      if (input.requestedId && !remaining.includes(input.requestedId) && !active(all).includes(input.requestedId))
        throw stale('The requested hotspot is missing from the proposed route.');
      const rebuildScope = 'whole-trip-rebuild:' + planId;
      await this.restrictions.assertPersistedPlan(planId, rebuildScope, tx);
      const priorSelection = await captureSelection(tx, planId, true);
      const { saved, expectedEntries } = await this.engine.rebuildApprovedHotspots(tx, planId, routeIds, planned);
      if (approvalHash(approvedRowsEvidence(saved)) !== approvalHash(approvedRowsEvidence({ ...planned, entries: expectedEntries })))
        throw stale('The saved itinerary differs from the proposed route. The save was rolled back.');
      await this.restrictions.assertPersistedPlan(planId, rebuildScope, tx);
      const afterState = await protectedItineraryState(tx, planId);
      if (afterState.hash !== state.hash) throw stale('Protected quote selections or pricing changed during the rebuild.');
      if (!await persistSelection(tx, planId, priorSelection, {
        ...input.evidence, regeneratedDays: input.daySummaries.map(day => day.day),
      }, input.daySummaries.map(day => day.day)))
        throw stale('Unable to record the chosen route and its hotspot decisions.');
      const afterAll = await readApprovedRebuildRows(tx, planId, allIds);
      if (approvalHash(selectRebuildRows(afterAll, routeIds, false)) !== outside)
        throw stale('A day outside the proposal changed. The save was rolled back.');
      const parkingPrices = await syncApprovedRouteParking(tx, planId, routeIds);
      const protectedHash = parkingPrices.days.length || parkingPrices.vendors.length
        ? (await protectedItineraryState(tx, planId)).hash : afterState.hash;
      const revision = await tx.dvi_destination_planning_runs.create({ data: {
        kind: operation.applied, scope: quote, actor_id: actor, context_hash: input.proposalHash,
        request: destinationJson({ planId, wholeTrip: true, day: input.day, requestedId: input.requestedId,
          approvedRemovals: removals, fingerprint: input.fingerprint }),
        snapshot: destinationJson({ before, after: saved, afterHash: approvalHash(afterAll),
          protectedHash, routeIds, parkingPrices }),
        result: destinationJson({ state: 'applied', source: 'whole-trip', routeIds,
          days: input.daySummaries, apiRequests: 0 }),
      } });
      return { state: 'applied' as const, id: revision.id, routeIds };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 30000, maxWait: 10000 }));
  }

  confirmElastic(...args: Parameters<typeof confirmElasticReview> extends [unknown, unknown, ...infer Rest] ? Rest : never) {
    if (!elasticSmartAddEnabled()) throw new NotFoundException();
    return confirmElasticReview(this.db, this.engine, ...args);
  }

  private async savedDraft(db: Tx, quote: string, draft: ApprovalDraft, planId: number) {
    if (draft.kind === 'smart-add') {
      if (!smartAddEnabled()) throw new NotFoundException();
      const run = await db.dvi_destination_planning_runs.findFirst({ where: {
        id: draft.id, scope: quote, actor_id: draft.actor, kind: draft.kind,
      } });
      const sessionId = (run?.request as { sessionId?: number } | null)?.sessionId;
      if (!sessionId || await db.dvi_destination_planning_runs.count({ where: { scope: quote, id: { gt: sessionId },
        kind: { in: [operation.applied, operation.rolledBack] } } })) throw stale('The saved route revision changed. Reopen Smart Add.');
      const smart = run?.snapshot as unknown as SmartSnapshot | null;
      if (!smart?.context.approval || smart.planId !== planId || smart.context.day.day !== draft.day ||
          smart.context.day.routeId !== draft.routeId || !valid(smart.validation) ||
          (!smart.batch && !exactAdditions(smart.context.day, smart.validation, smart.selected))) throw stale('Review these additions again.');
      return { days: smart.batch?.parts.map(({context,validation})=>({context,validation})) ?? [{ context: smart.context, validation: smart.validation }],
        approval: { ...smart.context.approval, anchorDay: draft.day }, required: smart.selected,
        requested: smart.selected, mustVisit: [] as number[], singleDay: true, destination: null,
        intelligenceVersion: null, ai: false, preference: 'general' as const, smart };
    }
    if (draft.kind === 'manual-fit') {
      const run = await db.dvi_destination_planning_runs.findFirst({ where: { id: draft.id, scope: quote, kind: 'manual-ai-fit' } });
      const fit = run?.snapshot as unknown as ManualFitSnapshot | null;
      if (!fit?.context.approval || fit.planId !== planId || fit.context.day.day !== draft.day ||
          !valid(fit.validation) || !fit.validation.placed.some(stop => stop.id === fit.selected)) throw stale('Open a valid manual fit preview.');
      return { days: [{ context: fit.context, validation: fit.validation }], approval: { ...fit.context.approval, anchorDay: draft.day },
        required: [fit.selected], requested: [fit.selected], mustVisit: [] as number[], singleDay: true, destination: null,
        intelligenceVersion: null, ai: false, preference: 'general' as const, fit };
    }
    if (draft.kind === 'daily') {
      const row = await db.dvi_daily_optimization_drafts.findFirst({ where: {
        id: draft.id, quote_id: quote, plan_id: planId, status: 'complete',
      } });
      if (!row) throw new NotFoundException('Daily draft not found.');
      const root = row.root_id ? await db.dvi_daily_optimization_drafts.findUnique({ where: { id: row.root_id } }) : row;
      const context = root?.road_context as unknown as DraftRoadContext | null;
      if (!root || context?.day?.day !== draft.day) throw new NotFoundException('Daily draft not found.');
      const newer = await db.dvi_daily_optimization_drafts.count({ where: { previous_id: row.id } });
      if (newer) throw stale('Open the latest revision of this daily draft.');
      if (!context.approval || Date.now() - root.created_at.getTime() >= 86400000) {
        throw stale('Generate a fresh daily draft to apply it to the quotation.');
      }
      return { days: [{ context, validation: (row.result as unknown as { validation: Validation }).validation }],
        approval: { ...context.approval, anchorDay: draft.day }, required: [] as number[], requested: [] as number[], mustVisit: [] as number[],
        singleDay: true, destination: null, intelligenceVersion: null, ai: root.source === 'ai', preference: 'general' as const };
    }

    const row = await db.dvi_destination_planning_runs.findFirst({ where: { id: draft.id, kind: 'stay', scope: quote } });
    if (!row?.snapshot) throw new NotFoundException('Destination stay draft not found.');
    const newer = await db.dvi_destination_planning_runs.count({ where: { kind: 'stay', scope: quote, context_hash: row.context_hash,
      result: { path: '$.previousDraftId', equals: row.id } } });
    if (newer) throw stale('Open the latest revision of this stay draft.');
    const stored = row.snapshot as unknown as DestinationStaySnapshot;
    if (!stored.approval) throw stale('Generate a fresh destination stay draft to apply it to the quotation.');
    const outcome = row.result as unknown as { destination: string; scope: string; intelligenceVersion: number | null; source?: string;
      days: { day: number; validation: Validation }[] };
    return { days: stored.days.map(context => ({ context, validation: outcome.days.find(value => value.day === context.day.day)!.validation })),
      approval: { ...stored.approval, preferredIds: [...new Set([...(stored.requested ?? stored.required), ...(stored.mustVisit ?? [])])] },
      required: stored.required, requested: stored.requested ?? stored.required, mustVisit: stored.mustVisit ?? [], singleDay: outcome.scope === 'day-scenario',
      destination: outcome.destination, intelligenceVersion: outcome.intelligenceVersion, ai: outcome.source === 'ai', preference: stored.preference };
  }

  private async load(db: Tx, quote: string, draft: ApprovalDraft, expectedPlanId?: number, automatic = false) {
    const advisor = new TripAdvisorContextService(db);
    const trip = await advisor.load(quote);
    if (expectedPlanId !== undefined && expectedPlanId !== trip.planId) throw stale('The current quotation revision changed.');
    const state = await protectedItineraryState(db, trip.planId);
    const plan = assertEditable(state);
    const allIds = state.routes.map(route => route.itinerary_route_ID);
    const all = await readApprovedRebuildRows(db, trip.planId, allIds);
    const baseline = approvalHash([state.hash, all]);
    const saved = await this.savedDraft(db, quote, draft, trip.planId);
    if (saved.approval.baseline !== baseline) throw stale('The saved quotation or its bookings and prices changed. Generate a fresh draft.');
    const { days, singleDay, required, approval, intelligenceVersion } = saved;
    const facts = trip.context.travelDays;
    const anchor = facts[approval.anchorDay - 1];
    if (!anchor) throw stale('The draft travel day is no longer in the quotation.');
    const smart = 'smart' in saved ? saved.smart : undefined;
    const batch = smart?.batch;
    const policy = batch ? await changesPolicy(db,state,all.timeline) : undefined;
    if (batch && policy && smart) assertBatch(batch,smart.selected,policy,all.timeline);
    const stayV2 = smart?.stay && batch && policy && draft.kind === 'smart-add'
      ? await recheckStay(db,quote,draft.actor,trip,draft.routeId,baseline,smart.stay,batch,policy) : undefined;
    if (smart?.stay && !stayV2) throw stale('Reopen the stay and compare the options again.');
    const dayNumbers = batch ? batch.parts.map(p=>p.context.day.day) : singleDay ? [approval.anchorDay] : destinationStayIndexes(facts, approval.anchorDay - 1).map(index => index + 1);
    if (dayNumbers.join(',') !== days.map(({ context }) => context.day.day).join(',')) throw stale('The day allocation changed. Generate a fresh draft.');
    const destination = singleDay ? normalizeRouteCityKey(anchor.from, anchor.to) : cityKey(isTerminalLocation(anchor.to) ? anchor.from : anchor.to);
    const [intelligence, venueRules] = await Promise.all([
      this.intelligence.current(destination, db), approvedVenueRestrictions(db),
    ]);
    const must = approvedMustVisits(intelligence);
    if (draft.kind === 'stay' && (saved.destination !== destination || intelligenceVersion !== (intelligence.current?.id ?? null) ||
        saved.mustVisit.join(',') !== must.join(','))) throw stale('DVi’s approved destination settings changed. Generate a fresh draft.');
    const prices = await quoteVenuePrices(db, [...new Set(days.flatMap(({ context }) => context.day.candidates.map(stop => stop.id)))]);
    if (prices !== approval.prices) throw stale('Hotspot ticket or parking rates changed. Generate a fresh draft.');
    const contexts = new DailyOptimizationContextService(db, advisor);
    const reviewed = new Map(intelligence.approved.map(entry => [entry.id, entry]));
    const stay = { trip, days: new Set(dayNumbers), explicitVisits: new Set(saved.requested ?? required), restrictions: venueRules };
    const freshDays = [];
    for (const { context: { day: old }, validation } of days) {
      if (old.date !== old.savedDate) throw stale('Only drafts for the saved travel dates can be applied.');
      const input = draft.kind === 'stay' ? stay : undefined;
      const manual = 'fit' in saved ? saved.fit : undefined;
      const { day, profile } = await contexts.load(quote, old.day, undefined, approval.preferredIds, input,
        draft.kind === 'manual-fit' ? manual?.selected : undefined, draft.kind === 'smart-add',
        batch ? trip : undefined,smart?.stay?.preferred ?? (batch ? smart!.selected : []),undefined,
        stayV2?.corridors.find(c => c.route === old.routeId)?.ids);
      const fresh = stayV2 && policy ? tripDay(day,policy.rules) : policy ? arrangementDay(day,policy) : manual?.admission ? withManualFitAdmission(day, manual.selected, manual.admission) :
        draft.kind === 'stay' ? useReviewedHours(day, reviewed) : day;
      if (approvalHash(comparableDay(old)) !== approvalHash(comparableDay(fresh))) {
        throw stale(`Day ${old.day} quotation, coordinates or opening windows changed. Generate a fresh draft.`);
      }
      const routeOnly = assertApprovalEndpoints(fresh, facts[old.day - 1], plan.itinerary_preference, automatic ? 'automatic' : draft.kind);
      if (!automatic && !valid(validation)) {
        const reasons = [...validation.blockers, ...validation.skipped.map(stop => stop.reason), ...validation.warnings];
        throw stale(`Day ${old.day} has an unresolved schedule constraint. ${reasons.join(' ')}`.trim());
      }
      for (const stop of fresh.fixed) {
        const venue = fresh.candidates.find(item => item.id === stop.id);
        if (!venue || (!venue.windows.length && !venue.bookedAdmission)) {
          throw stale(`The saved commitment ${stop.name} has no confirmed visit window. Resolve it before applying.`);
        }
      }
      freshDays.push({ day: fresh, profile, validation, routeOnly });
    }
    const requiredIds = [...new Set([...required, ...must])];
    const outsideScope = new Set<number>();
    // Daily optimization updates one route. A DVi requirement already covered within
    // the unchanged part of this stay remains covered.
    if (draft.kind === 'daily' || draft.kind === 'smart-add') for (const index of destinationStayIndexes(facts, draft.day - 1)) {
      if (dayNumbers.includes(index+1)) continue;
      for (const row of facts[index].timeline) if (row.kind === 'hotspot visit' && row.hotspotId) outsideScope.add(row.hotspotId);
    }
    const requiredInScope = requiredIds.filter(id => !outsideScope.has(id));
    const covered = new Set(freshDays.flatMap(item => item.validation.proposed?.stops.flatMap(stop => stop.id ?? []) ?? []));
    const missing = requiredInScope.filter(id => !covered.has(id));
    if (!automatic && missing.length) {
      const names = await db.dvi_hotspot_place.findMany({ where: { hotspot_ID: { in: missing } }, select: { hotspot_name: true, hotspot_ID: true } });
      throw stale(`Mandatory visits missing: ${missing.map(id => names.find(row => row.hotspot_ID === id)?.hotspot_name || `#${id}`).join(', ')}.`);
    }
    const routeIds = freshDays.map(({ day }) => day.routeId);
    const before = selectRebuildRows(all, routeIds, true);
    if (draft.kind === 'smart-add') for (const item of freshDays) {
      const conflict = commitmentConflict(item.day, before.timeline);
      if (conflict) throw stale(conflict);
    }
    const fingerprint = approvalHash([baseline, prices, freshDays.map(({ day, validation }) => ({ day, validation })), requiredIds, intelligence.current?.id]);
    const manualFit = 'fit' in saved ? saved.fit : undefined;
    const manualIds = smart?.selected ?? (manualFit ? [manualFit.selected] : undefined);
    return { smart, policy, manualIds, manualFit, plan, stateHash: state.hash, quote, draft, before, routeIds, allIds, freshDays, fingerprint, baseline,
      fleet: manualIds ? state.fleet : undefined,
      untouchedHash: approvalHash(selectRebuildRows(all, routeIds, false)),
      reserve: draft.kind === 'stay' ? new Set(requiredIds) : undefined,
      requiredInScope, must, required, preference: saved.preference, ratings: intelligence.approved,
      reusableAi: saved.ai && !(saved.requested ?? required).length };
  }

  private async refresh(loaded: Awaited<ReturnType<ItineraryApprovalService['load']>>, automatic = false, reviewing = false):
    Promise<(ApprovedDay & { routeOnly: boolean; validation: Validation; roads: DraftRoadContext; profile: ReuseProfile; mappedLegs?: RoutedLeg[] | null })[]> {
    return Promise.all(loaded.freshDays.map(async ({ day, profile, validation, routeOnly }) => {
      const manual = loaded.manualFit;
      const detour = manual?.context.detour;
      const roadOptions = loaded.smart ? { smartAdd: true } : manual && detour
        ? { explainDetoursFor: manual.selected, manualDetour: true } : undefined;
      const part = loaded.smart?.batch?.parts.find(p=>p.context.day.routeId===day.routeId);
      const preserve = !!loaded.smart && !part?.reorder;
      const roads = reviewing && loaded.smart ? part?.context ?? loaded.smart.context : await loadDailyRoadContext(day, true,
        loaded.smart?.stay ? { ...roadOptions, stayGraph: part?.context.roads?.graph } : roadOptions);
      if (detour && approvalHash(detour) !== approvalHash(roads.detour ?? null)) {
        throw stale('The measured detour changed. Review a fresh preview before confirming.');
      }
      const fresh = validateDailyDraft(roads, validation.placed, loaded.reserve, preserve);
      if (!valid(fresh)) throw stale(`Day ${day.day} failed fresh road validation. ${[...fresh.blockers, ...fresh.skipped.map(item => item.reason), ...fresh.warnings].join(' ')}`.trim());
      if (day.departureKind && (day.departure === null || fresh.proposed!.arrival > day.departure - fresh.policy.minutes)) {
        throw stale(`Day ${day.day} does not preserve the required margin before the saved departure.`);
      }
      if (!automatic && approvalHash([validation.policy, validation.proposed]) !== approvalHash([fresh.policy, fresh.proposed])) {
        throw stale(`Day ${day.day} fresh road validation changes the approved schedule. Generate a fresh draft and review the new times.`);
      }
      let mappedLegs: RoutedLeg[] | null | undefined;
      if (loaded.manualIds) {
        const points = new Map(roads.day.points.map(p => [p.ref, p.point]));
        const routePoints = [points.get(START) ?? null, ...fresh.proposed!.stops.map(stop => points.get(stop.ref) ?? proposedLunchPoint(stop))];
        mappedLegs = await (loaded.smart ? proposedSmartAddRoadShapes(routePoints, undefined, loaded.smart.stay ? roads.roads?.graph : undefined) : proposedRoadShapes(routePoints));
      }
      const checked = mappedLegs ? validateMappedFit(roads, fresh, mappedLegs, preserve) : fresh;
      if (loaded.smart) {
        if (!mappedLegs) throw stale('Driving directions could not be loaded. Try the route preview again.');
        if (part ? !exactPart({...part,context:roads},checked) : !exactAdditions(day, checked, loaded.smart.selected)) {
          throw stale('The complete mapped route could not be verified. Please review the selection again.');
        }
        if (day.departureKind && (day.departure === null || checked.proposed!.arrival > day.departure - checked.policy.minutes)) {
          throw stale(`Day ${day.day} does not preserve the required margin before the saved departure.`);
        }
      }
      return { day, routeOnly, proposed: checked.proposed!, policy: checked.policy, warnings: checked.warnings, validation: checked, roads, profile, mappedLegs };
    }));
  }

  private async refreshAutomatic(loaded: Awaited<ReturnType<ItineraryApprovalService['load']>>, evidence: AutomaticApplyEvidence) {
    const roads = await Promise.all(loaded.freshDays.map(({ day }) => loadDailyRoadContext(day, true)));
    const candidateDays = loaded.freshDays.map(({ day, validation }, index) => ({
      day, roads: roads[index], validation: validateDailyDraft(roads[index], validation.placed, loaded.reserve),
    }));
    const rules = loaded.draft.kind === 'stay'
      ? planDestinationStay({ days: roads, ratings: loaded.ratings, preference: loaded.preference,
        required: loaded.required, mustVisit: loaded.must }).days.map(item => item.validation)
      : roads.map(context => optimizeDailyDraft(context, [], []).validation);
    const rulesDays = roads.map((context, index) => ({ day: context.day, roads: context, validation: rules[index] }));
    const issue = (days: AutomaticCandidateDay[]) => {
      const invalid = days.find(({ day, validation }) => !valid(validation) ||
        (day.departureKind && (day.departure === null || validation.proposed!.arrival > day.departure - validation.policy.minutes)));
      if (invalid) return `Day ${invalid.day.day} has an unresolved schedule constraint. ${[
        ...invalid.validation.blockers, ...invalid.validation.skipped.map(stop => stop.reason), ...invalid.validation.warnings,
      ].join(' ')}`.trim();
      const ids = days.flatMap(({ validation }) => validation.proposed!.stops.flatMap(stop => stop.id ?? []));
      const catalogue = new Map(roads.flatMap(context => context.day.candidates.map(stop => [stop.id, stop] as const)));
      if (visitsRepeatVenue(ids, catalogue)) return 'The proposal repeats a reviewed physical attraction.';
      if (loaded.requiredInScope.some(id => !ids.includes(id))) return 'The proposal omits a required visit.';
      return null;
    };
    const baselineIds = roads.flatMap(({ day }) => day.saved.stops.flatMap(stop => /^[h]\d+$/.test(stop.ref) ? [Number(stop.ref.slice(1))] : []));
    const baselineCatalogue = new Map(roads.flatMap(({ day }) => day.candidates.map(stop => [stop.id, stop] as const)));
    const baselineIssue = roads.map(savedSightseeingConflict).find(Boolean) ??
      (visitsRepeatVenue(baselineIds, baselineCatalogue) ? 'The saved itinerary repeats a reviewed physical attraction.' :
        loaded.requiredInScope.some(id => !baselineIds.includes(id)) ? 'The saved itinerary omits a required visit.' : null);
    const current = { source: evidence.source, days: candidateDays, issue: issue(candidateDays) };
    const deterministic = { source: 'rules' as const, days: rulesDays, issue: issue(rulesDays) };
    const selection = selectAutomaticSightseeing(deterministic, current, baselineIssue, evidence.requested);
    const days = (selection.choice?.days ?? candidateDays).map((entry, index) => ({
      ...entry, profile: loaded.freshDays[index].profile, proposed: entry.validation.proposed!,
      policy: entry.validation.policy, warnings: entry.validation.warnings,
    }));
    return { days, selection, comparison: { winner: selection.winner, candidateSource: current.source,
      baselineIssue, rulesIssue: deterministic.issue, candidateIssue: current.issue, reason: selection.reason,
      days: days.map(({ day, validation }, index) => ({ day: day.day, proposed: validation.proposed,
        savedRoad: validation.saved.road, rules: rulesDays[index].validation.proposed,
        candidate: candidateDays[index].validation.proposed })) } };
  }

  private applied(db: Tx, quote: string, draft: ApprovalDraft) {
    return db.dvi_destination_planning_runs.findFirst({ where: { kind: operation.applied, scope: quote,
      context_hash: approvalHash(draft) }, orderBy: { id: 'desc' } });
  }

  async review(quote: string, draft: ApprovalDraft, actor: number) {
    this.guard(draft.kind);
    if (draft.kind === 'smart-add' && actor !== draft.actor) throw new NotFoundException();
    const prior = await this.applied(this.db, quote, draft);
    if (prior) return { state: 'applied', id: prior.id, apiRequests: 0 };
    const loaded = await this.load(this.db, quote, draft);
    const days = await this.refresh(loaded, false, true);
    const planned = await planApprovedHotspotRebuild(this.db, loaded.plan, actor, days, loaded.before);
    if (loaded.manualIds) markNewManualVisits(planned, loaded.before, loaded.manualIds);
    const names = new Map(days.flatMap(({ day }) => day.candidates.map(stop => [stop.id, stop.name] as const)));
    const vehicleCosts = loaded.smart?.batch ? await previewApprovedRouteParking(this.db,loaded.plan.itinerary_plan_ID,loaded.routeIds,planned.parking) : undefined;
    const fingerprint = approvalHash([loaded.fingerprint, approvedRowsEvidence(planned), ...(vehicleCosts?[vehicleCosts]:[])]);
    const review = await this.db.dvi_destination_planning_runs.create({ data: { kind: operation.review, scope: quote, actor_id: actor,
      context_hash: fingerprint, request: destinationJson({ draft, planId: loaded.plan.itinerary_plan_ID, fingerprint,
        staySessionId:loaded.smart?.stay?.sessionId,consent:loaded.smart?.stay?.consent,removals:loaded.smart?.batch?.parts.flatMap(p=>p.rowIds) }),
      ...(days[0]?.mappedLegs && { snapshot: destinationJson({ mappedLegs: loaded.smart?.batch ? days.map(d=>d.mappedLegs) : days[0].mappedLegs }) }) } });
    return { state: 'review', id: review.id, expiresAt: new Date(review.created_at.getTime() + REVIEW_MINUTES * 60000),
      ...(loaded.smart && { roads: days[0].mappedLegs, allRoads: days.map(d=>d.mappedLegs), vehicleCosts, fingerprint }),
      before: previewRows(loaded.before, days, names, { fleet: loaded.fleet }),
      after: previewRows(planned, days, names, { includeMap: !!loaded.manualIds }), apiRequests: 0 };
  }

  async apply(quote: string, reviewId: number, actor: number, manualFitConfirmed = false, smart?: SmartConfirmation) {
    this.guard(smart ? 'smart-add' : manualFitConfirmed ? 'manual-fit' : undefined);
    const review = await this.db.dvi_destination_planning_runs.findFirst({ where: {
      id: reviewId, scope: quote, actor_id: actor, kind: operation.review,
    } });
    if (!review?.request) throw new NotFoundException('Approval review not found.');
    const ticket = review.request as unknown as ReviewTicket;
    if (manualFitConfirmed && ticket.draft?.kind !== 'manual-fit') throw new NotFoundException('Manual fit review not found.');
    if (ticket.draft.kind === 'manual-fit' && !manualFitConfirmed) throw stale('Confirm from the manual fit review.');
    assertSmartApprovalScope(ticket.draft, ticket.planId, actor, smart);
    assertReviewConsent(ticket, smart);
    const previous = await this.applied(this.db, quote, ticket.draft);
    if (previous && smart && await this.db.dvi_destination_planning_runs.count({ where: {
      kind: operation.rolledBack, scope: quote, context_hash: approvalHash(previous.id),
    } })) throw stale('This batch was undone. Start a new review.');
    if (previous) return { state: 'applied', id: previous.id, duplicate: true, apiRequests: 0 };
    if (Date.now() - review.created_at.getTime() >= REVIEW_MINUTES * 60000) throw stale('The approval review expired. Review the draft again.');
    if (ticket.consent) {
      if (!ticket.staySessionId) throw stale('Reopen Smart Add and review the selected option.');
      await assertCurrentStayReview(this.db,quote,actor,ticket.staySessionId,reviewId);
    }
    const mapped = (review.snapshot as unknown as { mappedLegs?: RoutedLeg[] } | null)?.mappedLegs;
    return this.applyDraft(quote, ticket.draft, ticket.planId, actor, { id: reviewId, fingerprint: ticket.fingerprint, smart,
      ...(mapped && { roadHash: approvalHash(mapped) }) });
  }

  async applyAutomatically(quote: string, draft: ApprovalDraft, planId: number, actor: number, evidence: AutomaticApplyEvidence) {
    if (draft.kind === 'smart-add' || !itineraryAutomaticOptimizationEnabled()) throw new NotFoundException();
    return this.applyDraft(quote, draft, planId, actor, undefined, evidence);
  }

  private async applyDraft(quote: string, draft: ApprovalDraft, planId: number, actor: number,
    review?: { id: number; fingerprint: string; roadHash?: string; smart?: SmartConfirmation }, automatic?: AutomaticApplyEvidence): Promise<ApplyOutcome> {
    const observed = await this.load(this.db, quote, draft, planId, Boolean(automatic)).catch(async error => {
      if (await this.applied(this.db, quote, draft)) return null;
      throw error;
    });
    if (!observed) {
      const concurrent = await this.applied(this.db, quote, draft);
      if (!concurrent) throw stale('Reload the current quotation before trying again.');
      return { state: 'applied', id: concurrent.id, duplicate: true, apiRequests: 0, baseline: undefined };
    }
    if (automatic && automatic.baseline !== observed.baseline) throw stale('The itinerary changed before the optimized schedule could be saved.');
    const decision = automatic ? await this.refreshAutomatic(observed, automatic) : null;
    const verifiedDays = decision ? undefined : await this.refresh(observed);
    if (review?.roadHash && review.roadHash !== approvalHash(observed.smart?.batch ? verifiedDays?.map(d=>d.mappedLegs) : verifiedDays?.[0]?.mappedLegs ?? null)) {
      throw stale('The driving route changed or is unavailable. Reopen the preview before confirming.');
    }
    const days = decision?.days ?? verifiedDays!;
    return withRebuildTransactionRetry(() => this.db.$transaction(async tx => {
      await lockItineraryForRebuild(tx, planId);
      let smartReviewCreatedAt: Date | undefined;
      if (draft.kind === 'smart-add') {
        if (!review?.smart) throw new NotFoundException();
        assertSmartApprovalScope(draft, planId, actor, review.smart);
        const lockedReview = await tx.dvi_destination_planning_runs.findFirst({
          where: { id: review.id, scope: quote, actor_id: actor, kind: operation.review },
        });
        const ticket = lockedReview?.request as unknown as ReviewTicket | undefined;
        if (!ticket || !lockedReview) throw new NotFoundException('Approval review not found.');
        assertSmartApprovalScope(ticket.draft, ticket.planId, actor, review.smart);
        assertReviewConsent(ticket, review.smart);
        const lockedRoads = (lockedReview.snapshot as unknown as { mappedLegs?: RoutedLeg[] } | null)?.mappedLegs;
        if (ticket.fingerprint !== review.fingerprint || approvalHash(ticket.draft) !== approvalHash(draft) ||
            (lockedRoads ? approvalHash(lockedRoads) : undefined) !== review.roadHash) {
          throw stale('The approval review changed. Review the draft again.');
        }
        smartReviewCreatedAt = lockedReview.created_at;
      }
      if (automatic && automatic.trigger !== 'improve' && !await itineraryAutomaticHotspotAiEnabled(tx)) {
        throw stale(automaticHotspotAiDisabled);
      }
      if (automatic?.owner) {
        const job = await tx.dvi_destination_planning_runs.findUnique({ where: { id: automatic.runId }, select: { result: true } });
        const claim = job?.result as { owner?: string; lease?: number; state?: string } | null;
        if (claim?.owner !== automatic.owner || claim.state !== 'running' || (claim.lease ?? 0) < Date.now()) {
          throw stale('This worker no longer owns the optimization run.');
        }
      }
      const prior = await this.applied(tx, quote, draft);
      if (prior) return { state: 'applied', id: prior.id, duplicate: true, apiRequests: 0, baseline: undefined };
      if (smartReviewCreatedAt && Date.now() - smartReviewCreatedAt.getTime() >= REVIEW_MINUTES * 60000) {
        throw stale('The approval review expired. Review the draft again.');
      }
      const loaded = await this.load(tx, quote, draft, planId, Boolean(automatic));
      if (loaded.fingerprint !== observed.fingerprint) throw stale('The quotation changed during fresh routing.');
      if (loaded.smart?.stay) {
        if (!review) throw stale('Review the selected option before saving.');
        await assertCurrentStayReview(tx,quote,actor,loaded.smart.stay.sessionId,review.id);
      }
      const rebuildScope = review ? `approved-rebuild:${review.id}` : `automatic-rebuild:${automatic!.runId}`;
      await this.restrictions.assertPersistedPlan(planId, rebuildScope, tx);
      const winningEvidence = automatic && decision?.selection.choice
        ? { ...automatic, source: decision.selection.choice.source } : automatic;
      const learnComparison = decision?.comparison;
      if (automatic && decision && !decision.selection.choice) {
        const noChange = await tx.dvi_destination_planning_runs.create({ data: {
          kind: 'auto-noop', scope: quote, actor_id: actor, context_hash: approvalHash(draft),
          request: destinationJson({ draft, planId, automatic }),
          result: destinationJson({ days: automaticDecisionDays(loaded.before, loaded.before, days, false, automatic.requested),
            ...(learnComparison && { comparison: learnComparison }) }),
        } });
        return { state: decision.selection.blocked ? 'blocked' : 'no-change', id: noChange.id, duplicate: false,
          reason: decision.selection.reason, apiRequests: 0, baseline: loaded.baseline };
      }
      const planned = await planApprovedHotspotRebuild(tx, loaded.plan, actor, days, loaded.before);
      const manualRequested = loaded.manualIds ?? automatic?.requested;
      if (manualRequested?.length) {
        markNewManualVisits(planned, loaded.before, manualRequested);
      }
      const vehicleCosts = loaded.smart?.batch ? await previewApprovedRouteParking(tx,planId,loaded.routeIds,planned.parking) : undefined;
      if (review && approvalHash([loaded.fingerprint, approvedRowsEvidence(planned), ...(vehicleCosts?[vehicleCosts]:[])]) !== review.fingerprint) {
        throw stale('The quotation or rebuilt pricing changed after review. Review the draft again.');
      }
      const priorSelection = loaded.smart?.batch ? await captureSelection(tx,planId,true) : null;
      const { saved, expectedEntries } = await this.engine.rebuildApprovedHotspots(tx, planId, loaded.routeIds, planned);
      if (approvalHash(approvedRowsEvidence(saved)) !== approvalHash(approvedRowsEvidence({ ...planned, entries: expectedEntries }))) {
        throw stale('The saved itinerary differs from the approved schedule. The complete rebuild was rolled back.');
      }
      await this.restrictions.assertPersistedPlan(planId, rebuildScope, tx);
      const state = await protectedItineraryState(tx, planId);
      if (state.hash !== loaded.stateHash) throw stale('Protected quote selections or pricing changed during the rebuild.');
      if (loaded.smart?.batch && loaded.policy) {
        const mapped = {...loaded.smart.batch,parts:loaded.smart.batch.parts.map((p,i)=>({...p,validation:days[i].validation}))};
        if (!await persistSelection(tx,planId,priorSelection,arrangementEvidence(mapped,actor,loaded.policy,loaded.smart.stay),
            mapped.parts.map(p=>p.context.day.day))) throw stale('Unable to record the approved selection.');
      }
      const afterAll = await readApprovedRebuildRows(tx, planId, loaded.allIds);
      if (approvalHash(selectRebuildRows(afterAll, loaded.routeIds, false)) !== loaded.untouchedHash) {
        throw stale('The rebuild changed a day outside the approved scope. The rebuild was rolled back.');
      }
      const parkingPrices = loaded.manualIds ? await syncApprovedRouteParking(tx, planId, loaded.routeIds) : undefined;
      const protectedHash = parkingPrices && (parkingPrices.days.length || parkingPrices.vendors.length)
        ? (await protectedItineraryState(tx, planId)).hash : state.hash;
      const admission = loaded.manualFit?.admission && { ...loaded.manualFit.admission, hotspotId: loaded.manualFit.selected,
        routeId: days[0].day.routeId };
      const manualApiRequests = loaded.smart?.apiRequests ?? (loaded.manualFit ? loaded.manualFit.apiRequests ?? Number(!admission) : undefined);
      const revision = await tx.dvi_destination_planning_runs.create({ data: { kind: operation.applied, scope: quote, actor_id: actor,
        context_hash: approvalHash(draft), request: destinationJson({ draft, reviewId: review?.id, planId, ...(admission && { admission }),
          automatic: winningEvidence ?? (loaded.manualIds ? { source: 'manual', trigger: 'manual', requested: loaded.manualIds, apiRequests: manualApiRequests } : undefined) }),
        snapshot: destinationJson({ before: loaded.before, after: saved, afterHash: approvalHash(afterAll), protectedHash, routeIds: loaded.routeIds, parkingPrices }),
        result: destinationJson({ days: days.map(({ day, policy, proposed }) => ({
          day: day.day, routeId: day.routeId, date: day.date, policy, proposed, roadKm: proposed.road!.km,
          timelineHash: approvedTimelineHash(saved.timeline.filter(row => row.itinerary_route_ID === day.routeId)),
          opening: day.candidates.filter(candidate => candidate.hours === 'official' && proposed.stops.some(stop => stop.id === candidate.id))
            .map(({ id, windows }) => ({ id, windows })),
        })), ...(automatic && { learn: automaticDecisionDays(loaded.before, saved, days, true, automatic.requested) }),
          ...(loaded.smart && { learn: automaticDecisionDays(loaded.before, saved, days, true, loaded.smart.selected) }),
          ...(loaded.manualFit && { learn: automaticDecisionDays(loaded.before, saved, days, true, [loaded.manualFit.selected]).map(day => ({
            ...day, warnings: ['Find fit with AI. ' + loaded.manualFit!.reason, ...day.warnings],
          })) }), apiRequests: manualApiRequests ?? automatic?.apiRequests ?? 0, ...(learnComparison && { comparison: learnComparison }) }) } });
      if (draft.kind !== 'manual-fit' && draft.kind !== 'smart-add' && winningEvidence && !winningEvidence.requested.length) {
        await saveAutomaticSequence(tx, draft.kind, days.map(day => day.roads), Array.from(loaded.reserve ?? []),
          days.map(day => day.validation.placed), winningEvidence.source, winningEvidence.runId, actor);
      }
      const templateIds = draft.kind !== 'manual-fit' && draft.kind !== 'smart-add' && itineraryAiTemplatePublishingEnabled() && loaded.reusableAi &&
        (winningEvidence ? winningEvidence.source === 'ai' && !winningEvidence.requested.length : compareSavedSightseeing(days).improved)
        ? await this.templates.saveApprovedAi(tx, { applicationId: revision.id, draft, actor, days }) : [];
      return { state: 'applied', id: revision.id, duplicate: false, apiRequests: 0, source: winningEvidence?.source,
        ...(templateIds.length && { templateIds }),
        ...(automatic && { baseline: approvalHash([state.hash, afterAll]) }) };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 30000, maxWait: 10000 }));
  }

  async history(quote: string) {
    this.guard();
    const rows = await this.db.dvi_destination_planning_runs.findMany({ where: { scope: quote,
      kind: { in: [operation.applied, operation.rolledBack] } }, orderBy: { id: 'desc' }, take: 30,
      select: { id: true, kind: true, actor_id: true, created_at: true, request: true, result: true } });
    return rows;
  }

  async rollback(quote: string, id: number, actor: number, smart?: SmartApprovalScope) {
    this.guard(smart ? 'smart-add' : undefined);
    const row = await this.db.dvi_destination_planning_runs.findFirst({ where: { id, scope: quote, kind: operation.applied } });
    if (!row?.snapshot || !row.request) throw new NotFoundException('Applied revision not found.');
    const { planId, automatic, draft } = row.request as unknown as ReviewTicket & { automatic?: AutomaticApplyEvidence };
    assertSmartApprovalScope(draft, planId, actor, smart);
    if (smart && row.actor_id !== actor) throw new NotFoundException();
    return withRebuildTransactionRetry(() => this.db.$transaction(async tx => {
      await lockItineraryForRebuild(tx, planId);
      assertSmartApprovalScope(draft, planId, actor, smart);
      const latest = await tx.dvi_destination_planning_runs.findFirst({ where: { scope: quote,
        kind: { in: [operation.applied, operation.rolledBack] } }, orderBy: { id: 'desc' } });
      if (latest?.kind === operation.rolledBack && latest.context_hash === approvalHash(id)) return { state: 'rolled-back', id: latest.id, apiRequests: 0 };
      if (latest?.id !== id) throw stale('Only the most recent apply can be rolled back.');
      if (smart) {
        const saved = latest.request as unknown as Pick<ReviewTicket, 'draft' | 'planId'> | null;
        assertSmartApprovalScope(saved?.draft, saved?.planId ?? 0, actor, smart);
        if (latest.actor_id !== actor) throw new NotFoundException();
      }
      const state = await protectedItineraryState(tx, planId);
      const plan = assertEditable(state);
      if (plan.itinerary_quote_ID !== quote) throw stale('The current quotation revision changed.');
      const snapshot = row.snapshot as unknown as ApplicationSnapshot;
      const current = await readApprovedRebuildRows(tx, planId, state.routes.map(route => route.itinerary_route_ID));
      if (state.hash !== snapshot.protectedHash || approvalHash(current) !== snapshot.afterHash) {
        throw stale('This quotation has changed since application. Rollback would overwrite newer work.');
      }
      const { saved } = await this.engine.rebuildApprovedHotspots(tx, planId, snapshot.routeIds, snapshot.before);
      if (approvalHash(saved) !== approvalHash(snapshot.before)) throw stale('The original rows could not be restored. The transaction was rolled back.');
      if (snapshot.parkingPrices) await restoreApprovedRouteParking(tx, snapshot.parkingPrices);
      if (snapshot.elastic) await restoreElasticApproval(tx, planId, id, snapshot.elastic);
      const undo = await tx.dvi_destination_planning_runs.create({ data: { kind: operation.rolledBack, scope: quote,
        actor_id: actor, context_hash: approvalHash(id), request: destinationJson({ applicationId: id, planId }),
        snapshot: destinationJson({ before: snapshot.after, after: saved }), result: destinationJson({ apiRequests: 0 }) } });
      await this.templates.retireRolledBackAi(tx, id);
      if (automatic?.runId) await invalidateAutomaticSequence(tx, automatic.runId, id);
      return { state: 'rolled-back', id: undo.id, apiRequests: 0 };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 30000, maxWait: 10000 }));
  }
}
