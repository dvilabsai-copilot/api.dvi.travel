import { BadRequestException, ConflictException, Injectable, InternalServerErrorException, Logger, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma.service';
import { approvedWallClock, persistApprovedHotspotRebuild } from '../engines/helpers/approved-hotspot-rebuild';
import { arrivalMarginMinutes } from './arrival-time-policy';
import { captureSelection, persistSelection, type SelectionSnapshot } from './hotspot-selection-evidence';
import { approvalHash, approvalSmartAddEnabled } from './itinerary-approval-state';
import { loadSettings } from './whole-trip-settings';
import { WholeTripService } from './whole-trip.service';
import { stayIndexes } from './smart-stay';
import type { AirportGenerationGuard } from './airport-pickup-reconciliation';
import { reviewedSightseeingVenue } from './sightseeing-venue-identity';
import { CreateItineraryDto } from '../dto/create-itinerary.dto';
import { getDailyVehicleUsageBookingError, hasDailyVehicleUsageChanged, resolveDailyVehicleUsage, localStationaryNoVehicleEnabled } from '../utils/daily-vehicle-usage.util';
import { assertNoVehicleDraftChainEligible } from '../utils/no-vehicle-draft-chain.util';
import { assertManualHotspotsPreserved, loadBasicInfoHotspotSnapshot, manualHotspotKeys } from '../utils/vehicle-usage-hotspot-preservation.util';
import { PlanEngineService } from '../engines/plan-engine.service';
import { RouteEngineService } from '../engines/route-engine.service';
import { HotspotEngineService } from '../engines/hotspot-engine.service';
import { HotelEngineService } from '../engines/hotel-engine.service';
import { TravellersEngineService } from '../engines/travellers-engine.service';
import { ViaRoutesEngine } from '../engines/via-routes.engine';
import { MissingOvernightHotels, RouteValidationService } from '../validation/route-validation.service';
import { ItineraryLunchConflict } from '../engines/helpers/itinerary-lunch-conflict';
import { ItineraryVehicleBuildService } from './itinerary-vehicle-build.service';
import { TransportEarlyArrivalValidationService } from '../validation/transport-early-arrival-validation.service';
import { isIntercityHotelArrival } from './arrival-hotel-policy.service';
import { RouteVehicleRestrictionService } from '../../route-vehicle-restrictions/route-vehicle-restriction.service';
import {
  assertVehicleAgentCreatePolicy,
  assertVehicleAgentNoHotelPayload,
  assertVehicleAgentUpdatePolicy,
} from '../policies/vehicle-agent.policy';
import {
  SystemRole,
  getRoleId,
  isLegacyTravelExpertUser,
} from '../../auth/constants/system-role.constants';
import {
  inferCanonicalHotelRatePlanCode,
  inferCanonicalHotelRatePlanCodeFromMealFlags,
} from '../../hotels/hotel-rate-plans';
import { TimeConverter } from '../engines/helpers/time-converter';
import { TimelineOsrmRouteCache } from '../engines/helpers/timeline-osrm-route-cache';
import { createHash } from 'node:crypto';
import { createPendingItineraryRevision, getRevisionSaveState, type RevisionPriceSnapshot } from './itinerary-revision.service';
import { isHouseboatOnlyCity, loadHouseboatCities } from '../utils/houseboat-city-policy.util';
import { normaliseViaSelectedHotspotIds, normaliseViaHotspotGroups, didViaSelectionChange, hotspotBelongsToSelectedVia, assertSelectedOnlyVisits } from '../utils/via-selected-hotspot-mode';

export async function finalizeRebuiltHotspotVisits(
  tx: Prisma.TransactionClient,
  planId: number,
  resetManualHotspots: boolean,
  retainedManualRouteIds: readonly number[] = [],
): Promise<number | undefined> {
  const selectedDays = (await tx.dvi_itinerary_route_details.findMany({
    where: { itinerary_plan_ID: planId, deleted: 0, status: 1 },
    select: { itinerary_route_ID: true, no_of_days: true, via_selected_hotspot_ids: true },
  })).map(day => ({
    routeId: day.itinerary_route_ID,
    dayNumber: Number(day.no_of_days || 0),
    hotspotIds: normaliseViaSelectedHotspotIds(day.via_selected_hotspot_ids),
  })).filter(day => day.hotspotIds.length > 0);

  let cleanedManualVisitCount: number | undefined;
  if (resetManualHotspots) {
    const selectedVisits = selectedDays.map(day => ({
      itinerary_route_ID: day.routeId,
      hotspot_ID: { in: day.hotspotIds },
    }));
    const { count } = await tx.dvi_itinerary_route_hotspot_details.updateMany({
      where: {
        itinerary_plan_ID: planId,
        item_type: 4,
        hotspot_plan_own_way: 1,
        deleted: 0,
        ...(retainedManualRouteIds.length ? { itinerary_route_ID: { notIn: [...retainedManualRouteIds] } } : {}),
        ...(selectedVisits.length > 0 ? { NOT: { OR: selectedVisits } } : {}),
      },
      data: { deleted: 1, status: 0, updatedon: new Date() },
    });
    cleanedManualVisitCount = count;
  }

  for (const day of selectedDays) {
    const savedVisits = await tx.dvi_itinerary_route_hotspot_details.findMany({
      where: { itinerary_plan_ID: planId, itinerary_route_ID: day.routeId, deleted: 0, status: 1, item_type: 4 },
      select: { hotspot_ID: true },
    });
    try {
      assertSelectedOnlyVisits(day.dayNumber, day.hotspotIds, savedVisits.map(visit => Number(visit.hotspot_ID)), { allowMissing: true });
    } catch (error: any) {
      throw new BadRequestException(String(error?.message || 'Selected Via Route visits did not survive the route rebuild.'));
    }
  }

  return cleanedManualVisitCount;
}

type RouteFamilyQuote = {
  baseQuoteId: string;
  routeVariantIndex: number | null;
};

function normalizeRouteDate(value: unknown): string {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? '' : value.toISOString().slice(0, 10);
  }

  const raw = String(value ?? '').trim();
  if (!raw) return '';
  // Route dates represent calendar days, not instants. Preserve the date
  // supplied by the form before parsing timezone-bearing ISO values; otherwise
  // midnight in a positive offset can compare as the previous UTC day.
  const calendarDate = raw.match(/^(\d{4}-\d{2}-\d{2})/);
  if (calendarDate?.[1]) return calendarDate[1];
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? raw.slice(0, 10) : parsed.toISOString().slice(0, 10);
}

function normalizeRouteText(value: unknown): string {
  return String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function normalizeRouteNumber(value: unknown): string {
  if (value === null || value === undefined || String(value).trim() === '') return '';
  const parsed = Number(value);
  return Number.isFinite(parsed) ? String(parsed) : String(value).trim();
}

function normalizeWallClockTime(value: unknown): string {
  if (!value) return '';

  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return '';

    return [
      String(value.getUTCHours()).padStart(2, '0'),
      String(value.getUTCMinutes()).padStart(2, '0'),
      String(value.getUTCSeconds()).padStart(2, '0'),
    ].join(':');
  }

  const raw = String(value).trim();
  if (!raw) return '';

  const timeMatch = raw.match(
    /(?:T|\s|^)(\d{1,2}):(\d{2})(?::(\d{2}))?/,
  );

  if (timeMatch) {
    return [
      String(Number(timeMatch[1])).padStart(2, '0'),
      timeMatch[2],
      timeMatch[3] || '00',
    ].join(':');
  }

  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return '';

    return [
    String(parsed.getUTCHours()).padStart(2, '0'),
    String(parsed.getUTCMinutes()).padStart(2, '0'),
    String(parsed.getUTCSeconds()).padStart(2, '0'),
  ].join(':');
}

