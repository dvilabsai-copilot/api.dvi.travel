import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma, dvi_itinerary_route_hotspot_details } from '@prisma/client';
import { buildCandidateMap } from '../../../../scripts/analyze-itinerary-hotspot-scenarios';
import { PrismaService } from '../../../prisma.service';
import { resolveHouseboatSightseeingDay } from '../engines/helpers/timeline-travel-data.service';
import { approvedStops, hotspotRouteKey, hotspotVenueKey, matchingHours, validatedHoursRules } from './automatic-hotspot-reuse';
import { TripAdvisorContextService, tripAdvisorMasterHours } from './trip-advisor-context';
import { distanceFromRoute, tripPoint } from './trip-advisor-road';
import { approvedVenueRestrictions, type VenueRestrictions } from './destination-intelligence.service';
import { END, START, venueRef, viaRef, type Candidate, type FixedStop, type ReuseProfile, type RoutePoint, type SavedDay, type SavedStop } from './daily-optimization.types';

const active = { status: 1, deleted: 0 };
const clock = (value: Date | null | undefined) => value instanceof Date
  ? value.getUTCHours() * 60 + value.getUTCMinutes() : null;
const wallClock = (value: string | null | undefined) => value ? Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5)) : null;
const place = (name: string | null | undefined) => String(name ?? '').split('|')[0].trim();
const key = (name: string | null | undefined) => place(name).toLowerCase().replace(/\s+/g, ' ');
const needsAdmission = /\b(safari|boat(?:ing| ride| cruise)|show|performance|sound and light|kathakali|kalaripayattu|ropeway|trek)\b/i;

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

  private async matchingHotelPoint(hotelId: number | null, routeCity: string) {
    if (!hotelId) return null;
    const selected = await this.db.dvi_hotel.findUnique({ where: { hotel_id: hotelId },
      select: { hotel_name: true, hotel_address: true, hotel_latitude: true, hotel_longitude: true, hotel_place: true } });
    const direct = tripPoint(selected?.hotel_latitude, selected?.hotel_longitude);
    if (direct || !selected?.hotel_name?.trim() || !selected.hotel_address?.trim()) return direct;
    // Local hotel masters can contain multiple supplier rows for the very same property.
    // Use only a full address and name match, and require the matching rows to agree on the location.
    const matches = await this.db.dvi_hotel.findMany({ where: {
      hotel_name: selected.hotel_name, hotel_address: selected.hotel_address,
      deleted: false, status: 1, hotel_latitude: { not: null }, hotel_longitude: { not: null },
    }, orderBy: { hotel_id: 'asc' }, select: { hotel_latitude: true, hotel_longitude: true } });
    const valid = matches.flatMap(row => {
      const point = tripPoint(row.hotel_latitude, row.hotel_longitude);
      return point ? [point] : [];
    });
    const city = place(selected.hotel_place || routeCity).split(',')[0].trim();
    const postcode = selected.hotel_address.match(/\b\d{6}\b/)?.[0];
    if (!valid.length && city && postcode) {
      const name = selected.hotel_name.trim();
      const supplier = await this.db.tbo_hotel_master.findMany({ where: {
        status: 1, city_name: city, hotel_name: { in: [name, `${name} ${city}`] },
        hotel_address: { contains: postcode },
      }, orderBy: { id: 'asc' }, select: { hotel_address: true, hotel_latitude: true, hotel_longitude: true } });
      const localWords = new Set(selected.hotel_address.toLowerCase().match(/[a-z]{4,}/g));
      for (const row of supplier) {
        const common = [...new Set(row.hotel_address?.toLowerCase().match(/[a-z]{4,}/g))].filter(word => localWords.has(word));
        const point = common.length >= 2 ? tripPoint(row.hotel_latitude, row.hotel_longitude) : null;
        if (point) valid.push(point);
      }
    }
    const locations = new Set(valid.map(point => `${point.lat.toFixed(4)},${point.lon.toFixed(4)}`));
    return locations.size === 1 ? valid[0] : null;
  }

  async load(quoteId: string, number: number, previewDate?: string, preferredIds: number[] = [], stay?: {
    days: ReadonlySet<number>; trip: Awaited<ReturnType<TripAdvisorContextService['load']>>; restrictions?: VenueRestrictions;
  }): Promise<{ planId: number; day: SavedDay; profile: ReuseProfile }> {
    const { planId, context, endpointSources } = stay?.trip ?? await this.advisor.load(quoteId);
    const facts = context.travelDays[number - 1];
    const evidence = endpointSources[number - 1];
    if (!facts?.date || !evidence) throw new NotFoundException('Itinerary day not found.');
    const route = await this.db.dvi_itinerary_route_details.findFirst({
      where: { itinerary_route_ID: evidence.routeId, itinerary_plan_ID: planId, ...active },
    });
    if (!route) throw new NotFoundException('Itinerary day not found.');

    const date = previewDate ?? facts.date;
    const weekday = (new Date(date).getUTCDay() + 6) % 7;
    const routeKey = hotspotRouteKey(route.location_name, route.next_visiting_location);
    const [rows, vias, catalogue, storedRoute, vehicles, prior] = await Promise.all([
      this.db.dvi_itinerary_route_hotspot_details.findMany({ where: { itinerary_route_ID: evidence.routeId, itinerary_plan_ID: planId, ...active },
        orderBy: [{ hotspot_order: 'asc' }, { route_hotspot_ID: 'asc' }] }),
      this.db.dvi_itinerary_via_route_details.findMany({ where: { itinerary_route_ID: evidence.routeId, itinerary_plan_ID: planId, ...active },
        orderBy: { itinerary_via_route_ID: 'asc' } }),
      this.db.dvi_hotspot_place.findMany({ where: active, orderBy: { hotspot_ID: 'asc' }, select: {
        hotspot_ID: true, hotspot_name: true, hotspot_address: true, hotspot_location: true, hotspot_to_location: true,
        hotspot_type: true, hotspot_priority: true, hotspot_rating: true, hotspot_duration: true,
        hotspot_latitude: true, hotspot_longitude: true, city_boundaries: true,
      } }),
      this.db.dvi_stored_locations.findUnique({ where: { location_ID: route.location_id } }),
      this.db.dvi_itinerary_plan_vehicle_details.count({ where: { itinerary_plan_id: planId, ...active } }),
      this.db.dvi_approved_hotspot_day_plans.findUnique({ where: { route_key: routeKey } }),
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
    const routeVias: RoutePoint[] = vias.map((via, index) => {
      const name = place(via.itinerary_via_location_name);
      const stored = namedPoints.find(item => item.via_route_location_ID === BigInt(via.itinerary_via_location_ID) && key(item.via_route_location) === key(name))
        ?? namedPoints.find(item => key(item.via_route_location) === key(name));
      const advisorPoint = facts.waypoints.find(item => key(item.name) === key(name));
      return { ref: viaRef(index), name,
        point: tripPoint(stored?.via_route_location_lattitude, stored?.via_route_location_longitude) ?? advisorPoint?.point ?? null };
    });
    const blockers: string[] = [];
    const warnings: string[] = [];
    const startPoint = { ref: START, name: facts.start.name ?? facts.from, point: facts.start.point };
    const endPoint = { ref: END, name: facts.end.name ?? facts.to, point: facts.end.point };
    const [pickupHotelPoint, overnightHotelPoint] = await Promise.all([
      facts.pickupHotel ? evidence.pickupHotelPoint ?? this.matchingHotelPoint(evidence.pickupHotelId, facts.from) : null,
      facts.selectedHotel && !facts.departureDay
        ? evidence.overnightHotelPoint ?? this.matchingHotelPoint(evidence.overnightHotelId, facts.to) : null,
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
    if (!startPoint.point || !endPoint.point) blockers.push('The start or end coordinates are missing.');
    if (facts.pickupHotel && !pickupHotelPoint) blockers.push('Coordinates for the selected pickup hotel are unavailable.');
    if (facts.selectedHotel && !facts.departureDay && !overnightHotelPoint) blockers.push('Coordinates for the selected overnight hotel are unavailable.');
    if (number > 1 && !facts.pickupHotel) warnings.push('Pickup uses the saved route location because a pickup hotel is not selected.');
    if (!facts.departureDay && !facts.selectedHotel) warnings.push('Arrival uses the saved route location because an overnight hotel is not selected.');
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
    const nameFor = (id: number) => place(master.get(id)?.hotspot_name) || `Hotspot ${id}`;
    const savedIds = new Set(rows.filter(row => row.item_type === 4 && row.hotspot_ID > 0).map(row => row.hotspot_ID));
    const fixed: FixedStop[] = [];
    function lock(id: number, name: string, from: number | null, to: number | null) {
      if (id < 1 || from === null || to === null || from >= to) {
        blockers.push(`The saved commitment ${name} is missing a valid location or time.`);
        return;
      }
      fixed.push({ ref: venueRef(id), id, name, start: from, end: to });
    }
    for (const row of rows.filter(row => row.item_type === 4 && row.hotspot_plan_own_way === 1)) {
      lock(row.hotspot_ID, nameFor(row.hotspot_ID), clock(row.hotspot_start_time), clock(row.hotspot_end_time));
    }
    for (const activity of facts.savedActivities) {
      lock(activity.hotspotId, activity.name || nameFor(activity.hotspotId), wallClock(activity.start), wallClock(activity.end));
    }
    fixed.sort((a, b) => a.start - b.start || a.end - b.end || a.id - b.id);
    const fixedIds = new Set(fixed.map(stop => stop.id));
    const others = new Set(context.travelDays.filter(day => day.day !== number)
      .flatMap(day => day.timeline.filter(row => row.kind === 'hotspot visit' && row.hotspotId && !stay?.days.has(day.day)).map(row => row.hotspotId!)));
    const pool = buildCandidateMap(route, rows, routeVias.map(via => via.name), catalogue, storedRoute, others);
    const requiredIds = [...new Set([...savedIds, ...fixedIds])];
    const anchors = [startPoint, ...routeVias, endPoint].flatMap(item => item.point ? [item.point] : []);
    const preferred = new Set(preferredIds);
    const shortlist = houseboat || vehicle === 'standby' || vehicle === 'unavailable' ? [] : [...pool.candidateMap.values()]
      .flatMap(candidate => {
        const point = tripPoint(master.get(candidate.hotspotId)?.hotspot_latitude, master.get(candidate.hotspotId)?.hotspot_longitude);
        if (!point || fixedIds.has(candidate.hotspotId)) return [];
        const offset = anchors.length ? distanceFromRoute(point, anchors) : Infinity;
        const matched = candidate.membership.length > 0;
        if (!savedIds.has(candidate.hotspotId) && !matched && offset > 7) return [];
        return [{ candidate, offset, matched }];
      })
      .sort((a, b) => Number(preferred.has(b.candidate.hotspotId)) - Number(preferred.has(a.candidate.hotspotId)) ||
        Number(approvedPreferences.has(b.candidate.hotspotId)) - Number(approvedPreferences.has(a.candidate.hotspotId)) ||
        Number(savedIds.has(b.candidate.hotspotId)) - Number(savedIds.has(a.candidate.hotspotId)) ||
        Number(b.matched) - Number(a.matched) ||
        (a.candidate.rawPriority || 9999) - (b.candidate.rawPriority || 9999) ||
        a.offset - b.offset || a.candidate.hotspotId - b.candidate.hotspotId)
      .slice(0, Math.min(stay ? 57 : 30, Math.max(0, 58 - requiredIds.length - routeVias.length)));
    const ids = [...new Set([...requiredIds, ...shortlist.map(item => item.candidate.hotspotId)])];
    const [timings, verified, restrictions] = await Promise.all([
      this.db.dvi_hotspot_timing.findMany({ where: { hotspot_ID: { in: ids }, ...active },
        orderBy: [{ hotspot_timing_day: 'asc' }, { hotspot_start_time: 'asc' }, { hotspot_timing_ID: 'asc' }] }),
      this.db.dvi_hotspot_verified_hours.findMany({ where: { hotspot_id: { in: ids }, recheck_at: { gt: new Date() } } }),
      stay?.restrictions ?? approvedVenueRestrictions(this.db),
    ]);
    const verifiedById = new Map(verified.map(row => [row.hotspot_id, row]));
    const candidates: Candidate[] = ids.flatMap(id => {
      const row = master.get(id);
      if (!row) return [];
      const masterHours = tripAdvisorMasterHours(timings.filter(item => item.hotspot_ID === id), weekday);
      const previous = verifiedById.get(id);
      const venue = { name: row.hotspot_name ?? '', location: row.hotspot_location ?? '', address: row.hotspot_address ?? '' };
      const validated = previous?.venue_key === hotspotVenueKey(venue)
        ? matchingHours(validatedHoursRules(id, previous.rules), date) : undefined;
      const windows = validated ? validated.windows : masterHours.today.flatMap(item => {
        if (item.closed) return [];
        if (item.allDay) return [{ start: 0, end: 1440 }];
        const start = wallClock(item.opens), end = wallClock(item.closes);
        return start !== null && end !== null && start < end ? [{ start, end }] : [];
      });
      const closed = validated ? validated.closed === true :
        masterHours.today.length > 0 && masterHours.today.every(row => row.closed);
      const needsBooking = needsAdmission.test(`${venue.name} ${row.hotspot_type ?? ''}`);
      const bookings = facts.savedActivities.filter(activity => activity.hotspotId === id &&
        wallClock(activity.start) !== null && wallClock(activity.end) !== null);
      const bookedAdmission = date === facts.date && bookings.length > 0 && fixed.filter(stop => stop.id === id)
        .every(stop => bookings.some(activity => wallClock(activity.start)! <= stop.start && wallClock(activity.end)! >= stop.end));
      const option = shortlist.find(item => item.candidate.hotspotId === id);
      const preference = approvedPreferences.get(id) ??
        (windows.length && windows.every(w => w.end <= 720) ? 'morning' :
          windows.length && windows.every(w => w.start >= 960) ? 'evening' : null);
      return [{ id, name: nameFor(id), type: row.hotspot_type ?? '', membership: option?.candidate.membership ?? [],
        duration: row.hotspot_duration ? ((clock(row.hotspot_duration) ?? 0) + Math.ceil(row.hotspot_duration.getUTCSeconds() / 60)) || null : null,
        priority: row.hotspot_priority, rating: row.hotspot_rating, windows, weeklyClosures: masterHours.weeklyClosures,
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
    for (const row of rows) {
      const via = routeVias.find(item => key(item.name) === key(row.via_location_name) && !viaMarkers.has(item.ref));
      if (via && row.allow_via_route === 1) {
        viaMarkers.add(via.ref);
        savedStops.push({ ref: via.ref, name: via.name, kind: 'via', start: clock(row.hotspot_end_time), end: clock(row.hotspot_end_time) });
      }
      if (row.item_type === 4 && row.hotspot_ID > 0) {
        savedStops.push({ ref: venueRef(row.hotspot_ID), name: nameFor(row.hotspot_ID),
          kind: row.hotspot_plan_own_way === 1 ? 'fixed' : 'visit', start: clock(row.hotspot_start_time), end: clock(row.hotspot_end_time) });
      }
    }
    for (const stop of fixed) {
      if (!savedStops.some(item => item.ref === stop.ref && item.start !== null && item.end !== null && item.start <= stop.start && item.end >= stop.end)) {
        const after = savedStops.findIndex(item => item.start !== null && item.start > stop.start);
        savedStops.splice(after < 0 ? savedStops.length : after, 0, { ...stop, kind: 'fixed' });
      }
    }
    if (viaMarkers.size !== routeVias.length) warnings.push('The saved timeline does not locate every via stop, so its road total cannot be recalculated as saved.');
    const departureKind = facts.departureDay ? context.departure.mode as SavedDay['departureKind'] : null;
    const profile: ReuseProfile = { routeKey, storedLocationId: String(route.location_id),
      from: { id: key(facts.from), name: facts.from }, to: { id: key(facts.to), name: facts.to },
      vias: routeVias.map(via => ({ id: key(via.name), name: via.name })), weekday: new Date(date).getUTCDay(),
      dayType: facts.departureDay ? 'departure' : number === 1 ? 'arrival' : key(facts.from) === key(facts.to) ? 'sightseeing' : 'transfer',
      exploreDestination: route.direct_to_next_visiting_place === 1, vehicle, sightseeingAllowed: !houseboat,
      departureKind, lunch: Boolean(facts.lunch) };
    return { planId, profile, day: withVenueRestrictions({ quoteId, routeId: evidence.routeId, day: number, savedDate: facts.date, date,
      route: { from: facts.from, to: facts.to }, start, deadline, departureKind,
      departure: facts.departureDay ? wallClock(context.departure.time) : null, lunch: Boolean(facts.lunch), vehicle,
      arrival: number === 1 ? wallClock(context.arrival.time) : null, sightseeingAllowed: !houseboat,
      points, vias: routeVias, fixed, candidates, approved, blockers, warnings,
      saved: { stops: savedStops, ...savedDrive(rows), arrival: clock(rows.filter(row => row.item_type === (facts.departureDay ? 7 : 6)).at(-1)
        ?.[facts.departureDay ? 'hotspot_end_time' : 'hotspot_start_time']) } }, restrictions) };
  }
}
