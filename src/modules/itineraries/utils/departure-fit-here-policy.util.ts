// Narrow Fit Here policy for a same-day, final airport transfer.
import { ConflictException } from '@nestjs/common';
import { TimelineRouteDirectionService, type RoadPoint } from '../engines/helpers/timeline-route-direction.service';
import { bufferedRoadMinutes } from '../services/arrival-time-policy';

export const isTerminalReturn = (row: any): boolean =>
  Number(row?.item_type ?? row?.itemType) === 7 || String(row?.type || '').toLowerCase() === 'return' || row?.isDepartureTerminalTransfer === true;

export const isGeneratedLeisure = (row: any): boolean =>
  Number(row?.item_type) === 3 && Number(row?.allow_break_hours) === 1 &&
  Number(row?.allow_via_route || 0) !== 1 &&
  [row?.via_location_name, row?.text, row?.name, row?.location].some(
    label => String(label || '').trim().toLowerCase() === 'leisure / shopping time',
  );

export const isEmptyDepartureLeisureTimeline = (rows: any[]): boolean =>
  Array.isArray(rows) && rows.length === 2 &&
  isGeneratedLeisure(rows[0]) && isTerminalReturn(rows[1]);

export function airportFitError(message: string): never {
  throw new ConflictException({ success: false, inserted: false, canConfirm: false,
    code: 'AIRPORT_FIT_HERE_INVALID', message });
}

// Prisma TIME values use UTC; reject unknown/overnight values rather than guessing.
export function airportClockMinutes(value: unknown): number | null {
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.getUTCHours() * 60 + value.getUTCMinutes() : null;
  }
  const text = String(value ?? '').trim();
  const match = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(text);
  if (match) {
    const h = Number(match[1]), m = Number(match[2]);
    return h < 24 && m < 60 ? h * 60 + m : null;
  }
  if (/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(text)) {
    return airportClockMinutes(new Date(text));
  }
  return null;
}

/** A direct transfer without leisure stores its measured drive and airport buffer. */
export function isStandaloneDirectAirportTransfer(rows: readonly {
  item_type?: number | string | null;
  hotspot_traveling_time?: Date | string | null;
  itinerary_travel_type_buffer_time?: Date | string | null;
}[]): boolean {
  const [transfer] = rows;
  if (rows.length !== 1 || Number(transfer.item_type) !== 7) return false;
  const roadMinutes = airportClockMinutes(transfer.hotspot_traveling_time);
  const bufferMinutes = airportClockMinutes(transfer.itinerary_travel_type_buffer_time);
  return roadMinutes !== null && roadMinutes > 0 &&
    bufferMinutes === bufferedRoadMinutes(roadMinutes, true) - roadMinutes;
}

export function airportRowMinutes(row: any, end = false): number | null {
  const field = end ? row?.hotspot_end_time : row?.hotspot_start_time;
  const range = String(row?.timeRange || row?.visitTime || '').trim();
  if (range) {
    const parts = range.split(/\s*[-–—]\s*/);
    if (parts.length === 2) {
      const text = parts[end ? 1 : 0].trim();
      const match = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec(text);
      if (match) {
        const h = Number(match[1]), m = Number(match[2]);
        if (h >= 1 && h <= 12 && m < 60) return (h % 12 + (match[3].toUpperCase() === 'PM' ? 12 : 0)) * 60 + m;
      }
      const parsed = airportClockMinutes(text);
      if (parsed !== null) return parsed;
    }
  }
  return airportClockMinutes(field);
}

const labelKey = (x: unknown) => String(x ?? '').split('|')[0].trim().toLowerCase().replace(/\s+/g, ' ');
export type AirportFitContext = { source: string; destination: string; start: number; deadline: number };

export async function loadAirportFitContext(tx: any, planId: number, routeId: number): Promise<AirportFitContext | null> {
  const route = await tx.dvi_itinerary_route_details.findFirst({
    where: { itinerary_plan_ID: planId, itinerary_route_ID: routeId, deleted: 0 },
    select: { location_name: true, next_visiting_location: true, route_start_time: true, route_end_time: true },
  });
  if (!route || !/\bairport\b/i.test(String(route.next_visiting_location || ''))) return null;
  const plan = await tx.dvi_itinerary_plan_details.findFirst({
    where: { itinerary_plan_ID: planId, deleted: 0 },
    select: { departure_type: true, departure_location: true, trip_end_date_and_time: true },
  });
  if (Number(plan?.departure_type) !== 1) return null;
  const last = await tx.dvi_itinerary_route_details.findFirst({
    where: { itinerary_plan_ID: planId, deleted: 0 },
    orderBy: [{ itinerary_route_date: 'desc' }, { itinerary_route_ID: 'desc' }],
    select: { itinerary_route_ID: true },
  });
  if (Number(last?.itinerary_route_ID) !== routeId) return null;
  const start = airportClockMinutes(route.route_start_time);
  const end = airportClockMinutes(route.route_end_time);
  const flight = airportClockMinutes(plan.trip_end_date_and_time);
  const source = String(route.location_name || '').split('|')[0].trim();
  const destination = String(route.next_visiting_location || '').split('|')[0].trim();
  if (!source || !destination || labelKey(destination) !== labelKey(plan.departure_location) ||
      start === null || end === null || flight === null || Math.min(end, flight - 120) <= start) {
    airportFitError('Cannot verify the original airport reporting deadline or route endpoints. Rebuild the departure route first.');
  }
  return { source, destination, start, deadline: Math.min(end, flight - 120) };
}

