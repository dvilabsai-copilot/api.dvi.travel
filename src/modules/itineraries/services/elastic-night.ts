import { BadRequestException, ConflictException, ForbiddenException, HttpException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../../../prisma.service';
import { approvedWallClock, readApprovedRebuildRows } from '../engines/helpers/approved-hotspot-rebuild';
import { approvalHash, protectedItineraryState } from './itinerary-approval-state';
import { createPendingItineraryRevision, getRevisionSaveState, publishItineraryRevision,
  type RevisionPriceSnapshot } from './itinerary-revision.service';
import { elasticDraftId, elasticDraftView, elasticOnly } from './elastic-draft';
import { elasticHash } from './elastic-preview';
import { extendedRoutePlan, nightDate, nextNightDate } from './elastic-night-schedule';
import { withNightVisitDecision, withPendingVisitAdmission } from './saved-visit-admission';
import type { ElasticDraft, NightEdit, NightOffer, NightPreview, NightPriceComparison, NightReceipt, NightRequest, NightRoutePlan, NightUndoReceipt } from './elastic-contract';
import type { Scope } from './smart-add.service';

type Tx = Prisma.TransactionClient;
type Pending = Awaited<ReturnType<typeof createPendingItineraryRevision>>;
export type NightEvaluation = {
  offer: NightOffer;
  unchangedDays: number;
  stage: (tx: Tx, child: Pending) => Promise<number>;
  reconcile: (tx: Tx, child: Pending) => Promise<void | NonNullable<NightOffer['pendingAdmissions']>>;
  loadMaps?: () => Promise<NonNullable<NightOffer['maps']>>;
};
export abstract class NightPlanner {
  abstract evaluate(tx: Tx, scope: Scope, draft: ElasticDraft, expiresAt: Date): Promise<NightEvaluation | { reason: string }>;
}

const positiveId = (value: unknown) => Number.isSafeInteger(value) && Number(value) > 0 && Number(value) <= 2147483647;
function validDraftProof(body: Record<string, unknown>) {
  return elasticDraftId(body.draftId) && elasticHash(body.stateHash) &&
    Number.isSafeInteger(body.version) && Number(body.version) >= 0;
}

export function parseNight(body: unknown): NightRequest {
  if (!elasticOnly(body, ['version', 'stateHash', 'draftId']) || !validDraftProof(body)) {
    throw new BadRequestException('Invalid additional night request.');
  }
  return body as NightRequest;
}

export function parseNightEdit(body: unknown): NightEdit {
  if (!elasticOnly(body, ['planId', 'routeId', 'version', 'stateHash', 'draftId', 'fingerprint', 'operationId', 'confirmed', 'routePlan']) ||
      !validDraftProof(body) || body.confirmed !== true || !elasticHash(body.fingerprint) ||
      !elasticDraftId(body.operationId) || !positiveId(body.planId) || !positiveId(body.routeId) ||
      !elasticOnly(body.routePlan, ['routes', 'departureTime']) ||
      !Number.isInteger(body.routePlan.departureTime) || !Array.isArray(body.routePlan.routes) ||
      !body.routePlan.routes.length || body.routePlan.routes.length > 31 ||
      !body.routePlan.routes.every(row => elasticOnly(row, ['day', 'date', 'from', 'to', 'added']) &&
        positiveId(row.day) && [row.date, row.from, row.to].every(value => typeof value === 'string' && value.length <= 191) &&
        (row.added === undefined || row.added === true))) {
    throw new BadRequestException('Invalid extra-night edit. Check the proposed routes again.');
  }
  return body as NightEdit;
}

const stale = () => new ConflictException('The quote or proposed routes changed. Check the extra night again.');
async function snapshot(tx: Tx, id: number) {
  const saved = await protectedItineraryState(tx, id);
  const rows = await readApprovedRebuildRows(tx, id, saved.routes.map(route => route.itinerary_route_ID));
  return { saved, rows, hash: approvalHash([saved.hash, rows]) };
}

function verifyRoutes(result: NightEvaluation, draft: ElasticDraft, baseline: Awaited<ReturnType<typeof snapshot>>) {
  const { offer } = result;
  const plan = baseline.saved.plan;
  if (!plan?.trip_start_date_and_time || !plan.trip_end_date_and_time ||
      offer.from !== nightDate(plan.trip_start_date_and_time) || offer.oldEnd !== nightDate(plan.trip_end_date_and_time) ||
      offer.newEnd !== nightDate(nextNightDate(plan.trip_end_date_and_time)) || offer.nights !== plan.no_of_nights + 1 ||
      offer.days.length !== offer.nights + 1 || !(Date.parse(offer.expiresAt) > Date.now())) throw stale();
  const visits: number[] = [];
  const plannedStopCounts = new Map<number, number>();
  for (const [index, day] of offer.days.entries()) {
    const unchanged = index < result.unchangedDays && index < offer.days.length - 2 &&
      baseline.saved.routes.some(route => route.itinerary_route_ID === day.routeId && route.status === 1 &&
        !route.deleted && route.itinerary_route_date && nightDate(route.itinerary_route_date) === day.date);
    if (day.date !== nightDate(new Date(Date.parse(offer.from) + 86_400_000 * index)) || day.day !== index + 1 ||
        day.arrival > (unchanged ? day.cutoff : day.target) || day.target > day.cutoff ||
        day.stops.at(-1)?.kind !== 'end' || day.stops.at(-1)?.end !== day.arrival) throw stale();
    let at = day.start;
    for (const stop of day.stops) {
      if (!(at <= stop.departPrevious && stop.departPrevious <= stop.arrive && stop.arrive <= stop.start &&
          stop.start <= stop.end && stop.km >= 0 && stop.roadMinutes != null && stop.roadMinutes >= 0)) throw stale();
      at = stop.end;
      if (stop.id !== null) {
        visits.push(stop.venueId ?? stop.id);
        plannedStopCounts.set(stop.id, (plannedStopCounts.get(stop.id) ?? 0) + 1);
      }
    }
  }
  if (draft.requests.some(request => visits.filter(id => id === request.venueId).length !== 1)) throw stale();
  {
    const activeRoutes = new Set(baseline.saved.routes.filter(row => row.status === 1 && !row.deleted).map(row => row.itinerary_route_ID));
    for (const visit of baseline.rows.timeline) {
      if (visit.item_type !== 4 || visit.status !== 1 || visit.deleted || !activeRoutes.has(visit.itinerary_route_ID)) continue;
      const count = plannedStopCounts.get(visit.hotspot_ID) ?? 0;
      if (!count) throw stale();
      plannedStopCounts.set(visit.hotspot_ID, count - 1);
    }
    if (offer.movedVisits?.some(visit => plannedStopCounts.get(visit.id) !== 0)) throw stale();
  }
}

async function verifySavedRoutes(tx: Tx, child: number, offer: NightOffer, routePlan: NightRoutePlan) {
  const { saved, rows } = await snapshot(tx, child);
  const routes = saved.routes.filter(route => route.status === 1 && !route.deleted)
    .sort((a, b) => a.no_of_days - b.no_of_days);
  if (!saved.plan?.trip_end_date_and_time || nightDate(saved.plan.trip_end_date_and_time) !== offer.newEnd ||
      saved.plan.no_of_nights !== offer.nights || saved.plan.no_of_days !== offer.days.length || routes.length !== offer.days.length) throw stale();
  for (const [index, route] of routes.entries()) {
    const day = offer.days[index];
    const order = rows.timeline.filter(row => row.itinerary_route_ID === route.itinerary_route_ID &&
      row.item_type === 4 && row.status === 1 && !row.deleted)
      .sort((a, b) => a.hotspot_order - b.hotspot_order).map(row => row.hotspot_ID);
    const expected = routePlan.routes[index];
    if (!expected || route.no_of_days !== expected.day || route.location_name !== expected.from ||
        route.next_visiting_location !== expected.to || !route.itinerary_route_date || nightDate(route.itinerary_route_date) !== day.date ||
        order.join() !== day.stops.flatMap(stop => stop.id === null ? [] : [stop.id]).join()) throw stale();
  }
  return { routes, timeline: rows.timeline };
}

async function saveNightVisitDecisions(tx: Tx, before: Awaited<ReturnType<typeof snapshot>>,
  routes: Awaited<ReturnType<typeof verifySavedRoutes>>['routes'],
  timeline: Awaited<ReturnType<typeof verifySavedRoutes>>['timeline'],
  pending: Map<string, NonNullable<NightOffer['pendingAdmissions']>[number]>, addedDay: number) {
  const oldRoutes = new Map(before.saved.routes.map(route => [route.itinerary_route_ID, route]));
  const oldVisits = before.rows.timeline.filter(row => row.item_type === 4 && row.status === 1 && !row.deleted);
  for (const route of routes) {
    const date = nightDate(route.itinerary_route_date!);
    const visits = timeline.filter(row => row.itinerary_route_ID === route.itinerary_route_ID &&
      row.item_type === 4 && row.status === 1 && !row.deleted);
    for (const visit of visits) {
      const matches = oldVisits.filter(row => row.hotspot_ID === visit.hotspot_ID);
      const original = matches.length === 1 ? matches[0] : matches.find(row =>
        oldRoutes.get(row.itinerary_route_ID)?.no_of_days === (route.no_of_days >= addedDay ? route.no_of_days - 1 : route.no_of_days));
      const prior = original && oldRoutes.get(original.itinerary_route_ID);
      let reason: string | undefined;
      if (!matches.length) reason = 'Included as a requested visit after checking opening hours, driving time and the arrival margin.';
      else if (prior && prior.no_of_days !== route.no_of_days) {
        reason = route.no_of_days === addedDay
          ? `Moved from Day ${prior.no_of_days} to the added hotel day to retain the visit in the revised itinerary.`
          : `Moved from Day ${prior.no_of_days} with the revised itinerary after checking the new date.`;
      } else if (original && original.hotspot_start_time && visit.hotspot_start_time &&
        approvedWallClock(original.hotspot_start_time) !== approvedWallClock(visit.hotspot_start_time)) {
        reason = 'Retimed on the same day to fit the revised driving schedule while retaining the visit.';
      }
      const pendingHere = pending.delete(`${date}/${visit.hotspot_ID}`);
      if (pendingHere && visits.filter(row => row.hotspot_ID === visit.hotspot_ID).length !== 1) throw stale();
      if (!reason && !pendingHere) continue;
      let evidence = visit.selection_evidence;
      if (pendingHere) evidence = withPendingVisitAdmission(evidence, date);
      if (reason) evidence = withNightVisitDecision(evidence, date, reason);
      await tx.dvi_itinerary_route_hotspot_details.update({
        where: { route_hotspot_ID: visit.route_hotspot_ID }, data: { selection_evidence: evidence },
      });
    }
  }
  if (pending.size) throw stale();
}

type Receipt = NightReceipt & { parentHash: string; childHash: string; requestHash: string; routeId?: number };
type Preparing = Omit<Receipt, 'childHash'>;
const asReceipt = ({ child, quote, operationId, addedRoute, overallCost, priceComparison, pendingAdmissions }: Preparing): NightReceipt =>
  ({ child, quote, operationId, addedRoute, ...(overallCost && { overallCost }),
    ...(priceComparison && { priceComparison }), ...(pendingAdmissions && { pendingAdmissions }) });
const lookup = (scope: Scope, operationId: string) => ({
  actor_id: scope.actor, scope: String(scope.planId), context_hash: approvalHash([scope, operationId]),
});

async function prepare(tx: Tx, planner: NightPlanner | undefined, scope: Scope, request: NightRequest, retry?: Preparing) {
  if (!scope.costs) throw new ForbiddenException();
  const row = await tx.dvi_elastic_draft.findFirst({
    where: { id: request.draftId, actor_id: scope.actor, baseline: { plan_id: scope.planId },
      discarded_at: null, expires_at: { gt: new Date() } },
    include: { baseline: true },
  });
  if (!row) throw stale();
  const draft = elasticDraftView(row);
  const before = await snapshot(tx, scope.planId);
  const routes = (row.baseline.snapshot as { routes?: { routeId: number }[] }).routes;
  if ((retry?.parentHash ?? row.saved_hash) !== before.hash || draft.version !== request.version ||
      draft.stateHash !== request.stateHash || !routes?.some(item => item.routeId === scope.routeId) ||
      before.saved.confirmed || before.saved.revision?.superseded_at ||
      (before.saved.revision && before.saved.revision.status !== 'READY')) throw stale();
  const routePlan = before.saved.plan && extendedRoutePlan(before.saved.plan, before.saved.routes
    .filter(route => route.status === 1 && !route.deleted).sort((a, b) => a.no_of_days - b.no_of_days), scope.routeId);
  const blocked = (reason: string) => ({ reason, ...(routePlan && { routePlan }) });
  if (process.env.ITINERARY_ELASTIC_EXTRA_NIGHT_ENABLED !== 'true' || !planner) {
    return blocked('The added driving day cannot be checked by this server.');
  }
  if (!routePlan) return blocked('The selected stay needs consecutive saved days and matching hotel and onward locations.');
  if (before.saved.routes.some(route => route.status === 1 && !route.deleted &&
    route.own_transport_confirmed && !route.itinerary_route_date)) return blocked('A saved transfer has no verified date.');
  const window = 10 * 60_000;
  const expiry = new Date(Math.min(row.expires_at.getTime(), (Math.floor(Date.now() / window) + 1) * window));
  const result = await planner.evaluate(tx, scope, draft, expiry);
  if ('reason' in result) return blocked(result.reason);
  verifyRoutes(result, draft, before);
  const offer = { ...result.offer, routePlan };
  const fingerprint = approvalHash([scope, draft.stateHash, row.saved_hash, offer]);
  return { result, before, offer, fingerprint };
}

export async function checkNight(
  db: PrismaService, planner: NightPlanner | undefined, scope: Scope, request: NightRequest,
): Promise<NightPreview> {
  const prepared = await db.$transaction(tx => prepare(tx, planner, scope, request), { timeout: 25000 });
  if ('reason' in prepared) return prepared;
  const maps = await prepared.result.loadMaps?.().catch(() => []);
  return { ...prepared.offer, fingerprint: prepared.fingerprint, ...(maps?.length && { maps }) };
}

export type NightEditRebuild = {
  freeze: (quoteId: string) => Promise<RevisionPriceSnapshot>;
  rebuild: (child: Pending, hotelsRequired: boolean) => Promise<{ searchRunId: string | null; pricedGroups?: number[] }>;
  price: (child: Pending, hotelsRequired: boolean) => Promise<string>;
  compare?: (parentId: number, child: Pending, routePlan: NightRoutePlan, beforeGroupType?: number | null) =>
    Promise<NightPriceComparison | undefined>;
};

export class NightHotelRouteConflict extends ConflictException {
  constructor(message: string, readonly day?: number, readonly date?: string) { super(message); }
}

type HotelChoice = {
  group_type: number; itinerary_route_date: Date | null; hotel_provider: string | null;
  hotel_code: string | null; hotel_id: number | null; selected_price_per_night: number | null;
  total_hotel_cost: number;
};

export function preferRetainedNightHotels(groups: number[], original: HotelChoice[], revised: HotelChoice[],
  selectedGroup?: number | null, addedDate?: string) {
  const stay = (row: HotelChoice) => row.itinerary_route_date && nightDate(row.itinerary_route_date);
  const property = (row: HotelChoice) => row.hotel_code
    ? `${row.hotel_provider?.toLowerCase() ?? ''}:${row.hotel_code.trim()}` : row.hotel_id ? `master:${row.hotel_id}` : '';
  const rate = (row: HotelChoice) => Math.round((row.selected_price_per_night ?? row.total_hotel_cost) * 100);
  const baselineGroup = original.some(row => row.group_type === selectedGroup) ? selectedGroup : original[0]?.group_type;
  const before = new Map(original.filter(row => row.group_type === baselineGroup && stay(row) && property(row))
    .map(row => [stay(row), row]));
  const scored = groups.map(group => {
    const current = new Map(revised.filter(row => row.group_type === group && stay(row) && property(row))
      .map(row => [stay(row), row]));
    let sameHotel = 0, sameRate = 0;
    for (const [date, saved] of before) {
      const revisedDate = date && addedDate && date >= addedDate ? nightDate(nextNightDate(new Date(date))) : date;
      const matching = current.get(revisedDate);
      if (matching && property(saved) === property(matching)) {
        sameHotel++;
        if (rate(saved) === rate(matching)) sameRate++;
      }
    }
    return { group, sameHotel, sameRate };
  });
  return scored.sort((a, b) => b.sameHotel - a.sameHotel || b.sameRate - a.sameRate).map(row => row.group);
}

async function rankedNightHotelGroups(db: PrismaService, parent: number, child: number, groups: number[], selected?: number | null, addedDate?: string) {
  if (groups.length <= 1) return groups;
  const [rows, routes] = await Promise.all([
    db.dvi_itinerary_plan_hotel_details.findMany({
      where: { itinerary_plan_id: { in: [parent, child] }, status: 1, deleted: 0, hotel_required: 1, group_type: { gt: 0 } },
      orderBy: [{ group_type: 'asc' }, { itinerary_plan_hotel_details_ID: 'asc' }],
    }),
    db.dvi_itinerary_route_details.findMany({ where: { itinerary_plan_ID: { in: [parent, child] }, status: 1, deleted: 0 },
      select: { itinerary_route_ID: true, itinerary_route_date: true } }),
  ]);
  const dates = new Map(routes.map(route => [route.itinerary_route_ID, route.itinerary_route_date]));
  const dated = rows.map(row => ({ ...row,
    itinerary_route_date: row.itinerary_route_date ?? dates.get(row.itinerary_route_id) ?? null }));
  return preferRetainedNightHotels(groups, dated.filter(row => row.itinerary_plan_id === parent),
    dated.filter(row => row.itinerary_plan_id === child), selected, addedDate);
}

async function reconcileEditHotelRoutes(
  db: PrismaService, result: NightEvaluation, child: Pending, groups: (number | null)[],
) {
  const conflicts: { group: number | null; day?: number; date?: string; message: string }[] = [];
  for (const group of groups) {
    try {
      return await db.$transaction(async tx => {
        if (group !== null) await tx.dvi_itinerary_plan_details.update({
          where: { itinerary_plan_ID: child.planId }, data: { selected_hotel_group_type: group },
        });
        return result.reconcile(tx, child);
      }, { timeout: 45000 });
    } catch (error) {
      if (!(error instanceof NightHotelRouteConflict)) throw error;
      const { day, date, message } = error;
      conflicts.push({ group, ...(day != null && { day }), ...(date && { date }), message });
    }
  }
  const first = conflicts[0];
  throw new ConflictException({
    code: 'SMART_ADD_NIGHT_HOTEL_ROUTE',
    message: first?.group == null ? first?.message : `None of the ${groups.length} complete hotel options fits the revised route.`,
    details: { conflicts },
  });
}
export async function applyNightEdit(
  db: PrismaService, planner: NightPlanner | undefined, scope: Scope, request: NightEdit, edit: NightEditRebuild,
): Promise<NightReceipt> {
  if (!scope.costs) throw new ForbiddenException();
  const key = lookup(scope, request.operationId);
  const requestHash = approvalHash(request);
  const staged = await db.$transaction(async tx => {
    await tx.$queryRaw`SELECT itinerary_plan_ID FROM dvi_itinerary_plan_details WHERE itinerary_plan_ID = ${scope.planId} FOR UPDATE`;
    const prior = await tx.dvi_destination_planning_runs.findFirst({
      where: { ...key, kind: { in: ['night-preparing', 'night-applied', 'night-failed'] } },
    });
    const previous = prior?.result as Preparing | undefined;
    if (previous && (previous.requestHash !== requestHash || (prior?.kind === 'night-applied' && prior.response))) throw stale();
    if (previous && prior?.kind === 'night-applied') return { receipt: asReceipt(previous) };
    await tx.$queryRaw`SELECT id FROM dvi_elastic_draft WHERE id = ${request.draftId} FOR UPDATE`;
    const prepared = await prepare(tx, planner, scope, request, previous);
    if ('reason' in prepared) throw new ConflictException(prepared.reason);
    if (prepared.fingerprint !== request.fingerprint ||
        approvalHash(prepared.offer.routePlan) !== approvalHash(request.routePlan)) throw stale();
    const revision = await getRevisionSaveState(tx, scope.planId);
    const child = await createPendingItineraryRevision(tx, scope.planId, revision, scope.actor,
      ['One additional night approved in Smart Add'], requestHash, edit.freeze);
    const addedRoute = child.retry ? previous?.addedRoute : await prepared.result.stage(tx, child);
    if (!addedRoute) throw stale();
    const receipt: Preparing = { child: child.planId, quote: child.quoteId, operationId: request.operationId,
      addedRoute, routeId: scope.routeId, requestHash, parentHash: (await snapshot(tx, scope.planId)).hash };
    const run = prior ? await tx.dvi_destination_planning_runs.update({
      where: { id: prior.id }, data: { kind: 'night-preparing', result: receipt, response: Prisma.DbNull },
    }) : await tx.dvi_destination_planning_runs.create({ data: {
      ...key, kind: 'night-preparing', request: { fingerprint: request.fingerprint, draftId: request.draftId }, result: receipt,
    } });
    const hotelsRequired = [1, 3].includes(Number(prepared.before.saved.plan?.itinerary_preference));
    return { child, addedRoute, run, prepared: receipt, result: prepared.result, hotelsRequired, before: prepared.before };
  }, { timeout: 45000 });
  if ('receipt' in staged && staged.receipt) return staged.receipt;
  const { child, run, result, hotelsRequired } = staged as Exclude<typeof staged, { receipt: NightReceipt }>;
  try {
    const search = await edit.rebuild(child, hotelsRequired);
    if (hotelsRequired && (!search.searchRunId || !search.pricedGroups?.length)) {
      throw new ConflictException('Edit did not return a verified hotel search with complete rates for the revised stay.');
    }
    const groups = hotelsRequired
      ? await rankedNightHotelGroups(db, scope.planId, child.planId, search.pricedGroups!, staged.before.saved.plan?.selected_hotel_group_type, request.routePlan.routes.find(row => row.added)?.date)
      : [null];
    const rechecked = await reconcileEditHotelRoutes(db, result, child, groups);
    const total = await edit.price(child, hotelsRequired);
    if (!/^\d{1,14}\.\d\d$/.test(total) || Number(total) <= 0) {
      throw new ConflictException('Edit did not return a positive, verified quote total for the revised dates.');
    }
    const priceComparison = await edit.compare?.(scope.planId, child, request.routePlan,
      staged.before.saved.plan?.selected_hotel_group_type);
    return await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT itinerary_plan_ID FROM dvi_itinerary_plan_details WHERE itinerary_plan_ID = ${scope.planId} FOR UPDATE`;
      if ((await snapshot(tx, scope.planId)).hash !== staged.prepared.parentHash) throw stale();
      const { routes, timeline } = await verifySavedRoutes(tx, child.planId, result.offer, request.routePlan);
      const pending = new Map([...(result.offer.pendingAdmissions ?? []), ...(Array.isArray(rechecked) ? rechecked : [])]
        .map(visit => [`${visit.date}/${visit.id}`, visit]));
      const pendingAdmissions = [...pending.values()];
      const addedDay = request.routePlan.routes.find(row => row.added)?.day;
      if (!addedDay) throw stale();
      await saveNightVisitDecisions(tx, staged.before, routes, timeline, pending, addedDay);
      await publishItineraryRevision({ $transaction: fn => fn(tx) }, child.planId, search.searchRunId, total);
      const receipt: Receipt = { ...staged.prepared, overallCost: total, pendingAdmissions,
        ...(priceComparison && { priceComparison }),
        parentHash: (await snapshot(tx, scope.planId)).hash,
        childHash: (await snapshot(tx, child.planId)).hash };
      await tx.dvi_destination_planning_runs.update({ where: { id: run.id }, data: { kind: 'night-applied', result: receipt } });
      return asReceipt(receipt);
    }, { timeout: 30000 });
  } catch (error) {
    const response = error instanceof HttpException ? error.getResponse() : 'The revised itinerary could not be saved.';
    await db.$transaction(async tx => {
      const failed = await tx.dvi_itinerary_quote_revision.updateMany({
        where: { plan_id: child.planId, status: 'PENDING' }, data: { status: 'FAILED' },
      });
      if (failed.count) await tx.dvi_destination_planning_runs.updateMany({
        where: { id: run.id, kind: 'night-preparing' },
        data: { kind: 'night-failed', response: { failed: true, reason: response as Prisma.InputJsonValue } },
      });
    });
    throw error;
  }
}

export async function readNightUndo(db: Tx, child: number, actor: number): Promise<NightUndoReceipt | undefined> {
  if (!positiveId(child) || !positiveId(actor)) return;
  const revision = await db.dvi_itinerary_quote_revision.findUnique({
    where: { plan_id: child }, select: { parent_plan_id: true, status: true, superseded_at: true },
  });
  if (!revision?.parent_plan_id || revision.status !== 'READY' || revision.superseded_at) return;
  const planId = revision.parent_plan_id;
  const run = await db.dvi_destination_planning_runs.findFirst({
    where: { kind: 'night-applied', scope: String(planId), actor_id: actor, response: { equals: Prisma.DbNull },
      result: { path: '$.child', equals: child } },
    orderBy: { id: 'desc' }, select: { result: true, context_hash: true },
  });
  const receipt = run?.result as unknown as Receipt | undefined;
  if (!run || !receipt || receipt.child !== child || !elasticDraftId(receipt.operationId)) return;
  const candidateRoutes = receipt.routeId ? [receipt.routeId] : (await db.dvi_itinerary_route_details.findMany({
    where: { itinerary_plan_ID: planId, status: 1, deleted: 0 }, select: { itinerary_route_ID: true },
  })).map(row => row.itinerary_route_ID);
  const routeId = candidateRoutes.find(candidate =>
    lookup({ planId, routeId: candidate, actor, costs: true }, receipt.operationId).context_hash === run.context_hash);
  if (!routeId) return;
  const parent = await db.dvi_itinerary_quote_revision.findUnique({ where: { plan_id: planId }, select: { quote_id: true } });
  if (parent) return { planId, routeId, quote: parent.quote_id, receipt: asReceipt(receipt) };
}

export async function undoNight(db: PrismaService, scope: Scope, operationId: string, child: number) {
  if (!scope.costs || !elasticDraftId(operationId)) throw new ForbiddenException();
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT itinerary_plan_ID FROM dvi_itinerary_plan_details WHERE itinerary_plan_ID IN (${scope.planId},${child}) ORDER BY itinerary_plan_ID FOR UPDATE`;
    const run = await tx.dvi_destination_planning_runs.findFirst({
      where: { kind: 'night-applied', ...lookup(scope, operationId) },
    });
    const receipt = run?.result as unknown as Receipt;
    if (!run || receipt.child !== child) throw stale();
    if (run.response) return { restored: true };
    if (
      (await snapshot(tx, scope.planId)).hash !== receipt.parentHash ||
      (await snapshot(tx, child)).hash !== receipt.childHash ||
      (await getRevisionSaveState(tx, child)).pending
    )
      throw stale();
    await tx.dvi_itinerary_quote_revision.update({
      where: { plan_id: child, status: 'READY', parent_plan_id: scope.planId, superseded_at: null },
      data: { superseded_at: new Date() },
    });
    await tx.dvi_itinerary_quote_revision.update({
      where: { plan_id: scope.planId, status: 'READY' },
      data: { superseded_at: null },
    });
    await tx.dvi_destination_planning_runs.update({
      where: { id: run.id },
      data: { response: { restored: true } },
    });
    return { restored: true };
  });
}
