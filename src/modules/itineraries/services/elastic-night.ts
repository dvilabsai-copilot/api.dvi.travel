import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../../../prisma.service';
import { readApprovedRebuildRows } from '../engines/helpers/approved-hotspot-rebuild';
import { approvalHash, protectedItineraryState } from './itinerary-approval-state';
import {
  createPendingItineraryRevision,
  getRevisionSaveState,
  publishItineraryRevision,
  type RevisionPriceSnapshot,
} from './itinerary-revision.service';
import { elasticDraftId, elasticDraftView, elasticOnly } from './elastic-draft';
import { elasticHash } from './elastic-preview';
import { extendedRoutePlan } from './elastic-night-schedule';
import type {
  ElasticDraft,
  NightConsent,
  NightHotelAvailability,
  NightOffer,
  NightPreview,
  NightReceipt,
  NightRequest,
} from './elastic-contract';
import type { Scope } from './smart-add.service';

type Tx = Prisma.TransactionClient;
type Pending = Awaited<ReturnType<typeof createPendingItineraryRevision>>;
type Dependency =
  'rooms' | 'rates' | 'vehicles' | 'driverRest' | 'transfers' | 'bookings' | 'laterDays' | 'openings' | 'roads';
type NightPricing = { total: string; searchId: string; pricingHash?: string; components?: { hotel: number; vehicle: number } };
type PricedNight = { offer: NightOffer; evidence: Record<Dependency, string> };
export type NightEvaluation = {
  frozen: RevisionPriceSnapshot;
  unchangedDays?: number;
  stage: (tx: Tx, child: Pending) => Promise<NightPricing>;
  // The evidence is included in the approval fingerprint and never returned to the browser.
  complete: (pricing: NightPricing) => PricedNight;
  loadMaps?: () => Promise<NonNullable<NightOffer['maps']>>;
  hotel?: NightHotelAvailability;
};
// Only a complete quote planner may supply this port. A hotel search alone cannot implement it.
// The stage callback may write only to the pending child through the supplied transaction.
export abstract class NightPlanner {
  abstract evaluate(tx: Tx, scope: Scope, draft: ElasticDraft, expiresAt: Date): Promise<NightEvaluation | { reason: string; hotel?: NightHotelAvailability }>;
}

export function parseNight(body: unknown): NightRequest | NightConsent {
  if (
    !elasticOnly(body, ['version', 'stateHash', 'draftId', 'fingerprint', 'operationId', 'confirmed']) ||
    !elasticDraftId(body.draftId) ||
    !elasticHash(body.stateHash) ||
    !Number.isSafeInteger(body.version) ||
    Number(body.version) < 0 ||
    (Object.keys(body).length !== 3 &&
      !(body.confirmed === true && elasticHash(body.fingerprint) && elasticDraftId(body.operationId)))
  ) {
    throw new BadRequestException('Invalid additional night request.');
  }
  return body as NightRequest | NightConsent;
}
const stale = () =>
  new ConflictException('The quote, inventory, timing or price changed. Check the extra night again.');
