import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { readApprovedRebuildRows } from '../engines/helpers/approved-hotspot-rebuild';

type Db = Prisma.TransactionClient;

export function itineraryApprovalEnabled() {
  try {
    return new URL(process.env.DATABASE_URL ?? '').pathname === '/dvi_staging_preview';
  } catch {
    return false;
  }
}

export function approvalHash(value: unknown): string {
  const serialized = JSON.stringify(value, (_key, item: unknown) => {
    if (typeof item === 'bigint') return item.toString();
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)));
  });
  return createHash('sha256').update(serialized).digest('hex');
}

export async function protectedItineraryState(db: Db, planId: number) {
  const upper = { itinerary_plan_ID: planId };
  const lower = { itinerary_plan_id: planId };
  const [plan, routes, confirmed, revision, ...selections] = await Promise.all([
    db.dvi_itinerary_plan_details.findUnique({ where: upper }),
    db.dvi_itinerary_route_details.findMany({ where: upper, orderBy: { itinerary_route_ID: 'asc' } }),
    db.dvi_confirmed_itinerary_plan_details.count({ where: { ...upper, deleted: 0 } }),
    db.dvi_itinerary_quote_revision.findUnique({ where: { plan_id: planId } }),
    db.dvi_itinerary_via_route_details.findMany({ where: upper, orderBy: { itinerary_via_route_ID: 'asc' } }),
    db.dvi_itinerary_route_activity_details.findMany({ where: upper, orderBy: { route_activity_ID: 'asc' } }),
    db.dvi_itinerary_route_activity_entry_cost_details.findMany({ where: lower, orderBy: { activity_cost_detail_id: 'asc' } }),
    db.dvi_itinerary_route_guide_details.findMany({ where: upper, orderBy: { route_guide_ID: 'asc' } }),
    db.dvi_itinerary_plan_hotel_details.findMany({ where: lower, orderBy: { itinerary_plan_hotel_details_ID: 'asc' } }),
    db.dvi_itinerary_plan_hotel_room_details.findMany({ where: lower, orderBy: { itinerary_plan_hotel_room_details_ID: 'asc' } }),
    db.dvi_hotel_block_request.findMany({ where: lower, orderBy: { id: 'asc' } }),
    db.dvi_itinerary_offline_hotel_booking.findMany({ where: lower,
      orderBy: [{ group_type: 'asc' }, { route_id: 'asc' }, { hotel_key: 'asc' }, { check_in: 'asc' }, { check_out: 'asc' }] }),
    db.dvi_itinerary_plan_vehicle_details.findMany({ where: lower, orderBy: { vehicle_details_ID: 'asc' } }),
    db.dvi_itinerary_plan_vendor_eligible_list.findMany({ where: lower, orderBy: { itinerary_plan_vendor_eligible_ID: 'asc' } }),
    db.dvi_itinerary_plan_vendor_vehicle_details.findMany({ where: lower, orderBy: { itinerary_plan_vendor_vehicle_details_ID: 'asc' } }),
    db.dvi_itinerary_plan_vehicle_vendor_selection.findMany({ where: lower, orderBy: { itinerary_plan_vehicle_vendor_selection_ID: 'asc' } }),
    db.dvi_itinerary_plan_route_permit_charge.findMany({ where: upper, orderBy: { route_permit_charge_ID: 'asc' } }),
    db.dvi_itinerary_agent_pricing.findUnique({ where: upper }),
    db.dvi_itinerary_manual_hotspot_displacement.findMany({ where: upper, orderBy: { displacement_ID: 'asc' } }),
  ]);
  return { plan, routes, confirmed, revision, hash: approvalHash([plan, routes, confirmed, revision, selections]) };
}

export async function itineraryApprovalBaseline(db: Db, planId: number) {
  const state = await protectedItineraryState(db, planId);
  const rows = await readApprovedRebuildRows(db, planId, state.routes.map(row => row.itinerary_route_ID));
  return approvalHash([state.hash, rows]);
}

export async function draftApprovalBaseline(db: Db, planId: number) {
  return itineraryApprovalEnabled() ? itineraryApprovalBaseline(db, planId) : undefined;
}

export async function quoteVenuePrices(db: Db, ids: number[]) {
  const [tickets, parking] = await Promise.all([
    db.dvi_hotspot_place.findMany({ where: { hotspot_ID: { in: ids } }, orderBy: { hotspot_ID: 'asc' }, select: {
      hotspot_ID: true, hotspot_adult_entry_cost: true, hotspot_child_entry_cost: true, hotspot_infant_entry_cost: true,
      hotspot_foreign_adult_entry_cost: true, hotspot_foreign_child_entry_cost: true, hotspot_foreign_infant_entry_cost: true,
    } }),
    db.dvi_hotspot_vehicle_parking_charges.findMany({ where: { hotspot_id: { in: ids.map(BigInt) } }, orderBy: [
      { hotspot_id: 'asc' }, { vehicle_type_id: 'asc' }, { parking_charge: 'asc' }, { status: 'asc' }, { deleted: 'asc' },
    ] }),
  ]);
  return approvalHash([tickets, parking]);
}