// The special single-visit correction owns only the original leisure/return pair.
// Inspect the saved rows before loading airport-specific timing rules; the
// standard Fit Here path must remain available on already scheduled days.
export async function loadTransferOnlyAirportFitContext(
  tx: any, planId: number, routeId: number, savedRows: any[],
): Promise<AirportFitContext | null> {
  if (!isEmptyDepartureLeisureTimeline(savedRows)) return null;
  return loadAirportFitContext(tx, planId, routeId);
}

// One eligibility policy shared by details, preview and confirmation.
// The terminal arrival is the saved reporting time, not the flight time.
export function resolveAirportLeisureWindow(rows: any[], ctx: AirportFitContext | null): { start: number; deadline: number } | null {
  if (!ctx || !isEmptyDepartureLeisureTimeline(rows)) return null;
  const start = airportRowMinutes(rows[0]);
  const oldArrival = airportRowMinutes(rows[1], true);
  if (start == null || oldArrival == null || start < ctx.start || oldArrival > ctx.deadline) return null;
  const deadline = Math.min(ctx.deadline, oldArrival);
  return deadline > start ? { start, deadline } : null;
}

export async function canOfferAirportLeisureFitHere(tx: any, planId: number, routeId: number, savedRows: any[]): Promise<boolean> {
  if (!isEmptyDepartureLeisureTimeline(savedRows)) return false;
  try {
    const ctx = await loadTransferOnlyAirportFitContext(tx, planId, routeId, savedRows);
    return resolveAirportLeisureWindow(savedRows, ctx) !== null;
  } catch (error) {
    // Invalid airport context is ineligible, not a failure of itinerary details.
    if (error instanceof ConflictException) return false;
    throw error;
  }
}

export function positiveRoadLeg(leg: any): { km: number; minutes: number } {
  const km = Number(leg?.distanceKm), minutes = Math.ceil(Number(leg?.durationMin));
  if (leg?.distanceKm == null || !Number.isFinite(km) || km <= 0 || !Number.isFinite(minutes) || minutes <= 0) {
    airportFitError('Cannot verify the required road transfer. No hotspot has been saved.');
  }
  return { km, minutes };
}

export function assertAirportFitTimeline(
  rows: any[], ctx: AirportFitContext, parseStart: (row: any) => number | null,
  parseEnd: (row: any) => number | null,
): void {
  if (!Array.isArray(rows) || !rows.length) airportFitError('Missing airport timeline.');
  const terminals = rows.filter(isTerminalReturn);
  if (terminals.length !== 1 || rows[rows.length - 1] !== terminals[0]) {
    airportFitError('The airport transfer must occur exactly once, after all sightseeing.');
  }
  const terminal = terminals[0];
  if (labelKey(terminal.toName || terminal.to || terminal.displayToName) !== labelKey(ctx.destination)) {
    airportFitError('The original airport destination must be preserved.');
  }
  let cursor = ctx.start, totalKm = 0;
  for (const row of rows) {
    const type = String(row?.type || '').toLowerCase();
    if (Number(row?.item_type) === 6 || Number(row?.item_type) === 5 || type === 'hotel' || type === 'checkin') {
      airportFitError('A departure itinerary cannot contain a generated hotel transfer or check-in.');
    }
    const start = parseStart(row), end = parseEnd(row);
    if (start == null || end == null || !Number.isFinite(start) || !Number.isFinite(end) || start < cursor || end <= start || end > ctx.deadline) {
      airportFitError('The proposed visit cannot be confirmed within the airport reporting deadline.');
    }
    cursor = end;
    if (isGeneratedLeisure(row) || type === 'break' || type === 'waiting') {
      if (isTerminalReturn(row) || type === 'travel') airportFitError('Leisure cannot be saved as driving.');
      continue;
    }
    if (type === 'travel' || isTerminalReturn(row) || Number(row?.item_type) === 3) {
      if (Number(row?.allow_break_hours || 0) === 1) airportFitError('A break cannot be counted as driving.');
      const d = row?.matrixDistanceKm ?? row?.distanceKm ?? row?.travelDistanceKm ?? row?.hotspot_travelling_distance ?? row?.distance;
      const match = /^(\d+(?:\.\d+)?)\s*(?:km)?$/i.exec(String(d ?? '').trim());
      const km = match ? Number(match[1]) : NaN;
      if (!Number.isFinite(km) || km <= 0) airportFitError('Airport route contains an unmeasured road segment.');
      totalKm += km;
    }
  }
  if (Math.round(totalKm * 100) > 45000) airportFitError('The airport route exceeds the 450 KM daily travel limit.');
}

