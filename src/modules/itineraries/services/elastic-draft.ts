import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../../../prisma.service';
import { destinationJson } from './destination-intelligence.service';
import {
  ELASTIC_CONTRACT_VERSION, ELASTIC_PREFERENCES,
  type ElasticAction, type ElasticDecline, type ElasticDiscardInput, type ElasticDraft,
  type ElasticEventsInput, type ElasticOpenInput, type ElasticPreference, type ElasticRequest, type ElasticSavedVisit,
} from './elastic-contract';
import { approvalHash, staySmartAddEnabled } from './itinerary-approval-state';
import { arrangementsEnabled } from './smart-arrangement';
import type { Scope } from './smart-add.service';
import type { prepareStay } from './smart-stay';

import { permittedElasticBounds, type ElasticBounds } from './elastic-policy';
import type { DraftRoadContext } from './daily-optimization.types';
import { venueKey } from './smart-add-remaining';
import { elasticAiCapability } from './elastic-ai-provider';

const minute = (time?: string | null) => {
  const match = time?.match(/^(\d{2}):(\d{2})/);
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
};
export function timingBounds(stay: Stay, day: DraftRoadContext['day'], draft: Pick<ElasticDraft,'declined'>): ElasticBounds {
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
    else if (decision.boundary === 'LATE_START') bounds.latestStart = day.start;
    else bounds.latest = day.deadline;
  }
  return bounds;
}

type Stay = Awaited<ReturnType<typeof prepareStay>>;
export type ElasticDraftState = Pick<ElasticDraft, 'order' | 'hours' | 'placements' | 'keepAll' | 'timeline'> & {
  requests: ElasticRequest[]; preference: ElasticPreference; declined: ElasticDecline[]; nextSequence: number;
  confirmed?: number[];
  declinedRetimings?: ElasticSavedVisit[];
  savedRequests?: ElasticRequest[];
  displaced?: { venueId: number; entranceId: number; routeId: number; priority: number }[];
};
type State = ElasticDraftState;
type DraftRow = Pick<Prisma.dvi_elastic_draftGetPayload<{}>, 'id' | 'version' | 'saved_hash' | 'state'>;
type Context = { stayKey: string; savedHash: string; routeIds: number[]; allowed: Set<number>;
  editable?: Map<number, { start: number; deadline: number; earliest: number; latest: number; latestStart?: number; lunchRequired?: boolean }> };
const duration = 7 * 24 * 60 * 60 * 1000;
const empty: State = { requests: [], preference: 'neutral', declined: [], nextSequence: 1 };
const expiration = () => new Date(Date.now() + duration);
const conflict = () => new ConflictException('The draft or saved itinerary changed. Reopen the draft to reconcile.');
const invalid = () => new BadRequestException('Invalid Smart Add request.');
export const elasticDraftId = (v: unknown): v is string =>
  typeof v === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(v);
export function elasticId(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0 && v <= 2147483647;
}
export function elasticOnly(v: unknown, keys: string[]): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).every(k => keys.includes(k));
}
function nonnegative(v: unknown): v is number { return v === 0 || elasticId(v); }

export function elasticSmartAddEnabled() {
  return staySmartAddEnabled() && arrangementsEnabled() && process.env.ITINERARY_ELASTIC_SMART_ADD_ENABLED === 'true';
}
export function elasticBatchLimit() {
  const value = Number(process.env.ITINERARY_ELASTIC_BATCH_LIMIT ?? 5);
  return Number.isInteger(value) && value >= 1 && value <= 5 ? value : 5;
}

export function elasticRequestInScope(stay: Stay, draft: ElasticDraft, routeId: number, venueId: number) {
  const assigned = draft.placements?.[venueId];
  if (assigned) return assigned === routeId;
  return stay.all.some(venue => venue.id === venueId && venue.availability.some(slot => slot.routeId === routeId));
}

