import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma, dvi_itinerary_route_hotspot_details } from '@prisma/client';
import { buildCandidateMap, hotspotLocationMatchesCity } from '../../../../scripts/analyze-itinerary-hotspot-scenarios';
import { PrismaService } from '../../../prisma.service';
import { resolveHouseboatSightseeingDay } from '../engines/helpers/timeline-travel-data.service';
import { approvedStops, hotspotRouteKey } from './automatic-hotspot-reuse';
import { TripAdvisorContextService } from './trip-advisor-context';
import { matchingHotelPoint } from './matching-hotel-point';
import { appliedAdmissionIds } from './manual-fit-admission';
import { distanceFromRoute, tripPoint } from './trip-advisor-road';
import { routeCorridor } from './sightseeing-corridor';
import { approvedVenueRestrictions, type VenueRestrictions } from './destination-intelligence.service';
import { excludedSightseeingFixtures, reviewedSightseeingVenue, sightseeingDisplayName } from './sightseeing-venue-identity';
import { sightseeingOperatingWindows } from './sightseeing-operating-windows';
import { isSavedCityVia, recoverSavedViaStops } from './saved-via-evidence';
import { isFullLunch, LUNCH_LABEL } from '../engines/helpers/timeline-lunch-policy';
import { savedLunchVenue } from './en-route-lunch';
import { END, START, venueRef, viaRef, type Candidate, type FixedStop, type ReuseProfile, type RoutePoint, type SavedDay, type SavedStop } from './daily-optimization.types';

const active = { status: 1, deleted: 0 };
export function readSightseeingCatalogue(db: Prisma.TransactionClient) {
  const exclude = excludedSightseeingFixtures();
  const where = exclude.length ? { ...active, hotspot_ID: { notIn: exclude } } : active;
  return db.dvi_hotspot_place.findMany({ where, orderBy: { hotspot_ID: 'asc' }, select: {
    hotspot_ID: true, hotspot_name: true, hotspot_address: true, hotspot_location: true, hotspot_to_location: true,
    hotspot_type: true, hotspot_priority: true, hotspot_rating: true, hotspot_duration: true,
    hotspot_latitude: true, hotspot_longitude: true, city_boundaries: true,
  } }).then(rows => rows.map(row => row.hotspot_name?.includes('[QA ')
    ? { ...row, hotspot_name: sightseeingDisplayName(row.hotspot_name) } : row));
}
export type RoadDiscovery = {code: 'ROAD_CORRIDOR' | 'ROAD_UNAVAILABLE'; matched:number; outside:number; outsideCode:'OUTSIDE_CORRIDOR'};
type Discovery = { deadlineMs?:number; catalogue: Awaited<ReturnType<typeof readSightseeingCatalogue>>; restrictions: VenueRestrictions };
const clock = (value: Date | null | undefined) => value instanceof Date
  ? value.getUTCHours() * 60 + value.getUTCMinutes() : null;
const wallClock = (value: string | null | undefined) => value ? Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5)) : null;
const place = (name: string | null | undefined) => String(name ?? '').split('|')[0].trim();
const key = (name: string | null | undefined) => place(name).toLowerCase().replace(/\s+/g, ' ');
const needsAdmission = /\b(safari|boat(?:ing| ride| cruise)|show|performance|sound and light|kathakali|kalaripayattu|ropeway|trek)\b/i;

type LinkedBooking = { route_hotspot_ID: number; hotspot_ID: number; activity_start_time: Date | null; activity_end_time: Date | null };
export function nestedBookingMatches(visit: Pick<dvi_itinerary_route_hotspot_details,
  'route_hotspot_ID' | 'hotspot_ID' | 'hotspot_start_time' | 'hotspot_end_time'>, booking: LinkedBooking) {
  if (visit.route_hotspot_ID !== booking.route_hotspot_ID || visit.hotspot_ID !== booking.hotspot_ID) return false;
  const from = clock(visit.hotspot_start_time), to = clock(visit.hotspot_end_time);
  const starts = clock(booking.activity_start_time), ends = clock(booking.activity_end_time);
  return from !== null && to !== null && starts !== null && ends !== null && from <= starts && starts < ends && ends <= to;
}

export function withVenueRestrictions(day: SavedDay, restrictions: VenueRestrictions): SavedDay {
  const blocked = day.fixed.filter(stop => restrictions.get(stop.id)?.routingHold);
  return { ...day, blockers: [...new Set([...day.blockers, ...blocked.map(stop => `Coordinates for saved commitment ${stop.name} need review.`)])],
    candidates: day.candidates.map(candidate => {
      const rule = restrictions.get(candidate.id);
      return rule ? { ...candidate, ...(rule.routingHold && { routingHold: true }),
        hours: rule.reservation && !candidate.bookedAdmission && candidate.hours !== 'closed' ? 'admission-unverified' : candidate.hours } : candidate;
    }) };
}