export function assertSingleAirportVisit(rows: any[], ctx: AirportFitContext, selectedId: number): void {
  assertAirportFitTimeline(rows, ctx, row => airportRowMinutes(row), row => airportRowMinutes(row, true));
  const offset = isGeneratedLeisure(rows[0]) ? 1 : 0;
  const [inbound, attraction, terminal] = rows.slice(offset);
  const getId = (r: any) => Number(r?.hotspot_ID || r?.locationId || r?.hotspotId || 0);
  const from = (r: any) => labelKey(r?.fromName || r?.from || r?.displayFromName);
  const to = (r: any) => labelKey(r?.toName || r?.to || r?.displayToName);
  const name = labelKey(attraction?.text || attraction?.name || attraction?.hotspot_name);
  if (rows.length !== offset + 3 || !name || inbound?.type !== 'travel' || Number(inbound?.item_type) !== 3 ||
      Number(inbound?.allow_break_hours || 0) !== 0 || Number(attraction?.item_type) !== 4 ||
      getId(attraction) !== selectedId || Number(terminal?.item_type) !== 7 ||
      from(inbound) !== labelKey(ctx.source) || to(inbound) !== name || from(terminal) !== name ||
      airportRowMinutes(inbound, true) !== airportRowMinutes(attraction) ||
      airportRowMinutes(attraction, true) !== airportRowMinutes(terminal)) {
    airportFitError('Airport preview must contain only the measured source-to-visit and visit-to-airport legs, in that order.');
  }
}


// The airport endpoint must come from the actual route's stored location,
// not a city/hotel fallback. The road provider must supply both metrics.
function airportRoadPoint(lat: unknown, lon: unknown) {
  if (lat == null || lon == null || !String(lat).trim() || !String(lon).trim()) return null;
  const point = { lat: Number(lat), lon: Number(lon) };
  return TimelineRouteDirectionService.usable(point) ? point : null;
}

async function airportHotspotPoint(tx: any, hotspotId: number) {
  return tx.dvi_hotspot_place.findFirst({
    where: { hotspot_ID: hotspotId, deleted: 0 },
    select: { hotspot_latitude: true, hotspot_longitude: true, hotspot_location: true },
  });
}

export async function resolveVerifiedAirportTerminalLeg(
  tx: any, planId: number, routeId: number, hotspotId: number, ctx: AirportFitContext,
  roads: Pick<TimelineRouteDirectionService, 'journey'> = new TimelineRouteDirectionService(),
): Promise<{ km: number; minutes: number }> {
  const route = await tx.dvi_itinerary_route_details.findFirst({
    where: { itinerary_plan_ID: planId, itinerary_route_ID: routeId, deleted: 0 },
    select: { location_id: true, next_visiting_location: true },
  });
  if (!route || !(Number(route.location_id) > 0) ||
      labelKey(route.next_visiting_location) !== labelKey(ctx.destination)) {
    airportFitError('Cannot verify the saved airport endpoint.');
  }
  const stored = await tx.dvi_stored_locations.findFirst({
    where: { location_ID: Number(route.location_id), deleted: 0 },
    select: { destination_location: true, destination_location_lattitude: true, destination_location_longitude: true },
  });
  if (!stored || !labelKey(stored.destination_location) ||
      labelKey(stored.destination_location) !== labelKey(ctx.destination)) {
    airportFitError('The saved road endpoint does not match the departure airport.');
  }
  const hotspot = await airportHotspotPoint(tx, hotspotId);
  const from = airportRoadPoint(hotspot?.hotspot_latitude, hotspot?.hotspot_longitude);
  const to = airportRoadPoint(stored.destination_location_lattitude, stored.destination_location_longitude);
  if (!from || !to || (from.lat === to.lat && from.lon === to.lon)) {
    airportFitError('Verified hotspot and airport coordinates are required.');
  }
  const road = await roads.journey([from, to]);
  if (!road || !Number.isFinite(road.distanceKm) || road.distanceKm <= 0 ||
      !Number.isFinite(road.durationSeconds) || road.durationSeconds <= 0) {
    airportFitError('Verified road travel time to the airport is unavailable. Retry when routing is available.');
  }
  // Keep the configured outstation buffer, matching the existing saved-rule
  // primary-location comparison. Never use a fallback road travel duration.
  let buffer = 0;
  if (labelKey(hotspot?.hotspot_location) !== labelKey(ctx.destination)) {
    const settings = await tx.dvi_global_settings.findFirst({
      where: { deleted: 0, status: 1 },
      select: { itinerary_travel_by_road_buffer_time: true, itinerary_common_buffer_time: true },
    });
    const value = settings?.itinerary_travel_by_road_buffer_time || settings?.itinerary_common_buffer_time;
    if (value != null) {
      if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
        airportFitError('Cannot verify the configured airport travel buffer.');
      }
      buffer = value.getUTCHours() * 60 + value.getUTCMinutes() + Math.ceil(value.getUTCSeconds() / 60);
    }
  }
  return positiveRoadLeg({ distanceKm: road.distanceKm, durationMin: Math.ceil(road.durationSeconds / 60) + buffer });
}

