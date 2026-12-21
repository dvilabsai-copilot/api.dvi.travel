import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { approvedWallClock, readApprovedRebuildRows } from '../engines/helpers/approved-hotspot-rebuild';

type Db = Prisma.TransactionClient;

export function itineraryAutomaticOptimizationEnabled() {
  return process.env.ITINERARY_AUTO_OPTIMIZATION_ENABLED === 'true';
}

export const automaticHotspotAiDisabled = 'Automatic hotspot AI improvement is off in Global Settings.';

export async function itineraryAutomaticHotspotAiEnabled(db: Pick<Db, 'dvi_global_settings'>) {
  const settings = await db.dvi_global_settings.findFirst({
    where: { deleted: 0 }, orderBy: { global_settings_ID: 'asc' }, select: { automatic_hotspot_ai_enabled: true },
  });
  return settings?.automatic_hotspot_ai_enabled === true;
}

export function itineraryAiTemplatePublishingEnabled() {
  return process.env.ITINERARY_AI_TEMPLATE_PUBLISHING_ENABLED === 'true';
}

function runtimeOrigin() {
  try {
    return new URL(process.env.BASE_URL ?? '').origin;
  } catch {
    return undefined;
  }
}

export function itineraryApprovalEnabled() {
  const localDevelopment = process.env.NODE_ENV === 'development'
    && ['localhost', '127.0.0.1', '::1'].includes(process.env.LISTEN_HOST ?? '');
  return localDevelopment || runtimeOrigin() === 'https://staging.dvi.travel';
}

export function liveItineraryOrigin() {
  const baseUrl = process.env.BASE_URL?.trim() ?? '';
  return /^https:\/\/dvi\.travel(?::443)?(?:\/|$)/i.test(baseUrl) && runtimeOrigin() === 'https://dvi.travel';
}

export function smartAddEnabled() {
  return process.env.ITINERARY_SMART_ADD_ENABLED === 'true' && (itineraryApprovalEnabled() || liveItineraryOrigin());
}

export function approvalSmartAddEnabled() {
  return itineraryApprovalEnabled() && smartAddEnabled();
}

export function staySmartAddEnabled() {
  return smartAddEnabled() && process.env.ITINERARY_SMART_STAY_V2_ENABLED === 'true';
}

export function manualAiFitEnabled() {
  return itineraryApprovalEnabled() || runtimeOrigin() === 'https://dvi.travel';
}

// Older approval and undo snapshots predate these nullable visit columns. On returned
// timeline rows, NULL carries the same meaning as an absent pre-migration field.
const optionalSelectionFields = new Set(['selection_reason', 'selection_source', 'selection_evidence',
  'selection_run_id', 'optimizer_version', 'selection_score', 'selection_locked']);

export function approvalHash(value: unknown): string {
  const serialized = JSON.stringify(value, (_key, item: unknown) => {
    if (typeof item === 'bigint') return item.toString();
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    const entries = Object.entries(item);
    const fields = 'route_hotspot_ID' in item && 'item_type' in item
      ? entries.filter(([key, v]) => v !== null || !optionalSelectionFields.has(key)) : entries;
    return Object.fromEntries(fields.sort(([a], [b]) => a.localeCompare(b)));
  });
  return createHash('sha256').update(serialized).digest('hex');
}

type TimelineRow = {
  route_hotspot_ID: number; hotspot_order: number; item_type: number; hotspot_ID: number;
  hotspot_start_time: Date | string; hotspot_end_time: Date | string; hotspot_travelling_distance: string | null;
  allow_break_hours: number; allow_via_route: number; via_location_name: string | null; status: number; deleted: number;
};