export function parseElasticOpen(body: unknown): ElasticOpenInput {
  if (!elasticOnly(body, ['mode', 'resumeId', 'search', 'offset', 'limit']) ||
      (body.mode !== undefined && body.mode !== 'day' && body.mode !== 'stay') ||
      (body.resumeId !== undefined && !elasticDraftId(body.resumeId)) ||
      (body.search !== undefined && (typeof body.search !== 'string' || body.search.length > 80)) ||
      (body.offset !== undefined && !nonnegative(body.offset)) ||
      (body.limit !== undefined && (!elasticId(body.limit) || body.limit > 50))) throw invalid();
  return body as ElasticOpenInput;
}

import { validTimelineEdit, mandatoryLunch } from './elastic-timeline';

function isAction(v: unknown): v is ElasticAction {
  if (!elasticOnly(v, ['type', 'venueId', 'value', 'routeId', 'boundary', 'rowId', 'declined', 'ids', 'start', 'cutoff', 'ref', 'field'])) return false;
  switch (v.type) {
    case 'timeline': return elasticOnly(v, ['type', 'routeId', 'ref', 'field', 'value']) &&
      elasticId(v.routeId) && validTimelineEdit(v.ref, v.field, v.value);
    case 'timeline-clear': return elasticOnly(v, ['type', 'routeId']) && (v.routeId === null || elasticId(v.routeId));
    case 'keep-all': return elasticOnly(v, ['type', 'value']) && typeof v.value === 'boolean';
    case 'place': return elasticOnly(v, ['type', 'venueId', 'routeId']) && elasticId(v.venueId) &&
      (v.routeId === null || elasticId(v.routeId));
    case 'order': return elasticOnly(v, ['type', 'ids']) && Array.isArray(v.ids) && v.ids.length <= 120 &&
      v.ids.every(elasticId) && new Set(v.ids).size === v.ids.length;
    case 'hours': return elasticOnly(v, ['type', 'routeId', 'start', 'cutoff']) && elasticId(v.routeId) &&
      [v.start, v.cutoff].every(value => value === null || (nonnegative(value) && value < 1440)) &&
      !(typeof v.start === 'number' && typeof v.cutoff === 'number' && v.start >= v.cutoff);
    case 'add':
    case 'remove': return elasticOnly(v, ['type', 'venueId']) && elasticId(v.venueId);
    case 'preference': return elasticOnly(v, ['type', 'value']) && ELASTIC_PREFERENCES.includes(v.value as ElasticPreference);
    case 'decline': return elasticOnly(v, ['type', 'routeId', 'boundary', 'declined']) && elasticId(v.routeId) &&
      (v.boundary === 'EARLY_START' || v.boundary === 'LATE_START' || v.boundary === 'LATE_RETURN') && typeof v.declined === 'boolean';
    case 'decline-retiming': return elasticOnly(v, ['type', 'routeId', 'rowId', 'declined']) &&
      elasticId(v.routeId) && elasticId(v.rowId) && typeof v.declined === 'boolean';
    default: return false;
  }
}
export function parseElasticEvents(body: unknown): ElasticEventsInput {
  if (!elasticOnly(body, ['expectedVersion', 'mutationId', 'actions']) || !nonnegative(body.expectedVersion) ||
    !elasticDraftId(body.mutationId) || !Array.isArray(body.actions) || !body.actions.length ||
    body.actions.length > 20 || !body.actions.every(isAction)) throw invalid();
  return body as ElasticEventsInput;
}
export function parseElasticDiscard(body: unknown): ElasticDiscardInput {
  if (!elasticOnly(body, ['expectedVersion', 'mutationId']) || !nonnegative(body.expectedVersion) ||
    !elasticDraftId(body.mutationId)) throw invalid();
  return body as ElasticDiscardInput;
}