function savedDrive(rows: dvi_itinerary_route_hotspot_details[]) {
  const driveRows = rows.filter(row => [3, 5, 7].includes(row.item_type) &&
    row.allow_break_hours !== 1 && ((clock(row.hotspot_traveling_time) ?? 0) > 0 || parseFloat(row.hotspot_travelling_distance ?? '') > 0));
  let scheduledDriveMinutes: number | null = null;
  let recordedDriveMinutes: number | null = null;
  let recordedKm: number | null = null;
  const discrepancies: SavedDay['saved']['discrepancies'] = [];
  for (const row of driveRows) {
    const start = clock(row.hotspot_start_time);
    const end = clock(row.hotspot_end_time);
    const recorded = clock(row.hotspot_traveling_time);
    if (start !== null && end !== null) {
      const scheduled = (end - start + 1440) % 1440;
      scheduledDriveMinutes = (scheduledDriveMinutes ?? 0) + scheduled;
      if (recorded !== null && recorded > 0 && Math.abs(scheduled - recorded) > 1) {
        discrepancies.push({ start, end, recordedDriveMinutes: recorded });
      }
    }
    if (recorded !== null && recorded > 0) recordedDriveMinutes = (recordedDriveMinutes ?? 0) + recorded;
    const km = parseFloat(row.hotspot_travelling_distance ?? '');
    if (Number.isFinite(km)) recordedKm = (recordedKm ?? 0) + km;
  }
  // Timeline distances are recorded to two decimals. Keep derived evidence stable through MySQL JSON.
  return { scheduledDriveMinutes, recordedDriveMinutes,
    recordedKm: recordedKm === null ? null : Number(recordedKm.toFixed(2)), discrepancies };
}

@Injectable()
export class DailyOptimizationContextService {
  constructor(@Inject(PrismaService) private readonly db: Prisma.TransactionClient, private readonly advisor: TripAdvisorContextService) {}

