import { ConflictException } from '@nestjs/common';
import type { Prisma, dvi_itinerary_plan_details } from '@prisma/client';
import { buildTravellers, computeEntryCost } from '../../utils/itinerary.utils';
import { deleteExistingRebuildRows } from '../../utils/rebuild-transaction.util';
import type { SavedDay } from '../../services/daily-optimization.types';
import type { validateDailyDraft } from '../../services/daily-optimization-scheduler';
import { ParkingChargeBuilder } from './parking-charge.builder';
import { TimeConverter } from './time-converter';
import { isFullLunch, LUNCH_END_SECONDS, LUNCH_LABEL, LUNCH_START_SECONDS } from './timeline-lunch-policy';
import { savedLunchVenue } from '../../services/en-route-lunch';

type Tx = Prisma.TransactionClient;
type Timeline = Prisma.dvi_itinerary_route_hotspot_detailsCreateManyInput;
type Entry = Prisma.dvi_itinerary_route_hotspot_entry_cost_detailsCreateManyInput;
type Parking = Prisma.dvi_itinerary_route_hotspot_parking_chargeCreateManyInput;
type Validation = ReturnType<typeof validateDailyDraft>;
export type ApprovedDay = { day: SavedDay; proposed: NonNullable<Validation['proposed']>; policy: Validation['policy']; warnings: string[] };
export type RebuildRows = Awaited<ReturnType<typeof readApprovedRebuildRows>>;
export type PlannedRebuild = { timeline: Timeline[]; parking: Parking[]; entries: (Entry & { visitOrder?: number })[] };

export const approvedWallClock = (value: Date | string) => {
  const date = new Date(value);
  return date.getUTCHours() * 60 + date.getUTCMinutes() + date.getUTCSeconds() / 60;
};
const time = (minutes: number) => TimeConverter.secondsToDate(Math.round(minutes * 60));
const active = { status: 1, deleted: 0 };

export async function readApprovedRebuildRows(tx: Tx, planId: number, ids: number[]) {
  const routeWhere = { itinerary_plan_ID: planId, itinerary_route_ID: { in: ids } };
  const [timeline, parking, entries] = await Promise.all([
    tx.dvi_itinerary_route_hotspot_details.findMany({ where: routeWhere,
      orderBy: [{ itinerary_route_ID: 'asc' }, { hotspot_order: 'asc' }, { route_hotspot_ID: 'asc' }] }),
    tx.dvi_itinerary_route_hotspot_parking_charge.findMany({ where: routeWhere,
      orderBy: [{ itinerary_route_ID: 'asc' }, { hotspot_ID: 'asc' }, { vehicle_type: 'asc' }, { itinerary_hotspot_parking_charge_ID: 'asc' }] }),
    tx.dvi_itinerary_route_hotspot_entry_cost_details.findMany({ where: { itinerary_plan_id: planId, itinerary_route_id: { in: ids } },
      orderBy: [{ itinerary_route_id: 'asc' }, { route_hotspot_id: 'asc' }, { hotspot_cost_detail_id: 'asc' }] }),
  ]);
  return { timeline, parking, entries };
}