export function elasticDraftView(row: DraftRow): ElasticDraft {
  const { requests, preference, declined, declinedRetimings, placements, order, hours, timeline, keepAll } = row.state as unknown as State;
  return { id: row.id, version: row.version, placements, order, hours, timeline, requests, preference, declined, declinedRetimings,
    confirmed: (row.state as unknown as State).confirmed ?? [], ...(keepAll && { keepAll }),
    stateHash: approvalHash([ELASTIC_CONTRACT_VERSION, row.id, row.version, row.saved_hash, row.state]) };
}

// A pending request's timing edits must not survive its removal or a move to another day.
function clearPendingVenueTimings(state: ElasticDraftState, venueId: number, keepRoute?: number) {
  if (!state.timeline?.length) return;
  state.timeline = state.timeline.filter(edit => {
    if (keepRoute !== undefined && edit.routeId === keepRoute) return true;
    return !/^h[1-9][0-9]*$/.test(edit.ref) || venueKey(Number(edit.ref.slice(1))) !== venueId;
  });
}

export function advanceElasticState(state: State, actions: ElasticAction[], context: Pick<Context, 'allowed' | 'routeIds' | 'editable'>,
  limit: number, confirmed: ReadonlySet<number> = new Set()): State {
  const next: State = structuredClone(state);
  for (const action of actions) {
    if (action.type === 'timeline-clear') {
      if (action.routeId !== null && !context.routeIds.includes(action.routeId)) throw invalid();
      next.timeline = (next.timeline ?? []).filter(edit => action.routeId !== null && edit.routeId !== action.routeId);
    } else if (action.type === 'timeline') {
      if (!context.routeIds.includes(action.routeId) || (context.editable && !context.editable.has(action.routeId)) ||
          !validTimelineEdit(action.ref, action.field, action.value)) throw invalid();
      if (action.field === 'lunch' && action.value === 0 && context.editable?.get(action.routeId)?.lunchRequired)
        throw new BadRequestException('This route requires a protected lunch break.');
      next.timeline = (next.timeline ?? []).filter(edit =>
        edit.routeId !== action.routeId || edit.ref !== action.ref || edit.field !== action.field);
      if (action.value !== null) next.timeline.push({ routeId: action.routeId, ref: action.ref, field: action.field, value: action.value });
      if (next.timeline.length > 160) throw invalid();
    } else if (action.type === 'keep-all') {
      next.keepAll = action.value;
    } else if (action.type === 'place') {
      if (!next.requests.some(r => r.venueId === action.venueId) ||
          (action.routeId !== null && (!context.routeIds.includes(action.routeId) ||
          (context.editable && !context.editable.has(action.routeId))))) throw invalid();
      if (!confirmed.has(action.venueId) && !next.confirmed?.includes(action.venueId))
        clearPendingVenueTimings(next, action.venueId, action.routeId ?? undefined);
      next.placements ??= {};
      if (action.routeId === null) delete next.placements[action.venueId];
      else next.placements[action.venueId] = action.routeId;
    } else if (action.type === 'order') {
      if (action.ids.length && (action.ids.length !== next.requests.length ||
          next.requests.some(r => !action.ids.includes(r.venueId)))) throw invalid();
      next.order = action.ids;
    } else if (action.type === 'hours') {
      if (!context.routeIds.includes(action.routeId)) throw invalid();
      const bounds = context.editable?.get(action.routeId);
      if (context.editable && (action.start !== null || action.cutoff !== null) && (!bounds ||
          (action.start !== null && (action.start < bounds.earliest || action.start > (bounds.latestStart ?? bounds.start))) ||
          (action.cutoff !== null && (action.cutoff < bounds.deadline || action.cutoff > bounds.latest)))) throw invalid();
      next.hours = (next.hours ?? []).filter(h => h.routeId !== action.routeId);
      const { routeId, start, cutoff } = action;
      if (start !== null || cutoff !== null) next.hours.push({ routeId, start, cutoff });
    } else if (action.type === 'preference') {
      next.preference = action.value;
    } else if (action.type === 'decline') {
      if (!context.routeIds.includes(action.routeId)) throw invalid();
      next.declined = next.declined.filter(d => d.routeId !== action.routeId || d.boundary !== action.boundary);
      if (action.declined) next.declined.push({ routeId: action.routeId, boundary: action.boundary });
    } else if (action.type === 'decline-retiming') {
      if (!context.routeIds.includes(action.routeId)) throw invalid();
      const declined = (next.declinedRetimings ?? []).filter(d => d.routeId !== action.routeId || d.rowId !== action.rowId);
      if (action.declined) declined.push({ routeId: action.routeId, rowId: action.rowId });
      if (declined.length) next.declinedRetimings = declined;
      else delete next.declinedRetimings;
    } else if (action.type === 'remove') {
      if (next.requests.some(r => r.venueId === action.venueId) && !confirmed.has(action.venueId) && !next.confirmed?.includes(action.venueId))
        clearPendingVenueTimings(next, action.venueId);
      if (next.placements) delete next.placements[action.venueId];
      if (next.order) next.order = next.order.filter(id => id !== action.venueId);
      next.requests = next.requests.filter(r => r.venueId !== action.venueId);
    } else if (!next.requests.some(r => r.venueId === action.venueId)) {
      if (!context.allowed.has(action.venueId) && !confirmed.has(action.venueId)) throw new ConflictException('This venue is unavailable in the current stay.');
      if (next.requests.filter(r => !confirmed.has(r.venueId)).length >= limit) {
        throw new BadRequestException('The limit for this batch of new requests was reached.');
      }
      if (next.order?.length) next.order.push(action.venueId);
      next.requests.push({ venueId: action.venueId, sequence: next.nextSequence++ });
    }
  }
  return next;
}