// Revalidate the final leg against the server-generated preview before writing.
export async function assertVerifiedAirportTerminalLeg(
  tx: any, planId: number, routeId: number, selectedId: number, rows: any[], ctx: AirportFitContext,
  roads?: Pick<TimelineRouteDirectionService, 'journey'>,
): Promise<void> {
  const terminal = rows[rows.length - 1];
  const start = airportRowMinutes(terminal), end = airportRowMinutes(terminal, true);
  if (!isTerminalReturn(terminal) || start == null || end == null || end > ctx.deadline) {
    airportFitError('Cannot verify the proposed airport transfer.');
  }
  const leg = await resolveVerifiedAirportTerminalLeg(tx, planId, routeId, selectedId, ctx, roads);
  const km = Number(terminal.matrixDistanceKm ?? terminal.distanceKm ?? terminal.travelDistanceKm);
  if (end - start < leg.minutes || !Number.isFinite(km) || Math.abs(km - leg.km) > 0.01) {
    airportFitError('Airport road travel has changed or is too short. Generate a new Fit Here preview.');
  }
}


// Existing-sightseeing airport days retain the regular fit/priority logic.
// This independent terminal/road invariant does not impose a single-visit limit.
const airportVisitId = (r: any) => Number(r?.hotspot_ID || r?.hotspotId || r?.locationId || 0);
const airportVisit = (r: any) => Number(r?.item_type) === 4 || r?.type === 'attraction';
const airportBreak = (r: any) => r?.type === 'break' || r?.type === 'waiting' || Number(r?.allow_break_hours || 0) === 1;
const airportRoad = (r: any) => !airportBreak(r) && (r?.type === 'travel' || Number(r?.item_type) === 3 || isTerminalReturn(r));
const airportLabel = (r: any) => String(r?.via_location_name || r?.location || r?.name || r?.text || '').trim();
const airportVisitLabel = (r: any) => String(r?.name || r?.text || r?.hotspot_name || '').trim();
const airportKm = (r: any) => {
  const v = String(r?.matrixDistanceKm ?? r?.distanceKm ?? r?.travelDistanceKm ?? r?.hotspot_travelling_distance ?? r?.distance ?? '').trim();
  const m = /^(\d+(?:\.\d+)?)\s*(?:km)?$/i.exec(v);
  return m ? Number(m[1]) : NaN;
};
const airportTimeLabel = (minute: number) => {
  const h = Math.floor(minute / 60);
  return String(h % 12 || 12).padStart(2, '0') + ':' + String(minute % 60).padStart(2, '0') + (h >= 12 ? ' PM' : ' AM');
};

type ExistingAirportFitContext = AirportFitContext & {
  savedSightseeingTrips?: ReadonlyMap<number, { fromId: number; roads: any[] }>;
};

export async function loadExistingAirportFitContext(tx: any, planId: number, routeId: number, saved: any[]): Promise<ExistingAirportFitContext | null> {
  if (!saved.some(airportVisit)) return null;
  const ctx = await loadAirportFitContext(tx, planId, routeId);
  if (!ctx) return null;
  const terminals = saved.filter(isTerminalReturn);
  const end = terminals.length === 1 ? airportRowMinutes(terminals[0], true) : null;
  if (end == null || Math.min(ctx.deadline, end) <= ctx.start) airportFitError('Cannot verify the saved airport reporting time.');
  const ordered = [...saved].sort((a, b) => (airportRowMinutes(a) ?? Infinity) - (airportRowMinutes(b) ?? Infinity));
  const savedSightseeingTrips = new Map<number, { fromId: number; roads: any[] }>();
  let fromId = 0;
  let roads: any[] = [];
  for (const row of ordered) {
    if (airportVisit(row)) {
      const toId = airportVisitId(row);
      savedSightseeingTrips.set(toId, { fromId, roads });
      fromId = toId;
      roads = [];
    } else if (airportRoad(row) && !isTerminalReturn(row)) {
      roads.push(row);
    }
  }
  return { ...ctx, deadline: Math.min(ctx.deadline, end), savedSightseeingTrips };
}

const airportLegMinutes = (row: any) => {
  const start = airportRowMinutes(row), end = airportRowMinutes(row, true);
  return start === null || end === null ? NaN : end - start;
};
const airportVia = (row: any) => Number(row.allow_via_route || 0) === 1;

export function getSavedDirectAirportSightseeingLeg(ctx: ExistingAirportFitContext, fromId: number, toId: number) {
  const saved = ctx.savedSightseeingTrips?.get(toId);
  if (!saved || saved.fromId !== fromId || saved.roads.length !== 1) return null;
  const [road] = saved.roads;
  const km = airportKm(road);
  const minutes = airportLegMinutes(road);
  return !airportVia(road) && Number(road.hotspot_ID) === toId && km > 0.1 && minutes > 0
    ? { km, minutes } : null;
}

