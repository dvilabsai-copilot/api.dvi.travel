import type { Prisma } from '@prisma/client';
import { approvedWallClock, type RebuildRows } from '../engines/helpers/approved-hotspot-rebuild';
import type { ElasticRemoval } from './elastic-contract';
import { approvalHash } from './itinerary-approval-state';
import { venueKey } from './smart-add-remaining';

type Timeline = Pick<RebuildRows['timeline'][number],
  'hotspot_ID' | 'itinerary_route_ID' | 'route_hotspot_ID' | 'hotspot_start_time' | 'hotspot_end_time' |
  'item_type' | 'status' | 'deleted'>;
type Stop = { venueId: number; entranceId: number; start: number | null; end: number | null };
export type ReplacementGroup = {
  routeId: number;
  added: Stop[];
  displaced: (Stop & { reason: string })[];
};
type Snapshot = {
  before?: { timeline?: Timeline[] };
  after?: { timeline?: Timeline[] };
  replacementGroups?: ReplacementGroup[];
};

const visits = (timeline: Timeline[]) => timeline.filter(row => row.status === 1 && !row.deleted && row.item_type === 4 && row.hotspot_ID > 0);
const key = (row: Timeline) => venueKey(row.hotspot_ID);

export function replacementGroups(before: Timeline[], after: Timeline[], removals?: readonly ElasticRemoval[],
  included?: readonly number[]): ReplacementGroup[] {
  const prior = visits(before);
  const current = visits(after);
  const priorIds = new Set(prior.map(key));
  const currentIds = new Set(current.map(key));
  const inserted = current.filter(row => !priorIds.has(key(row)) && (!included || included.includes(key(row))));
  const removed = prior.filter(row => !currentIds.has(key(row)));
  const stop = (row: Timeline): Stop => ({
    venueId: key(row), entranceId: row.hotspot_ID,
    start: row.hotspot_start_time ? approvedWallClock(row.hotspot_start_time) : null,
    end: row.hotspot_end_time ? approvedWallClock(row.hotspot_end_time) : null,
  });
  return [...new Set(inserted.map(row => row.itinerary_route_ID))].flatMap(routeId => {
    const added = inserted.filter(row => row.itinerary_route_ID === routeId);
    // Older receipts prove the exact delta. A same-day single insertion is
    // the only old delta that identifies the replacing hotspot unambiguously.
    if (!removals && added.length !== 1) return [];
    const displaced = removed.filter(row => row.itinerary_route_ID === routeId).flatMap(row => {
      const reason = removals?.find(item => item.rowId === row.route_hotspot_ID)?.reason;
      if (removals && !reason) return [];
      return [{ ...stop(row), reason: reason ?? 'Removed in the earlier approved Smart Add change.' }];
    });
    return [{ routeId, added: added.map(stop), displaced }];
  });
}

export async function readReplacementHistory(db: Prisma.TransactionClient, planId: number, quote: string) {
  const runs = await db.dvi_destination_planning_runs.findMany({
    where: { scope: quote, kind: { in: ['apply', 'apply-rollback'] } },
    orderBy: { id: 'desc' },
    select: { id: true, kind: true, context_hash: true, request: true, snapshot: true },
  });
  const undone = new Set(runs.filter(run => run.kind === 'apply-rollback').map(run => run.context_hash));
  const decided = new Set<number>();
  return runs.flatMap(run => {
    if (run.kind !== 'apply' || undone.has(approvalHash(run.id))) return [];
    const request = run.request as { planId?: number; draft?: { kind?: string } } | null;
    const snapshot = run.snapshot as Snapshot | null;
    if (request?.planId !== planId || !snapshot?.before?.timeline || !snapshot.after?.timeline) return [];
    const prior = new Set(visits(snapshot.before.timeline).map(key));
    const current = new Set(visits(snapshot.after.timeline).map(key));
    const groups = request.draft?.kind === 'smart-add'
      ? snapshot.replacementGroups ?? replacementGroups(snapshot.before.timeline, snapshot.after.timeline)
      : [];
    const active = groups.flatMap(group => {
      const added = group.added.filter(stop => !decided.has(stop.venueId));
      return added.length && group.displaced.length ? [{ ...group, added }] : [];
    });
    for (const id of prior) if (!current.has(id)) decided.add(id);
    for (const id of current) if (!prior.has(id)) decided.add(id);
    return active;
  });
}