export function elasticContext(stay: Stay): Context {
  const routeIds = stay.days.map(item => item.day.routeId);
  const stayKey = approvalHash(stay.days.map(({ day }) => [day.routeId, day.date]));
  const editable = new Map(stay.days.filter(s => !s.protectedBy.length).map(({day}) =>
    [day.routeId, {start:day.start,deadline:day.deadline,...timingBounds(stay,day,{declined:[]}), lunchRequired: mandatoryLunch(day)}]));
  return { routeIds, editable, stayKey, savedHash: stay.snapshot.baseline,
    allowed: new Set(stay.all.filter(venue => venue.requestable).map(venue => venue.id)) };
}

function owner(scope: Scope, context: Context) {
  return { actor_id: scope.actor, baseline: { plan_id: scope.planId, stay_key: context.stayKey } };
}

// Saved confirmed visits are absent from the requestable catalogue by design.
export function reconcileElasticRequests(state: ElasticDraftState, allowed: ReadonlySet<number>, saved: ReadonlySet<number>) {
  const confirmed = new Set((state.confirmed ?? []).filter(id => saved.has(id)));
  for (const request of state.requests) {
    if (!allowed.has(request.venueId) && !confirmed.has(request.venueId) && !saved.has(request.venueId))
      clearPendingVenueTimings(state, request.venueId);
  }
  state.requests = state.requests.filter(request => allowed.has(request.venueId) || confirmed.has(request.venueId));
  if (state.confirmed) state.confirmed = [...confirmed];
  if (state.savedRequests) state.savedRequests = state.savedRequests.filter(request => confirmed.has(request.venueId));
}

// Confirmation history is not proof that a visit still exists on the saved itinerary.
export function removeOrphanedElasticConfirmations(state: ElasticDraftState, saved: ReadonlySet<number>): boolean {
  const orphaned = new Set((state.confirmed ?? []).filter(id => !saved.has(id)));
  if (!orphaned.size) return false;
  state.confirmed = state.confirmed?.filter(id => !orphaned.has(id));
  state.requests = state.requests.filter(request => !orphaned.has(request.venueId));
  if (state.savedRequests) state.savedRequests = state.savedRequests.filter(request => !orphaned.has(request.venueId));
  if (state.order) state.order = state.order.filter(id => !orphaned.has(id));
  for (const id of orphaned) if (state.placements) delete state.placements[id];
  return true;
}