export async function resolveVerifiedAirportSightseeingLeg(
  tx: any, planId: number, routeId: number, fromId: number, toId: number,
  roads: Pick<TimelineRouteDirectionService, 'journey'> = new TimelineRouteDirectionService(),
) {
  let from: RoadPoint | null;
  if (fromId > 0) {
    const hotspot = await airportHotspotPoint(tx, fromId);
    from = airportRoadPoint(hotspot?.hotspot_latitude, hotspot?.hotspot_longitude);
  } else {
    const route = await tx.dvi_itinerary_route_details.findFirst({
      where: { itinerary_plan_ID: planId, itinerary_route_ID: routeId, deleted: 0 },
      select: { location_id: true },
    });
    const stored = Number(route?.location_id) > 0 ? await tx.dvi_stored_locations.findFirst({
      where: { location_ID: Number(route.location_id), deleted: 0 },
      select: { source_location_lattitude: true, source_location_longitude: true },
    }) : null;
    from = airportRoadPoint(stored?.source_location_lattitude, stored?.source_location_longitude);
  }
  const hotspot = await airportHotspotPoint(tx, toId);
  const to = airportRoadPoint(hotspot?.hotspot_latitude, hotspot?.hotspot_longitude);
  if (!from || !to || (from.lat === to.lat && from.lon === to.lon)) {
    airportFitError('Verified road endpoints are unavailable for the airport sightseeing leg.');
  }
  const measured = await roads.journey([from, to]);
  if (!measured || !Number.isFinite(measured.distanceKm) || measured.distanceKm <= 0 ||
      !Number.isFinite(measured.durationSeconds) || measured.durationSeconds <= 0) {
    airportFitError('Verified road travel is unavailable for the airport sightseeing leg.');
  }
  return { km: measured.distanceKm, minutes: Math.ceil(measured.durationSeconds / 60) };
}

async function assertAirportSightseeingTrip(
  tx: any, planId: number, routeId: number, ctx: ExistingAirportFitContext,
  previousVisit: any, visit: any, legs: any[], roads: Pick<TimelineRouteDirectionService, 'journey'>,
) {
  const fromId = airportVisitId(previousVisit);
  const toId = airportVisitId(visit);
  const stop = airportVisitLabel(visit);
  const incoming = legs[legs.length - 1];
  if (!incoming || airportVia(incoming) || legs.some(leg => leg.isEstimatedTravel === true) ||
      labelKey(incoming.toName || incoming.to || incoming.displayToName) !== labelKey(stop)) {
    airportFitError('A verified travel segment is required before ' + stop + '.');
  }

  let origin = previousVisit ? labelKey(airportVisitLabel(previousVisit)) : labelKey(ctx.source);
  for (const [index, leg] of legs.entries()) {
    const actualOrigin = labelKey(leg.fromName || leg.from || leg.displayFromName);
    const sourcePlaceholder = !previousVisit && index === 0 &&
      ['route start', 'hotel / route start'].includes(actualOrigin);
    if (!origin || (actualOrigin !== origin && !sourcePlaceholder) ||
        (index < legs.length - 1 && !airportVia(leg))) {
      airportFitError('Travel before ' + stop + ' does not connect the scheduled stops.');
    }
    origin = labelKey(leg.toName || leg.to || leg.displayToName);
  }
  const fromHotspotId = Number(legs[0].fromHotspotId || legs[0].from_hotspot_id || 0);
  const toHotspotId = Number(incoming.toHotspotId || incoming.to_hotspot_id || 0);
  if ((fromHotspotId > 0 && fromHotspotId !== fromId) || (toHotspotId > 0 && toHotspotId !== toId)) {
    airportFitError('Travel before ' + stop + ' does not connect the scheduled stops.');
  }

  // The committed route establishes the endpoints of saved legs. Reuse their
  // travel budgets only when the adjacent visits, leg kinds and metrics match.
  const saved = ctx.savedSightseeingTrips?.get(toId);
  if (saved?.fromId === fromId && saved.roads.length === legs.length &&
      Number(saved.roads[saved.roads.length - 1].hotspot_ID) === toId &&
      legs.every((leg, i) => {
        const old = saved.roads[i];
        return airportVia(old) === airportVia(leg) &&
          (!airportVia(leg) || labelKey(airportLabel(old)) === labelKey(airportLabel(leg))) &&
          airportKm(old) > 0.1 && Math.abs(airportKm(old) - airportKm(leg)) <= 0.01 &&
          airportLegMinutes(old) === airportLegMinutes(leg);
      })) return;

  if (legs.length !== 1) airportFitError('Changed Via Route travel before ' + stop + ' needs road verification.');
  const measured = await resolveVerifiedAirportSightseeingLeg(tx, planId, routeId, fromId, toId, roads);
  if (airportLegMinutes(incoming) < measured.minutes || Math.abs(airportKm(incoming) - measured.km) > 0.01) {
    airportFitError('Verified road travel before ' + stop + ' does not fit the proposed schedule.');
  }
}

