import type { Prisma } from '@prisma/client';
import { approvalHash } from './itinerary-approval-state';
import { destinationJson } from './destination-intelligence.service';
import type { DraftRoadContext, DraftStop } from './daily-optimization.types';

type Db = Prisma.TransactionClient;
const kind = 'auto-sequence';
const reuseAgeMs = 90 * 86400000;

function fingerprint(contexts: DraftRoadContext[], required: number[]) {
  return approvalHash([1, required, contexts.map(({ day, roads }) => [
    day.route, day.start, day.deadline, day.arrival, day.departureKind, day.departure, day.lunch,
    day.vehicle, day.sightseeingAllowed, day.points.map(({ ref, point }) => [ref, point]),
    day.vias, day.fixed.map(({ id, start, end }) => [id, start, end]),
    day.candidates.map(venue => [venue.id, venue.priority, venue.duration, venue.windows, venue.hours,
      venue.preference, venue.routingHold, venue.bookedAdmission,
      ...(venue.physicalVenueId === undefined ? [] : [venue.physicalVenueId, venue.venueScheduledElsewhere])]), roads,
  ])]);
}

export async function findAutomaticSequence(db: Db, scope: 'daily' | 'stay', contexts: DraftRoadContext[], required: number[]) {
  if (!contexts.length || contexts.some(context => !context.roads || context.day.blockers.length)) return null;
  const row = await db.dvi_destination_planning_runs.findFirst({ where: { kind, scope, context_hash: fingerprint(contexts, required),
    created_at: { gt: new Date(Date.now() - reuseAgeMs) } }, orderBy: { id: 'desc' }, select: { result: true } });
  const orders = (row?.result as { orders?: DraftStop[][] } | null)?.orders;
  return orders?.length === contexts.length ? orders : null;
}

export async function saveAutomaticSequence(db: Db, scope: 'daily' | 'stay', contexts: DraftRoadContext[], required: number[],
  orders: DraftStop[][], source: 'ai' | 'reuse' | 'rules' | 'manual', runId: number, actor: number) {
  if (!orders.some(order => order.length) || contexts.some(context => !context.roads || context.day.blockers.length)) return;
  const key = fingerprint(contexts, required);
  const existing = await db.dvi_destination_planning_runs.findFirst({ where: { kind, scope, context_hash: key,
    created_at: { gt: new Date(Date.now() - reuseAgeMs) } }, select: { id: true } });
  if (!existing) await db.dvi_destination_planning_runs.create({ data: {
    kind, scope, context_hash: key, actor_id: actor, request: destinationJson({ runId, source, policyVersion: 1 }),
    result: destinationJson({ orders }),
  } });
}