function normalizeComparableRouteLocation(value: unknown): string {
  return normalizeRouteText(value)
    .replace(/\s*\([^)]*\)\s*$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function shouldDisableEarlyMorningFirstRouteVia(
  plan: any,
  routes: any[] = [],
): boolean {
  if (!Array.isArray(routes) || routes.length === 0) {
    return false;
  }

  const normalizedStartTime = normalizeWallClockTime(
    plan?.trip_start_date ?? plan?.trip_start_date_and_time,
  );

  if (!normalizedStartTime) {
    return false;
  }

  const [hours, minutes, seconds] = normalizedStartTime
    .split(':')
    .map((value) => Number(value || 0));

  const arrivalSeconds =
    (hours * 3600) +
    (minutes * 60) +
    seconds;

  // Existing early-arrival cutoff: before 08:00 AM.
  if (!Number.isFinite(arrivalSeconds) || arrivalSeconds >= 8 * 3600) {
    return false;
  }

  const explicitDayOneIndex = routes.findIndex(
    (route: any) =>
      Number(route?.no_of_days ?? route?.day ?? 0) === 1,
  );

  const firstRouteIndex =
    explicitDayOneIndex >= 0 ? explicitDayOneIndex : 0;

  const firstRoute = routes[firstRouteIndex];

  const source = normalizeComparableRouteLocation(
    firstRoute?.location_name ?? firstRoute?.source,
  );

  const nextDestination = normalizeComparableRouteLocation(
    firstRoute?.next_visiting_location ??
    firstRoute?.destination ??
    firstRoute?.next,
  );

  if (!source || !nextDestination) {
    return false;
  }

  // Same place -> Via Routes remain available.
  // Different place -> Via Routes must be disabled.
  return source !== nextDestination;
}

function enforceEarlyMorningDirectFirstRoute(
  plan: any,
  routes: any[] = [],
): any[] {
  if (!shouldDisableEarlyMorningFirstRouteVia(plan, routes)) {
    return routes;
  }

  const explicitDayOneIndex = routes.findIndex(
    (route: any) =>
      Number(route?.no_of_days ?? route?.day ?? 0) === 1,
  );

  const firstRouteIndex =
    explicitDayOneIndex >= 0 ? explicitDayOneIndex : 0;

  return routes.map((route: any, index: number) =>
    index === firstRouteIndex
      ? {
          ...route,
          via_route: '',
          via: '',
          via_routes: [],
        }
      : route,
  );
}

function routeShapeSignature(route: any, includeExploreDestination = true): string {
  const viaRoutes = Array.isArray(route?.via_routes)
    ? route.via_routes.map((viaRoute: any) => [
      normalizeRouteNumber(viaRoute?.itinerary_via_location_ID ?? viaRoute?.locationId ?? viaRoute?.id),
      normalizeRouteText(
        viaRoute?.itinerary_via_location_name ??
        viaRoute?.via_route_name ??
        viaRoute?.location_name ??
        viaRoute?.name,
      ),
    ].join(':')).join('~')
    : '';

  return [
    normalizeRouteDate(route?.itinerary_route_date ?? route?.date),
    normalizeRouteText(route?.location_name ?? route?.source),
    normalizeRouteText(route?.next_visiting_location ?? route?.destination ?? route?.next),
    includeExploreDestination ? normalizeRouteNumber(route?.direct_to_next_visiting_place ?? route?.directVisit) : null,
    normalizeRouteText(route?.via_route ?? route?.via),
    viaRoutes,
  ].join('|');
}

// The base rebuild discards automatic visits even on legs whose shape did not
// change. Optimize the exact same routes, using the new IDs after a revision.
export function generationDays(routes: readonly { itinerary_route_ID: number }[], scopeToRouteId?: number) {
  return routes.flatMap((route, i) =>
    scopeToRouteId === undefined || route.itinerary_route_ID === scopeToRouteId ? [i + 1] : []);
}

// Explicit end clocks are already applied on Create. On a departure edit the
// same request may narrow the day, but cannot override the reporting lead.
export function editedRouteCutoff(requested: string | undefined, start: number, latest: number) {
  if (!requested || !/^([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(requested)) return latest;
  const [h,m,s=0] = requested.split(':').map(Number);
  const seconds = h * 3600 + m * 60 + s;
  return seconds >= start && seconds <= latest ? seconds : latest;
}

type GenerationRoute = Pick<Prisma.dvi_itinerary_route_detailsGetPayload<{}>,
  'itinerary_route_ID' | 'itinerary_route_date' | 'route_end_time' | 'location_name' | 'next_visiting_location' |
  'vehicle_usage' | 'prefer_houseboats' | 'via_selected_hotspot_ids'>;

export function editedRouteIds(routes: readonly { itinerary_route_ID: number }[], explored: ReadonlySet<number>,
  retimed: ReadonlySet<number>) {
  const ids = new Set([...explored, ...retimed]);
  const ordered = routes.map(r => r.itinerary_route_ID).filter(id => ids.has(id));
  if (!ordered.length || ordered.length !== ids.size)
    throw new ConflictException('The edited routes changed. Reopen the itinerary and try again.');
  return ordered;
}

export async function retimedGenerationDays(tx: Prisma.TransactionClient, planId: number, routes: readonly GenerationRoute[],
  retimed: ReadonlySet<number>, before: SelectionSnapshot | null, explored?: ReadonlySet<number>) {
  const dates = routes.map(r => ({ from:r.location_name ?? '', to:r.next_visiting_location ?? '',
    date:r.itinerary_route_date?.toISOString().slice(0,10) ?? null }));
  const affected = new Set<number>();
  for (const [index,route] of routes.entries()) {
    if (explored?.has(route.itinerary_route_ID)) affected.add(index + 1);
    if (!retimed.has(route.itinerary_route_ID)) continue;
    affected.add(index + 1);
    // A guest can still reach the hotel by cutoff while missing its protected margin.
    // Only overnight dates use this deadline. The departure date has separate transfer rules.
    const overnight = index < routes.length - 1 ? route.route_end_time : null;
    if (!dates[index].date || !await displacedByRetime(tx,planId,before?.days.find(d => d.routeId === route.itinerary_route_ID),overnight)) continue;
    try {
      for (const next of stayIndexes(dates,index,'stay')) affected.add(next + 1);
    } catch (error) {
      // Oversized stays cannot safely be expanded. Retain the edited date only.
      if (!(error instanceof BadRequestException)) throw error;
    }
  }
  return [...affected].sort((a,b) => a-b);
}

export function editableGenerationDays(routes: readonly GenerationRoute[], affected: number[],
  before: SelectionSnapshot | null, pickupRoutes: ReadonlySet<number>) {
  return affected.filter(day => {
    const route = routes[day-1];
    return route && route.vehicle_usage !== 'STANDBY' && !route.prefer_houseboats &&
      !pickupRoutes.has(route.itinerary_route_ID) &&
      !normaliseViaSelectedHotspotIds(route.via_selected_hotspot_ids).length &&
      !before?.days.find(d => d.day === day)?.stops.some(stop => stop.manual);
  });
}

// An automatic visit may be missing or retained on an already-late overnight route.
// In either case allow the planner to verify a move within the same stay.
export async function displacedByRetime(tx: Prisma.TransactionClient, planId: number,
  prior: SelectionSnapshot['days'][number] | undefined, overnight?: Date | null) {
  if (!prior?.lockedIds || prior.stops.some(s => s.manual || s.kind === 'via')) return false;
  const venue = (id: number) => reviewedSightseeingVenue(id) ?? id;
  const locked = new Set(prior.lockedIds.map(venue));
  const visits = prior.stops.flatMap(s => s.kind === 'visit' && s.hotspotId && !locked.has(venue(s.hotspotId))
    ? [venue(s.hotspotId)] : []);
  if (!visits.length) return false;
  const active = await tx.dvi_itinerary_route_hotspot_details.findMany({
    where: { itinerary_plan_ID: planId, itinerary_route_ID: prior.routeId, status: 1, deleted: 0,
      item_type: overnight ? { in: [4,5,6] } : 4 },
    select: { hotspot_ID: true, item_type: true, allow_break_hours: true, hotspot_end_time: true },
    orderBy: [{ hotspot_order: 'asc' }, { route_hotspot_ID: 'asc' }],
  });
  const retained = new Set(active.filter(row => row.item_type === 4).map(row => venue(row.hotspot_ID)));
  if (visits.some(id => !retained.has(id))) return true;
  const end = active.at(-1);
  return !!(overnight && end && [5,6].includes(end.item_type) && !end.allow_break_hours && end.hotspot_end_time &&
    approvedWallClock(end.hotspot_end_time) > approvedWallClock(overnight) - arrivalMarginMinutes('hotel'));
}

// Request-local only. Never serialize an edit snapshot or a deferred action in the API result.
export type GenerationFallback = { code: 'PLANNING_TIMEOUT' | 'PLANNING_UNVERIFIED'; message: string };
export type HotelGeneration = {
  finish?: () => Promise<{ strategy: 'base' | 'whole-trip'; changed: boolean; fallback?: GenerationFallback }>;
  pickupGuard?: AirportGenerationGuard;
  skipTemplate?: boolean;
};

export async function generationKey(tx: Prisma.TransactionClient, planId: number) {
  const where = { itinerary_plan_ID: planId, status: 1, deleted: 0 };
  const routes = await tx.dvi_itinerary_route_details.findMany({ where, orderBy: { itinerary_route_ID: 'asc' } });
  const timeline = await tx.dvi_itinerary_route_hotspot_details.findMany({ where, orderBy: { route_hotspot_ID: 'asc' } });
  return approvalHash([routes,timeline]);
}

export async function applyGeneration(tx: Prisma.TransactionClient, planId: number, actor: number,
  allowedDays: number[], routes: { itinerary_route_ID: number }[], before: SelectionSnapshot | null,
  recordReasons: boolean, started: number, logger: Pick<Logger,'warn'>, onRebuild?: () => void,
  acceptedVisits?: ReadonlyMap<string,string>, onFallback?: (reason: GenerationFallback) => void) {
  // 120s interactive transaction. Reserve time for writes and final validations.
  if (!allowedDays.length) return 'base';
  const fallback = (code: GenerationFallback['code']) => {
    onFallback?.({ code, message: code === 'PLANNING_TIMEOUT'
      ? 'Sightseeing optimization timed out. The base schedule was retained for review.'
      : 'Sightseeing optimization could not be verified. The base schedule was retained for review.' });
    return 'base' as const;
  };
  if (Date.now() - started > 65_000) return fallback('PLANNING_TIMEOUT');
  const lockedByDay = Object.fromEntries((before?.days ?? []).map(d => [d.day, d.lockedIds ?? []]));
  let calculated: Awaited<ReturnType<WholeTripService['calculate']>>;
  try {
    calculated = await new WholeTripService(tx as PrismaService).calculate(planId,
      { costs: true, admin: true, generation: true, allowedDays, lockedByDay }, actor);
    const allowed = new Set(allowedDays.map(day => routes[day-1]?.itinerary_route_ID));
    if (calculated.routeIds.some(routeId => !allowed.has(routeId))) throw new Error('Planner exceeded the edited days.');
  } catch (error) {
    logger.warn({ message: 'Retaining the original itinerary schedule', planId, reason: (error as Error)?.message });
    return fallback('PLANNING_UNVERIFIED');
  }
  if (Date.now() - started > 105_000) return fallback('PLANNING_TIMEOUT');
  // Once writes begin, any error must roll back the entire save.
  const { routeIds, planned, evidence } = calculated;
  if (routeIds.length) {
    await persistApprovedHotspotRebuild(tx, planId, routeIds, planned);
    onRebuild?.();
  }
  // A move between edited days can also invalidate a "scheduled on" reason elsewhere.
  // Refresh evidence for the whole trip. Only allowed route IDs above can change the schedule.
  if (recordReasons) await persistSelection(tx, planId, before, { ...evidence, regeneratedDays: allowedDays }, undefined, acceptedVisits);
  return 'whole-trip';
}

type ManualDay = Pick<Prisma.dvi_itinerary_route_detailsGetPayload<{}>,
  'itinerary_route_ID' | 'no_of_days' | 'itinerary_route_date' | 'location_name' |
  'next_visiting_location' | 'direct_to_next_visiting_place' | 'route_start_time' |
  'route_end_time' | 'vehicle_usage' | 'prefer_houseboats' | 'via_selected_hotspot_ids'>;

type ViaStop = { itinerary_via_location_ID: number; itinerary_via_location_name: string | null };

export function unchangedManualDayMap(
  before: readonly ManualDay[], after: readonly ManualDay[],
  oldVia: ReadonlyMap<number, readonly ViaStop[]>, newVia: ReadonlyMap<number, readonly ViaStop[]>,
): Map<number, number> {
  function eligible(day: ManualDay) {
    return day.vehicle_usage === 'ACTIVE' && !day.prefer_houseboats &&
      !normaliseViaSelectedHotspotIds(day.via_selected_hotspot_ids).length;
  }
  function signature(day: ManualDay, via: ReadonlyMap<number, readonly ViaStop[]>) {
    return JSON.stringify([day.no_of_days, routeShapeSignature({ ...day, via_routes: via.get(day.itinerary_route_ID) || [] }),
      normalizeWallClockTime(day.route_start_time), normalizeWallClockTime(day.route_end_time)]);
  }
  const mapping = new Map<number, number>();
  for (const day of before.filter(eligible)) {
    const key = signature(day, oldVia);
    const matches = after.filter(candidate => eligible(candidate) && signature(candidate, newVia) === key);
    if (matches.length === 1 && before.filter(other => signature(other, oldVia) === key).length === 1) {
      mapping.set(day.itinerary_route_ID, matches[0].itinerary_route_ID);
    }
  }
  return mapping;
}

function planRouteShapeSignature(plan: any): string {
  return [
    normalizeRouteDate(plan?.trip_start_date ?? plan?.trip_start_date_and_time),
    normalizeRouteDate(plan?.trip_end_date ?? plan?.trip_end_date_and_time),
    normalizeRouteNumber(plan?.no_of_nights),
    normalizeRouteNumber(plan?.no_of_days),
    normalizeRouteText(plan?.arrival_point ?? plan?.arrival_location),
    normalizeRouteText(plan?.departure_point ?? plan?.departure_location),
  ].join('|');
}

/**
 * Route IDs are regenerated by the edit rebuild, so they cannot be used to
 * decide whether the hotel snapshot is still valid. Compare the semantic
 * route/stay shape instead. This is exported so the reset trigger has a
 * deterministic unit-testable contract.
 */
export function hasItineraryRouteChanged(
  previousRoutes: any[] = [],
  nextRoutes: any[] = [],
  previousPlan?: any,
  nextPlan?: any,
): boolean {
  const previousShape = previousRoutes.map((previous, index) => {
    const next = nextRoutes[index];
    const disablingVehicle = previous?.vehicle_usage !== 'STANDBY' && next?.vehicle_usage === 'STANDBY';
    const clearsServiceFields = !String(next?.via_route ?? next?.via ?? '').trim() &&
      (!Array.isArray(next?.via_routes) || next.via_routes.length === 0) &&
      normalizeRouteNumber(next?.direct_to_next_visiting_place ?? next?.directVisit) === normalizeRouteNumber(0);
    // Preserve the existing route identity only for service-field clearing.
    return routeShapeSignature(disablingVehicle && clearsServiceFields
      ? { ...previous, via_route: '', via: '', via_routes: [], direct_to_next_visiting_place: 0, directVisit: 'No' }
      : previous);
  });
  const nextShape = nextRoutes.map(route => routeShapeSignature(route));

  if (previousShape.length !== nextShape.length) return true;
  if (previousShape.some((value, index) => value !== nextShape[index])) return true;

  return Boolean(previousPlan && nextPlan) &&
    planRouteShapeSignature(previousPlan) !== planRouteShapeSignature(nextPlan);
}

/** A sightseeing-only toggle keeps the stay and the other days' timelines intact. */
export function getExploreDestinationEdits(
  previousRoutes: any[],
  nextRoutes: CreateItineraryDto['routes'],
  previousPlan: any,
  nextPlan: CreateItineraryDto['plan'],
): { routeId: number; directVisit: number }[] | undefined {
  if (previousRoutes.length !== nextRoutes.length ||
      planRouteShapeSignature(previousPlan) !== planRouteShapeSignature(nextPlan)) return;

  const edits: { routeId: number; directVisit: number }[] = [];
  const start = normalizeWallClockTime(previousPlan.trip_start_date_and_time ?? previousPlan.trip_start_date);
  const end = normalizeWallClockTime(previousPlan.trip_end_date_and_time ?? previousPlan.trip_end_date);
  const retimeStart = !!start && start !== normalizeWallClockTime(nextPlan.trip_start_date);
  const retimeEnd = !!end && end !== normalizeWallClockTime(nextPlan.trip_end_date);
  for (const [index, previous] of previousRoutes.entries()) {
    const next = nextRoutes[index];
    if (previous.no_of_days !== next.no_of_days ||
        routeShapeSignature(previous, false) !== routeShapeSignature(next, false) ||
        hasDailyVehicleUsageChanged(previous, next) ||
        (typeof next.prefer_houseboats === 'boolean' && next.prefer_houseboats !== Boolean(previous.prefer_houseboats)) ||
        // Only endpoint clocks handled by the existing retime path can share this edit.
        (next.route_start_time && normalizeWallClockTime(next.route_start_time) !== normalizeWallClockTime(previous.route_start_time) &&
          !(index === 0 && retimeStart && normalizeWallClockTime(next.route_start_time) === normalizeWallClockTime(nextPlan.trip_start_date))) ||
        (next.route_end_time && normalizeWallClockTime(next.route_end_time) !== normalizeWallClockTime(previous.route_end_time) &&
          !(index === previousRoutes.length - 1 && retimeEnd))) return;

    const directVisit = next.direct_to_next_visiting_place;
    if (Number(previous.direct_to_next_visiting_place || 0) === directVisit) continue;
    if (previous.vehicle_usage === 'STANDBY' || previous.prefer_houseboats ||
        (directVisit !== 0 && directVisit !== 1)) return;
    edits.push({ routeId: previous.itinerary_route_ID, directVisit });
  }
  return edits.length ? edits : undefined;
}

/**
 * Resolve the itinerary-level meal plan using the persisted canonical code as
 * the authority and the legacy flags only as a fallback. This avoids false
 * resets when legacy flags disagree with an explicit CP/EP/MAP/AP code.
 */
export function resolveItineraryMealPlanCode(plan: any): string | null {
  const explicitCode = inferCanonicalHotelRatePlanCode(plan?.meal_plan_code);
  if (explicitCode) return explicitCode;

  const hasLegacyFlags = [
    plan?.meal_plan_breakfast,
    plan?.meal_plan_lunch,
    plan?.meal_plan_dinner,
  ].some((value) => value !== null && value !== undefined && String(value).trim() !== '');

  return hasLegacyFlags
    ? inferCanonicalHotelRatePlanCodeFromMealFlags(
        plan?.meal_plan_breakfast,
        plan?.meal_plan_lunch,
        plan?.meal_plan_dinner,
      )
    : null;
}

export function hasItineraryMealPlanChanged(previousPlan: any, nextPlan: any): boolean {
  return resolveItineraryMealPlanCode(previousPlan) !== resolveItineraryMealPlanCode(nextPlan);
}

function normalizeItineraryCategoryList(value: unknown): number[] {
  if (Array.isArray(value)) {
    return Array.from(new Set(value.map(Number).filter((item) => Number.isFinite(item) && item > 0)))
      .sort((a, b) => a - b);
  }
  const raw = String(value ?? '').trim();
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return normalizeItineraryCategoryList(parsed);
  } catch {
    // Legacy plans store this field as comma-separated text.
  }
  return normalizeItineraryCategoryList(raw.split(','));
}

export function hasItineraryHotelCategoryChanged(previousPlan: any, nextPlan: any): boolean {
  return normalizeItineraryCategoryList(previousPlan?.preferred_hotel_category).join(',') !==
    normalizeItineraryCategoryList(nextPlan?.preferred_hotel_category).join(',');
}

/** Keep this derivation aligned with PlanEngineService. */
export function resolveItineraryRoomCount(travellers: any[] = []): number {
  const maxRoom = (Array.isArray(travellers) ? travellers : []).reduce((max, traveller) => {
    const roomId = Number(traveller?.room_id || 0);
    return Number.isFinite(roomId) && roomId > max ? roomId : max;
  }, 0);
  return maxRoom || 1;
}

export function hasItineraryRoomCountChanged(previousPlan: any, travellers: any[] = []): boolean {
  const previousRoomCount = Math.max(Number(previousPlan?.preferred_room_count || 1), 1);
  return previousRoomCount !== resolveItineraryRoomCount(travellers);
}

function normalizedOccupancyRows(travellers: any[] = []): string[] {
  return (Array.isArray(travellers) ? travellers : [])
    // Infants do not change the hotel room/bed pricing contract. Keep them in
    // the itinerary, but exclude them from the hotel-reset comparison.
    .filter((traveller) => Number(traveller?.traveller_type || 0) !== 3)
    .map((traveller) => ({
      roomId: Number(traveller?.room_id || 0),
      travellerType: Number(traveller?.traveller_type || 0),
      age: String(traveller?.traveller_age ?? '').trim(),
      childBedType: Number(traveller?.child_bed_type || 0),
    }))
    .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)))
    .map((traveller) => JSON.stringify(traveller));
}

function effectiveExtraBedCount(plan: any, travellers: any[] = []): number {
  const explicit = Number(plan?.total_extra_bed);
  if (Number.isFinite(explicit) && explicit >= 0) return Math.trunc(explicit);

  const adultsByRoom = new Map<number, number>();
  for (const traveller of Array.isArray(travellers) ? travellers : []) {
    if (Number(traveller?.traveller_type || 0) !== 1) continue;
    const roomId = Number(traveller?.room_id || 0);
    if (roomId > 0) adultsByRoom.set(roomId, (adultsByRoom.get(roomId) || 0) + 1);
  }
  return Array.from(adultsByRoom.values()).filter((adultCount) => adultCount > 2).length;
}