// Reconnect the proposed final visit to the stored terminal. Only an explicit
// previous terminal or a generated hotel-transfer placeholder may be replaced.
// Keep the rest of the validated preview rather than running a global rebuild.
export async function completeExistingAirportFitTimeline(tx: any, planId: number, routeId: number,
  rows: any[], ctx: ExistingAirportFitContext, selectedId: number,
  roads?: Pick<TimelineRouteDirectionService, 'journey'>): Promise<any[]> {
  const lastIndex = rows.map(airportVisit).lastIndexOf(true);
  if (lastIndex < 0) airportFitError('No airport sightseeing visit is scheduled.');
  const last = rows[lastIndex], lastId = airportVisitId(last);
  const lastName = airportVisitLabel(last);
  if (!(lastId > 0) || !lastName) airportFitError('Cannot verify the last sightseeing location.');
  const retained = rows.filter((row, i) => {
    if (isTerminalReturn(row)) return false;
    if (i <= lastIndex) return true;
    if (isGeneratedLeisure(row)) return false; // free time may shrink to fit the new terminal leg
    if (airportRoad(row)) {
      if (Number(row.allow_via_route || 0) === 1) airportFitError('A final Via Route must be verified before the airport transfer can change.');
      const target = labelKey(row.toName || row.to || row.displayToName);
      if (target === labelKey(ctx.destination) || target === 'hotel' || Number(row.item_type) === 5) return false;
      airportFitError('Cannot identify the final travel segment before the airport.');
    }
    return true;
  });
  const leg = await resolveVerifiedAirportTerminalLeg(tx, planId, routeId, lastId, ctx, roads);
  const transferStart = ctx.deadline - leg.minutes;
  if (retained.some(r => (airportRowMinutes(r, true) ?? Infinity) > transferStart)) airportFitError('The sightseeing and verified airport travel cannot fit before the original reporting time.');
  const terminal = {
    type: 'travel', item_type: 7, hotspot_ID: 0, allow_break_hours: 0, allow_via_route: 0,
    text: 'Travel to ' + ctx.destination, name: 'Travel to ' + ctx.destination,
    fromName: lastName, from: lastName, displayFromName: lastName,
    toName: ctx.destination, to: ctx.destination, displayToName: ctx.destination,
    distance: leg.km.toFixed(2) + ' KM', distanceKm: leg.km, matrixDistanceKm: leg.km,
    duration: leg.minutes + ' Min', durationMinutes: leg.minutes, matrixDurationMin: leg.minutes,
    timeRange: airportTimeLabel(transferStart) + ' - ' + airportTimeLabel(ctx.deadline),
    isDepartureTerminalTransfer: true, isMatrixReconnectedTravel: true,
  };
  const completed = [...retained, terminal].map((r, i) => ({ ...r, previewOrder: i, matrixPreviewOrder: i }));
  await assertExistingAirportFitTimeline(tx, planId, routeId, completed, ctx, selectedId, roads);
  return completed;
}

// In addition to the terminal, ensure every visit has a real preceding road
// row. A waiting/break row must not stand in for travel to another attraction.
export async function assertExistingAirportFitTimeline(tx: any, planId: number, routeId: number,
  rows: any[], ctx: ExistingAirportFitContext, selectedId: number,
  roads: Pick<TimelineRouteDirectionService, 'journey'> = new TimelineRouteDirectionService(),
): Promise<void> {
  const visits = rows.filter(airportVisit);
  const ids = visits.map(airportVisitId);
  if (!ids.length || ids.some(id => id <= 0) || new Set(ids).size !== ids.length || !ids.includes(selectedId)) airportFitError('The airport visit sequence is incomplete or duplicated.');
  // A zero-duration synthetic start is not a road leg or persisted visit.
  const timed = rows.filter(r => !(['start','refreshment'].includes(String(r?.type || '').toLowerCase()) && airportRowMinutes(r) === airportRowMinutes(r,true)));
  assertAirportFitTimeline(timed, ctx, r => airportRowMinutes(r), r => airportRowMinutes(r,true));
  const last = visits[visits.length-1], terminal = timed[timed.length-1];
  if (labelKey(terminal.fromName || terminal.from || terminal.displayFromName) !== labelKey(airportVisitLabel(last))) airportFitError('The airport transfer must begin at the final sightseeing stop.');
  let previous = -1;
  for (const visit of visits) {
    const index = rows.indexOf(visit);
    const roadsToVisit = rows.slice(previous+1,index).filter(r => airportRoad(r) && !isTerminalReturn(r));
    await assertAirportSightseeingTrip(tx, planId, routeId, ctx, rows[previous], visit, roadsToVisit, roads);
    previous = index;
  }
  if (rows.slice(previous + 1).some(row => airportRoad(row) && !isTerminalReturn(row))) {
    airportFitError('Airport travel after the final visit must go directly to the terminal.');
  }
  await assertVerifiedAirportTerminalLeg(tx, planId, routeId, airportVisitId(last), timed, ctx, roads);
}