  async load(quoteId: string, number: number, previewDate?: string, preferredIds: number[] = [], stay?: {
    days: ReadonlySet<number>; explainShortlist?: boolean; explicitVisits?: ReadonlySet<number>; trip: Awaited<ReturnType<TripAdvisorContextService['load']>>; restrictions?: VenueRestrictions;
  }, explicitManualHotspotId?: number, preserveSavedVisits = false,
    sharedTrip?: Awaited<ReturnType<TripAdvisorContextService['load']>>, moving: readonly number[] = [],
    discovery?: Discovery, corridor?: boolean | readonly number[],
    dayTripIds?: ReadonlySet<number>): Promise<{ planId: number; day: SavedDay; profile: ReuseProfile; inventory?: Candidate[]; corridorGraph?:string; roadDiscovery?:RoadDiscovery; hotelFreeImport?: boolean; samePickupAndOvernightHotel?: boolean }> {
    const { planId, context, endpointSources } = stay?.trip ?? sharedTrip ?? await this.advisor.load(quoteId);
    const facts = context.travelDays[number - 1];
    const evidence = endpointSources[number - 1];
    if (!facts?.date || !evidence) throw new NotFoundException('Itinerary day not found.');
    const route = await this.db.dvi_itinerary_route_details.findFirst({
      where: { itinerary_route_ID: evidence.routeId, itinerary_plan_ID: planId, ...active },
    });
    if (!route) throw new NotFoundException('Itinerary day not found.');

    const date = previewDate ?? facts.date;
    const routeKey = hotspotRouteKey(route.location_name, route.next_visiting_location);
    const [rows, vias, catalogue, storedRoute, vehicles, prior, linkedBookings] = await Promise.all([
      this.db.dvi_itinerary_route_hotspot_details.findMany({ where: { itinerary_route_ID: evidence.routeId, itinerary_plan_ID: planId, ...active },
        orderBy: [{ hotspot_order: 'asc' }, { route_hotspot_ID: 'asc' }] }),
      this.db.dvi_itinerary_via_route_details.findMany({ where: { itinerary_route_ID: evidence.routeId, itinerary_plan_ID: planId, ...active },
        orderBy: { itinerary_via_route_ID: 'asc' } }),
      discovery?.catalogue ?? readSightseeingCatalogue(this.db),
      this.db.dvi_stored_locations.findUnique({ where: { location_ID: route.location_id } }),
      this.db.dvi_itinerary_plan_vehicle_details.count({ where: { itinerary_plan_id: planId, ...active } }),
      this.db.dvi_approved_hotspot_day_plans.findUnique({ where: { route_key: routeKey } }),
      preserveSavedVisits && date === facts.date && facts.savedActivities.length
        ? this.db.dvi_itinerary_route_activity_details.findMany({
          where: { itinerary_plan_ID: planId, itinerary_route_ID: evidence.routeId, ...active },
          select: { route_hotspot_ID: true, hotspot_ID: true, activity_ID: true, activity_start_time: true, activity_end_time: true },
        })
        : [],
    ]);
    const approved = vias.length ? [] : approvedStops(prior?.stops) ?? [];
    const approvedPreferences = new Map(approved.flatMap(stop =>
      [stop.id, ...(stop.alternateId ? [stop.alternateId] : [])].map(id => [id, stop.preference] as const)));
    const namedPoints = await this.db.dvi_stored_location_via_routes.findMany({
      where: { deleted: 0, OR: [
        { via_route_location_ID: { in: vias.map(item => BigInt(item.itinerary_via_location_ID)) } },
        { location_id: route.location_id, via_route_location: { in: vias.map(item => item.itinerary_via_location_name) } },
      ] },
      orderBy: [{ status: 'desc' }, { via_route_location_ID: 'asc' }],
    });
    const viaDetails = vias.map(via => {
      const name = place(via.itinerary_via_location_name);
      const stored = namedPoints.find(item => item.via_route_location_ID === BigInt(via.itinerary_via_location_ID) && key(item.via_route_location) === key(name))
        ?? namedPoints.find(item => key(item.via_route_location) === key(name));
      return { name, stored };
    });
    const stateLabels = preserveSavedVisits ? [...new Set(viaDetails.flatMap(({ name, stored }) => {
      const stateLabel = name.split(',')[1]?.trim();
      return stateLabel && stored?.via_route_location_city && !stored.via_route_location_state?.trim() ? [stateLabel] : [];
    }))] : [];
    const countryLabels = preserveSavedVisits ? [...new Set(viaDetails.flatMap(({ name }) => {
      const countryLabel = name.split(',')[2]?.trim();
      return countryLabel && key(countryLabel) !== 'india' ? [countryLabel] : [];
    }))] : [];
    const [states, countries] = await Promise.all([
      stateLabels.length ? this.db.dvi_states.findMany({
        where: { deleted: 0, name: { in: stateLabels } }, select: { name: true },
      }) : [],
      countryLabels.length ? this.db.dvi_countries.findMany({
        where: { deleted: 0, name: { in: countryLabels } }, select: { name: true },
      }) : [],
    ]);
    const knownViaStates = new Set(states.map(state => key(state.name)));
    const knownViaCountries = new Set(['india', ...countries.map(country => key(country.name))]);
    const cityViaRefs = new Set<string>();
    const routeVias: RoutePoint[] = viaDetails.map(({ name, stored }, index) => {
      const advisorPoint = facts.waypoints.find(item => key(item.name) === key(name));
      const ref = viaRef(index);
      if (preserveSavedVisits && isSavedCityVia(name, stored?.via_route_location_city, stored?.via_route_location_state,
        knownViaStates, knownViaCountries)) {
        cityViaRefs.add(ref);
      }
      return { ref, name,
        point: tripPoint(stored?.via_route_location_lattitude, stored?.via_route_location_longitude) ?? advisorPoint?.point ?? null };
    });
    const blockers: string[] = [];
    const warnings: string[] = [];
    const startPoint = { ref: START, name: facts.start.name ?? facts.from, point: facts.start.point };
    const endPoint = { ref: END, name: facts.end.name ?? facts.to, point: facts.end.point };
    const [pickupHotelPoint, overnightHotelPoint] = await Promise.all([
      facts.pickupHotel && !evidence.pickupHotelConflict ? evidence.pickupHotelPoint ?? matchingHotelPoint(this.db, evidence.pickupHotelId, facts.from) : null,
      facts.selectedHotel && !facts.departureDay && !evidence.overnightHotelConflict
        ? evidence.overnightHotelPoint ?? matchingHotelPoint(this.db, evidence.overnightHotelId, facts.to) : null,
    ]);
    if (facts.pickupHotel) startPoint.point = pickupHotelPoint;
    if (facts.selectedHotel && !facts.departureDay) endPoint.point = overnightHotelPoint;
    const terminalStart = number === 1 && context.arrival.mode !== 'road' ? context.arrival.location : '';
    const terminalEnd = facts.departureDay && context.departure.mode !== 'road' ? context.departure.location : '';
    for (const [terminal, savedName, endpoint, side] of [
      [terminalStart, facts.from, startPoint, 'source'],
      [terminalEnd, facts.to, endPoint, 'destination'],
    ] as const) {
      if (!terminal) continue;
      endpoint.name = terminal;
      if (key(terminal).replace(/,/g, '') === key(savedName).replace(/,/g, '') && storedRoute) {
        endpoint.point = side === 'source'
          ? tripPoint(storedRoute.source_location_lattitude, storedRoute.source_location_longitude)
          : tripPoint(storedRoute.destination_location_lattitude, storedRoute.destination_location_longitude);
        if (endpoint.point) continue;
      }
      const location = await this.db.dvi_stored_locations.findFirst({ where: { ...active, OR: [
        { source_location: terminal }, { destination_location: terminal },
      ] }, orderBy: { location_ID: 'asc' } });
      endpoint.point = key(location?.source_location) === key(terminal)
        ? tripPoint(location?.source_location_lattitude, location?.source_location_longitude)
        : tripPoint(location?.destination_location_lattitude, location?.destination_location_longitude);
    }
    if (evidence.pickupHotelConflict) blockers.push('The pickup hotel location conflicts with the saved city. Verify the selected property.');
    if (evidence.overnightHotelConflict && !facts.departureDay) blockers.push('The overnight hotel location conflicts with the saved city. Verify the selected property.');
    if (!startPoint.point || !endPoint.point) blockers.push('The start or end coordinates are missing.');
    if (facts.pickupHotel && !pickupHotelPoint) blockers.push('Coordinates for the selected pickup hotel are unavailable.');
    if (facts.selectedHotel && !facts.departureDay && !overnightHotelPoint) blockers.push('Coordinates for the selected overnight hotel are unavailable.');
    const smartAddServicePlan = await this.db.dvi_itinerary_plan_details.findUnique({
      where: { itinerary_plan_ID: planId }, select: { itinerary_preference: true },
    });
    const smartAddTransportOnly = Number(smartAddServicePlan?.itinerary_preference) === 2;
    if (!smartAddTransportOnly) {
      if (!terminalStart && !facts.pickupHotel && startPoint.point && evidence.cityPickup) {
        warnings.push(`Pickup uses the saved coordinates for ${startPoint.name} because a pickup hotel is not selected.`);
      } else if (number > 1 && !facts.pickupHotel) warnings.push('Pickup uses the saved route location because a pickup hotel is not selected.');
      if (!facts.departureDay && !facts.selectedHotel) warnings.push(endPoint.point && evidence.cityArrival
        ? `Arrival uses the saved coordinates for ${endPoint.name} because an overnight hotel is not selected.`
        : 'Arrival uses the saved route location because an overnight hotel is not selected.');
    }
    for (const via of routeVias) if (!via.point) blockers.push(`Coordinates for required via stop ${via.name} are unavailable.`);
    if (date !== facts.date && facts.savedActivities.length) warnings.push('Saved activity times are held for this date scenario. Confirm activity availability for the alternate date.');

    const firstEvent = rows.findIndex(row => row.item_type === 3 && row.allow_break_hours !== 1 || [4, 5, 7].includes(row.item_type));
    const restEnds = rows.slice(0, firstEvent < 0 ? rows.length : firstEvent)
      .filter(row => row.item_type === 1).map(row => clock(row.hotspot_end_time) ?? 0);
    const start = Math.max(clock(route.route_start_time) ?? 0,
      number === 1 ? Math.max(wallClock(context.pickupTime) ?? 0, wallClock(context.arrival.time) ?? 0) : 0, ...restEnds);
    const deadline = clock(route.route_end_time) ?? 0;
    if (deadline <= start) blockers.push('The saved start and cutoff leave no same-day travel window.');
    const vehicle = route.vehicle_usage === 'STANDBY' ? 'standby' :
      route.own_transport_confirmed ? 'own' : vehicles > 0 ? 'active' : 'unavailable';
    if (vehicle === 'standby' || vehicle === 'unavailable') {
      blockers.push(vehicle === 'standby' ? 'The vehicle is on standby for this day.' : 'No vehicle or confirmed own transport is saved for this day.');
    }
    const houseboat = resolveHouseboatSightseeingDay(route.prefer_houseboats, facts.selectedHotel
      ? { isHouseboat: /house\s*boat/i.test(facts.selectedHotel) } : null);
    if (houseboat) warnings.push('The saved houseboat day suppresses additional sightseeing.');

    const master = new Map(catalogue.map(item => [item.hotspot_ID, item]));
    const smart = preserveSavedVisits && !stay;
    const nameFor = (id: number) => {
      const name = place(master.get(smart ? reviewedSightseeingVenue(id) ?? id : id)?.hotspot_name)
        || place(master.get(id)?.hotspot_name) || `Hotspot ${id}`;
      return smart ? name.replace(/&amp;/gi, '&').replace(/&#0*39;/g, "'").replace(/\s+/g, ' ') : name;
    };
    const savedVisits = rows.filter(row => row.item_type === 4 && row.hotspot_ID > 0);
    const savedIds = new Set(savedVisits.map(row => row.hotspot_ID));
    const repeatedIds = new Set(savedVisits.filter((row, index) =>
      savedVisits.findIndex(other => other.hotspot_ID === row.hotspot_ID) !== index).map(row => row.hotspot_ID));
    const fixed: FixedStop[] = [];
    function lock(id: number, name: string, from: number | null, to: number | null) {
      if (id < 1 || from === null || to === null || from >= to) {
        blockers.push(`The saved commitment ${name} is missing a valid location or time.`);
        return;
      }
      if (preserveSavedVisits && fixed.some(stop => stop.id === id && stop.start === from && stop.end === to)) return;
      fixed.push({ ref: venueRef(id), id, name, start: from, end: to });
    }
    for (const row of savedVisits.filter(row => row.hotspot_plan_own_way === 1 || (preserveSavedVisits && repeatedIds.has(row.hotspot_ID)))) {
      lock(row.hotspot_ID, nameFor(row.hotspot_ID), clock(row.hotspot_start_time), clock(row.hotspot_end_time));
    }
    for (const activity of facts.savedActivities) {
      const from = wallClock(activity.start), to = wallClock(activity.end);
      const covering = preserveSavedVisits ? savedVisits.filter(visit => linkedBookings.some(booking =>
        booking.activity_ID === activity.activityId && booking.hotspot_ID === activity.hotspotId &&
        clock(booking.activity_start_time) === from && clock(booking.activity_end_time) === to &&
        nestedBookingMatches(visit, booking))) : [];
      const visit = covering.length === 1 ? covering[0] : undefined;
      lock(activity.hotspotId, visit ? nameFor(activity.hotspotId) : activity.name || nameFor(activity.hotspotId),
        visit ? clock(visit.hotspot_start_time) : from, visit ? clock(visit.hotspot_end_time) : to);
    }
    fixed.sort((a, b) => a.start - b.start || a.end - b.end || a.id - b.id);
    const fixedIds = new Set(fixed.map(stop => stop.id));
    const others = new Set(context.travelDays.filter(day => day.day !== number)
      .flatMap(day => day.timeline.filter(row => row.kind === 'hotspot visit' && row.hotspotId && !stay?.days.has(day.day)).map(row => row.hotspotId!)));
    for (const id of moving) others.delete(id);
    const occupiedVenues = new Set([...others, ...fixedIds].flatMap(id => reviewedSightseeingVenue(id) ?? []));
    const pool = buildCandidateMap(route, rows, routeVias.map(via => via.name), catalogue, storedRoute, others, explicitManualHotspotId);
    const requiredIds = [...new Set([...savedIds, ...fixedIds])];
    const anchors = [startPoint, ...routeVias, endPoint].flatMap(item => item.point ? [item.point] : []);
    const preferred = new Set(preferredIds);
    const explicitRoute = route.direct_to_next_visiting_place ||
      (Array.isArray(route.via_selected_hotspot_ids) && route.via_selected_hotspot_ids.length > 0);
    const exploreRoad = !!corridor && !houseboat && !blockers.length && !explicitRoute &&
      key(facts.from) !== key(facts.to) && anchors.length === routeVias.length + 2 &&
      distanceFromRoute(anchors[0], [anchors.at(-1)!]) > 7;
    const distance = exploreRoad && corridor === true ? await routeCorridor(anchors,discovery?.deadlineMs) : undefined;
    if (exploreRoad && corridor === true && !distance) warnings.push('Road corridor unavailable. Showing only known route matches.');
    let outside = 0;
    const corridorMatches = new Set<number>();
    const ranked = houseboat || vehicle === 'standby' || vehicle === 'unavailable' ? [] : [...pool.candidateMap.values()]
      .flatMap(candidate => {
        const point = tripPoint(master.get(candidate.hotspotId)?.hotspot_latitude, master.get(candidate.hotspotId)?.hotspot_longitude);
        if (!point || fixedIds.has(candidate.hotspotId)) return [];
        const nearRoad = exploreRoad && !candidate.membership.length && !savedIds.has(candidate.hotspotId);
        if (corridor && explicitRoute && !candidate.membership.length && !savedIds.has(candidate.hotspotId)) return [];
        const offset = nearRoad ? (distance?.(point) ?? Infinity) : anchors.length ? distanceFromRoute(point, anchors) : Infinity;
        if (nearRoad && distance && offset > 7) outside++;
        if (nearRoad && (offset <= 7 || (Array.isArray(corridor) && corridor.includes(candidate.hotspotId)))) {
          corridorMatches.add(candidate.hotspotId);
        }
        const matched = candidate.membership.length > 0 || corridorMatches.has(candidate.hotspotId);
        if (!savedIds.has(candidate.hotspotId) && !matched && offset > 7 && !dayTripIds?.has(candidate.hotspotId)) return [];
        return [{ candidate, offset, matched }];
      })
      .sort((a, b) => Number(preferred.has(b.candidate.hotspotId)) - Number(preferred.has(a.candidate.hotspotId)) ||
        Number(approvedPreferences.has(b.candidate.hotspotId)) - Number(approvedPreferences.has(a.candidate.hotspotId)) ||
        Number(savedIds.has(b.candidate.hotspotId)) - Number(savedIds.has(a.candidate.hotspotId)) ||
        Number(b.matched) - Number(a.matched) ||
        (a.candidate.rawPriority || 9999) - (b.candidate.rawPriority || 9999) ||
        a.offset - b.offset || a.candidate.hotspotId - b.candidate.hotspotId);
    const shortlist = ranked.slice(0, Math.min(stay ? 57 : 30, Math.max(0, 58 - requiredIds.length - routeVias.length)));
    const ids = [...new Set([...requiredIds, ...shortlist.map(item => item.candidate.hotspotId)])];
    // Discovery includes city matches without a pin and stops beyond the matrix budget.
    // Only the original bounded ids may enter day.points or the road scheduler.
    const metadataIds = discovery ? [...new Set([...ids, ...ranked.map(item => item.candidate.hotspotId),
      ...[...pool.candidateMap.values()].filter(c => c.membership.length).map(c => c.hotspotId)])] : ids;
    // Keep the routing matrix bounded. Learn also needs a decision for city
    // matches that never entered it, including explicitly excluded places.
    const skippedBeforeRouting = smart || stay?.explainShortlist ? catalogue.flatMap(row => {
      const id = row.hotspot_ID;
      if (ids.includes(id)) return [];
      const candidate = pool.candidateMap.get(id) ??
        (smart ? pool.earlierDayAutoCandidates.find(c=>c.hotspotId === id) : undefined);
      if (candidate ? !candidate.membership.length && !corridorMatches.has(id) :
        ![route.location_name,route.next_visiting_location,...routeVias.map(v=>v.name)].some(city =>
          hotspotLocationMatchesCity(row.hotspot_location,place(city)) ||
          hotspotLocationMatchesCity(row.hotspot_to_location,place(city)))) return [];
      const reason = !candidate ? 'Excluded from this quotation.' :
        houseboat ? 'This houseboat day excludes sightseeing.' :
        vehicle === 'standby' || vehicle === 'unavailable' ? 'No vehicle is available for sightseeing.' :
        !tripPoint(row.hotspot_latitude,row.hotspot_longitude) ? 'A valid map pin is needed to check driving time.' :
        'Outside the first ' + shortlist.length + ' routing candidates after saved stops, preferences and priority were applied.';
      return [{ id,name:nameFor(id),reason }];
    }) : undefined;
    const [timings, verified, restrictions] = await Promise.all([
      this.db.dvi_hotspot_timing.findMany({ where: { hotspot_ID: { in: metadataIds }, ...active },
        orderBy: [{ hotspot_timing_day: 'asc' }, { hotspot_start_time: 'asc' }, { hotspot_timing_ID: 'asc' }] }),
      this.db.dvi_hotspot_verified_hours.findMany({ where: { hotspot_id: { in: metadataIds }, recheck_at: { gt: new Date() } } }),
      discovery?.restrictions ?? stay?.restrictions ?? approvedVenueRestrictions(this.db),
    ]);
    const recordedAdmissions = await appliedAdmissionIds(this.db, quoteId, planId, evidence.routeId, date,
      date === facts.date ? fixed.filter(stop => {
        const row = master.get(stop.id);
        return savedIds.has(stop.id) && (restrictions.get(stop.id)?.reservation ||
          needsAdmission.test(`${row?.hotspot_name ?? ''} ${row?.hotspot_type ?? ''}`));
      }) : []);
    const verifiedById = new Map(verified.map(row => [row.hotspot_id, row]));
    const inventory: Candidate[] = metadataIds.flatMap(id => {
      const row = master.get(id);
      if (!row) return [];
      const { windows, closed, validated, weeklyClosures } = sightseeingOperatingWindows(row,
        timings.filter(item => item.hotspot_ID === id), date, verifiedById.get(id));
      const needsBooking = needsAdmission.test(`${row.hotspot_name ?? ''} ${row.hotspot_type ?? ''}`);
      const bookings = facts.savedActivities.filter(activity => activity.hotspotId === id &&
        wallClock(activity.start) !== null && wallClock(activity.end) !== null);
      const kept = fixed.filter(stop => stop.id === id);
      const verifiedNestedAdmission = preserveSavedVisits && kept.length > 0 && kept.every(stop =>
        savedVisits.some(visit => visit.hotspot_ID === id && clock(visit.hotspot_start_time) === stop.start &&
          clock(visit.hotspot_end_time) === stop.end && linkedBookings.some(booking => nestedBookingMatches(visit, booking))));
      const bookedAdmission = recordedAdmissions.has(id) || verifiedNestedAdmission ||
        (date === facts.date && bookings.length > 0 && kept.every(stop =>
          bookings.some(activity => wallClock(activity.start)! <= stop.start && wallClock(activity.end)! >= stop.end)));
      const option = discovery ? pool.candidateMap.get(id) : shortlist.find(item => item.candidate.hotspotId === id)?.candidate;
      const preference = approvedPreferences.get(id) ??
        (windows.length && windows.every(w => w.end <= 720) ? 'morning' :
          windows.length && windows.every(w => w.start >= 960) ? 'evening' : null);
      const physicalVenueId = reviewedSightseeingVenue(id);
      const identity = physicalVenueId === undefined ? {} : { physicalVenueId,
        ...(occupiedVenues.has(physicalVenueId) && !(preserveSavedVisits && savedIds.has(id)) && { venueScheduledElsewhere: true }),
        ...((stay?.explicitVisits?.has(id) || (preserveSavedVisits && savedIds.has(id))) && { explicitVenueRepeat: true }) };
      return [{ id, ...identity, name: nameFor(id), type: row.hotspot_type ?? '',
        membership: corridorMatches.has(id) ? ['road-corridor'] : option?.membership ?? [],
        duration: row.hotspot_duration ? ((clock(row.hotspot_duration) ?? 0) + Math.ceil(row.hotspot_duration.getUTCSeconds() / 60)) || null : null,
        priority: row.hotspot_priority, rating: row.hotspot_rating, windows, weeklyClosures,
        hours: closed ? 'closed' : needsBooking && !bookedAdmission ? 'admission-unverified' : !windows.length ? 'unknown' : validated ? 'official' : 'master',
        ...(bookedAdmission && { bookedAdmission: true as const }),
        sources: validated?.sources ?? [], preference }];
    });
    const points = [startPoint, ...routeVias, ...ids.map(id => {
      const venue = master.get(id);
      return { ref: venueRef(id), name: nameFor(id), point: tripPoint(venue?.hotspot_latitude, venue?.hotspot_longitude) };
    }), endPoint];
    for (const stop of fixed) {
      if (!points.find(point => point.ref === stop.ref)?.point) blockers.push(`Coordinates for saved commitment ${stop.name} are unavailable.`);
    }
    const savedStops: SavedStop[] = [];
    const viaMarkers = new Set<string>();
    const savedMeal = rows.find(row => row.item_type === 3 && row.allow_break_hours === 1 &&
      row.via_location_name === LUNCH_LABEL && clock(row.hotspot_start_time) != null && clock(row.hotspot_end_time) != null &&
      isFullLunch(clock(row.hotspot_start_time) ?? -1, clock(row.hotspot_end_time) ?? -1));
    let lunchStop: RoutePoint | undefined;
    let lunchTime: SavedDay['lunchTime'] = savedMeal && {
      start: clock(savedMeal.hotspot_start_time)!, end: clock(savedMeal.hotspot_end_time)!,
    };
    for (const [index, row] of rows.entries()) {
      const via = routeVias.find(item => key(item.name) === key(row.via_location_name) && !viaMarkers.has(item.ref));
      if (via && row.allow_via_route === 1) {
        viaMarkers.add(via.ref);
        savedStops.push({ ref: via.ref, name: via.name, kind: 'via', start: clock(row.hotspot_end_time), end: clock(row.hotspot_end_time) });
      }
      if (!lunchStop && (facts.lunch || savedMeal) && row.item_type === 3 && row.allow_via_route === 1 && !row.allow_break_hours) {
        const venue = savedLunchVenue(row.via_location_name);
        const following = rows[index + 1];
        const meal = following?.allow_break_hours === 1 && !following.via_location_name ? rows[index + 2] : following;
        const start = clock(meal?.hotspot_start_time), end = clock(meal?.hotspot_end_time);
        if (venue && meal?.item_type === 3 && meal.allow_break_hours === 1 && meal.via_location_name === LUNCH_LABEL &&
            start != null && end != null && (clock(row.hotspot_end_time) ?? Infinity) <= start &&
            isFullLunch(start, end) && end <= deadline) {
          lunchStop = venue;
          lunchTime = { start, end };
          points.splice(-1, 0, venue);
          savedStops.push({ ref: venue.ref, name: venue.name, kind: 'lunch', start, end });
        }
      }
      if (row.item_type === 4 && row.hotspot_ID > 0) {
        savedStops.push({ ref: venueRef(row.hotspot_ID), name: nameFor(row.hotspot_ID),
          kind: (preserveSavedVisits ? fixedIds.has(row.hotspot_ID) : row.hotspot_plan_own_way === 1) ? 'fixed' : 'visit', start: clock(row.hotspot_start_time), end: clock(row.hotspot_end_time) });
      }
    }
    const savedVisitEvidence = new Set(savedStops.filter(stop => stop.kind === 'visit' || stop.kind === 'fixed'));
    for (const stop of fixed) {
      if (!savedStops.some(item => item.ref === stop.ref && item.start !== null && item.end !== null && item.start <= stop.start && item.end >= stop.end)) {
        const after = savedStops.findIndex(item => item.start !== null && item.start > stop.start);
        savedStops.splice(after < 0 ? savedStops.length : after, 0, { ...stop, kind: 'fixed' });
      }
    }
    const viaEvidence = preserveSavedVisits && viaMarkers.size !== routeVias.length
      ? recoverSavedViaStops(savedStops, routeVias, { visits: savedVisitEvidence, cityViaRefs, points, locations: master })
      : { stops: savedStops, warnings: [] };
    warnings.push(...viaEvidence.warnings);
    if (viaMarkers.size !== routeVias.length && !viaEvidence.warnings.length) {
      warnings.push('The saved timeline does not locate every via stop, so its road total cannot be recalculated as saved.');
    }
    const departureKind = facts.departureDay ? context.departure.mode as SavedDay['departureKind'] : null;
    const profile: ReuseProfile = { routeKey, storedLocationId: String(route.location_id),
      from: { id: key(facts.from), name: facts.from }, to: { id: key(facts.to), name: facts.to },
      vias: routeVias.map(via => ({ id: key(via.name), name: via.name })), weekday: new Date(date).getUTCDay(),
      dayType: facts.departureDay ? 'departure' : number === 1 ? 'arrival' : key(facts.from) === key(facts.to) ? 'sightseeing' : 'transfer',
      exploreDestination: route.direct_to_next_visiting_place === 1, vehicle, sightseeingAllowed: !houseboat,
      departureKind, lunch: Boolean(facts.lunch) };
    const day = withVenueRestrictions({ quoteId, routeId: evidence.routeId, day: number, savedDate: facts.date, date,
      route: { from: facts.from, to: facts.to }, start, deadline, departureKind,
      departure: facts.departureDay ? wallClock(context.departure.time) : null, lunch: Boolean(facts.lunch || savedMeal), lunchRequired: Boolean(facts.lunch), vehicle,
      arrival: number === 1 ? wallClock(context.arrival.time) : null, sightseeingAllowed: !houseboat,
      points, vias: routeVias, fixed, candidates: inventory, approved, blockers, warnings,
      ...(lunchStop && { lunchStop }), ...(lunchTime && { lunchTime }),
      ...(skippedBeforeRouting && {skippedBeforeRouting}),
      saved: { stops: viaEvidence.stops, ...savedDrive(rows), arrival: clock(rows.filter(row => row.item_type === (facts.departureDay ? 7 : 6)).at(-1)
        ?.[facts.departureDay ? 'hotspot_end_time' : 'hotspot_start_time']) } }, restrictions);
    if (!discovery) return { planId, profile, day,
      ...(facts.pickupHotel && facts.selectedHotel && !facts.departureDay &&
        facts.pickupHotel.trim().toLowerCase() === facts.selectedHotel.trim().toLowerCase() && { samePickupAndOvernightHotel: true }),
      ...(route.location_id === 0n && !facts.pickupHotel && !facts.selectedHotel && { hotelFreeImport: true }) };
    const routing = new Set(ids);
    const roadDiscovery: RoadDiscovery | undefined = exploreRoad && corridor === true ? {
      code: distance ? 'ROAD_CORRIDOR' : 'ROAD_UNAVAILABLE',
      matched: corridorMatches.size, outside, outsideCode:'OUTSIDE_CORRIDOR',
    } : undefined;
    return { planId, profile, roadDiscovery, corridorGraph:distance?.graph, inventory: day.candidates, day: { ...day, candidates: day.candidates.filter(c => routing.has(c.id)) } };
  }
}