export function hasItineraryOccupancyChanged(
  previousPlan: any,
  nextPlan: any,
  previousTravellers: any[] = [],
  nextTravellers: any[] = [],
): boolean {
  if (!previousPlan) return false;

  const previousOccupancy = normalizedOccupancyRows(previousTravellers);
  const nextOccupancy = normalizedOccupancyRows(nextTravellers);
  if (JSON.stringify(previousOccupancy) !== JSON.stringify(nextOccupancy)) return true;

  return effectiveExtraBedCount(previousPlan, previousTravellers) !==
    effectiveExtraBedCount(nextPlan, nextTravellers);
}

function normalizedVehicleSelectionRows(vehicles: any[] = []): string[] {
  return (Array.isArray(vehicles) ? vehicles : [])
    .map((vehicle) => ({
      vehicleTypeId: Number(vehicle?.vehicle_type_id ?? vehicle?.type ?? 0),
      vehicleCount: Number(vehicle?.vehicle_count ?? vehicle?.count ?? 0),
    }))
    .filter((vehicle) => vehicle.vehicleTypeId > 0 && vehicle.vehicleCount > 0)
    .sort((left, right) =>
      left.vehicleTypeId - right.vehicleTypeId ||
      left.vehicleCount - right.vehicleCount,
    )
    .map((vehicle) => JSON.stringify(vehicle));
}

/** Vehicle price rows must only be rebuilt when the vehicle inputs changed. */
export function hasItineraryVehicleSelectionChanged(
  previousVehicles: any[] = [],
  nextVehicles: any[] = [],
): boolean {
  return JSON.stringify(normalizedVehicleSelectionRows(previousVehicles)) !==
    JSON.stringify(normalizedVehicleSelectionRows(nextVehicles));
}

export type HotelAvailabilityResetReason = 'ROUTE_CHANGED' | 'ROOM_COUNT_CHANGED' | 'OCCUPANCY_CHANGED' | 'MEAL_PLAN_CHANGED' | 'HOTEL_CATEGORY_CHANGED' | 'EARLY_ARRIVAL_CONFIRMED';

export function getHotelAvailabilityResetReasons(result: {
  routeChanged?: boolean;
  roomCountChanged?: boolean;
  occupancyChanged?: boolean;
  mealPlanChanged?: boolean;
  hotelCategoryChanged?: boolean;
  earlyArrivalChanged?: boolean;
} | null | undefined): HotelAvailabilityResetReason[] {
  const reasons: HotelAvailabilityResetReason[] = [];
  if (result?.routeChanged) reasons.push('ROUTE_CHANGED');
  if (result?.roomCountChanged) reasons.push('ROOM_COUNT_CHANGED');
  if (result?.occupancyChanged) reasons.push('OCCUPANCY_CHANGED');
  if (result?.mealPlanChanged) reasons.push('MEAL_PLAN_CHANGED');
  if (result?.hotelCategoryChanged) reasons.push('HOTEL_CATEGORY_CHANGED');
  if (result?.earlyArrivalChanged) reasons.push('EARLY_ARRIVAL_CONFIRMED');
  return reasons;
}

export function getHotelAvailabilityResetReason(
  result: Parameters<typeof getHotelAvailabilityResetReasons>[0],
): HotelAvailabilityResetReason | null {
  return getHotelAvailabilityResetReasons(result)[0] ?? null;
}

export function shouldRebuildHotelData(result: {
  routeChanged?: boolean;
  roomCountChanged?: boolean;
  occupancyChanged?: boolean;
  mealPlanChanged?: boolean;
  hotelCategoryChanged?: boolean;
  earlyArrivalChanged?: boolean;
} | null | undefined): boolean {
  return Boolean(
    result?.routeChanged ||
    result?.roomCountChanged ||
    result?.occupancyChanged ||
    result?.mealPlanChanged ||
    result?.hotelCategoryChanged ||
    result?.earlyArrivalChanged,
  );
}