// Last preview boundary: after rescue/anchor normalization, before preflight/cache.
// This is not a new scheduling engine. A rejected candidate never becomes confirmable here.
export async function finalizeExistingAirportPreviewResponse(tx: any, planId: number, routeId: number,
  selectedId: number, response: any, fingerprint: (rows: any[]) => string,
  roads?: Pick<TimelineRouteDirectionService, 'journey'>): Promise<boolean> {
  const saved = await tx.dvi_itinerary_route_hotspot_details.findMany({
    where: { itinerary_plan_ID: planId, itinerary_route_ID: routeId, deleted: 0, status: 1 },
    orderBy: [{ hotspot_order: 'asc' }, { route_hotspot_ID: 'asc' }],
  });
  let ctx: AirportFitContext | null = null;
  let errorMessage: string | null = null;
  const candidate: any[] = Array.isArray(response.finalizedTimeline) && response.finalizedTimeline.length
    ? response.finalizedTimeline : Array.isArray(response.proposedTimeline) ? response.proposedTimeline : [];
  const originallyConfirmable = response.canConfirm === true;
  try {
    ctx = await loadExistingAirportFitContext(tx, planId, routeId, saved);
    if (!ctx) return false;
    // Even rejected candidates must not display a stale return ahead of sightseeing.
    if (candidate.length) {
      const completed = await completeExistingAirportFitTimeline(tx, planId, routeId, candidate, ctx, selectedId, roads);
      response.finalizedTimeline = completed;
      response.proposedTimeline = completed;
      response.proposedTimelineFingerprint = fingerprint(completed);
    } else if (originallyConfirmable) airportFitError('The proposed airport timeline is missing.');
  } catch (error: any) {
    const details = error?.getResponse?.();
    if (details?.code !== 'AIRPORT_FIT_HERE_INVALID') throw error;
    errorMessage = String(details.message || 'The airport schedule cannot be verified.');
  }
  if (!ctx && !errorMessage) return false;
  // Airport safety cannot be waived by a generic force-conflict rescue.
  response.canForceConflict = false;
  if (response.resolution) response.resolution.canForceConflict = false;
  if (errorMessage || !originallyConfirmable) {
    response.canConfirm = false;
    response.acceptedReason = null;
    if (errorMessage || ['FITS_DIRECTLY', 'FITS_WITH_OPTIONAL_REMOVAL'].includes(String(response.resultType))) response.resultType = 'CANNOT_FIT';
    const reason = errorMessage || String(response.rejectedReasons?.[0] || 'No valid airport schedule preserves the requested insertion position.');
    response.rejectedReasons = [reason];
    response.requiresRemovalAcknowledgementHotspotIds = [];
    response.requiresTimingRiskConfirmation = false;
    response.requiresPriorityRemovalConfirmation = false;
    if (errorMessage) {
      // Do not display an unverified airport journey as a finalized or feasible leg.
      const attempted = candidate.filter(row => !isTerminalReturn(row));
      response.finalizedTimeline = attempted;
      response.proposedTimeline = attempted;
      response.proposedTimelineFingerprint = fingerprint(attempted);
    }
    if (response.resolution) {
      response.resolution.canConfirm = false;
      response.resolution.requiresTimingRiskConfirmation = false;
      response.resolution.requiresPriorityRemovalConfirmation = false;
    }
    response.attemptLog = (Array.isArray(response.attemptLog) ? response.attemptLog : [])
      .filter((step: any) => !['final_preview', 'route_end_checked', 'travel_checked'].includes(String(step?.id)));
    response.attemptLog.push({ id: 'final_preview', label: 'Final airport schedule validation', status: 'failed', message: reason });
  }
  return true;
}