const dependencies: Dependency[] = [
  'rooms',
  'rates',
  'vehicles',
  'driverRest',
  'transfers',
  'bookings',
  'laterDays',
  'openings',
  'roads',
];
async function snapshot(tx: Tx, id: number) {
  const saved = await protectedItineraryState(tx, id);
  const rows = await readApprovedRebuildRows(
    tx,
    id,
    saved.routes.map((r) => r.itinerary_route_ID),
  );
  return { saved, rows, hash: approvalHash([saved.hash, rows]) };
}
const date = (d: Date) => d.toISOString().slice(0, 10);
function check(result: PricedNight & Pick<NightEvaluation, 'frozen' | 'unchangedDays'>,
  draft: ElasticDraft, baseline: Awaited<ReturnType<typeof snapshot>>) {
  const offer = result.offer;
  const plan = baseline.saved.plan;
  if (
    dependencies.some((k) => !result.evidence[k]?.trim()) ||
    !plan?.trip_start_date_and_time ||
    !plan.trip_end_date_and_time ||
    offer.from !== date(plan.trip_start_date_and_time) ||
    offer.oldEnd !== date(plan.trip_end_date_and_time) ||
    offer.newEnd !== date(new Date(plan.trip_end_date_and_time.getTime() + 86400000)) ||
    offer.nights !== Number(plan.no_of_nights) + 1 ||
    offer.days.length !== offer.nights + 1 ||
    offer.currency !== 'INR' ||
    ![offer.before, offer.after].every((v) => /^\d{1,14}\.\d\d$/.test(v)) ||
    !new Prisma.Decimal(offer.before).eq(result.frozen.overallCost) ||
    new Prisma.Decimal(offer.after).sub(offer.before).toFixed(2) !== offer.delta ||
    !(Date.parse(offer.expiresAt) > Date.now())
  )
    throw stale();
  const visits: number[] = [];
  for (const [index, d] of offer.days.entries()) {
    const unchanged = index < (result.unchangedDays ?? 0) &&
      index < offer.days.length - 2 && baseline.saved.routes.some(route =>
        route.itinerary_route_ID === d.routeId && route.status === 1 && !route.deleted &&
        route.itinerary_route_date && date(route.itinerary_route_date) === d.date);
    if (
      d.date !== date(new Date(Date.parse(offer.from) + 86400000 * index)) ||
      d.day !== index + 1 ||
      d.arrival > (unchanged ? d.cutoff : d.target) ||
      d.target > d.cutoff ||
      d.stops.at(-1)?.kind !== 'end' ||
      d.stops.at(-1)?.end !== d.arrival
    )
      throw stale();
    let at = d.start;
    for (const s of d.stops) {
      if (!(
        at <= s.departPrevious &&
        s.departPrevious <= s.arrive &&
        s.arrive <= s.start &&
        s.start <= s.end &&
        s.km >= 0 &&
        s.roadMinutes != null &&
        s.roadMinutes >= 0
      ))
        throw stale();
      at = s.end;
      if (s.id !== null) visits.push(s.venueId ?? s.id);
    }
  }
  if (draft.requests.some((r) => visits.filter((id) => id === r.venueId).length !== 1)) throw stale();
}
type Receipt = NightReceipt & { parentHash: string; childHash: string; requestHash: string };
class NightPreviewRollback extends Error {
  constructor(readonly preview: NightPreview, readonly loadMaps?: NightEvaluation['loadMaps']) {
    super('Rollback unpublished extra-night preview');
  }
}
const lookup = (scope: Scope, operationId: string) => ({
  actor_id: scope.actor,
  scope: String(scope.planId),
  context_hash: approvalHash([scope, operationId]),
});