export async function planApprovedHotspotRebuild(tx: Tx, plan: dvi_itinerary_plan_details, actor: number, days: ApprovedDay[],
  before: RebuildRows): Promise<PlannedRebuild> {
  const planId = plan.itinerary_plan_ID;
  const ids = [...new Set(days.flatMap(({ proposed }) => proposed.stops.flatMap(stop => stop.id === null ? [] : [stop.id])))];
  const [hotspots, activities] = await Promise.all([
    tx.dvi_hotspot_place.findMany({ where: { ...active, hotspot_ID: { in: ids } } }),
    tx.dvi_itinerary_route_activity_details.findMany({ where: { ...active, itinerary_plan_ID: planId,
      itinerary_route_ID: { in: days.map(({ day }) => day.routeId) } } }),
  ]);
  const requiredLinks = new Set(activities.map(row => row.route_hotspot_ID).filter(id => id > 0));
  const usedLinks = new Set<number>();
  const master = new Map(hotspots.map(row => [row.hotspot_ID, row]));
  const parkingBuilder = new ParkingChargeBuilder();
  const result: PlannedRebuild = {
    timeline: before.timeline.filter(row => row.status !== 1 || row.deleted !== 0),
    parking: before.parking.filter(row => row.status !== 1 || row.deleted !== 0),
    entries: before.entries.filter(row => row.status !== 1 || row.deleted !== 0),
  };
  const now = new Date();
  const travellerCounts = [plan.total_adult, plan.total_children, plan.total_infants] as const;
  const travellers = buildTravellers(...travellerCounts);
  for (const { day, proposed } of days) {
    const routeId = day.routeId;
    let cursor = day.start;
    let order = 0;
    const existing = before.timeline.filter(row => row.itinerary_route_ID === routeId && row.status === 1 && row.deleted === 0);
    const base = { itinerary_plan_ID: planId, itinerary_route_ID: routeId, ...active, createdby: actor, createdon: now, updatedon: null };
    const segment = (type: number, start: number, end: number, extras: Partial<Timeline> = {}) => {
      if (start < 0 || start > end || end >= 1440) throw new ConflictException('A rebuilt time is outside its saved travel day.');
      return { ...base, item_type: type, hotspot_order: ++order, hotspot_start_time: time(start), hotspot_end_time: time(end), ...extras };
    };
    const mealStops = proposed.stops.filter(stop => stop.kind === 'lunch');
    const fixedLunch = day.lunch && mealStops.length === 0;
    if (mealStops.length > 1 || (day.lunchStop && !mealStops.length)) {
      throw new ConflictException('The approved route is missing its full lunch break.');
    }
    const wait = (start: number, end: number) => {
      const lunchStart = proposed.lunch?.start ?? LUNCH_START_SECONDS / 60;
      const lunchEnd = proposed.lunch?.end ?? LUNCH_END_SECONDS / 60;
      function add(from: number, to: number, lunch = false) {
        if (from < to) result.timeline.push(segment(3, from, to, { allow_break_hours: 1,
          via_location_name: lunch ? LUNCH_LABEL : null, hotspot_traveling_time: time(to - from) }));
      }
      if (fixedLunch && start < lunchEnd && end > lunchStart) {
        add(start, Math.min(end, lunchStart));
        add(Math.max(start, lunchStart), Math.min(end, lunchEnd), true);
        add(Math.max(start, lunchEnd), end);
      } else add(start, end);
    };
    // These rows represent arrival/early hotel rest before the optimizer's start.
    for (const row of existing.filter(item => [1, 2].includes(item.item_type) && approvedWallClock(item.hotspot_end_time) <= day.start)) {
      result.timeline.push({ ...row, hotspot_order: ++order });
    }
    for (const stop of proposed.stops) {
      const { id, departPrevious, arrive, start, end, roadMinutes, bufferedDriveMinutes, km } = stop;
      if (departPrevious < cursor || arrive !== departPrevious + bufferedDriveMinutes || start < arrive || end < start) {
        throw new ConflictException('The approved travel and visit times do not form a continuous timeline.');
      }
      wait(cursor, departPrevious);
      const final = stop.kind === 'end';
      const via = stop.kind === 'via' || stop.kind === 'lunch';
      const linked = stop.kind === 'fixed' ? existing.filter(row => row.item_type === 4 && row.hotspot_ID === id &&
        (row.hotspot_plan_own_way === 1 || requiredLinks.has(row.route_hotspot_ID)) &&
        approvedWallClock(row.hotspot_start_time) >= start && approvedWallClock(row.hotspot_end_time) <= end) : [];
      if (linked.length > 1) throw new ConflictException('Several linked visits share this commitment window. Resolve them before applying.');
      result.timeline.push(segment(final ? day.departureKind ? 7 : 5 : 3, departPrevious, arrive, {
        hotspot_ID: id ?? 0, allow_via_route: Number(via), via_location_name: via ? stop.name : null,
        hotspot_traveling_time: time(roadMinutes), itinerary_travel_type_buffer_time: time(bufferedDriveMinutes - roadMinutes),
        hotspot_travelling_distance: km.toFixed(2),
      }));
      wait(arrive, start);
      if (stop.kind === 'lunch') {
        const venue = savedLunchVenue(stop.name);
        if (!day.lunch || !venue || stop.ref !== venue.ref || (day.lunchStop && stop.ref !== day.lunchStop.ref) ||
            !isFullLunch(start, end) || end > day.deadline) {
          throw new ConflictException('The approved route is missing its full lunch break.');
        }
        result.timeline.push(segment(3, start, end, { allow_break_hours: 1,
          via_location_name: LUNCH_LABEL, hotspot_traveling_time: time(end - start) }));
      }
      if (id !== null) {
        const hotspot = master.get(id);
        if (!hotspot) throw new ConflictException(`Hotspot #${id} is no longer active.`);
        const prior = linked[0];
        if (prior && (approvedWallClock(prior.hotspot_start_time) !== start || approvedWallClock(prior.hotspot_end_time) !== end)) {
          throw new ConflictException(`Saved visit for ${stop.name} and its activity require different windows. Resolve them before applying.`);
        }
        const entry = computeEntryCost({ entryTicketRequired: plan.entry_ticket_required === 1, nationality: plan.nationality,
          adults: travellerCounts[0], children: travellerCounts[1], infants: travellerCounts[2], hotspot });
        const row = segment(4, start, end, prior ? { ...prior, hotspot_order: order + 1 } : {
          hotspot_ID: id, hotspot_amout: entry.totalAmount, hotspot_adult_entry_cost: entry.adultUnit,
          hotspot_child_entry_cost: entry.childUnit, hotspot_infant_entry_cost: entry.infantUnit,
          hotspot_foreign_adult_entry_cost: entry.foreignAdultUnit, hotspot_foreign_child_entry_cost: entry.foreignChildUnit,
          hotspot_foreign_infant_entry_cost: entry.foreignInfantUnit,
        });
        result.timeline.push(row);
        if (prior) {
          usedLinks.add(prior.route_hotspot_ID);
          result.entries.push(...before.entries.filter(ticket => ticket.route_hotspot_id === prior.route_hotspot_ID && ticket.status === 1 && ticket.deleted === 0));
        } else {
          for (const traveller of travellers) {
            const price = entry.costByTravellerType[traveller.type];
            if (price > 0) result.entries.push({ route_hotspot_id: 0, visitOrder: row.hotspot_order,
              hotspot_ID: id, itinerary_plan_id: planId, itinerary_route_id: routeId, traveller_type: traveller.type,
              traveller_name: traveller.name, entry_ticket_cost: price, ...active, createdby: actor, createdon: now });
          }
        }
        if (day.vehicle === 'active') result.parking.push(...await parkingBuilder.buildForHotspot(tx, {
          planId, routeId, hotspotId: id, userId: actor, strict: true,
        }));
      }
      if (final && !day.departureKind) result.timeline.push(segment(6, arrive, arrive));
      cursor = end;
    }
    if (proposed.stops.at(-1)?.kind !== 'end' || cursor !== proposed.arrival) {
      throw new ConflictException('The approved schedule is missing its saved arrival.');
    }
    if (existing.some(row => row.item_type === 4 && row.hotspot_plan_own_way === 1 && !usedLinks.has(row.route_hotspot_ID))) {
      throw new ConflictException('The rebuild would remove a manual hotspot.');
    }
  }
  if ([...requiredLinks].some(id => !usedLinks.has(id))) throw new ConflictException('The rebuild would remove a booked activity’s linked visit.');
  return result;
}