// Route-local persistence for an existing airport day. Save the preview's
// travel/visit order, keep real meals/Via Route rows, and update the one item-7
// transfer. Never repurpose an existing break as an unclassified road row.
export async function persistExistingAirportFitRoads(tx: any, planId: number, routeId: number,
  userId: number, rows: any[], parse: (value: string) => {start: Date|null; end: Date|null},
  time: (minutes: number) => Date): Promise<void> {
  const table = tx.dvi_itinerary_route_hotspot_details;
  const where = { itinerary_plan_ID: planId, itinerary_route_ID: routeId, deleted: 0, status: 1 };
  const saved: any[] = await table.findMany({where, orderBy:[{hotspot_order:'asc'},{route_hotspot_ID:'asc'}]});
  const terminalRows = saved.filter(isTerminalReturn);
  if (terminalRows.length !== 1) airportFitError('Exactly one saved airport transfer is required.');
  const ordinary = saved.filter(r => Number(r.item_type) === 3 && !airportBreak(r) && Number(r.allow_via_route || 0) !== 1);
  const reserved = saved.filter(r => Number(r.item_type) === 3 && (airportBreak(r) || Number(r.allow_via_route || 0) === 1));
  const used = new Set<number>();
  const idOf = (r: any) => Number(r.route_hotspot_ID);
  const isMeal = (r: any) => /^(?:lunch|dinner) break$/i.test(airportLabel(r));
  const expectedRoads: {kind:number;target:number;start:number;end:number;km:number}[] = [];
  for (let i=0;i<rows.length;i++) {
    const row = rows[i];
    const start = airportRowMinutes(row), end = airportRowMinutes(row,true);
    if (start == null || end == null || end < start) airportFitError('Invalid saved airport timeline time.');
    if (airportVisit(row)) {
      const matches=saved.filter(r => airportVisit(r) && airportVisitId(r)===airportVisitId(row));
      if(matches.length!==1) airportFitError('Could not identify a unique saved airport visit.');
      await table.update({where:{route_hotspot_ID:idOf(matches[0])},data:{hotspot_order:i+1,updatedon:new Date()}});
      used.add(idOf(matches[0]));
      continue;
    }
    if (!airportRoad(row) && !airportBreak(row)) continue;
    if (row.type==='waiting' && Number(row.item_type || 0)===0) continue; // synthetic gap; details derive it
    if (end <= start) airportFitError('A travel or break segment has no duration.');
    const dates=parse(row.timeRange);
    if (!dates.start || !dates.end || airportClockMinutes(dates.start)!==start || airportClockMinutes(dates.end)!==end) airportFitError('Cannot persist the airport time range.');
    const common={hotspot_order:i+1,hotspot_start_time:dates.start,hotspot_end_time:dates.end,hotspot_traveling_time:time(end-start),updatedon:new Date()};
    let old:any, data:any;
    if (airportBreak(row)) {
      const label=airportLabel(row);
      old=reserved.find(r=>!used.has(idOf(r))&&airportBreak(r)&&labelKey(airportLabel(r))===labelKey(label));
      // Fixed meal windows must not move or be silently discarded.
      if(isMeal(row)&&(!old||airportRowMinutes(old)!==start||airportRowMinutes(old,true)!==end)) airportFitError('The preview does not preserve the fixed meal break.');
      data={...common,item_type:3,hotspot_ID:0,allow_break_hours:1,allow_via_route:0,via_location_name:label,hotspot_travelling_distance:null};
    } else {
      const terminal=isTerminalReturn(row), via=Number(row.allow_via_route || 0)===1;
      const next=rows.slice(i+1).find(airportVisit);
      const target=terminal||via?0:airportVisitId(next);
      if(!terminal&&!via&&!(target>0)) airportFitError('The travel destination could not be matched to a saved hotspot.');
      const km=airportKm(row);
      if(!Number.isFinite(km)||km<=0) airportFitError('Cannot persist an unmeasured airport road segment.');
      old=terminal?terminalRows[0]:via?reserved.find(r=>!used.has(idOf(r))&&Number(r.allow_via_route||0)===1&&labelKey(airportLabel(r))===labelKey(airportLabel(row))):ordinary.find(r=>!used.has(idOf(r))&&Number(r.hotspot_ID)===target)||ordinary.find(r=>!used.has(idOf(r)));
      if(via&&!old) airportFitError('The saved Via Route could not be matched to the preview.');
      data={...common,item_type:terminal?7:3,hotspot_ID:target,allow_break_hours:0,allow_via_route:via?1:0,via_location_name:via?airportLabel(row):null,hotspot_travelling_distance:km.toFixed(2)};
      expectedRoads.push({kind:data.item_type,target,start,end,km});
    }
    if(old){await table.update({where:{route_hotspot_ID:idOf(old)},data});used.add(idOf(old));}
    else await table.create({data:{...where,itinerary_travel_type_buffer_time:time(0),createdby:userId,createdon:new Date(),...data}});
  }
  for(const old of [...ordinary,...reserved]) if(!used.has(idOf(old))) {
    if(isMeal(old)||Number(old.allow_via_route||0)===1) airportFitError('The preview removed a fixed meal or Via Route.');
    await table.update({where:{route_hotspot_ID:idOf(old)},data:{deleted:1,status:0,updatedon:new Date()}});
  }
  const active:any[]=await table.findMany({where,orderBy:[{hotspot_order:'asc'},{route_hotspot_ID:'asc'}]});
  const actual=active.filter(r=>[3,7].includes(Number(r.item_type))&&!airportBreak(r));
  if(actual.length!==expectedRoads.length||expectedRoads.some((e,i)=>{
    const a=actual[i];return Number(a.item_type)!==e.kind||Number(a.hotspot_ID)!==e.target||airportRowMinutes(a)!==e.start||airportRowMinutes(a,true)!==e.end||!Number.isFinite(airportKm(a))||Math.abs(airportKm(a)-e.km)>0.0051;
  })) airportFitError('Saved airport roads differ from the confirmed preview. Changes rolled back.');
  // A retained non-road row must not overlap a confirmed visit/road/break.
  const timed=active.map(r=>({start:airportRowMinutes(r),end:airportRowMinutes(r,true)})).filter(r=>r.start!==null&&r.end!==null&&r.end>r.start).sort((a,b)=>a.start!-b.start!);
  if(timed.some((r,i)=>i>0&&r.start!<timed[i-1].end!)) airportFitError('Saved airport schedule contains overlapping segments. Changes rolled back.');
}

// Select the latest valid morning visit that still allows the original transfer deadline.
// Uses actual leg durations, not an assumed speed or invented time slot.
export function chooseAirportVisit(params: {
  start: number; deadline: number; sourceMinutes: number; visitMinutes: number; terminalMinutes: number;
  adjust: (start: number, duration: number) => any;
}): { travelStart: number; visitStart: number; visitEnd: number; airportEnd: number } {
  const { start, deadline, sourceMinutes, visitMinutes, terminalMinutes, adjust } = params;
  if (![start, deadline, sourceMinutes, visitMinutes, terminalMinutes].every(Number.isFinite) ||
      start < 0 || deadline > 1440 || sourceMinutes <= 0 || visitMinutes <= 0 || terminalMinutes <= 0) {
    airportFitError('Cannot verify the selected visit duration.');
  }
  for (let v = deadline - terminalMinutes - visitMinutes; v >= start + sourceMinutes; v--) {
    const a = adjust(v, visitMinutes);
    if (a?.valid === true && Number(a.startMinutes) === v && Number(a.waitingMinutes || 0) === 0) {
      return { travelStart: v - sourceMinutes, visitStart: v, visitEnd: v + visitMinutes,
        airportEnd: v + visitMinutes + terminalMinutes };
    }
  }
  return airportFitError('The selected hotspot cannot fit its operating hours and the airport reporting deadline.');
}