@Injectable()
export class ItineraryPlanPersistenceService {
  private readonly logger = new Logger(ItineraryPlanPersistenceService.name);
  private optimizeRouteOrderFn:
    ((routes: any[], plan?: any) => Promise<any[]>) | null = null;
  private applySameCityOptimizerFn: ((planId: number, quoteId?: string | null) => Promise<void>) | null = null;
  private getPlanForEditFn: ((planId: number) => Promise<any>) | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly planEngine: PlanEngineService,
    private readonly routeEngine: RouteEngineService,
    private readonly hotspotEngine: HotspotEngineService,
    private readonly hotelEngine: HotelEngineService,
    private readonly travellersEngine: TravellersEngineService,
    private readonly viaRoutesEngine: ViaRoutesEngine,
    private readonly routeValidation: RouteValidationService,
    private readonly vehicleBuildService: ItineraryVehicleBuildService,
    private readonly transportEarlyArrivalValidation: TransportEarlyArrivalValidationService,
    private readonly routeVehicleRestrictions: RouteVehicleRestrictionService,
  ) {}

  setCallbacks(callbacks: {
    optimizeRouteOrder: (
      routes: any[],
      plan?: any,
    ) => Promise<any[]>;

    applySameCityOptimizer: (
      planId: number,
      quoteId?: string | null,
    ) => Promise<void>;

    getPlanForEdit: (
      planId: number,
    ) => Promise<any>;
  }): void {
    this.optimizeRouteOrderFn = callbacks.optimizeRouteOrder;
    this.applySameCityOptimizerFn = callbacks.applySameCityOptimizer;
    this.getPlanForEditFn = callbacks.getPlanForEdit;
  }

  private async optimizeRouteOrder(
    routes: any[],
    plan?: any,
  ): Promise<any[]> {
    if (!this.optimizeRouteOrderFn) {
      throw new Error(
        'Route optimizer is not configured',
      );
    }

    return this.optimizeRouteOrderFn(
      routes,
      plan,
    );
  }

  private async applySameCityCrossDayOptimizerAfterSave(planId: number, quoteId?: string | null): Promise<void> {
    if (!this.applySameCityOptimizerFn) throw new Error('Same-city optimizer is not configured');
    return this.applySameCityOptimizerFn(planId, quoteId);
  }

  private async getPlanForEdit(planId: number): Promise<any> {
    if (!this.getPlanForEditFn) throw new Error('Plan edit reader is not configured');
    return this.getPlanForEditFn(planId);
  }

  private logItineraryApiTiming(params: {
    api: 'save_basic_info';
    step: string;
    startedAt: number;
    stepStartedAt: number;
    planId?: number | null;
    quoteId?: string | null;
  }): number {
    const now = Date.now();
 console.log('[ITINERARY_API_TIMING]', {
      api: params.api,
      planId: params.planId ?? null,
      quoteId: params.quoteId ?? null,
      step: params.step,
      durationMs: now - params.stepStartedAt,
      totalElapsedMs: now - params.startedAt,
    });
    return now;
  }

  private parseRouteFamilyQuote(quoteId: string | undefined | null): RouteFamilyQuote | null {
    const raw = String(quoteId || '').trim();
    if (!raw) return null;
    const match = raw.match(/^(.*)-R(\d+)$/i);
    if (!match) return { baseQuoteId: raw, routeVariantIndex: null };

    const baseQuoteId = String(match[1] || '').trim();
    const routeVariantIndex = Number.parseInt(String(match[2] || ''), 10);
    if (!baseQuoteId || !Number.isFinite(routeVariantIndex) || routeVariantIndex <= 0) {
      return { baseQuoteId: raw, routeVariantIndex: null };
    }
    return { baseQuoteId, routeVariantIndex };
  }

  async createPlan(
    dto: CreateItineraryDto,
    req: any,
    shouldOptimizeRoute: boolean = false,
    requestType?: string,
    continuation?: {
      parentPlanId: number;
      rootQuoteId: string;
    },
    captureRevisionPrices?: (quoteId: string) => Promise<RevisionPriceSnapshot>,
    hotelGeneration?: HotelGeneration,
  ) {
    const hasNoVehicle = (dto?.routes ?? []).some(route => route.vehicle_usage === 'STANDBY');
    const allowStationaryDraft = localStationaryNoVehicleEnabled(process.env) && !shouldOptimizeRoute && [2, 3].includes(Number(dto?.plan?.itinerary_preference)) && (!(dto?.plan as any)?.continue_from_plan_id || Boolean(continuation)) && !(dto?.plan as any)?.route_variant_index;
    const vehicleUsageError = getDailyVehicleUsageBookingError(dto?.routes, allowStationaryDraft);
    if (vehicleUsageError) throw new BadRequestException(vehicleUsageError);
    if (hasNoVehicle && (!Array.isArray(dto.routes) || dto.routes.some(route => !String(route.location_name ?? '').trim() || !String(route.next_visiting_location ?? '').trim()))) throw new BadRequestException('Complete all route days before saving No Vehicle.');


    const apiStartedAt = Date.now();
    let stepStartedAt = apiStartedAt;
    const debugVehicleTrace =
      process.env.DEBUG_DVI20260594_INSERT === 'true' ||
      process.env.DEBUG_VEHICLE_DUPLICATE_TRACE === 'true';
    if (process.env.DEBUG_DVI20260594_INSERT === 'true') {
 console.log('[CREATE_API_ENTRY]', {
        type: requestType,
        itinerary_plan_id: Number((dto as any)?.plan?.itinerary_plan_id || 0),
        routes: (dto?.routes || []).map((r: any) => ({
          location_name: r?.location_name,
          next_visiting_location: r?.next_visiting_location,
          no_of_km: r?.no_of_km,
        })),
        vehicles: dto?.vehicles || [],
      });
    }
    if (debugVehicleTrace) {
 console.log('[CREATE_PLAN_ENTRY]', {
        planId: Number((dto as any)?.plan?.itinerary_plan_id || 0),
        vehicles: dto?.vehicles || [],
        routesCount: Array.isArray(dto?.routes) ? dto.routes.length : 0,
      });
    }
    const u: any = (req as any).user ?? {};
    const userId = Number(u.userId ?? 1);
    const agentId = Number(u.agentId ?? 0);
    const staffId = Number(u.staffId ?? 0);
    const shouldCheckLocalDbHotels =
      String(process.env.LOCAL_DB_HOTEL_CHECK || 'true').toLowerCase() === 'true';

 const existingPlanId = Number(
  (dto?.plan as any)?.itinerary_plan_id || 0
);

const isTravelExpertEditor =
  Number(u.staffId ?? u.staff_id ?? 0) > 0 &&
  (
    getRoleId(u) === SystemRole.TRAVEL_EXPERT ||
    isLegacyTravelExpertUser(u)
  );

let preserveSharedDraftOwner = false;

assertVehicleAgentNoHotelPayload(u, dto);

if (existingPlanId > 0) {
  const existingPlan =
    await this.prisma.dvi_itinerary_plan_details.findUnique({
      where: { itinerary_plan_ID: existingPlanId },
      select: {
        agent_id: true,
        staff_id: true,
        quotation_status: true,
        itinerary_preference: true,
      },
    });

  if (!existingPlan) {
    throw new NotFoundException('Itinerary plan not found');
  }

  assertVehicleAgentUpdatePolicy(u, existingPlan, dto.plan);

  if (
    isTravelExpertEditor &&
    Number(existingPlan.quotation_status) !== 1
  ) {
    preserveSharedDraftOwner = true;

    dto.plan.agent_id = existingPlan.agent_id;
    dto.plan.staff_id = existingPlan.staff_id;
  }
} else {
  assertVehicleAgentCreatePolicy(u, dto.plan);
}

if (!preserveSharedDraftOwner) {
  if (agentId > 0) {
    dto.plan.agent_id = agentId;
  }

  if (staffId > 0) {
    dto.plan.staff_id = staffId;
  }
}

    let createPlanStage = 'route_optimization';
    let pendingRevisionPlanId: number | undefined;
    const itineraryReviewWarnings: string[] = [];
    try {

     // ROUTE OPTIMIZATION: If requested, optimize route order before saving.
    // Optimization may reorder routes, but it must never remove itinerary days.
    if (shouldOptimizeRoute && dto.routes && dto.routes.length > 0) {
      console.log('[ItinerariesService] Route optimization REQUESTED');

      const originalRoutes = [...dto.routes];
      const originalRouteCount = originalRoutes.length;

      console.log(
        '[ItinerariesService] Original route order:',
        originalRoutes
          .map(
            (r: any) =>
              `${r.location_name}->${r.next_visiting_location}`,
          )
          .join(' | '),
      );

      const optimizedRoutes =
  await this.optimizeRouteOrder(
    originalRoutes,
    dto.plan,
  );

      if (
        !Array.isArray(optimizedRoutes) ||
        optimizedRoutes.length !== originalRouteCount
      ) {
        console.warn('[ItinerariesService] Route optimization rejected', {
          expectedRouteCount: originalRouteCount,
          optimizedRouteCount: Array.isArray(optimizedRoutes)
            ? optimizedRoutes.length
            : 0,
          noOfDays: Number(dto.plan?.no_of_days || 0),
          reason: 'Optimization must preserve every itinerary day.',
        });

        dto.routes = originalRoutes;
      } else {
        dto.routes = optimizedRoutes;

        console.log(
          '[ItinerariesService] Routes optimized and reordered',
        );
      }

      console.log(
        '[ItinerariesService] Final route order:',
        dto.routes
          .map(
            (r: any) =>
              `${r.location_name}->${r.next_visiting_location}`,
          )
          .join(' | '),
      );

      console.log('[ItinerariesService] Final route count:', {
        routeCount: dto.routes.length,
        noOfDays: Number(dto.plan?.no_of_days || 0),
      });
    } else {
      console.log(
        '[ItinerariesService] Route optimization NOT triggered. shouldOptimizeRoute=',
        shouldOptimizeRoute,
        'routeCount=',
        dto.routes?.length,
      );
    }

    if (
      Array.isArray(dto.routes) &&
      dto.routes.length > 0 &&
      shouldDisableEarlyMorningFirstRouteVia(dto.plan, dto.routes)
    ) {
      const explicitDayOneIndex = dto.routes.findIndex(
        (route: any) =>
          Number(route?.no_of_days ?? route?.day ?? 0) === 1,
      );

      const firstRouteIndex =
        explicitDayOneIndex >= 0 ? explicitDayOneIndex : 0;

      const firstRouteBeforeCleanup = dto.routes[firstRouteIndex] as any;

      const hadViaRoute =
        Boolean(
          String(
            firstRouteBeforeCleanup?.via_route ??
            firstRouteBeforeCleanup?.via ??
            '',
          ).trim(),
        ) ||
        (
          Array.isArray(firstRouteBeforeCleanup?.via_routes) &&
          firstRouteBeforeCleanup.via_routes.length > 0
        );

      dto.routes = enforceEarlyMorningDirectFirstRoute(
        dto.plan,
        dto.routes,
      );

      console.log('[EARLY_MORNING_DAY1_DIRECT_ROUTE]', {
        source:
          firstRouteBeforeCleanup?.location_name ??
          firstRouteBeforeCleanup?.source ??
          '',
        destination:
          firstRouteBeforeCleanup?.next_visiting_location ??
          firstRouteBeforeCleanup?.destination ??
          firstRouteBeforeCleanup?.next ??
          '',
        viaRouteRemoved: hadViaRoute,
      });
    }

    stepStartedAt = this.logItineraryApiTiming({
      api: 'save_basic_info',
      step: 'route_optimization',
      startedAt: apiStartedAt,
      stepStartedAt,
      planId: Number((dto as any)?.plan?.itinerary_plan_id || 0),
    });

    const perfStart = Date.now();
    createPlanStage = 'pre_transaction_validation';

    this.transportEarlyArrivalValidation.validate(dto.plan, dto.routes);
    await this.routeVehicleRestrictions.assertCreateRequest(dto);

 // Check local inventory before saving the draft.
 // Only validate if hotels are needed (itinerary_preference 1 or 3)
    if (
      shouldCheckLocalDbHotels &&
      (dto.plan.itinerary_preference === 1 || dto.plan.itinerary_preference === 3)
    ) {
      const categoryStr = String(dto.plan.preferred_hotel_category || '');
      const categories = categoryStr
        .split(',')
        .map((c) => Number(c.trim()))
        .filter((c) => c > 0);
      const preferredCategory = categories[0] || 2;

      try {
        const validations = await this.routeValidation.validateHotelAvailability(
          dto.routes,
          preferredCategory
        );

 // Log successful validation
 console.log('[ItinerariesService] Hotel validation passed:', validations.length, 'routes checked');
      } catch (error) {
        if (error instanceof MissingOvernightHotels) {
          itineraryReviewWarnings.push(error.message + '. Review the overnight hotel options in Itinerary Details before confirming.');
        } else if (error instanceof BadRequestException) {
          throw error;
        } else {
          throw new BadRequestException({
            message: 'Failed to validate hotel availability',
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    } else if (!shouldCheckLocalDbHotels) {
 console.log('[ItinerariesService] LOCAL_DB_HOTEL_CHECK disabled, skipping local hotel availability validation');
    }
    stepStartedAt = this.logItineraryApiTiming({
      api: 'save_basic_info',
      step: 'pre_transaction_validation',
      startedAt: apiStartedAt,
      stepStartedAt,
      planId: Number((dto as any)?.plan?.itinerary_plan_id || 0),
    });

    const txStart = Date.now();
    createPlanStage = 'transaction_rebuild';
    const normalizedRequestType = String(requestType || '').trim().toLowerCase();
    const isFullBasicInfoRebuildType =
      normalizedRequestType === 'itineary_basic_info'
      || normalizedRequestType === 'itineary_basic_info_with_optimized_route';
    const isPlanUpdate = Number((dto?.plan as any)?.itinerary_plan_id || 0) > 0;
    if (dto.routes?.some(route => route.prefer_houseboats === true)) {
      const houseboatCities = await loadHouseboatCities(this.prisma);
      const hotelNights = Number(dto.plan.no_of_nights || 0);
      dto.routes.forEach((route, index) => {
        if (route.prefer_houseboats === true &&
          (index >= hotelNights || !isHouseboatOnlyCity(route.next_visiting_location, houseboatCities))) {
          route.prefer_houseboats = false;
        }
      });
    }
    const shouldResetManualHotspotsForFullRebuild = isFullBasicInfoRebuildType && isPlanUpdate;
    let routeChanged = false;
    let viaSelectionChanged = false;
let itineraryStartTimeChanged = false;
let itineraryEndTimeChanged = false;
let roomCountChanged = false;
let occupancyChanged = false;
let mealPlanChanged = false;
let hotelCategoryChanged = false;
let earlyArrivalChanged = false;
let vehicleSelectionChanged = false;
let previousRoutePlan: any = null;
let previousTravellers: any[] = [];
let previousVehicleSelections: any[] = [];

    const hotspotBuild: { osrmRouteCache?: TimelineOsrmRouteCache; parkingRouteIds?: number[] } = {};
 // Increase interactive transaction timeout; hotspot rebuild + hotel lookups can exceed default 5s
    const result = await this.prisma.$transaction(async (tx) => {
      const opStart = Date.now();
      const revisionState = existingPlanId > 0 && captureRevisionPrices
        ? await getRevisionSaveState(tx, existingPlanId)
        : null;
      if (existingPlanId > 0) {
        const currentPlan = await tx.dvi_itinerary_plan_details.findUnique({
          where: { itinerary_plan_ID: existingPlanId },
          select: {
            agent_id: true,
            itinerary_preference: true,
            quotation_status: true,
            deleted: true,
            status: true,
            continued_from_plan_ID: true,
            continuation_root_quote_ID: true,
            itinerary_quote_ID: true,
            trip_start_date_and_time: true,
            trip_end_date_and_time: true,
            no_of_nights: true,
            no_of_days: true,
            preferred_room_count: true,
             preferred_hotel_category: true,
            total_extra_bed: true,
            arrival_location: true,
            departure_location: true,
            meal_plan_code: true,
            meal_plan_breakfast: true,
            meal_plan_lunch: true,
            meal_plan_dinner: true,
          },
        });
        if (!currentPlan) throw new NotFoundException('Itinerary plan not found');
        previousRoutePlan = currentPlan;
        previousTravellers = await tx.dvi_itinerary_traveller_details.findMany({
          where: { itinerary_plan_ID: existingPlanId, deleted: 0 },
          orderBy: { traveller_details_ID: 'asc' },
          select: {
            room_id: true,
            traveller_type: true,
            traveller_age: true,
            child_bed_type: true,
          },
        });
        previousVehicleSelections = await tx.dvi_itinerary_plan_vehicle_details.findMany({
          where: { itinerary_plan_id: existingPlanId, status: 1, deleted: 0 },
          select: { vehicle_type_id: true, vehicle_count: true },
        });
        assertVehicleAgentUpdatePolicy(u, currentPlan, dto.plan);
      } else {
        assertVehicleAgentCreatePolicy(u, dto.plan);
      }
const previousStartTime =
  isPlanUpdate && previousRoutePlan
    ? normalizeWallClockTime(
        previousRoutePlan.trip_start_date_and_time,
      )
    : '';

const previousEndTime =
  isPlanUpdate && previousRoutePlan
    ? normalizeWallClockTime(
        previousRoutePlan.trip_end_date_and_time,
      )
    : '';

      let oldRoutes = existingPlanId > 0 ? await tx.dvi_itinerary_route_details.findMany({
        where: { itinerary_plan_ID: existingPlanId, deleted: 0 },
        orderBy: { itinerary_route_ID: 'asc' },
        select: {
          itinerary_route_ID: true,
          itinerary_route_date: true,
          no_of_days: true,
          route_start_time: true,
          route_end_time: true,
          location_name: true,
          next_visiting_location: true,
          no_of_km: true,
          direct_to_next_visiting_place: true,
          prefer_houseboats: true,
          vehicle_usage: true,
          own_transport_confirmed: true,
          via_selected_hotspot_ids: true,
          via_selected_hotspot_groups: true,
          excluded_hotspot_ids: true,
        },
      }) : [];
      const hadNoVehicle = oldRoutes.some(route => route.vehicle_usage === 'STANDBY');
      let noVehicleDraftChainIds: number[] = [];
      if (existingPlanId > 0 && (hasNoVehicle || hadNoVehicle)) {
        if (!allowStationaryDraft) throw new BadRequestException('No Vehicle draft editing is not enabled.');
        if (!Array.isArray(dto.routes) || dto.routes.some(route => route.vehicle_usage === undefined || !String(route.location_name ?? '').trim() || !String(route.next_visiting_location ?? '').trim())) throw new BadRequestException('Reopen this itinerary in the updated Create Itinerary page before changing vehicle usage.');
        noVehicleDraftChainIds = await assertNoVehicleDraftChainEligible(tx, existingPlanId, Number(dto.plan.agent_id));
      }
      if (hasNoVehicle && continuation) {
        await assertNoVehicleDraftChainEligible(tx, continuation.parentPlanId, Number(dto.plan.agent_id), continuation.rootQuoteId);
      }
      const oldViaRoutes = existingPlanId > 0 ? await tx.dvi_itinerary_via_route_details.findMany({
        where: {
          itinerary_plan_ID: existingPlanId,
          status: 1,
          deleted: 0,
        },
        orderBy: [{ itinerary_route_ID: 'asc' }, { itinerary_via_route_ID: 'asc' }],
        select: {
          itinerary_route_ID: true,
          itinerary_via_location_ID: true,
          itinerary_via_location_name: true,
        },
      }) : [];
      const oldViaRoutesByRouteId = new Map<number, any[]>();
      for (const viaRoute of oldViaRoutes) {
        const routeId = Number(viaRoute?.itinerary_route_ID || 0);
        if (!routeId) continue;
        const existing = oldViaRoutesByRouteId.get(routeId) || [];
        existing.push(viaRoute);
        oldViaRoutesByRouteId.set(routeId, existing);
      }
      const oldRoutesWithViaRoutes = oldRoutes.map((route: any) => ({
        ...route,
        via_routes: oldViaRoutesByRouteId.get(Number(route?.itinerary_route_ID || 0)) || [],
      }));

      // Decide whether this is a route edit before deleting/recreating route
      // rows. Non-route edits must preserve route IDs, hotel detail rows, and
      // the persisted supplier snapshot selected by the user.
      routeChanged = isPlanUpdate && hasItineraryRouteChanged(
        oldRoutesWithViaRoutes,
        Array.isArray(dto.routes) ? dto.routes : [],
        previousRoutePlan,
        dto.plan,
      );
      mealPlanChanged = isPlanUpdate && hasItineraryMealPlanChanged(previousRoutePlan, dto.plan);
      roomCountChanged = isPlanUpdate && hasItineraryRoomCountChanged(previousRoutePlan, dto.travellers);
      occupancyChanged = isPlanUpdate && hasItineraryOccupancyChanged(
        previousRoutePlan,
        dto.plan,
        previousTravellers,
        Array.isArray(dto.travellers) ? dto.travellers : [],
      );
      hotelCategoryChanged = isPlanUpdate && hasItineraryHotelCategoryChanged(previousRoutePlan, dto.plan);
      vehicleSelectionChanged = !isPlanUpdate || hasItineraryVehicleSelectionChanged(
        previousVehicleSelections,
        Array.isArray(dto.vehicles) ? dto.vehicles : [],
      );
      const hotelsRequired = [1, 3].includes(Number(dto.plan.itinerary_preference));
      const prospectiveFirstRoute = routeChanged || !isPlanUpdate ? dto.routes?.[0] : oldRoutes[0];
      const confirmedPreviousNight = Boolean(dto.previousDayBillingDecisionProvided && dto.previousDayBillingConfirmed) &&
        !isIntercityHotelArrival({
          cityNameA: dto.plan.arrival_point || prospectiveFirstRoute?.location_name,
          cityNameB: prospectiveFirstRoute?.next_visiting_location,
        });
      const requestedStart = normalizeWallClockTime(dto.plan.trip_start_date);
      const [arrivalHour, arrivalMinute, arrivalSecond] = requestedStart.split(':').map(Number);
      const arrivalSeconds = arrivalHour * 3600 + arrivalMinute * 60 + arrivalSecond;
      if (isPlanUpdate && hotelsRequired && confirmedPreviousNight && prospectiveFirstRoute &&
          arrivalSeconds >= 3600 && arrivalSeconds < 28800) {
        const marker = oldRoutes[0] && await tx.dvi_itinerary_plan_hotel_details.findFirst({
          where: { itinerary_plan_id: existingPlanId, itinerary_route_id: oldRoutes[0].itinerary_route_ID, hotel_required: 2, deleted: 0 },
          select: { itinerary_plan_hotel_details_ID: true },
        });
        earlyArrivalChanged = !marker || previousStartTime !== requestedStart;
      }

      const exploreDestinationEdits = routeChanged && !shouldOptimizeRoute &&
        !vehicleSelectionChanged && !roomCountChanged && !occupancyChanged && !mealPlanChanged &&
        !hotelCategoryChanged && !earlyArrivalChanged &&
        Number(previousRoutePlan?.itinerary_preference) === Number(dto.plan.itinerary_preference)
        ? getExploreDestinationEdits(oldRoutesWithViaRoutes, dto.routes, previousRoutePlan, dto.plan)
        : undefined;
      if (exploreDestinationEdits) routeChanged = false;

      const changeFlags = { routeChanged, vehicleSelectionChanged, roomCountChanged, occupancyChanged, mealPlanChanged, hotelCategoryChanged, earlyArrivalChanged };
      const reasons = getHotelAvailabilityResetReasons(changeFlags);
      // Linked draft usage edits must not create a new quote revision or rebuild its stay geometry.
      if (noVehicleDraftChainIds.length > 1 && (routeChanged || reasons.length > 0)) {
        throw new BadRequestException('Save route or hotel changes separately before editing No Vehicle on a linked draft.');
      }
      const shouldCreateRevision = revisionState && captureRevisionPrices && hotelsRequired &&
        Number(dto.plan.no_of_nights || 0) > 0 && reasons.length > 0;
      if (revisionState?.pending && !shouldCreateRevision) {
        const previousRevision = revisionState.pending;
        if (previousRevision.status === 'FAILED' && !previousRevision.search_run_id) {
          await tx.dvi_itinerary_quote_revision.update({
            where: { plan_id: previousRevision.plan_id },
            data: { status: 'ABANDONED' },
          });
        } else {
          throw new ConflictException('This quote already has a pending revision. Retry the same edit if the hotel search failed.');
        }
      }
      // Capture the genuine previous version before the revision helper can copy or remap rows.
      // The optimized-route request changes the city order independently of hotspot selection.
      const sharedGeneration = isFullBasicInfoRebuildType && approvalSmartAddEnabled() &&
        dto.plan.transport_trip_type !== 'transfer' &&
        [2,3].includes(Number(dto.plan.itinerary_preference));
      let generationStrategy = sharedGeneration ? 'base' : undefined;
      let before: SelectionSnapshot | null = null;
      let generation: { recordReasons: boolean } | undefined;
      if (sharedGeneration && !u.isImpersonating && Number(u.userId) > 0 &&
          [1,3,4,6,8,9].includes(getRoleId(u)) && (!isPlanUpdate || (previousRoutePlan?.quotation_status === 0 &&
          previousRoutePlan.status === 1 && !previousRoutePlan.deleted))) {
        try {
          const { settings } = await loadSettings(tx);
          if ((isPlanUpdate ? settings.edit : settings.create) && (!isPlanUpdate ||
              !await tx.dvi_confirmed_itinerary_plan_details.count({ where: { itinerary_plan_ID: existingPlanId, deleted: 0 } }))) {
            if (isPlanUpdate) before = await captureSelection(tx, existingPlanId, true);
            generation = settings;
          }
        } catch (error) {
          this.logger.warn({ message: 'Could not verify previous selection. Retaining base schedule.',
            existingPlanId, reason: (error as Error)?.message });
        }
      }
      const revision = shouldCreateRevision
        ? await createPendingItineraryRevision(
            tx, existingPlanId, revisionState, userId, reasons,
            createHash('sha256').update(JSON.stringify(dto)).digest('hex'), captureRevisionPrices,
          )
        : null;
      if (revision?.retry) {
        const savedRoutes = await tx.dvi_itinerary_route_details.findMany({
          where: { itinerary_plan_ID: revision.planId, deleted: 0 },
          select: { itinerary_route_ID: true },
          orderBy: { itinerary_route_ID: 'asc' },
        });
        return {
          planId: revision.planId, quoteId: revision.quoteId, revisionCreated: true, generationStrategy,
          routeIds: savedRoutes.map((route) => route.itinerary_route_ID), ...changeFlags,
          itineraryReviewWarnings,
          airportPickupWarnings: undefined,
          houseboatPreferenceRouteIds: [],
          vehicleUsageRouteIds: [],
          viaSelectionChanged: false,
          exploreDestinationChanged: false,
          message: 'Retrying hotel availability for the saved revision.',
        };
      }
      if (revision) {
        oldRoutes = oldRoutes.map((route) => ({
          ...route, itinerary_route_ID: revision.routeIds.get(route.itinerary_route_ID)!,
        }));
      }
      const oldRouteDateMap = new Map(oldRoutes.map((route) => [route.itinerary_route_ID, route.itinerary_route_date]));

const planId = await this.planEngine.upsertPlanHeader(
  revision ? { ...dto.plan, itinerary_plan_id: revision.planId } : dto.plan,
  dto.travellers,
  tx,
  userId,
  Number(u.roleID ?? u.roleId ?? u.role ?? 0),
);

if (existingPlanId <= 0 && continuation) {
  if (
    !Number.isInteger(continuation.parentPlanId) ||
    continuation.parentPlanId <= 0 ||
    !continuation.rootQuoteId.trim()
  ) {
    throw new BadRequestException(
      "Invalid continuation itinerary information.",
    );
  }

  await tx.dvi_itinerary_plan_details.update({
    where: {
      itinerary_plan_ID: planId,
    },
    data: {
      continued_from_plan_ID: continuation.parentPlanId,
      continuation_root_quote_ID: continuation.rootQuoteId,
    },
  });
}

const persistedPlanAfterUpsert =
  await tx.dvi_itinerary_plan_details.findUnique({
    where: {
      itinerary_plan_ID: planId,
    },
    select: {
      trip_start_date_and_time: true,
      trip_end_date_and_time: true,
    },
  });

const persistedStartTime = normalizeWallClockTime(
  persistedPlanAfterUpsert?.trip_start_date_and_time,
);

const persistedEndTime = normalizeWallClockTime(
  persistedPlanAfterUpsert?.trip_end_date_and_time,
);

itineraryStartTimeChanged =
  Boolean(previousStartTime) &&
  Boolean(persistedStartTime) &&
  previousStartTime !== persistedStartTime;

itineraryEndTimeChanged =
  Boolean(previousEndTime) &&
  Boolean(persistedEndTime) &&
  previousEndTime !== persistedEndTime;

stepStartedAt = this.logItineraryApiTiming({
        api: 'save_basic_info',
        step: 'plan_lookup_upsert',
        startedAt: apiStartedAt,
        stepStartedAt,
        planId,
      });
      console.log('[PERF] upsertPlanHeader:', Date.now() - opStart, 'ms');

      const shouldRebuildRouteData = !isPlanUpdate || routeChanged;
      // A checkbox-only edit must NOT rebuild route geometry or reset hotel stay
      // identities. Persist the exact union + per-Via association transactionally.
      if (isPlanUpdate && !routeChanged) {
        for (const [index, saved] of oldRoutes.entries()) {
          const requested = dto.routes?.[index];
          if (!requested || !Object.prototype.hasOwnProperty.call(requested, 'via_selected_hotspot_ids')) continue;
          const desiredIds = normaliseViaSelectedHotspotIds(requested.via_selected_hotspot_ids);
          const viaRows = oldViaRoutesByRouteId.get(Number(saved.itinerary_route_ID || 0)) || [];
          let desiredGroups: Record<string, number[]>;
          try { desiredGroups = normaliseViaHotspotGroups(requested.via_hotspot_selections, viaRows, desiredIds); }
          catch (error: any) { throw new BadRequestException(`Day ${index + 1}: ${String(error?.message || error)}`); }
          if (desiredIds.length > 0) {
            const masters = await tx.dvi_hotspot_place.findMany({
              where: { hotspot_ID: { in: desiredIds }, status: 1, deleted: 0 },
              select: { hotspot_ID: true, hotspot_location: true, hotspot_to_location: true },
            });
            if (masters.length !== desiredIds.length) throw new BadRequestException(`Day ${index + 1}: a selected hotspot is missing or inactive.`);
            for (const [via, ids] of Object.entries(desiredGroups)) {
              const name = String(viaRows.find((row: any) => Number(row.itinerary_via_location_ID) === Number(via))?.itinerary_via_location_name || '');
              if (ids.some(id => !masters.some(master => Number(master.hotspot_ID) === id && hotspotBelongsToSelectedVia(master, [name])))) {
                throw new BadRequestException(`Day ${index + 1}: a hotspot does not belong to its checked Via Route.`);
              }
            }
          }
          const beforeIds = normaliseViaSelectedHotspotIds(saved.via_selected_hotspot_ids);
          const beforeGroups = saved.via_selected_hotspot_groups ?? {};
          // A deliberate re-selection overrides only its old deletion exclusion.
          const beforeExcluded = Array.isArray(saved.excluded_hotspot_ids) ? saved.excluded_hotspot_ids.map(Number) : [];
          const nextExcluded = beforeExcluded.filter(id => !desiredIds.includes(id));
          if (didViaSelectionChange(beforeIds, beforeGroups, desiredIds, desiredGroups) ||
              nextExcluded.length !== beforeExcluded.length) {
            await tx.dvi_itinerary_route_details.update({
              where: { itinerary_route_ID: saved.itinerary_route_ID },
              data: { via_selected_hotspot_ids: desiredIds, via_selected_hotspot_groups: desiredGroups,
                excluded_hotspot_ids: nextExcluded, updatedon: new Date() },
            });
            saved.via_selected_hotspot_ids = desiredIds;
            saved.via_selected_hotspot_groups = desiredGroups;
            saved.excluded_hotspot_ids = nextExcluded;
            viaSelectionChanged = true;
          }
        }
      }
      for (const exploreDestinationEdit of exploreDestinationEdits ?? []) {
        await tx.dvi_itinerary_route_details.update({
          where: { itinerary_route_ID: exploreDestinationEdit.routeId },
          data: { direct_to_next_visiting_place: exploreDestinationEdit.directVisit, updatedon: new Date() },
        });
      }
      const houseboatPreferenceRouteIds: number[] = [];
      const vehicleUsageRouteIds: number[] = [];
      if (!shouldRebuildRouteData) {
        for (const [index, saved] of oldRoutes.entries()) {
          const requestedRoute = dto.routes?.[index];
          if (requestedRoute && hasDailyVehicleUsageChanged(saved, requestedRoute)) {
            const usage = resolveDailyVehicleUsage(requestedRoute);
            const movement = await this.routeEngine.resolveDailyUsageRouteFields(tx, saved.location_name ?? "", saved.next_visiting_location ?? "", usage.vehicle_usage === "STANDBY", index + 1);
            const serviceFields = usage.vehicle_usage === 'STANDBY' ? { direct_to_next_visiting_place: 0 } : {};
            if (usage.vehicle_usage === 'STANDBY') {
              await tx.dvi_itinerary_via_route_details.updateMany({
                where: { itinerary_plan_ID: planId, itinerary_route_ID: saved.itinerary_route_ID, deleted: 0 },
                data: { deleted: 1 },
              });
            }
            await tx.dvi_itinerary_route_details.update({
              where: { itinerary_route_ID: saved.itinerary_route_ID },
              data: { ...usage, ...movement, ...serviceFields, updatedon: new Date() },
            });
            Object.assign(saved, usage, movement, serviceFields);
            vehicleUsageRouteIds.push(saved.itinerary_route_ID);
          }
          const choice = requestedRoute?.prefer_houseboats;
          if (typeof choice !== 'boolean' || choice === Boolean(saved.prefer_houseboats)) continue;
          await tx.dvi_itinerary_route_details.update({
            where: { itinerary_route_ID: saved.itinerary_route_ID },
            data: { prefer_houseboats: choice, updatedon: new Date() },
          });
          saved.prefer_houseboats = choice;
          houseboatPreferenceRouteIds.push(saved.itinerary_route_ID);
        }
      }

      const exploreRouteIds = new Set(viaSelectionChanged ? [] : exploreDestinationEdits?.map(edit => edit.routeId));

// A time-only edit must preserve the existing route structure/IDs,
// but its persisted travel/hotspot timeline must be regenerated.
const shouldRebuildTimeline =
  shouldRebuildRouteData ||
  Boolean(exploreDestinationEdits) ||
  viaSelectionChanged ||
  itineraryStartTimeChanged ||
  itineraryEndTimeChanged ||
  houseboatPreferenceRouteIds.length > 0 ||
  vehicleUsageRouteIds.length > 0;
      // Hotel selections are derived from these plan-level preferences. Keep
      // route rows/hotspots intact for a preference-only edit, but rebuild the
      // hotel rows so stale category/meal/room selections cannot survive.
      const shouldRebuildHotelRows = shouldRebuildHotelData({
        routeChanged: shouldRebuildRouteData,
        hotelCategoryChanged,
        mealPlanChanged,
        roomCountChanged,
        occupancyChanged,
      });

      if (routeChanged) {
        console.log('[HOTEL_ROUTE_CHANGE_RESET_REQUIRED]', {
          planId,
          previousRouteCount: oldRoutes.length,
          nextRouteCount: Array.isArray(dto.routes) ? dto.routes.length : 0,
        });
      }

      if (mealPlanChanged) {
        console.log('[HOTEL_MEAL_PLAN_CHANGE_RESET_REQUIRED]', {
          planId,
          previousMealPlan: resolveItineraryMealPlanCode(previousRoutePlan),
          nextMealPlan: resolveItineraryMealPlanCode(dto.plan),
          routeDataPreserved: !routeChanged,
        });
      }

      if (roomCountChanged) {
        console.log('[HOTEL_ROOM_COUNT_CHANGE_RESET_REQUIRED]', {
          planId,
          previousRoomCount: Number(previousRoutePlan?.preferred_room_count || 1),
          nextRoomCount: resolveItineraryRoomCount(dto.travellers),
        });
      }

      if (occupancyChanged && !roomCountChanged) {
        console.log('[HOTEL_OCCUPANCY_CHANGE_RESET_REQUIRED]', {
          planId,
          previousTravellerCount: previousTravellers.length,
          nextTravellerCount: Array.isArray(dto.travellers) ? dto.travellers.length : 0,
        });
      }

      if (hotelCategoryChanged) {
        console.log('[HOTEL_CATEGORY_CHANGE_RESET_REQUIRED]', {
          planId,
          previousCategories: previousRoutePlan?.preferred_hotel_category,
          nextCategories: dto.plan?.preferred_hotel_category,
        });
      }

      if (isPlanUpdate && !routeChanged && !roomCountChanged && !mealPlanChanged) {
        console.log('[HOTEL_ROUTE_CHANGE_NOT_DETECTED]', {
          planId,
          routeCount: oldRoutes.length,
          preservedHotelSnapshot: true,
        });
      }

      const rebuildingManualDays = shouldResetManualHotspotsForFullRebuild && shouldRebuildRouteData;
      const protectingEdit = generation && isPlanUpdate && shouldRebuildTimeline &&
        !viaSelectionChanged && !vehicleUsageRouteIds.length && !houseboatPreferenceRouteIds.length;
      // The legacy geometry rebuild allocates new route and visit IDs without remapping
      // bookings. Never detach an existing appointment while regenerating its day.
      const scopedEdit = exploreRouteIds.size > 0 || (protectingEdit && !shouldRebuildRouteData &&
        !shouldRebuildHotelRows && !earlyArrivalChanged && !vehicleSelectionChanged);
      const assertNoBookings = async (ids?: number[]) => {
        if (protectingEdit && await tx.dvi_itinerary_route_activity_details.count({
          where: { itinerary_plan_ID: existingPlanId, deleted: 0, status: 1,
            ...(ids ? { itinerary_route_ID: { in: ids } } : {}) },
        })) throw new ConflictException('This edit would rebuild a day with a scheduled activity. Keep its route and time unchanged.');
      };
      if (!scopedEdit) await assertNoBookings();
      let preserveManualRouteIds = exploreDestinationEdits || protectingEdit
        ? oldRoutes.map(route => route.itinerary_route_ID)
        : rebuildingManualDays
        ? oldRoutes.map(route => route.itinerary_route_ID)
        : vehicleUsageRouteIds.length > 0 && !shouldRebuildRouteData
          ? oldRoutes.filter(route => route.vehicle_usage === 'ACTIVE' &&
              !route.prefer_houseboats && !houseboatPreferenceRouteIds.includes(route.itinerary_route_ID))
            .map(route => route.itinerary_route_ID)
          : [];
      const oldHotspots = await loadBasicInfoHotspotSnapshot(tx, planId, preserveManualRouteIds);
      // Other itinerary edits may legitimately change the schedule or hotel stay.
      // For usage-only saves, require the original manual selections to survive.
      let expectedManualHotspots = protectingEdit || (!itineraryStartTimeChanged && !itineraryEndTimeChanged &&
        !shouldRebuildHotelRows && !earlyArrivalChanged && houseboatPreferenceRouteIds.length === 0)
        ? manualHotspotKeys(oldHotspots, preserveManualRouteIds) : [];

      let existingHotspotsWithDates = oldHotspots.map((h: any) => ({
        ...h,
        route_date: oldRouteDateMap.get(h.itinerary_route_ID)
      }));

 // Some environments enforce FK constraints from route-linked tables to route_details.
 // Clear old route-linked rows before deleting/recreating routes to avoid update 500s.
      if (shouldRebuildRouteData && isPlanUpdate) {
        const oldRouteIds = oldRoutes
          .map((r: any) => Number(r?.itinerary_route_ID || 0))
          .filter((id: number) => Number.isFinite(id) && id > 0);

        if (oldRouteIds.length > 0) {
          await (tx as any).dvi_itinerary_route_hotspot_parking_charge.deleteMany({
            where: {
              itinerary_plan_ID: planId,
              itinerary_route_ID: { in: oldRouteIds },
            },
          });

          await (tx as any).dvi_itinerary_route_hotspot_details.deleteMany({
            where: {
              itinerary_plan_ID: planId,
              itinerary_route_ID: { in: oldRouteIds },
            },
          });

          await (tx as any).dvi_itinerary_via_route_details.deleteMany({
            where: {
              itinerary_plan_ID: planId,
              itinerary_route_ID: { in: oldRouteIds },
            },
          });

          await (tx as any).dvi_itinerary_plan_route_permit_charge.deleteMany({
            where: {
              itinerary_plan_ID: planId,
              itinerary_route_ID: { in: oldRouteIds },
            },
          });
        }
      }

      let opStart2 = Date.now();
      const routes = shouldRebuildRouteData
        ? await this.routeEngine.rebuildRoutes(
            planId,
            dto.plan,
            dto.routes,
            tx,
            userId,
            allowStationaryDraft,
          )
        : oldRoutes;

const retimedRouteIds = new Set<number>();
let retimedDepartureRouteId: number | undefined;
if (!shouldRebuildRouteData && itineraryStartTimeChanged) {
  const firstRoute = await tx.dvi_itinerary_route_details.findFirst({
    where: {
      itinerary_plan_ID: planId,
      deleted: 0,
      status: 1,
    },
    orderBy: [
      { no_of_days: 'asc' },
      { itinerary_route_date: 'asc' },
      { itinerary_route_ID: 'asc' },
    ],
    select: {
      itinerary_route_ID: true,
    },
  });

  if (firstRoute && persistedStartTime) {
    retimedRouteIds.add(firstRoute.itinerary_route_ID);
    await tx.dvi_itinerary_route_details.update({
      where: {
        itinerary_route_ID: firstRoute.itinerary_route_ID,
      },
      data: {
        route_start_time: TimeConverter.toDate(persistedStartTime),
        updatedon: new Date(),
      },
    });
  }
}

if (!shouldRebuildRouteData && itineraryEndTimeChanged) {
  const lastRoute = await tx.dvi_itinerary_route_details.findFirst({
    where: {
      itinerary_plan_ID: planId,
      deleted: 0,
      status: 1,
    },
    orderBy: [
      { no_of_days: 'desc' },
      { itinerary_route_date: 'desc' },
      { itinerary_route_ID: 'desc' },
    ],
    select: {
      itinerary_route_ID: true,
      route_start_time: true,
    },
  });

  if (lastRoute && persistedEndTime) {
    retimedDepartureRouteId = lastRoute.itinerary_route_ID;
    retimedRouteIds.add(lastRoute.itinerary_route_ID);
    const [endHour, endMinute, endSecond] =
      persistedEndTime.split(':').map((value) => Number(value || 0));

    const departureSeconds =
      (endHour * 3600) +
      (endMinute * 60) +
      endSecond;

    const departureBufferSeconds =
      Number(dto.plan.departure_type || 0) === 1
        ? 2 * 3600
        : Number(dto.plan.departure_type || 0) === 2
          ? 1 * 3600
          : 0;

    const routeStartTime = normalizeWallClockTime(
      lastRoute.route_start_time,
    );

    const [startHour, startMinute, startSecond] =
      routeStartTime.split(':').map((value) => Number(value || 0));

    const routeStartSeconds =
      (startHour * 3600) +
      (startMinute * 60) +
      startSecond;

    let effectiveDepartureSeconds = departureSeconds;

    if (effectiveDepartureSeconds < routeStartSeconds) {
      effectiveDepartureSeconds += 24 * 3600;
    }

    const latestRouteEndSeconds = Math.max(
      routeStartSeconds,
      effectiveDepartureSeconds - departureBufferSeconds,
    );
    const updatedRouteEndSeconds = generation ? editedRouteCutoff(dto.routes?.at(-1)?.route_end_time,
      routeStartSeconds, latestRouteEndSeconds) : latestRouteEndSeconds;

    const updatedRouteEndTime = [
      String(Math.floor(updatedRouteEndSeconds / 3600) % 24).padStart(2, '0'),
      String(Math.floor((updatedRouteEndSeconds % 3600) / 60)).padStart(2, '0'),
      String(updatedRouteEndSeconds % 60).padStart(2, '0'),
    ].join(':');

    await tx.dvi_itinerary_route_details.update({
      where: {
        itinerary_route_ID: lastRoute.itinerary_route_ID,
      },
      data: {
        route_end_time: TimeConverter.toDate(updatedRouteEndTime),
        updatedon: new Date(),
      },
    });
  }
}
      stepStartedAt = this.logItineraryApiTiming({
        api: 'save_basic_info',
        step: 'routes_lookup_rebuild',
        startedAt: apiStartedAt,
        stepStartedAt,
        planId,
      });
 console.log(shouldRebuildRouteData ? '[PERF] rebuildRoutes:' : '[PERF] preserveRoutes:', Date.now() - opStart2, 'ms');
 console.log('[ITINERARY_BASIC_INFO_BUILD_PATH]', {
        planId,
        type: normalizedRequestType || null,
        routeCount: Array.isArray(routes) ? routes.length : 0,
        callsTimelineBuilder: true,
      });
      for (const r of (routes || [])) {
 console.log('[ROUTE_PERSISTED_DEBUG]', {
          itinerary_route_ID: Number((r as any)?.itinerary_route_ID || 0),
          location_id: Number((r as any)?.location_id || 0),
          location_name: String((r as any)?.location_name || ''),
          next_visiting_location: String((r as any)?.next_visiting_location || ''),
          no_of_km: Number((r as any)?.no_of_km || 0),
          direct_to_next_visiting_place: Number((r as any)?.direct_to_next_visiting_place || 0),
          via_route: String((r as any)?.via_route || ''),
          via_routes: (r as any)?.via_routes ?? [],
        });
      }

      if (shouldRebuildRouteData) {
        // Rebuild via routes AFTER routes are created and BEFORE hotspots.
        opStart2 = Date.now();
        const routeIds = routes.map((r: any) => r.itinerary_route_ID);
        await this.viaRoutesEngine.rebuildViaRoutes(tx, planId, dto.routes, routeIds, userId);
        stepStartedAt = this.logItineraryApiTiming({
          api: 'save_basic_info',
          step: 'location_dropdown_lookup_via_routes',
          startedAt: apiStartedAt,
          stepStartedAt,
          planId,
        });
 console.log('[PERF] rebuildViaRoutes:', Date.now() - opStart2, 'ms');

        const carryExclusions = protectingEdit && oldRoutes.some(route =>
          Array.isArray(route.excluded_hotspot_ids) && route.excluded_hotspot_ids.length);
        if (rebuildingManualDays && (carryExclusions || oldHotspots.some(row => row.hotspot_plan_own_way === 1))) {
          // The revision copy and the geometry rebuild each allocate new route IDs.
          // Match the persisted day and its ordered vias across both transitions.
          const beforeVia = new Map(oldRoutes.map((route, index) =>
            [route.itinerary_route_ID, oldRoutesWithViaRoutes[index].via_routes] as const));
          const newViaRows = await tx.dvi_itinerary_via_route_details.findMany({
            where: { itinerary_plan_ID: planId, deleted: 0, status: 1 },
            orderBy: { itinerary_via_route_ID: 'asc' },
            select: { itinerary_route_ID: true, itinerary_via_location_ID: true, itinerary_via_location_name: true },
          });
          const afterVia = new Map<number, ViaStop[]>();
          for (const via of newViaRows) {
            const group = afterVia.get(via.itinerary_route_ID) || [];
            group.push(via);
            afterVia.set(via.itinerary_route_ID, group);
          }
          const remap = unchangedManualDayMap(oldRoutes, routes, beforeVia, afterVia);
          // New route rows start with empty exclusions. Restore them before both
          // the base selector and the optimizer read an unchanged day.
          if (carryExclusions) {
            for (const previous of oldRoutes) {
              const routeId = remap.get(previous.itinerary_route_ID);
              const excluded = previous.excluded_hotspot_ids;
              if (!routeId || !Array.isArray(excluded) || !excluded.length) continue;
              await tx.dvi_itinerary_route_details.update({
                where: { itinerary_route_ID: routeId }, data: { excluded_hotspot_ids: excluded },
              });
            }
          }
          if (protectingEdit && oldHotspots.some(row => row.hotspot_plan_own_way === 1 &&
              !remap.has(row.itinerary_route_ID) && !normaliseViaSelectedHotspotIds(
                oldRoutes.find(day => day.itinerary_route_ID === row.itinerary_route_ID)?.via_selected_hotspot_ids).length)) {
            throw new ConflictException('This route edit would remove a manually placed visit. Review the manual stop before saving.');
          }
          existingHotspotsWithDates = existingHotspotsWithDates.flatMap(row => {
            if (row.hotspot_plan_own_way !== 1) return [row];
            const newId = remap.get(row.itinerary_route_ID);
            return newId ? [{ ...row, itinerary_route_ID: newId }] : [];
          });
          preserveManualRouteIds = [...remap.values()];
          expectedManualHotspots = manualHotspotKeys(existingHotspotsWithDates, preserveManualRouteIds);
        } else if (rebuildingManualDays) {
          preserveManualRouteIds = [];
        }

        // Via routes are part of the permit location chain, so permits must
        // be rebuilt after the via-route rows have been persisted.
        opStart2 = Date.now();
        await this.routeEngine.rebuildPermitCharges(tx, planId, userId);
        stepStartedAt = this.logItineraryApiTiming({
          api: 'save_basic_info',
          step: 'permit_calculation_after_via_routes',
          startedAt: apiStartedAt,
          stepStartedAt,
          planId,
        });
 console.log('[PERF] rebuildPermitChargesAfterViaRoutes:', Date.now() - opStart2, 'ms');

        opStart2 = Date.now();
        await this.planEngine.updateNoOfRoutes(planId, tx);
        stepStartedAt = this.logItineraryApiTiming({
          api: 'save_basic_info',
          step: 'route_count_update_after_permits',
          startedAt: apiStartedAt,
          stepStartedAt,
          planId,
        });
 console.log('[PERF] updateNoOfRoutes:', Date.now() - opStart2, 'ms');
      }

      if (!shouldRebuildRouteData && vehicleUsageRouteIds.length > 0) {
        await this.routeEngine.rebuildPermitCharges(tx, planId, userId);
      }

      opStart2 = Date.now();
      await this.travellersEngine.rebuildTravellers(
        planId,
        dto.travellers,
        tx,
        userId,
      );
      stepStartedAt = this.logItineraryApiTiming({
        api: 'save_basic_info',
        step: 'traveller_lookup_rebuild',
        startedAt: apiStartedAt,
        stepStartedAt,
        planId,
      });
 console.log('[PERF] rebuildTravellers:', Date.now() - opStart2, 'ms');

      if (shouldRebuildHotelRows && (
        dto.plan.itinerary_preference === 1 ||
        dto.plan.itinerary_preference === 3
      )) {
        opStart2 = Date.now();
        await this.hotelEngine.rebuildPlanHotels(
          planId,
          tx,
          userId,

        );

        const firstHotelRoute = (routes || [])[0] as any;
        const arrivalTimeMatch = String(dto.plan.trip_start_date || '').match(
          /T(\d{2}):(\d{2})(?::(\d{2}))?/,
        );
        const arrivalSeconds = arrivalTimeMatch
          ? (Number(arrivalTimeMatch[1]) * 3600) +
            (Number(arrivalTimeMatch[2]) * 60) +
            Number(arrivalTimeMatch[3] || 0)
          : -1;
        const shouldApplyPreviousDayBilling =
          (Number(dto.plan.itinerary_preference) === 1 ||
            Number(dto.plan.itinerary_preference) === 3) &&
          confirmedPreviousNight &&
          arrivalSeconds >= 3600 &&
          arrivalSeconds < 28800 &&
          Number(firstHotelRoute?.itinerary_route_ID || 0) > 0;

        if (shouldApplyPreviousDayBilling) {
          const firstRouteDate = new Date(firstHotelRoute.itinerary_route_date);
          if (!Number.isNaN(firstRouteDate.getTime())) {
            const actualGuestArrivalAt = new Date(Date.UTC(
              firstRouteDate.getUTCFullYear(),
              firstRouteDate.getUTCMonth(),
              firstRouteDate.getUTCDate(),
              Number(arrivalTimeMatch?.[1] || 0),
              Number(arrivalTimeMatch?.[2] || 0),
              Number(arrivalTimeMatch?.[3] || 0),
            ));
            const previousDayDate = new Date(Date.UTC(
              firstRouteDate.getUTCFullYear(),
              firstRouteDate.getUTCMonth(),
              firstRouteDate.getUTCDate(),
              0,
              0,
              0,
            ));
            previousDayDate.setUTCDate(previousDayDate.getUTCDate() - 1);

            const hotelCheckOutDate = new Date(Date.UTC(
              firstRouteDate.getUTCFullYear(),
              firstRouteDate.getUTCMonth(),
              firstRouteDate.getUTCDate(),
              0,
              0,
              0,
            ));
            hotelCheckOutDate.setUTCDate(hotelCheckOutDate.getUTCDate() + 1);

            const routeLocation = String(
              firstHotelRoute.next_visiting_location ||
              firstHotelRoute.location_name ||
              '',
            ).trim();
            const blockedFromDateIso = previousDayDate.toISOString().slice(0, 10);
            const actualArrivalDateIso = String(dto.plan.trip_start_date).slice(0, 10);
            const actualArrivalTime = arrivalTimeMatch
              ? `${arrivalTimeMatch[1]}:${arrivalTimeMatch[2]}:${arrivalTimeMatch[3] || '00'}`
              : '';
            const earlyCheckInNote =
              `Guest has opted for early morning check-in with extra payment. ` +
              `Room to be blocked from ${blockedFromDateIso}, with actual guest arrival/check-in ` +
              `on ${actualArrivalDateIso} at ${actualArrivalTime}.`;

            await (tx as any).dvi_itinerary_plan_hotel_details.createMany({
              data: [1, 2, 3, 4].map((groupType) => ({
                group_type: groupType,
                itinerary_plan_id: planId,
                itinerary_route_id: Number(firstHotelRoute.itinerary_route_ID),
                itinerary_route_date: previousDayDate,
                itinerary_route_location: routeLocation || null,
                hotel_required: 2,
                hotel_id: 0,
                total_no_of_rooms: 0,
                total_hotel_cost: 0,
                total_hotel_tax_amount: 0,
                createdby: userId,
                createdon: new Date(),
                status: 1,
                deleted: 0,
              })),
            });

            await (tx as any).dvi_itinerary_plan_hotel_details.updateMany({
              where: {
                itinerary_plan_id: planId,
                itinerary_route_id: Number(firstHotelRoute.itinerary_route_ID),
                hotel_required: 1,
                hotel_id: { gt: 0 },
                deleted: 0,
              },
              data: {
                hotel_check_in_date: previousDayDate,
                actual_guest_arrival_at: actualGuestArrivalAt,
                hotel_check_out_date: hotelCheckOutDate,
                early_checkin: 1,
                early_checkin_extra_payment_applicable: 1,
                early_checkin_payment_status: 'EXTRA_PAYMENT_APPLICABLE',
                early_checkin_note: earlyCheckInNote,
                updatedon: new Date(),
              },
            });
          }
        }
           stepStartedAt = this.logItineraryApiTiming({
          api: 'save_basic_info',
          step: 'hotel_details_lookup_rebuild',
          startedAt: apiStartedAt,
          stepStartedAt,
          planId,
        });
        console.log('[PERF] rebuildPlanHotels:', Date.now() - opStart2, 'ms');
      }

      // A start-time-only edit must not rebuild the selected hotel rows.
      // Only sync previous-day early-check-in billing markers/details.
      if (
        (itineraryStartTimeChanged || earlyArrivalChanged) &&
        !shouldRebuildHotelRows &&
        (
          Number(dto.plan.itinerary_preference) === 1 ||
          Number(dto.plan.itinerary_preference) === 3
        )
      ) {
        const firstHotelRoute = (routes || [])[0] as any;
        const firstHotelRouteId = Number(
          firstHotelRoute?.itinerary_route_ID || 0,
        );

        const requestedStartTime = normalizeWallClockTime(
          dto.plan.trip_start_date,
        );

        if (firstHotelRouteId > 0 && requestedStartTime) {
          const [arrivalHour, arrivalMinute, arrivalSecond] =
            requestedStartTime.split(':').map((value) => Number(value || 0));

          const arrivalSeconds =
            (arrivalHour * 3600) +
            (arrivalMinute * 60) +
            arrivalSecond;

          const existingMarkerRows =
            await (tx as any).dvi_itinerary_plan_hotel_details.findMany({
              where: {
                itinerary_plan_id: planId,
                itinerary_route_id: firstHotelRouteId,
                hotel_required: 2,
                hotel_id: 0,
                deleted: 0,
              },
              select: {
                group_type: true,
                itinerary_route_date: true,
                itinerary_route_location: true,
              },
            });

          const shouldApplyPreviousDayBilling =
            confirmedPreviousNight &&
            arrivalSeconds >= 3600 &&
            arrivalSeconds < 28800;

          if (shouldApplyPreviousDayBilling) {
            const firstRouteDate = new Date(
              firstHotelRoute.itinerary_route_date,
            );

            if (!Number.isNaN(firstRouteDate.getTime())) {
              const actualGuestArrivalAt = new Date(Date.UTC(
                firstRouteDate.getUTCFullYear(),
                firstRouteDate.getUTCMonth(),
                firstRouteDate.getUTCDate(),
                arrivalHour,
                arrivalMinute,
                arrivalSecond,
              ));

              const previousDayDate = new Date(Date.UTC(
                firstRouteDate.getUTCFullYear(),
                firstRouteDate.getUTCMonth(),
                firstRouteDate.getUTCDate(),
                0,
                0,
                0,
              ));
              previousDayDate.setUTCDate(
                previousDayDate.getUTCDate() - 1,
              );

              const hotelCheckOutDate = new Date(Date.UTC(
                firstRouteDate.getUTCFullYear(),
                firstRouteDate.getUTCMonth(),
                firstRouteDate.getUTCDate(),
                0,
                0,
                0,
              ));
              hotelCheckOutDate.setUTCDate(
                hotelCheckOutDate.getUTCDate() + 1,
              );

              const routeLocation = String(
                firstHotelRoute.next_visiting_location ||
                firstHotelRoute.location_name ||
                '',
              ).trim();

              const expectedDateIso =
                previousDayDate.toISOString().slice(0, 10);

              const expectedGroups = new Set([1, 2, 3, 4]);

              const markersAlreadyUpToDate =
                existingMarkerRows.length === 4 &&
                existingMarkerRows.every((row: any) => {
                  const rowDateIso = new Date(
                    row.itinerary_route_date,
                  ).toISOString().slice(0, 10);

                  const rowGroup = Number(row.group_type || 0);
                  const rowLocation = String(
                    row.itinerary_route_location || '',
                  ).trim();

                  return (
                    expectedGroups.has(rowGroup) &&
                    rowDateIso === expectedDateIso &&
                    rowLocation === routeLocation
                  );
                });

              if (!markersAlreadyUpToDate) {
                if (existingMarkerRows.length > 0) {
                  await (tx as any).dvi_itinerary_plan_hotel_details.deleteMany({
                    where: {
                      itinerary_plan_id: planId,
                      itinerary_route_id: firstHotelRouteId,
                      hotel_required: 2,
                      hotel_id: 0,
                      deleted: 0,
                    },
                  });
                }

                await (tx as any).dvi_itinerary_plan_hotel_details.createMany({
                  data: [1, 2, 3, 4].map((groupType) => ({
                    group_type: groupType,
                    itinerary_plan_id: planId,
                    itinerary_route_id: firstHotelRouteId,
                    itinerary_route_date: previousDayDate,
                    itinerary_route_location: routeLocation || null,
                    hotel_required: 2,
                    hotel_id: 0,
                    total_no_of_rooms: 0,
                    total_hotel_cost: 0,
                    total_hotel_tax_amount: 0,
                    createdby: userId,
                    createdon: new Date(),
                    status: 1,
                    deleted: 0,
                  })),
                });
              }

              const actualArrivalDateIso =
                actualGuestArrivalAt.toISOString().slice(0, 10);

              const earlyCheckInNote =
                `Guest has opted for early morning check-in with extra payment. ` +
                `Room to be blocked from ${expectedDateIso}, with actual guest arrival/check-in ` +
                `on ${actualArrivalDateIso} at ${requestedStartTime}.`;

              await (tx as any).dvi_itinerary_plan_hotel_details.updateMany({
                where: {
                  itinerary_plan_id: planId,
                  itinerary_route_id: firstHotelRouteId,
                  hotel_required: 1,
                  hotel_id: { gt: 0 },
                  deleted: 0,
                },
                data: {
                  hotel_check_in_date: previousDayDate,
                  actual_guest_arrival_at: actualGuestArrivalAt,
                  hotel_check_out_date: hotelCheckOutDate,
                  early_checkin: 1,
                  early_checkin_extra_payment_applicable: 1,
                  early_checkin_payment_status:
                    'EXTRA_PAYMENT_APPLICABLE',
                  early_checkin_note: earlyCheckInNote,
                  updatedon: new Date(),
                },
              });
            }
          } else {
            // "No, keep same-day", or the new start time is outside the
            // early-arrival window: remove any old previous-day billing state.
            if (existingMarkerRows.length > 0) {
              await (tx as any).dvi_itinerary_plan_hotel_details.deleteMany({
                where: {
                  itinerary_plan_id: planId,
                  itinerary_route_id: firstHotelRouteId,
                  hotel_required: 2,
                  hotel_id: 0,
                  deleted: 0,
                },
              });
            }

            await (tx as any).dvi_itinerary_plan_hotel_details.updateMany({
              where: {
                itinerary_plan_id: planId,
                itinerary_route_id: firstHotelRouteId,
                hotel_required: 1,
                hotel_id: { gt: 0 },
                deleted: 0,
              },
              data: {
                hotel_check_in_date: null,
                actual_guest_arrival_at: null,
                hotel_check_out_date: null,
                early_checkin: 0,
                early_checkin_extra_payment_applicable: 0,
                early_checkin_payment_status: null,
                early_checkin_note: null,
                updatedon: new Date(),
              },
            });
          }
        }
      }

      opStart2 = Date.now();

      const acceptedVisits = generation?.recordReasons ? new Map<string,string>() : undefined;
      // A retimed endpoint may also have an Explore toggle. Rebuild once in trip
      // order, then evaluate the union in one coordinated optimization.
      const scopedIds = scopedEdit ? editedRouteIds(routes, exploreRouteIds, retimedRouteIds) : undefined;
      if (scopedIds) {
        await assertNoBookings(scopedIds);
        // Only base rebuilds need a parking refresh. The optimizer writes its
        // changed routes atomically, including any moves within the stay.
        hotspotBuild.parkingRouteIds = scopedIds;
      }
      const rebuildScopes = scopedIds ?? [undefined];
      let airportPickupWarnings: string[] = [];
      const pickupRoutes = new Set<number>();
      // When availability will replace provisional hotels, the verified retry
      // adjusts the pickup using the final selected property before responding.
      const refreshHotelSelectionAfterSave = hotelGeneration && hotelsRequired && Number(dto.plan.no_of_nights) > 0 &&
        (!isPlanUpdate || reasons.length > 0 || houseboatPreferenceRouteIds.length > 0);
      let generationFallback: GenerationFallback | undefined;
      if (shouldRebuildTimeline && Number(dto.plan.itinerary_preference) !== 1) {
        hotspotBuild.osrmRouteCache = new TimelineOsrmRouteCache(tx.dvi_osrm_route_cache);
        for (const scopeToRouteId of rebuildScopes) {
          const freshExplore = scopeToRouteId !== undefined && exploreRouteIds.has(scopeToRouteId);
          const rerunDepartureAutoAdd = scopeToRouteId !== undefined && scopeToRouteId === retimedDepartureRouteId;
          const rebuild = await this.hotspotEngine.rebuildRouteHotspots(
            tx,
            planId,
            freshExplore ? existingHotspotsWithDates.filter(row =>
              row.itinerary_route_ID !== scopeToRouteId || row.hotspot_plan_own_way === 1,
            ) : existingHotspotsWithDates,
            {
              osrmRouteCache: hotspotBuild.osrmRouteCache,
              acceptedVisits,
              scopeToRouteId,
              allowAirportPickupWarnings: true,
              adjustLateAirportPickup: !refreshHotelSelectionAfterSave,
              ...(freshExplore || rerunDepartureAutoAdd ? { preserveExistingHotspots: false } : {}),
              ...(rerunDepartureAutoAdd ? { allowScopedSameCityFallback: true } : {}),
            },
          ).catch((error: unknown) => {
            const lastSavedQuoteId = String(previousRoutePlan?.itinerary_quote_ID ?? '').trim();
            if (!(error instanceof ItineraryLunchConflict) || !isPlanUpdate || !lastSavedQuoteId ||
              previousRoutePlan.deleted !== 0 || previousRoutePlan.status !== 1 || previousRoutePlan.quotation_status !== 0) {
              throw error;
            }
            throw new ItineraryLunchConflict(error.message, { planId: existingPlanId, quoteId: lastSavedQuoteId });
          });
          // The next scoped build must reserve the newly generated visits, not
          // the stale pre-edit selection, when excluding stops used elsewhere.
          if (scopeToRouteId !== rebuildScopes.at(-1)) {
            existingHotspotsWithDates = (await loadBasicInfoHotspotSnapshot(tx, planId, preserveManualRouteIds))
              .map(row => ({ ...row, route_date: oldRouteDateMap.get(row.itinerary_route_ID) }));
          }
          if (rebuild.adjustedAirportPickupRouteId) pickupRoutes.add(rebuild.adjustedAirportPickupRouteId);
          for (const warning of rebuild.warnings) {
            if (warning.code !== 'AIRPORT_PICKUP_WARNING') continue;
            airportPickupWarnings.push(warning.message);
            pickupRoutes.add(warning.routeId ?? routes.at(-1)?.itinerary_route_ID);
          }
        }
        const cleanedManualVisitCount = await finalizeRebuiltHotspotVisits(
          tx,
          planId,
          rebuildingManualDays,
          preserveManualRouteIds,
        );
        await assertManualHotspotsPreserved(tx, planId, preserveManualRouteIds, expectedManualHotspots);
        if (cleanedManualVisitCount !== undefined) {
          console.log('[RebuildManualCleanup][afterRebuild]', {
            planId,
            requestType: normalizedRequestType,
            updatedRows: cleanedManualVisitCount,
          });
        }
      }
      if (generation && shouldRebuildTimeline && !viaSelectionChanged && !vehicleUsageRouteIds.length &&
          !houseboatPreferenceRouteIds.length) {
        const affected = scopedIds ? await retimedGenerationDays(tx, planId, routes, retimedRouteIds, before, exploreRouteIds)
          : generationDays(routes);
        const allowed = editableGenerationDays(routes,affected,before,pickupRoutes);
        const { recordReasons } = generation;
        // New transport rows are created after the base save. Like hotel endpoints,
        // they must exist before evaluating the shortlist and recording decisions.
        const awaitVehicle = !isPlanUpdate || vehicleSelectionChanged || shouldRebuildRouteData;
        const awaitHotel = hotelsRequired && Number(dto.plan.no_of_nights) > 0 && (!isPlanUpdate || reasons.length > 0);
        if (hotelGeneration && allowed.length && (awaitHotel || awaitVehicle)) {
          let expected = await generationKey(tx, planId);
          const assertCurrent = async (currentTx: Prisma.TransactionClient) => {
            if (expected !== await generationKey(currentTx, planId)) {
              throw new ConflictException('The itinerary changed during route preparation. Reopen it before optimizing.');
            }
          };
          if (airportPickupWarnings.length) hotelGeneration.pickupGuard = {
            assertCurrent,
            capture: async currentTx => {
              const verified = await generationKey(currentTx, planId);
              return () => { expected = verified; };
            },
          };
          hotelGeneration.skipTemplate = hasNoVehicle;
          hotelGeneration.finish = () => this.prisma.$transaction(async finalTx => {
            await finalTx.$queryRaw`SELECT itinerary_plan_ID FROM dvi_itinerary_plan_details WHERE itinerary_plan_ID = ${planId} FOR UPDATE`;
            await assertCurrent(finalTx);
            let changed = false;
            let fallback: GenerationFallback | undefined;
            const strategy = await applyGeneration(finalTx, planId, userId, allowed, routes, before,
              recordReasons, Date.now(), this.logger, () => { changed = true; }, acceptedVisits, reason => { fallback = reason; });
            await assertManualHotspotsPreserved(finalTx, planId, preserveManualRouteIds, expectedManualHotspots);
            await this.routeVehicleRestrictions.assertPersistedPlan(planId, 'create-itinerary-timeline', finalTx);
            return { strategy, changed, fallback };
          }, { timeout: 120000, maxWait: 20000 });
        } else {
          generationStrategy = await applyGeneration(tx, planId, userId, allowed, routes, before,
            recordReasons, txStart, this.logger, undefined, acceptedVisits, reason => {
              generationFallback = reason;
              itineraryReviewWarnings.push(reason.message);
            });
        }
        await assertManualHotspotsPreserved(tx, planId, preserveManualRouteIds, expectedManualHotspots);
      }
      await this.routeVehicleRestrictions.assertPersistedPlan(planId, 'create-itinerary-timeline', tx);
      stepStartedAt = this.logItineraryApiTiming({
        api: 'save_basic_info',
        step: 'hotspot_details_lookup_rebuild',
        startedAt: apiStartedAt,
        stepStartedAt,
        planId,
      });
 console.log('[PERF] rebuildRouteHotspots:', Date.now() - opStart2, 'ms');

      opStart2 = Date.now();
      const planRow = await (tx as any).dvi_itinerary_plan_details.findUnique({
        where: { itinerary_plan_ID: planId },
        select: { itinerary_quote_ID: true },
      });
      stepStartedAt = this.logItineraryApiTiming({
        api: 'save_basic_info',
        step: 'transaction_rebuild_complete',
        startedAt: apiStartedAt,
        stepStartedAt,
        planId,
        quoteId: String(planRow?.itinerary_quote_ID || ''),
      });
 console.log('[PERF] getPlanRow:', Date.now() - opStart2, 'ms');
 console.log('[PERF] TOTAL TRANSACTION:', Date.now() - txStart, 'ms');

 return {
  planId,
  quoteId: planRow?.itinerary_quote_ID,
  generationStrategy,
  ...(generationFallback && { generationFallback }),
  itineraryReviewWarnings,
  ...(airportPickupWarnings.length > 0 ? { airportPickupWarnings } : {}),
   revisionCreated: Boolean(revision),
  routeIds: routes.map((r: any) => r.itinerary_route_ID),
  routeChanged,
  houseboatPreferenceRouteIds,
  vehicleUsageRouteIds,
  viaSelectionChanged,
  exploreDestinationChanged: Boolean(exploreDestinationEdits),
  vehicleSelectionChanged,
  roomCountChanged,
  occupancyChanged,
  mealPlanChanged,
  hotelCategoryChanged,
  earlyArrivalChanged,
  message:
    "Plan created/updated with routes, travellers, hotspots, and hotels.",
};
 }, { timeout: 120000, maxWait: 20000 }); // Increased to 120s while we optimize further

    if (result.revisionCreated) pendingRevisionPlanId = result.planId;

    if (hotspotBuild.osrmRouteCache) {
      // Write reusable routes after the itinerary transaction releases its locks.
      await hotspotBuild.osrmRouteCache.persist(this.prisma.dvi_osrm_route_cache);
      console.log(`[OSRM_ROUTE_CACHE] ${JSON.stringify({
        planId: result.planId,
        ...hotspotBuild.osrmRouteCache.metrics,
      })}`);
    }

 // Rebuild parking charges AFTER routes and hotspots
    createPlanStage = 'post_transaction_parking_rebuild';
    let postStart = Date.now();
    try {
      await this.hotspotEngine.rebuildParkingCharges(result.planId, userId, hotspotBuild.parkingRouteIds);
      stepStartedAt = this.logItineraryApiTiming({
        api: 'save_basic_info',
        step: 'parking_calculation',
        startedAt: apiStartedAt,
        stepStartedAt,
        planId: result.planId,
        quoteId: String(result?.quoteId || ''),
      });
 console.log('[PERF] rebuildParkingCharges:', Date.now() - postStart, 'ms');
    } catch (parkingError: any) {
 console.error('[ItinerariesService] rebuildParkingCharges failed (continuing createPlan response):', {
        planId: result.planId,
        message: String(parkingError?.message || parkingError || 'Unknown parking rebuild error'),
      });
    }

    const shouldBuildVehicles =
      Number(dto?.plan?.itinerary_preference || 0) === 2 ||
      Number(dto?.plan?.itinerary_preference || 0) === 3;
const shouldRebuildVehicleRates = shouldBuildVehicles && (
  !isPlanUpdate ||
  result.routeChanged ||
  itineraryStartTimeChanged ||
  itineraryEndTimeChanged ||
  result.vehicleSelectionChanged ||
  (result.houseboatPreferenceRouteIds?.length ?? 0) > 0 ||
  (result.vehicleUsageRouteIds?.length ?? 0) > 0 ||
  result.viaSelectionChanged ||
  result.exploreDestinationChanged
);

    if (shouldRebuildVehicleRates) {
      createPlanStage = 'post_transaction_vehicle_build_sync';
      const buildRunId = this.vehicleBuildService.createBuildRunId(result.planId);
      await this.vehicleBuildService.startRecord(result.planId, buildRunId, userId);
      try {
        await this.vehicleBuildService.buildVehiclesSynchronously(
          result.planId,
          Array.isArray(dto.vehicles) ? dto.vehicles : [],
          userId,
          result?.quoteId ? String(result.quoteId) : undefined,
          { buildRunId },
        );
      } catch (error) {
        // The transaction above committed. Return the saved identity instead of
        // making the client guess whether another POST would create a duplicate.
        // Keep existing revision and Smart Booking route-family recovery semantics.
        const plan = dto.plan as any;
        const quoteId = String(result.quoteId ?? '').trim();
        if (result.revisionCreated || plan?.route_variant_index || plan?.route_family_base_quote_id || !result.planId || !quoteId) throw error;
        throw new UnprocessableEntityException({
          message: 'Itinerary saved, but vehicle pricing could not be completed.',
          planId: result.planId,
          quoteId,
          creationStatus: 'PARTIAL',
          code: 'VEHICLE_BUILD_FAILED',
          itineraryReviewWarnings: result.itineraryReviewWarnings,
          airportPickupWarnings: result.airportPickupWarnings,
          vehicleBuild: { status: 'FAILED', message: 'Vehicle pricing could not be completed. Review availability and retry pricing on the saved itinerary.', buildRunId },
        });
      }
      stepStartedAt = this.logItineraryApiTiming({
        api: 'save_basic_info',
        step: 'vehicle_details_lookup_and_sync_build',
        startedAt: apiStartedAt,
        stepStartedAt,
        planId: result.planId,
        quoteId: String(result?.quoteId || ''),
      });
    }

    // The cross-day optimizer is not selection-aware: running it AFTER the
    // exact-set assertion can silently delete a chosen visit. Skip it whenever
    // a day has explicit Via choices; the transactional scheduler is authoritative.
    const protectedViaDays = await this.prisma.dvi_itinerary_route_details.findMany({
      where: { itinerary_plan_ID: result.planId, deleted: 0, status: 1 },
      select: { via_selected_hotspot_ids: true },
    });
    const hasProtectedViaChoices = protectedViaDays.some(day =>
      normaliseViaSelectedHotspotIds(day.via_selected_hotspot_ids).length > 0);
    if (!result.generationStrategy && isFullBasicInfoRebuildType && !hasNoVehicle && !hasProtectedViaChoices) {
      createPlanStage = 'post_transaction_cross_day_optimizer';
      try {
        await this.applySameCityCrossDayOptimizerAfterSave(
          result.planId,
          String(result?.quoteId || ''),
        );
      } catch (optimizerError) {
 console.error('[ItinerariesService] same-city cross-day optimizer failed (continuing createPlan response):', {
          planId: result.planId,
          message: String((optimizerError as any)?.message || optimizerError || 'Unknown optimizer error'),
        });
      }
    }

 // Step 10: Persist a reusable template snapshot for this itinerary shape.
    createPlanStage = 'post_transaction_template_snapshot';
    try {
      if (!hasNoVehicle && !hotelGeneration?.finish) await this.saveReusableTemplateFromPlan(result.planId, userId);
    } catch (templateError) {
 console.error('[ItinerariesService] Failed to persist reusable template:', templateError);
    }
    stepStartedAt = this.logItineraryApiTiming({
      api: 'save_basic_info',
      step: 'final_response_mapping',
      startedAt: apiStartedAt,
      stepStartedAt,
      planId: result.planId,
      quoteId: String(result?.quoteId || ''),
    });

 console.log('[PERF] TOTAL createPlan:', Date.now() - perfStart, 'ms');

    const parsedRouteFamilyQuote = this.parseRouteFamilyQuote(String(result?.quoteId || ''));

    return {
      ...result,
      routeFamilyBaseQuoteId: parsedRouteFamilyQuote?.baseQuoteId ?? null,
      routeVariantIndex: parsedRouteFamilyQuote?.routeVariantIndex ?? null,
      vehicleBuildStatus: shouldBuildVehicles ? 'READY' : undefined,
    };
    } catch (error: any) {
      if (pendingRevisionPlanId) {
        await this.prisma.dvi_itinerary_quote_revision.updateMany({
          where: { plan_id: pendingRevisionPlanId, status: 'PENDING' }, data: { status: 'FAILED' },
        });
        throw new ConflictException('The revision could not finish saving. Retry the same edit to resume it.');
      }
      const message = String(error?.message || error || 'Unknown createPlan failure');
      this.logger.error('createPlan failed', {
        stage: createPlanStage,
        message,
        errorName: error?.name,
        planId: Number((dto as any)?.plan?.itinerary_plan_id || 0) || undefined,
        quoteId: (dto as any)?.plan?.itinerary_quote_ID
          ? String((dto as any).plan.itinerary_quote_ID)
          : undefined,
        providerStatus: error?.response?.data?.Status,
        providerMessage: error?.response?.data?.Message,
        stack: error?.stack,
      });
      if (error instanceof BadRequestException || error instanceof NotFoundException || error instanceof ConflictException || error instanceof UnprocessableEntityException) {
        throw error;
      }

      throw new InternalServerErrorException('Internal server error');
    }
  }

  async saveReusableTemplate(data: { planId: number; templateName?: string }, userId: number) {
    const planId = Number(data?.planId || 0);
    if (!planId) {
      throw new BadRequestException('planId is required');
    }

    return this.saveReusableTemplateFromPlan(planId, userId, data?.templateName);
  }

  async getReusableTemplateMatch(
    sourceLocation: string,
    destinationLocation: string,
    dayCount: number,
    scope?: string,
  ) {
    const source = String(sourceLocation || '').trim();
    const destination = String(destinationLocation || '').trim();
    const days = Number(dayCount || 0);
    const templateScope = String(scope || 'full').trim().toLowerCase();

    if (!source || !destination || !days) {
      throw new BadRequestException('sourceLocation, destinationLocation, and dayCount are required');
    }

    await this.ensureReusableTemplateTable();

    const rows = await this.prisma.$queryRawUnsafe<any[]>(
      `
      SELECT
        template_id,
        source_location,
        destination_location,
        day_count,
        template_name,
        template_payload,
        metadata_payload,
        created_from_plan_id,
        createdon
      FROM dvi_itinerary_reusable_templates
      WHERE deleted = 0
        AND status = 1
        AND LOWER(TRIM(source_location)) = LOWER(TRIM(?))
        AND LOWER(TRIM(destination_location)) = LOWER(TRIM(?))
        AND day_count = ?
      ORDER BY template_id DESC
      LIMIT 1
      `,
      source,
      destination,
      days,
    );

    if (!rows.length) {
      return {
        found: false,
        sourceLocation: source,
        destinationLocation: destination,
        dayCount: days,
      };
    }

    const row = rows[0];
    const fullTemplate: any = this.parseJsonSafely(row.template_payload);
    const routeOnlyTemplate = {
      routes: Array.isArray(fullTemplate?.routes) ? fullTemplate.routes : [],
    };

    return {
      found: true,
      templateId: Number(row.template_id),
      sourceLocation: row.source_location,
      destinationLocation: row.destination_location,
      dayCount: Number(row.day_count),
      templateName: row.template_name,
      createdFromPlanId: row.created_from_plan_id ? Number(row.created_from_plan_id) : null,
      createdOn: row.createdon,
      metadata: this.parseJsonSafely(row.metadata_payload),
      template: templateScope === 'routes' ? routeOnlyTemplate : fullTemplate,
    };
  }

  private async saveReusableTemplateFromPlan(
    planId: number,
    userId: number,
    templateName?: string,
  ) {
    const snapshot = await this.buildReusableTemplateSnapshot(planId);

    const sourceLocation = String(snapshot.plan?.arrival_location || '').trim();
    const destinationLocation = String(snapshot.plan?.departure_location || '').trim();
    const dayCount = Number(snapshot.plan?.no_of_days || snapshot.routes.length || 0);

    if (!sourceLocation || !destinationLocation || !dayCount) {
      throw new BadRequestException('Unable to build reusable template: missing source/destination/day_count');
    }

    await this.ensureReusableTemplateTable();

    const payload = {
      plan: snapshot.plan,
      routes: snapshot.routes,
      vehicles: snapshot.vehicles,
      hotspots: snapshot.hotspots,
      manual_hotspots: snapshot.manualHotspots,
      activities: snapshot.activities,
    };

    const metadata = {
      itinerary_type: snapshot.plan?.itinerary_type ?? null,
      itinerary_preference: snapshot.plan?.itinerary_preference ?? null,
      preferred_hotel_category: snapshot.plan?.preferred_hotel_category ?? null,
      hotel_facilities: snapshot.plan?.hotel_facilities ?? null,
      entry_ticket_required: snapshot.plan?.entry_ticket_required ?? null,
      guide_for_itinerary: snapshot.plan?.guide_for_itinerary ?? null,
      nationality: snapshot.plan?.nationality ?? null,
      food_type: snapshot.plan?.food_type ?? null,
      source_location: sourceLocation,
      destination_location: destinationLocation,
      day_count: dayCount,
    };

    const resolvedTemplateName = String(templateName || '').trim() ||
      `${sourceLocation} to ${destinationLocation} (${dayCount}D)`;

    await this.prisma.$executeRawUnsafe(
      `
      INSERT INTO dvi_itinerary_reusable_templates
      (
        source_location,
        destination_location,
        day_count,
        template_name,
        template_payload,
        metadata_payload,
        created_from_plan_id,
        createdby,
        createdon,
        updatedon,
        status,
        deleted
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW(), 1, 0)
      `,
      sourceLocation,
      destinationLocation,
      dayCount,
      resolvedTemplateName,
      JSON.stringify(payload),
      JSON.stringify(metadata),
      Number(planId),
      Number(userId || 1),
    );

    const inserted = await this.prisma.$queryRawUnsafe<any[]>(
      'SELECT LAST_INSERT_ID() AS template_id',
    );

    return {
      success: true,
      templateId: Number(inserted?.[0]?.template_id || 0),
      sourceLocation,
      destinationLocation,
      dayCount,
      templateName: resolvedTemplateName,
    };
  }

  private async buildReusableTemplateSnapshot(planId: number) {
    const editData = await this.getPlanForEdit(planId);

    const hotspots = await (this.prisma as any).dvi_itinerary_route_hotspot_details.findMany({
      where: {
        itinerary_plan_ID: Number(planId),
        item_type: 4,
        deleted: 0,
      },
      orderBy: [
        { itinerary_route_ID: 'asc' },
        { hotspot_order: 'asc' },
      ],
    });

    const activities = await (this.prisma as any).dvi_itinerary_route_activity_details.findMany({
      where: {
        itinerary_plan_ID: Number(planId),
        deleted: 0,
      },
      orderBy: [
        { itinerary_route_ID: 'asc' },
        { route_hotspot_ID: 'asc' },
        { activity_order: 'asc' },
      ],
    });

    const manualHotspots = hotspots.filter((h: any) => Number(h.hotspot_plan_own_way || 0) === 1);

    return {
      plan: editData.plan,
      routes: editData.routes,
      vehicles: editData.vehicles,
      hotspots,
      manualHotspots,
      activities,
    };
  }

  private async ensureReusableTemplateTable() {
    await this.prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS dvi_itinerary_reusable_templates (
        template_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        source_location VARCHAR(255) NOT NULL,
        destination_location VARCHAR(255) NOT NULL,
        day_count INT NOT NULL,
        template_name VARCHAR(255) NULL,
        template_payload LONGTEXT NOT NULL,
        metadata_payload LONGTEXT NULL,
        created_from_plan_id INT NULL,
        createdby INT NOT NULL DEFAULT 1,
        createdon DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updatedon DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        status TINYINT NOT NULL DEFAULT 1,
        deleted TINYINT NOT NULL DEFAULT 0,
        PRIMARY KEY (template_id),
        KEY idx_template_match (source_location, destination_location, day_count, deleted, status)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);
  }

  private parseJsonSafely(raw: unknown) {
    if (raw === null || raw === undefined) return null;
    if (typeof raw === 'object') return raw;
    if (typeof raw !== 'string') return null;

    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }
}