export async function checkNight(
  db: PrismaService,
  planner: NightPlanner | undefined,
  scope: Scope,
  request: NightRequest | NightConsent,
): Promise<NightPreview | NightReceipt> {
  if (!scope.costs) throw new ForbiddenException();
  const applying = 'confirmed' in request;
  try {
    return await db.$transaction(
    async (tx) => {
      if (applying) {
        await tx.$queryRaw`SELECT itinerary_plan_ID FROM dvi_itinerary_plan_details WHERE itinerary_plan_ID = ${scope.planId} FOR UPDATE`;
        const prior = await tx.dvi_destination_planning_runs.findFirst({
          where: { kind: 'night-applied', ...lookup(scope, request.operationId) },
        });
        if (prior) {
          const receipt = prior.result as unknown as Receipt;
          if (receipt.requestHash !== approvalHash(request) || prior.response) throw stale();
          return { child: receipt.child, quote: receipt.quote, operationId: receipt.operationId };
        }
      }
      if (applying) await tx.$queryRaw`SELECT id FROM dvi_elastic_draft WHERE id = ${request.draftId} FOR UPDATE`;
      const row = await tx.dvi_elastic_draft.findFirst({
        where: {
          id: request.draftId,
          actor_id: scope.actor,
          baseline: { plan_id: scope.planId },
          discarded_at: null,
          expires_at: { gt: new Date() },
        },
        include: { baseline: true },
      });
      if (!row) throw stale();
      const draft = elasticDraftView(row);
      const routes = (row.baseline.snapshot as { routes?: { routeId: number }[] }).routes;
      const before = await snapshot(tx, scope.planId);
      if (
        row.saved_hash !== before.hash ||
        draft.version !== request.version ||
        draft.stateHash !== request.stateHash ||
        !routes?.some((r) => r.routeId === scope.routeId) ||
        before.saved.confirmed ||
        before.saved.revision?.superseded_at ||
        (before.saved.revision && before.saved.revision.status !== 'READY')
      )
        throw stale();
      const routePlan = before.saved.plan && extendedRoutePlan(before.saved.plan,
        before.saved.routes.filter(route => route.status === 1 && !route.deleted)
          .sort((a, b) => a.no_of_days - b.no_of_days), scope.routeId);
      const blocked = (reason: string, hotel?: NightHotelAvailability) => {
        if (applying) throw stale();
        return { reason, ...(routePlan && { routePlan }), ...(hotel && { hotel }) };
      };
      if (process.env.ITINERARY_ELASTIC_EXTRA_NIGHT_ENABLED !== 'true' || !planner) {
        return blocked('Full-stay room rates, transport and later dates cannot be rechecked by this server.');
      }
      if (
        before.saved.routes.some(
          (r) => r.status === 1 && !r.deleted && r.own_transport_confirmed && !r.itinerary_route_date,
        )
      ) {
        return blocked('A saved transfer has no verified date.');
      }
      const priceWindow = 10 * 60_000;
      const priceExpiry = new Date(Math.min(row.expires_at.getTime(),
        (Math.floor(Date.now() / priceWindow) + 1) * priceWindow));
      const result = await planner.evaluate(tx, scope, draft, priceExpiry);
      if ('reason' in result) return blocked(result.reason, result.hotel);
      const revision = await getRevisionSaveState(tx, scope.planId);
      if (revision.pending) throw stale();
      const editKey = approvalHash([scope, draft.stateHash, before.hash]);
      const child = await createPendingItineraryRevision(
        tx,
        scope.planId,
        revision,
        scope.actor,
        ['One additional night approved in Smart Add'],
        editKey,
        async () => result.frozen,
      );
      let staged: NightPricing;
      try {
        staged = await result.stage(tx, child);
      } catch (error) {
        if (!applying && (error instanceof ConflictException || error instanceof BadRequestException)) {
          throw new NightPreviewRollback(blocked(error.message, result.hotel));
        }
        throw error;
      }
      const complete = result.complete(staged);
      check({ ...complete, frozen: result.frozen, unchangedDays: result.unchangedDays }, draft, before);
      const { offer } = complete;
      const { maps: _displayOnly, ...reviewableOffer } = offer;
      const fingerprint = approvalHash([scope, draft.stateHash, before.hash, reviewableOffer, complete.evidence, result.frozen]);
      if (applying && fingerprint !== request.fingerprint) throw stale();
      const updated = await tx.dvi_itinerary_plan_details.findUniqueOrThrow({
        where: { itinerary_plan_ID: child.planId },
      });
      if (
        !staged.searchId ||
        staged.total !== offer.after ||
        !updated.trip_end_date_and_time ||
        date(updated.trip_end_date_and_time) !== offer.newEnd ||
        updated.no_of_nights !== offer.nights ||
        Date.parse(offer.expiresAt) <= Date.now()
      )
        throw stale();
      const active = await tx.dvi_itinerary_route_details.findMany({
        where: { itinerary_plan_ID: child.planId, deleted: 0, status: 1 },
        orderBy: { itinerary_route_date: 'asc' },
      });
      if (active.length !== offer.days.length) throw stale();
      for (const [index, route] of active.entries()) {
        const day = offer.days[index];
        if (!route.itinerary_route_date || date(route.itinerary_route_date) !== day.date) throw stale();
        const rows = await tx.dvi_itinerary_route_hotspot_details.findMany({
          where: {
            itinerary_plan_ID: child.planId,
            itinerary_route_ID: route.itinerary_route_ID,
            deleted: 0,
            status: 1,
            item_type: 4,
          },
          orderBy: { hotspot_order: 'asc' },
        });
        const visits = day.stops.filter((s) => s.id !== null);
        const minutes = (d: Date | null) => d && d.getUTCHours() * 60 + d.getUTCMinutes();
        if (
          rows.length !== visits.length ||
          rows.some(
            (r, i) =>
              r.hotspot_ID !== visits[i].id ||
              minutes(r.hotspot_start_time) !== visits[i].start ||
              minutes(r.hotspot_end_time) !== visits[i].end,
          )
        )
          throw stale();
      }
      // Prisma's prepared-statement protocol does not support MariaDB savepoints.
      // Roll back the entire preview transaction, including its temporary revision.
      if (!applying) throw new NightPreviewRollback({ ...offer, fingerprint, ...(routePlan && { routePlan }) }, result.loadMaps);
      await publishItineraryRevision(
        { $transaction: (fn) => fn(tx) },
        child.planId,
        staged.searchId,
        staged.total,
      );
      const receipt = { child: child.planId, quote: child.quoteId, operationId: request.operationId };
      await tx.dvi_destination_planning_runs.create({
        data: {
          kind: 'night-applied',
          ...lookup(scope, request.operationId),
          request: { fingerprint, draftId: request.draftId },
          result: {
            ...receipt,
            requestHash: approvalHash(request),
            parentHash: (await snapshot(tx, scope.planId)).hash,
            childHash: (await snapshot(tx, child.planId)).hash,
          },
        },
      });
      return receipt;
    },
    { timeout: 45_000 },
    );
  } catch (error) {
    if (!applying && error instanceof NightPreviewRollback) {
      const { preview, loadMaps } = error;
      if ('fingerprint' in preview && loadMaps) {
        const maps = await loadMaps().catch(() => []);
        if (maps.length) return { ...preview, maps };
      }
      return preview;
    }
    throw error;
  }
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