// Remove only stale, unsaved requests with no configured route in this stay.
// Confirmed/saved visits must never be removed by a catalogue rule.
export function removeUnmatchedElasticRequests(state: ElasticDraftState, configured: ReadonlySet<number> | undefined,
  saved: ReadonlySet<number>): boolean {
  if (!configured) return false;
  const confirmed = new Set(state.confirmed ?? []);
  const unmatched = new Set(state.requests.filter(request =>
    !configured.has(request.venueId) && !saved.has(request.venueId) && !confirmed.has(request.venueId)
  ).map(request => request.venueId));
  if (!unmatched.size) return false;
  state.requests = state.requests.filter(request => !unmatched.has(request.venueId));
  if (state.order) state.order = state.order.filter(id => !unmatched.has(id));
  for (const id of unmatched) {
    if (state.placements) delete state.placements[id];
    clearPendingVenueTimings(state, id);
  }
  return true;
}

export async function openElasticDraft(db: PrismaService, scope: Scope, stay: Stay, body: ElasticOpenInput) {
  const context = elasticContext(stay);
  const savedRoutes = new Set(context.routeIds);
  const savedVenues = new Set(stay.rows?.timeline
    ? stay.rows.timeline.filter(row => savedRoutes.has(row.itinerary_route_ID) && row.item_type === 4 &&
        row.status === 1 && row.deleted === 0 && row.hotspot_ID > 0).map(row => venueKey(row.hotspot_ID))
    : stay.response.beforeDays.flatMap(day => day.controls.map(control => venueKey(control.id))));
  const where = owner(scope, context);
  const now = new Date();
  let row = await db.dvi_elastic_draft.findFirst({
    where: { ...where, discarded_at: null, expires_at: { gt: now }, ...(body.resumeId ? { id: body.resumeId } : {}) },
    orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
  });
  if (body.resumeId && !row) throw new NotFoundException('Smart Add draft not found.');
  const warnings: string[] = [];
  if (!row || row.saved_hash !== context.savedHash) {
    const prior = row;
    const state = structuredClone(prior ? prior.state as unknown as State : empty);
    removeOrphanedElasticConfirmations(state, savedVenues);
    reconcileElasticRequests(state, context.allowed, savedVenues);
    if (prior) {
      delete state.placements;
      delete state.order;
      delete state.hours;
      delete state.timeline;
      state.declined = [];
      delete state.declinedRetimings;
      warnings.push(state.requests.length === (prior.state as unknown as State).requests.length
        ? 'The itinerary changed. The draft was refreshed and any earlier approvals expired.'
        : 'The itinerary changed. Unavailable requests were dropped and earlier approvals expired.');
    }
    const key = { plan_id: scope.planId, stay_key: context.stayKey, saved_hash: context.savedHash };
    let baseline = await db.dvi_elastic_baseline.findUnique({ where: { plan_id_stay_key_saved_hash: key } });
    if (!baseline) {
      try {
        baseline = await db.dvi_elastic_baseline.create({ data: { ...key, id: randomUUID(), snapshot: destinationJson({
          routes: stay.response.beforeDays.map(({ entry, parking, ...day }) => day),
        }) } });
      } catch (error) {
        if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') throw error;
        baseline = await db.dvi_elastic_baseline.findUniqueOrThrow({ where: { plan_id_stay_key_saved_hash: key } });
      }
    }
    row = await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM dvi_elastic_baseline WHERE id = ${baseline.id} FOR UPDATE`;
      // An apply or undo updates saved_hash without moving the immutable baseline_id.
      // Never reopen a draft that no longer matches the saved itinerary.
      const latest = await tx.dvi_elastic_draft.findFirst({
        where: { baseline_id: baseline.id, saved_hash: context.savedHash, actor_id: scope.actor, discarded_at: null, expires_at: { gt: now } },
        orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      });
      if (latest) return latest;
      return tx.dvi_elastic_draft.create({ data: {
        id: randomUUID(), baseline_id: baseline.id, saved_hash: context.savedHash, actor_id: scope.actor,
        state: destinationJson(state), expires_at: expiration(),
      } });
    });
  }
  // Repair already-existing matching drafts as well. A versioned compare-and-set
  // prevents overwriting any concurrent selection or approval.
  const repaired = structuredClone(row.state as unknown as State);
  const orphaned = removeOrphanedElasticConfirmations(repaired, savedVenues);
  const beforeRouteCheck = repaired.requests;
  const unmatched = removeUnmatchedElasticRequests(repaired, stay.configuredRouteVenues, savedVenues);
  if (unmatched) {
    // Removed venues are absent from the filtered catalogue. Use the original inventory when available.
    const removed = beforeRouteCheck.filter(request => !repaired.requests.includes(request));
    const names = removed.map(({ venueId }) => {
      for (const { day } of stay.days) {
        const candidate = day.candidates.find(place => venueKey(place.id) === venueId);
        if (candidate?.name) return candidate.name;
      }
      return 'Hotspot #' + venueId;
    });
    warnings.push(`Smart Add removed ${names.join(', ')} from the draft because no Hotspot Master route matched. The saved itinerary is unchanged.`);
  }
  if (orphaned || unmatched) {
    const id = row.id, version = row.version;
    if (row.saved_hash !== context.savedHash) throw conflict();
    const result = await db.dvi_elastic_draft.updateMany({
      where: { id, actor_id: scope.actor, version, saved_hash: context.savedHash, discarded_at: null, expires_at: { gt: new Date() } },
      data: { state: destinationJson(repaired), version: { increment: 1 } },
    });
    if (result.count !== 1) throw conflict();
    row = await readElasticDraft(db, scope, context, id);
    if (row.saved_hash !== context.savedHash || row.version !== version + 1) throw conflict();
  }
  const draft = elasticDraftView(row);
  const dayOnly = body.mode === 'day';
  const beforeDays = stay.response.beforeDays.filter(day => !dayOnly || day.routeId === scope.routeId);
  const requestedIds = new Set(draft.requests.map(request => request.venueId));
  const selectable = stay.visibleCatalogue.filter(venue => venue.availability.some(slot =>
    (!dayOnly || slot.routeId === scope.routeId) && slot.requestable)).length;
  const requestedVenues = stay.all.filter(venue => requestedIds.has(venue.id));
  const photoIds = [...new Set([...requestedIds, ...beforeDays.flatMap(d => d.controls.map(c => c.id)),
    ...requestedVenues.flatMap(venue => venue.availability.map(slot => slot.entranceId))])];
  const photos = await db.dvi_hotspot_gallery_details.findMany({
    where: { hotspot_ID: { in: photoIds }, status: 1, deleted: 0 },
    select: { hotspot_ID: true, hotspot_gallery_name: true }, orderBy: { hotspot_gallery_details_id: 'asc' },
  });
  const covers: Record<number, string> = {};
  for (const photo of photos) if (photo.hotspot_gallery_name) covers[photo.hotspot_ID] ??= photo.hotspot_gallery_name;
  for (const venue of requestedVenues) {
    const photo = venue.availability.find(slot => covers[slot.entranceId]);
    if (photo) covers[venue.id] ??= covers[photo.entranceId];
  }
  const counts = {
    remaining: stay.visibleCatalogue.filter(venue => venue.availability.some(slot => !dayOnly || slot.routeId === scope.routeId)).length,
    selectable,
    requested: requestedIds.size,
  };
  const catalogue = stay.response.candidates
    .filter(venue => !dayOnly || venue.availability.some(slot => slot.routeId === scope.routeId))
    .map(venue => ({
      ...venue,
      availability: venue.availability.filter(slot => !dayOnly || slot.routeId === scope.routeId),
      requestable: venue.availability.some(slot => (!dayOnly || slot.routeId === scope.routeId) && slot.requestable),
    }));
  const scopedRequestIds = draft.requests.filter(({ venueId }) => !dayOnly ||
    elasticRequestInScope(stay, draft, scope.routeId, venueId)).map(({ venueId }) => venueId);
  return {
    version: ELASTIC_CONTRACT_VERSION, draft, mode: body.mode ?? 'stay', counts, catalogue, warnings, covers, manualEditing: true,
    beforeDays: beforeDays.map(saved => {
      const source = stay.days.find(d => d.day.routeId === saved.routeId);
      return { ...saved, bounds: source && !source.protectedBy.length ? timingBounds(stay, source.day, draft) : undefined,
        controls: saved.controls.map(c => ({ ...c, venueId: venueKey(c.id) })) };
    }),
    requestedVenues: requestedVenues.map(({ id, name }) => ({ id, name })),
    scopedRequestIds,
    aiAvailable: elasticAiCapability().usable,
    ...(scope.costs && { aiCapability: elasticAiCapability() }),
    paging: { total: stay.response.matching, offset: body.offset ?? 0, limit: body.limit ?? 25 },
    selectionLimit: elasticBatchLimit(), expiresAt: row.expires_at.toISOString(),
  };
}

export async function readElasticDraft(db: Prisma.TransactionClient, scope: Scope, context: Context, id: string) {
  if (!elasticDraftId(id)) throw invalid();
  const row = await db.dvi_elastic_draft.findFirst({ where: { ...owner(scope, context), id }, include: { baseline: true } });
  if (!row) throw new NotFoundException('Smart Add draft not found.');
  return row;
}

export async function mutateElasticDraft(db: PrismaService, scope: Scope, context: Context, id: string,
  request: ElasticEventsInput | ElasticDiscardInput) {
  return db.$transaction(async tx => {
    if (!elasticDraftId(id)) throw invalid();
    await tx.$queryRaw`SELECT id FROM dvi_elastic_draft WHERE id = ${id} AND actor_id = ${scope.actor} FOR UPDATE`;
    const row = await readElasticDraft(tx, scope, context, id);
    const requestHash = approvalHash(request);
    const prior = await tx.dvi_elastic_event.findUnique({ where: { draft_id_mutation_id: { draft_id: id, mutation_id: request.mutationId } } });
    if (prior) {
      if (prior.request_hash !== requestHash) throw conflict();
      return prior.response as unknown as ElasticDraft;
    }
    if (row.discarded_at || row.expires_at <= new Date() || row.version !== request.expectedVersion ||
      row.saved_hash !== context.savedHash) throw conflict();
    const actions = 'actions' in request ? request.actions : null;
    const previous = row.state as unknown as State;
    const preserve = !!(previous.savedRequests || previous.displaced?.length || previous.confirmed?.length);
    const state = actions
      ? advanceElasticState(row.state as unknown as State, actions, context, elasticBatchLimit(),
        new Set((row.state as unknown as State).confirmed ?? []))
      : { requests: previous.savedRequests ?? previous.requests.filter(r => previous.confirmed?.includes(r.venueId)),
          savedRequests: previous.savedRequests, confirmed: previous.confirmed, displaced: previous.displaced,
          nextSequence: previous.nextSequence, preference: 'neutral', declined: [] };
    const updated = await tx.dvi_elastic_draft.update({ where: { id }, data: {
      version: { increment: 1 }, state: destinationJson(state), expires_at: expiration(),
      ...(!actions && !preserve && { discarded_at: new Date() }),
    } });
    const response = elasticDraftView(updated);
    await tx.dvi_elastic_event.create({ data: {
      draft_id: id, version: updated.version, mutation_id: request.mutationId, request_hash: requestHash,
      actions: destinationJson(actions ?? [{ type: 'discard' }]), response: destinationJson(response),
    } });
    return response;
  });
}