/** Shared write boundary for approval and rollback. Caller holds the plan lock. */
export async function persistApprovedHotspotRebuild(tx: Tx, planId: number, routeIds: number[], rows: PlannedRebuild) {
  const upper = { itinerary_plan_ID: planId, itinerary_route_ID: { in: routeIds } };
  const lower = { itinerary_plan_id: planId, itinerary_route_id: { in: routeIds } };
  await deleteExistingRebuildRows(tx.dvi_itinerary_route_hotspot_entry_cost_details, lower, 'hotspot_cost_detail_id');
  await deleteExistingRebuildRows(tx.dvi_itinerary_route_hotspot_parking_charge, upper, 'itinerary_hotspot_parking_charge_ID');
  await deleteExistingRebuildRows(tx.dvi_itinerary_route_hotspot_details, upper, 'route_hotspot_ID');
  const plain = rows.timeline.filter(row => row.route_hotspot_ID !== undefined);
  if (plain.length) await tx.dvi_itinerary_route_hotspot_details.createMany({ data: plain });
  const newRows = rows.timeline.filter(row => row.route_hotspot_ID === undefined);
  if (newRows.length) await tx.dvi_itinerary_route_hotspot_details.createMany({ data: newRows });
  const actual = await readApprovedRebuildRows(tx, planId, routeIds);
  const orderKey = (route: number, order: number) => `${route}:${order}`;
  const rowIds = new Map(actual.timeline.map(row => [orderKey(row.itinerary_route_ID, row.hotspot_order), row.route_hotspot_ID]));
  const entries = rows.entries.map(({ visitOrder, ...entry }) => {
    if (visitOrder === undefined) return entry;
    const id = rowIds.get(orderKey(entry.itinerary_route_id!, visitOrder));
    if (!id) throw new ConflictException('The rebuilt entrance ticket has no saved visit.');
    return { ...entry, route_hotspot_id: id };
  });
  if (entries.length) await tx.dvi_itinerary_route_hotspot_entry_cost_details.createMany({ data: entries });
  if (rows.parking.length) await tx.dvi_itinerary_route_hotspot_parking_charge.createMany({ data: rows.parking });
  return { saved: await readApprovedRebuildRows(tx, planId, routeIds), expectedEntries: entries };
}