export function approvedTimelineHash(rows: TimelineRow[]) {
  return approvalHash(rows.filter(row => row.status === 1 && row.deleted === 0)
    .sort((a, b) => a.hotspot_order - b.hotspot_order || a.route_hotspot_ID - b.route_hotspot_ID)
    .map(row => [row.route_hotspot_ID, row.hotspot_order, row.item_type, row.hotspot_ID,
      approvedWallClock(row.hotspot_start_time), approvedWallClock(row.hotspot_end_time), row.hotspot_travelling_distance,
      row.allow_break_hours, row.allow_via_route, row.via_location_name]));
}

type AppliedDayView = { routeId: number; date: string; timelineHash: string; roadKm: number;
  manualFit?: { smart?: boolean; draftId: number; reviewId: number };
  opening: { id: number; windows: { start: number; end: number; lastEntry?: number }[] }[] };

export function matchingAppliedDay(applied: AppliedDayView | undefined, date: string | undefined, timeline: TimelineRow[]) {
  return applied && date === applied.date && approvedTimelineHash(timeline) === applied.timelineHash ? applied : null;
}

export async function loadAppliedItineraryDays(db: Db, quote: string, planId: number, beforeId?: number,
  includeLiveSmartAdd = false) {
  const days = new Map<number, AppliedDayView>();
  const manualOnly = !itineraryApprovalEnabled() && !itineraryAutomaticOptimizationEnabled();
  const includeSmartRows = includeLiveSmartAdd && smartAddEnabled();
  if (manualOnly && !manualAiFitEnabled()) return days;
  const rows = await db.dvi_destination_planning_runs.findMany({
    where: { scope: quote, kind: { in: ['apply', 'apply-rollback'] }, ...(beforeId !== undefined && { id: { lt: beforeId } }) },
    orderBy: { id: 'desc' }, take: 40, select: { id: true, kind: true, result: true, request: true } });
  const restored = new Set<number>();
  for (const row of rows) {
    const request = row.request as { planId?: number; applicationId?: number; reviewId?: number; draft?: { kind?: string; id?: number } } | null;
    if (request?.planId !== planId) continue;
    if (row.kind === 'apply-rollback' && request.applicationId) restored.add(request.applicationId);
    if (row.kind !== 'apply' || restored.has(row.id)) continue;
    const smart = request.draft?.kind === 'smart-add';
    if (manualOnly && request.draft?.kind !== 'manual-fit' && !(includeSmartRows && smart)) continue;
    const manualFit = (request.draft?.kind === 'manual-fit' || smart) && request.draft?.id && request.reviewId
      ? { ...(smart && { smart }), draftId: request.draft.id, reviewId: request.reviewId } : undefined;
    for (const day of (row.result as { days?: AppliedDayView[] } | null)?.days ?? []) {
      if (day.timelineHash && !days.has(day.routeId)) days.set(day.routeId, { ...day, manualFit });
    }
  }
  return days;
}

export async function protectedItineraryState(db: Db, planId: number) {
  const upper = { itinerary_plan_ID: planId };
  const lower = { itinerary_plan_id: planId };
  const [plan, routes, confirmed, revision, vias, activities, entryCosts, guides, hotels, rooms, blocks, bookings,
    vehicles, vendors, vehicleDays, ...otherSelections] = await Promise.all([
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
  // Preserve the existing fingerprint order while reusing the same snapshot for parking previews.
  const selections = [vias, activities, entryCosts, guides, hotels, rooms, blocks, bookings,
    vehicles, vendors, vehicleDays, ...otherSelections];
  return { plan, routes, confirmed, revision, fleet: { vehicles, vendors, vehicleDays },
    hash: approvalHash([plan, routes, confirmed, revision, selections]) };
}

export async function itineraryApprovalBaseline(db: Db, planId: number) {
  const state = await protectedItineraryState(db, planId);
  const rows = await readApprovedRebuildRows(db, planId, state.routes.map(row => row.itinerary_route_ID));
  return approvalHash([state.hash, rows]);
}

export async function draftApprovalBaseline(db: Db, planId: number) {
  return itineraryApprovalEnabled() || itineraryAutomaticOptimizationEnabled() ? itineraryApprovalBaseline(db, planId) : undefined;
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
