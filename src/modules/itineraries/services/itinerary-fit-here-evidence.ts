import type { Prisma } from '@prisma/client';
import { approvedWallClock, readApprovedRebuildRows, type RebuildRows } from '../engines/helpers/approved-hotspot-rebuild';
import { approvalHash } from './itinerary-approval-state';
import { destinationJson } from './destination-intelligence.service';

export async function saveFitHereEvidence(db: Prisma.TransactionClient, input: {
  planId: number; routeId: number; attemptId: string; actor: number; requested: number; displaced: number[]; before: RebuildRows;
}) {
  const { planId, routeId, attemptId, actor, requested, displaced, before } = input;
  const plan = await db.dvi_itinerary_plan_details.findUnique({ where: { itinerary_plan_ID: planId }, select: { itinerary_quote_ID: true } });
  if (!plan?.itinerary_quote_ID) return;
  const routes = await db.dvi_itinerary_route_details.findMany({ where: { itinerary_plan_ID: planId, status: 1, deleted: 0 },
    select: { itinerary_route_ID: true, itinerary_route_date: true },
    orderBy: [{ itinerary_route_date: 'asc' }, { itinerary_route_ID: 'asc' }] });
  const day = routes.findIndex(route => route.itinerary_route_ID === routeId) + 1;
  if (!day) return;
  const after = await readApprovedRebuildRows(db, planId, [routeId]);
  const hotspotIds = [...new Set([...before.timeline, ...after.timeline].flatMap(row => row.item_type === 4 && row.hotspot_ID ? row.hotspot_ID : []))];
  const master = new Map((await db.dvi_hotspot_place.findMany({ where: { hotspot_ID: { in: hotspotIds } },
    select: { hotspot_ID: true, hotspot_name: true, hotspot_priority: true } })).map(row => [row.hotspot_ID, row]));
  const schedule = (rows: RebuildRows) => rows.timeline.filter(row => row.status === 1 && row.deleted === 0)
    .sort((a, b) => a.hotspot_order! - b.hotspot_order!).map((row, index) => {
      const id = row.item_type === 4 ? row.hotspot_ID : null;
      const hotspot = id ? master.get(id) : undefined;
      const kind = id ? 'visit' : row.allow_via_route ? 'required via' : row.item_type === 6 ? 'hotel arrival' :
        row.item_type === 7 ? 'departure transfer' : row.item_type === 5 ? 'hotel transfer' :
          row.item_type === 3 && !row.allow_break_hours ? 'drive' : 'break';
      return { id, day, position: index + 1, kind, name: hotspot?.hotspot_name ?? row.via_location_name ?? kind,
        priority: hotspot?.hotspot_priority || null, fixed: row.hotspot_plan_own_way === 1,
        start: row.hotspot_start_time ? approvedWallClock(row.hotspot_start_time) : null,
        end: row.hotspot_end_time ? approvedWallClock(row.hotspot_end_time) : null };
    });
  const previous = schedule(before), saved = schedule(after);
  const changes = hotspotIds.flatMap(id => {
    const old = previous.find(row => row.id === id), current = saved.find(row => row.id === id);
    if (!old && !current || (old && current && old.start === current.start && old.end === current.end)) return [];
    const type = !old ? 'added' : !current ? displaced.includes(id) ? 'replaced' : 'omitted' : 'retimed';
    return [{ id, type, name: (current ?? old)!.name, previous: old ?? null, current: current ?? null,
      reason: type === 'replaced' ? `Removed by Fit Here to accommodate ${master.get(requested)?.hotspot_name ?? 'the selected visit'}.` :
        type === 'added' ? 'Saved through a confirmed Fit Here insertion.' : 'Changed in the final saved Fit Here timeline.' }];
  });
  if (!changes.length) return;
  const context_hash = approvalHash([planId, attemptId]);
  if (await db.dvi_destination_planning_runs.findFirst({ where: { kind: 'auto-manual', scope: plan.itinerary_quote_ID, context_hash },
    select: { id: true } })) return;
  await db.dvi_destination_planning_runs.create({ data: {
    kind: 'auto-manual', scope: plan.itinerary_quote_ID, context_hash, actor_id: actor,
    request: destinationJson({ planId, automatic: { trigger: 'manual', source: 'manual', requested: [requested], apiRequests: 0 } }),
    result: destinationJson({ days: [{ day, date: routes[day - 1].itinerary_route_date?.toISOString().slice(0, 10) ?? '',
      before: previous, after: saved, changes, excluded: [], warnings: [], travel: null }] }),
  } });
}