const numberAt = (value: number | null | undefined) => Math.round(Number(value ?? 0) * 100) / 100;
export function approvedRowsEvidence(rows: { timeline: Timeline[]; entries: Entry[]; parking: Parking[] }) {
  const sort = (items: unknown[][]) => items.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return {
    timeline: sort(rows.timeline.map(row => [row.itinerary_route_ID, row.hotspot_order, row.item_type, row.hotspot_ID ?? 0,
      approvedWallClock(row.hotspot_start_time!), approvedWallClock(row.hotspot_end_time!), row.allow_break_hours ?? 0,
      row.allow_via_route ?? 0, row.via_location_name ?? null, row.hotspot_plan_own_way ?? 0, row.is_conflict ?? 0,
      row.conflict_reason ?? null, row.hotspot_travelling_distance ?? null,
      row.hotspot_traveling_time ? approvedWallClock(row.hotspot_traveling_time) : 0,
      row.itinerary_travel_type_buffer_time ? approvedWallClock(row.itinerary_travel_type_buffer_time) : 0,
      ...[row.hotspot_amout, row.hotspot_adult_entry_cost, row.hotspot_child_entry_cost, row.hotspot_infant_entry_cost,
        row.hotspot_foreign_adult_entry_cost, row.hotspot_foreign_child_entry_cost, row.hotspot_foreign_infant_entry_cost].map(numberAt),
      row.status, row.deleted])),
    entries: sort(rows.entries.map(row => [row.itinerary_route_id, row.route_hotspot_id, row.hotspot_ID,
      row.traveller_type, row.traveller_name, numberAt(row.entry_ticket_cost), row.status, row.deleted])),
    parking: sort(rows.parking.map(row => [row.itinerary_route_ID, row.hotspot_ID, row.vehicle_type, row.vehicle_qty,
      numberAt(row.parking_charges_amt), row.status, row.deleted])),
  };
}
