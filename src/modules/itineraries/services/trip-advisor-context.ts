import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma, dvi_hotspot_timing, dvi_itinerary_route_details, dvi_itinerary_route_hotspot_details } from '@prisma/client';
import { buildCandidateMap } from '../../../../scripts/analyze-itinerary-hotspot-scenarios';
import { PrismaService } from '../../../prisma.service';
import { requiresLunch } from '../engines/helpers/timeline-lunch-policy';
import { parseHotelSelectionSnapshot } from '../utils/hotel-selection-identity.util';
import { buildHotelSelectionState } from '../utils/hotel-selection-view-state.util';
import { hotspotVenueKey, matchingHours, validatedHoursRules } from './automatic-hotspot-reuse';
import { distanceFromRoute, tripAdvisorRoadTable, tripPoint, type RoadTravel, type TripPoint } from './trip-advisor-road';

const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const active = { deleted: 0, status: 1 };
const maxCandidates = 12;

const localDate = (value: Date | null) => value?.toISOString().slice(0, 10) ?? null;
const clock = (value: Date | null) => value?.toISOString().slice(11, 16) ?? null;
const minutes = (value: Date | null) => value ? value.getUTCHours() * 60 + value.getUTCMinutes() + value.getUTCSeconds() / 60 : null;
const label = (value: string | null | undefined) => String(value ?? '').split('|')[0].trim().slice(0, 180);
const locationKey = (value: string | null | undefined) => label(value).toLowerCase();

// A supplier code can resolve to a namesake property in a different city.
// A spelling difference alone (or a distant resort alone) is not evidence.
export function conflictingSupplierLocation(hotel: TripPoint | null, supplierCity: string | null,
  destination: TripPoint | null, routeName: string | null) {
  const target = locationKey(routeName).split(',')[0].trim();
  const city = locationKey(supplierCity).split(',')[0].trim();
  return !!(hotel && destination && city && target && city !== target &&
    distanceFromRoute(hotel, [destination]) > 100);
}

const timelineTypes: Record<number, string> = {
  1: 'arrival, hotel checkout or rest', 2: 'transfer/rest', 3: 'travel or break', 4: 'hotspot visit', 5: 'hotel check-in travel',
  6: 'hotel check-in', 7: 'airport or departure transfer',
};

export function tripAdvisorMasterHours(rows: dvi_hotspot_timing[], weekday: number) {
  return {
    weeklyClosures: days.filter((_, index) => {
      const entries = rows.filter(row => row.hotspot_timing_day === index);
      return entries.length > 0 && entries.every(row => row.hotspot_closed === 1);
    }),
    today: rows.filter(row => row.hotspot_timing_day === weekday).map(row => ({
      closed: row.hotspot_closed === 1, allDay: row.hotspot_open_all_time === 1,
      opens: clock(row.hotspot_start_time), closes: clock(row.hotspot_end_time),
    })),
  };
}

function pointLabel(name: string | null, point: TripPoint | null) { return { name, point }; }

function travelEvent(location: string | null, at: Date | null, transportType: number) {
  const mode = transportType === 1 ? 'flight' : transportType === 2 ? 'train' : 'road';
  return { location: label(location), date: localDate(at), time: clock(at), transportType, mode };
}

function fixedLunch(route: dvi_itinerary_route_details, arrival: Date | null, isArrivalDay: boolean, isDepartureDay: boolean) {
  return requiresLunch({ isArrivalDay, isDepartureDay,
    arrivalSeconds: (minutes(arrival) ?? minutes(route.route_start_time) ?? 0) * 60,
    routeStartSeconds: (minutes(route.route_start_time) ?? 0) * 60,
    routeEndSeconds: (minutes(route.route_end_time) ?? 0) * 60 })
    ? { start: '13:00', end: '13:45' } : null;
}

@Injectable()
export class TripAdvisorContextService {
  constructor(@Inject(PrismaService) private readonly db: Prisma.TransactionClient) {}

  private async loadPlan(quoteId: string, planId?: number) {
    const plan = await this.db.dvi_itinerary_plan_details.findFirst({ where: { itinerary_quote_ID: quoteId, deleted: 0,
      ...(planId !== undefined && { itinerary_plan_ID: planId }) },
      orderBy: { itinerary_plan_ID: 'desc' }, select: {
        itinerary_plan_ID: true, arrival_location: true, departure_location: true, trip_start_date_and_time: true,
        trip_end_date_and_time: true, pick_up_date_and_time: true, arrival_type: true, departure_type: true,
        total_adult: true, total_children: true, total_infants: true, no_of_nights: true, itinerary_preference: true,
        selected_hotel_group_type: true, transport_overnight_location_name: true,
      } });
    if (!plan) throw new NotFoundException('Itinerary not found.');
    return plan;
  }

  private async loadRoutes(planId: number) {
    const routes = await this.db.dvi_itinerary_route_details.findMany({ where: { itinerary_plan_ID: planId, ...active },
      orderBy: [{ itinerary_route_date: 'asc' }, { itinerary_route_ID: 'asc' }] });
    if (!routes.length) throw new NotFoundException('No saved itinerary days were found.');
    return routes;
  }

  async loadCommitments(quoteId: string) {
    const plan = await this.loadPlan(quoteId);
    const planId = plan.itinerary_plan_ID;
    const [routes, vias, activities, manualVisits] = await Promise.all([
      this.loadRoutes(planId),
      this.db.dvi_itinerary_via_route_details.findMany({ where: { itinerary_plan_ID: planId, ...active },
        orderBy: { itinerary_via_route_ID: 'asc' }, select: { itinerary_route_ID: true, itinerary_via_location_name: true } }),
      this.db.dvi_itinerary_route_activity_details.findMany({ where: { itinerary_plan_ID: planId, ...active },
        orderBy: [{ activity_order: 'asc' }, { route_activity_ID: 'asc' }], select: {
          itinerary_route_ID: true, activity_ID: true, activity_start_time: true, activity_end_time: true,
        } }),
      this.db.dvi_itinerary_route_hotspot_details.findMany({ where: { itinerary_plan_ID: planId, ...active, item_type: 4, hotspot_plan_own_way: 1 },
        orderBy: [{ hotspot_order: 'asc' }, { route_hotspot_ID: 'asc' }], select: {
          itinerary_route_ID: true, hotspot_ID: true, hotspot_start_time: true, hotspot_end_time: true,
        } }),
    ]);
    const [activityNames, hotspotNames] = await Promise.all([
      this.db.dvi_activity.findMany({ where: { activity_id: { in: activities.map(row => row.activity_ID) } },
        select: { activity_id: true, activity_title: true } }),
      this.db.dvi_hotspot_place.findMany({ where: { hotspot_ID: { in: manualVisits.map(row => row.hotspot_ID) } },
        select: { hotspot_ID: true, hotspot_name: true } }),
    ]);
    const last = routes[routes.length - 1];
    return {
      arrival: travelEvent(plan.arrival_location, plan.trip_start_date_and_time, plan.arrival_type),
      pickup: { date: localDate(plan.pick_up_date_and_time), time: clock(plan.pick_up_date_and_time) },
      departure: travelEvent(plan.departure_location, plan.trip_end_date_and_time, plan.departure_type),
      reportBy: { date: localDate(last.itinerary_route_date), time: clock(last.route_end_time) },
      days: routes.map((route, index) => {
        const id = route.itinerary_route_ID;
        const isDepartureDay = index === routes.length - 1;
        return { day: index + 1, date: localDate(route.itinerary_route_date),
          overnightDestination: isDepartureDay ? null : label(route.next_visiting_location),
          hotelCutoff: isDepartureDay ? null : clock(route.route_end_time),
          lunch: fixedLunch(route, plan.trip_start_date_and_time, index === 0, isDepartureDay),
          via: vias.filter(row => row.itinerary_route_ID === id).map(row => label(row.itinerary_via_location_name)).filter(Boolean),
          activities: activities.filter(row => row.itinerary_route_ID === id).map(row => ({
            name: label(activityNames.find(name => name.activity_id === row.activity_ID)?.activity_title) || 'Saved activity',
            start: clock(row.activity_start_time), end: clock(row.activity_end_time),
          })),
          manualVisits: manualVisits.filter(row => row.itinerary_route_ID === id).map(row => ({
            name: label(hotspotNames.find(name => name.hotspot_ID === row.hotspot_ID)?.hotspot_name) || 'Saved manual visit',
            start: clock(row.hotspot_start_time), end: clock(row.hotspot_end_time),
          })),
        };
      }),
    };
  }

  async load(quoteId: string, expectedPlanId?: number, useCityEndpoints = false) {
    const plan = await this.loadPlan(quoteId, expectedPlanId);
    const planId = plan.itinerary_plan_ID;
    const [routes, timeline, vias, bookedActivities, hotels, catalogue] = await Promise.all([
      this.loadRoutes(planId),
      this.db.dvi_itinerary_route_hotspot_details.findMany({ where: { itinerary_plan_ID: planId, ...active },
        orderBy: [{ itinerary_route_ID: 'asc' }, { hotspot_order: 'asc' }, { route_hotspot_ID: 'asc' }] }),
      this.db.dvi_itinerary_via_route_details.findMany({ where: { itinerary_plan_ID: planId, ...active },
        orderBy: { itinerary_via_route_ID: 'asc' } }),
      this.db.dvi_itinerary_route_activity_details.findMany({ where: { itinerary_plan_ID: planId, ...active },
        orderBy: [{ activity_order: 'asc' }, { route_activity_ID: 'asc' }], select: {
          activity_ID: true, itinerary_route_ID: true, hotspot_ID: true, activity_start_time: true, activity_end_time: true,
        } }),
      this.db.dvi_itinerary_plan_hotel_details.findMany({ where: { itinerary_plan_id: planId, ...active, hotel_required: 1, group_type: { gt: 0 } },
        orderBy: [{ group_type: 'asc' }, { itinerary_plan_hotel_details_ID: 'desc' }] }),
      this.db.dvi_hotspot_place.findMany({ where: active, orderBy: { hotspot_ID: 'asc' }, select: {
        hotspot_ID: true, hotspot_name: true, hotspot_address: true, hotspot_type: true, hotspot_location: true,
        hotspot_to_location: true, city_boundaries: true, hotspot_latitude: true, hotspot_longitude: true,
        hotspot_duration: true, hotspot_priority: true, hotspot_rating: true,
      } }),
    ]);

    const group = hotels.some(row => row.group_type === plan.selected_hotel_group_type)
      ? plan.selected_hotel_group_type! : hotels[0]?.group_type ?? 1;
    const [hotelSelection] = buildHotelSelectionState({ tabs: [{ groupType: group }], rows: hotels, requiredRoutes: routes });
    const selectedHotels = new Map(routes.map(route => {
      const id = route.itinerary_route_ID;
      const selected = hotelSelection?.routes.find(row => row.routeId === id)?.selected;
      const row = hotels.find(hotel => hotel.itinerary_plan_hotel_details_ID === selected?.itineraryPlanHotelDetailsId) ??
        hotels.find(hotel => hotel.group_type === group && hotel.itinerary_route_id === id && Boolean(hotel.hotel_id || hotel.hotel_code));
      const snapshot = row ? parseHotelSelectionSnapshot(row) : null;
      return [id, { hotelId: row?.hotel_id, code: String(selected?.providerHotelCode || snapshot?.providerHotelCode || row?.hotel_code || ''),
        name: selected?.hotelName || snapshot?.hotelName }];
    }));
    const selection = [...selectedHotels.values()];
    const viaNames = [...new Set(vias.map(row => label(row.itinerary_via_location_name)).filter(Boolean))];
    const [storedRoutes, storedVias, ownedHotels, supplierHotels, activityNames] = await Promise.all([
      this.db.dvi_stored_locations.findMany({ where: { location_ID: { in: routes.map(row => row.location_id) } } }),
      this.db.dvi_stored_locations.findMany({ where: { ...active, OR: [{ source_location: { in: viaNames } },
        { destination_location: { in: viaNames } }] }, orderBy: { location_ID: 'asc' }, select: {
        source_location: true, source_location_lattitude: true, source_location_longitude: true,
        destination_location: true, destination_location_lattitude: true, destination_location_longitude: true,
      } }),
      this.db.dvi_hotel.findMany({ where: { hotel_id: { in: selection.flatMap(row => row.hotelId ? [row.hotelId] : []) } },
        select: { hotel_id: true, hotel_name: true, hotel_latitude: true, hotel_longitude: true } }),
      this.db.tbo_hotel_master.findMany({ where: { tbo_hotel_code: { in: selection.flatMap(row => row.code ? [row.code] : []) } },
        select: { tbo_hotel_code: true, hotel_name: true, hotel_latitude: true, hotel_longitude: true, city_name: true } }),
      this.db.dvi_activity.findMany({ where: { activity_id: { in: bookedActivities.map(row => row.activity_ID) } },
        select: { activity_id: true, activity_title: true } }),
    ]);
    const viaPoints = new Map<string, TripPoint>();
    const viaKeys = new Set(viaNames.map(locationKey));
    for (const row of storedVias) {
      for (const [name, point] of [
        [locationKey(row.source_location), tripPoint(row.source_location_lattitude, row.source_location_longitude)],
        [locationKey(row.destination_location), tripPoint(row.destination_location_lattitude, row.destination_location_longitude)],
      ] as const) {
        if (point && viaKeys.has(name) && !viaPoints.has(name)) viaPoints.set(name, point);
      }
    }
    // Imported routes may lack a location ID. Reuse an exact label only when
    // independently saved endpoints on this quote agree on the same pin.
    const known = new Map<string, TripPoint | null>();
    for (const row of storedRoutes) {
      for (const [key, point] of [
        [locationKey(row.source_location), tripPoint(row.source_location_lattitude, row.source_location_longitude)],
        [locationKey(row.destination_location), tripPoint(row.destination_location_lattitude, row.destination_location_longitude)],
      ] as const) {
        if (!key || !point) continue;
        const prior = known.get(key);
        if (prior === undefined) known.set(key, point);
        else if (prior && (prior.lat !== point.lat || prior.lon !== point.lon)) known.set(key, null);
      }
    }
    const hotelByRoute = new Map([...selectedHotels].map(([id, selected]) => {
      const supplier = supplierHotels.find(hotel => hotel.tbo_hotel_code === selected.code);
      const own = ownedHotels.find(hotel => hotel.hotel_id === selected.hotelId);
      const name = label(selected.name || supplier?.hotel_name || own?.hotel_name);
      const point = tripPoint(supplier?.hotel_latitude, supplier?.hotel_longitude) ?? tripPoint(own?.hotel_latitude, own?.hotel_longitude);
      const supplierCity = label(supplier?.city_name) || null;
      const route = routes.find(r => r.itinerary_route_ID === id);
      const stored = storedRoutes.find(r => r.location_ID === route?.location_id);
      const destination = tripPoint(stored?.destination_location_lattitude, stored?.destination_location_longitude);
      const conflict = conflictingSupplierLocation(point, supplierCity, destination, route?.next_visiting_location ?? null);
      return [id, name ? { name, point: conflict ? null : point, supplierCity, conflict } : null];
    }));
    const cityPoints = new Map<string, TripPoint | null>();
    if (useCityEndpoints) {
      const unresolved = [...new Set(routes.flatMap((route, index) => {
        const stored = storedRoutes.find(row => row.location_ID === route.location_id);
        const from = label(route.location_name), to = label(route.next_visiting_location);
        const terminalPickup = index === 0 && (plan.arrival_type === 1 || plan.arrival_type === 2);
        const terminalArrival = index === routes.length - 1 && (plan.departure_type === 1 || plan.departure_type === 2);
        const pickupHotel = index > 0 && hotelByRoute.get(routes[index - 1].itinerary_route_ID);
        return [
          !terminalPickup && !pickupHotel && !tripPoint(stored?.source_location_lattitude, stored?.source_location_longitude) ? from : '',
          !terminalArrival && !hotelByRoute.get(route.itinerary_route_ID) &&
            !tripPoint(stored?.destination_location_lattitude, stored?.destination_location_longitude) ? to : '',
        ].filter(name => name && !known.has(locationKey(name)));
      }))];
      if (unresolved.length) {
        const cityKeys = new Set(unresolved.map(locationKey));
        const locations = await this.db.dvi_stored_locations.findMany({ where: { ...active, OR: [
          { source_location: { in: unresolved } }, { destination_location: { in: unresolved } },
        ] }, select: { source_location: true, source_location_city: true, source_location_lattitude: true,
          source_location_longitude: true, destination_location: true, destination_location_city: true,
          destination_location_lattitude: true, destination_location_longitude: true } });
        for (const row of locations) {
          for (const [name, city, lat, lon] of [
            [row.source_location, row.source_location_city, row.source_location_lattitude, row.source_location_longitude],
            [row.destination_location, row.destination_location_city, row.destination_location_lattitude, row.destination_location_longitude],
          ]) {
            const key = locationKey(name);
            const point = tripPoint(lat, lon);
            if (!point || !cityKeys.has(key) || key !== locationKey(city)) continue;
            const existing = cityPoints.get(key);
            if (existing === undefined) cityPoints.set(key, point);
            else if (existing && (existing.lat !== point.lat || existing.lon !== point.lon)) cityPoints.set(key, null);
          }
        }
      }
    }

    const master = new Map(catalogue.map(row => [row.hotspot_ID, row]));
    const visited = new Set<number>();
    const drafts = routes.map((route, index) => {
      const id = route.itinerary_route_ID;
      const date = localDate(route.itinerary_route_date);
      const weekday = route.itinerary_route_date ? (route.itinerary_route_date.getUTCDay() + 6) % 7 : -1;
      const rows = timeline.filter(row => row.itinerary_route_ID === id);
      const saved = new Set(rows.filter(row => row.item_type === 4 && row.hotspot_ID > 0).map(row => row.hotspot_ID));
      const stored = storedRoutes.find(row => row.location_ID === route.location_id);
      const via = vias.filter(row => row.itinerary_route_ID === id).map(row => label(row.itinerary_via_location_name));
      const from = label(route.location_name), to = label(route.next_visiting_location);
      const pickupHotel = index ? hotelByRoute.get(routes[index - 1].itinerary_route_ID) ?? null : null;
      const endHotel = hotelByRoute.get(id) ?? null;
      const start = pointLabel(pickupHotel?.name || from, pickupHotel ? pickupHotel.point :
        tripPoint(stored?.source_location_lattitude, stored?.source_location_longitude) ?? known.get(locationKey(from)) ??
        cityPoints.get(locationKey(from)) ?? null);
      const end = pointLabel(endHotel?.name || to, endHotel ? endHotel.point :
        tripPoint(stored?.destination_location_lattitude, stored?.destination_location_longitude) ?? known.get(locationKey(to)) ??
        cityPoints.get(locationKey(to)) ?? null);
      const waypoints = via.map(name => pointLabel(name, viaPoints.get(locationKey(name)) ?? null));
      const anchors = [start, ...waypoints, end].flatMap(row => row.point ? [row.point] : []);
      const pool = buildCandidateMap(route, rows, via, catalogue, stored, visited);
      const available = pool.mergedCandidates.flatMap(candidate => {
        const row = master.get(candidate.hotspotId);
        const point = tripPoint(row?.hotspot_latitude, row?.hotspot_longitude);
        if (!row || !point || visited.has(row.hotspot_ID) || saved.has(row.hotspot_ID) ||
            (anchors.length > 0 && distanceFromRoute(point, anchors) > 30)) return [];
        return [{ row, point, locationMatch: candidate.membership, distanceFromRoute: anchors.length ? distanceFromRoute(point, anchors) : Infinity }];
      }).sort((a, b) => (a.row.hotspot_priority || 9999) - (b.row.hotspot_priority || 9999) ||
        b.row.hotspot_rating - a.row.hotspot_rating || a.distanceFromRoute - b.distanceFromRoute || a.row.hotspot_ID - b.row.hotspot_ID);
      const savedVenues = [...saved].flatMap(hotspotId => {
        const row = master.get(hotspotId);
        return row ? [{ row, point: tripPoint(row.hotspot_latitude, row.hotspot_longitude), locationMatch: ['saved'] }] : [];
      });
      for (const hotspotId of saved) visited.add(hotspotId);
      const directDrive = rows.find(row => (row.item_type === 3 && row.allow_break_hours !== 1 || row.item_type === 5 || row.item_type === 7) &&
        (minutes(row.hotspot_traveling_time) || row.hotspot_travelling_distance));
      const isDepartureDay = index === routes.length - 1;
      return {
        day: index + 1, date, weekday, from, to, pickupHotel: pickupHotel?.name ?? null, selectedHotel: endHotel?.name ?? null,
        supplierHotelCity: endHotel?.supplierCity ?? null, start, end, waypoints,
        departureDay: isDepartureDay, exploreDestination: route.direct_to_next_visiting_place === 1,
        vehicleUsage: route.vehicle_usage, ownTransportConfirmed: route.own_transport_confirmed,
        routeStart: clock(route.route_start_time), firstDriveStarts: clock(directDrive?.hotspot_start_time ?? null),
        routeDeadline: clock(route.route_end_time),
        lunch: fixedLunch(route, plan.trip_start_date_and_time, index === 0, isDepartureDay),
        storedRoute: stored ? { kilometres: stored.distance, driveDuration: stored.duration } : null,
        timeline: rows.map(row => this.timelineRow(row, master.get(row.hotspot_ID)?.hotspot_name)),
        savedActivities: bookedActivities.filter(row => row.itinerary_route_ID === id).map(row => ({
          activityId: row.activity_ID, name: label(activityNames.find(activity => activity.activity_id === row.activity_ID)?.activity_title) || null,
          hotspotId: row.hotspot_ID, start: clock(row.activity_start_time), end: clock(row.activity_end_time),
        })),
        excludedHotspotIds: Array.isArray(route.excluded_hotspot_ids) ? route.excluded_hotspot_ids.map(Number).filter(Number.isSafeInteger) : [],
        venues: [...savedVenues, ...available.slice(0, maxCandidates)],
      };
    });
    const ids = [...new Set(drafts.flatMap(day => day.venues.map(venue => venue.row.hotspot_ID)))];
    const [hours, evidence] = await Promise.all([
      this.db.dvi_hotspot_timing.findMany({ where: { hotspot_ID: { in: ids }, ...active },
        orderBy: [{ hotspot_timing_day: 'asc' }, { hotspot_start_time: 'asc' }, { hotspot_timing_ID: 'asc' }] }),
      this.db.dvi_hotspot_verified_hours.findMany({ where: { hotspot_id: { in: ids }, recheck_at: { gt: new Date() } } }),
    ]);
    return { planId,
      endpointSources: routes.map((route, index) => ({
        routeId: route.itinerary_route_ID,
        pickupHotelId: index > 0 ? selectedHotels.get(routes[index - 1].itinerary_route_ID)?.hotelId ?? null : null,
        overnightHotelId: selectedHotels.get(route.itinerary_route_ID)?.hotelId ?? null,
        pickupHotelPoint: index > 0 ? hotelByRoute.get(routes[index - 1].itinerary_route_ID)?.point ?? null : null,
        overnightHotelPoint: hotelByRoute.get(route.itinerary_route_ID)?.point ?? null,
        cityPickup: useCityEndpoints && (Boolean(cityPoints.get(locationKey(route.location_name))) ||
          storedRoutes.some(row => row.location_ID === route.location_id && locationKey(row.source_location) === locationKey(route.location_name) &&
            locationKey(row.source_location_city) === locationKey(route.location_name))),
        cityArrival: useCityEndpoints && (Boolean(cityPoints.get(locationKey(route.next_visiting_location))) ||
          storedRoutes.some(row => row.location_ID === route.location_id &&
          locationKey(row.destination_location) === locationKey(route.next_visiting_location) &&
          locationKey(row.destination_location_city) === locationKey(route.next_visiting_location))),
        ...(index > 0 && hotelByRoute.get(routes[index - 1].itinerary_route_ID)?.conflict && { pickupHotelConflict: true }),
        ...(hotelByRoute.get(route.itinerary_route_ID)?.conflict && { overnightHotelConflict: true }),
      })),
      context: {
      quoteId, timeZone: 'Asia/Kolkata', nights: plan.no_of_nights,
      arrival: travelEvent(plan.arrival_location, plan.trip_start_date_and_time, plan.arrival_type),
      departure: { ...travelEvent(plan.departure_location, plan.trip_end_date_and_time, plan.departure_type),
        reportBy: clock(routes[routes.length - 1].route_end_time) },
      pickupTime: clock(plan.pick_up_date_and_time), transportOnlyOvernight: label(plan.transport_overnight_location_name) || null,
      party: { adults: plan.total_adult, children: plan.total_children, infants: plan.total_infants },
      itineraryPreference: plan.itinerary_preference, hotelRecommendationGroup: group,
      travelDays: drafts.map(({ venues, weekday, ...day }) => ({ ...day, weekday: days[weekday] ?? null,
        hotspots: venues.map(({ row, point, locationMatch }) => {
          const venue = { name: row.hotspot_name ?? '', location: row.hotspot_location ?? '', address: row.hotspot_address ?? '' };
          const stored = evidence.find(hit => hit.hotspot_id === row.hotspot_ID && hit.venue_key === hotspotVenueKey(venue));
          const applicable = day.date && stored ? matchingHours(validatedHoursRules(row.hotspot_ID, stored.rules), day.date) : undefined;
          return { id: row.hotspot_ID, name: label(row.hotspot_name), address: venue.address.slice(0, 200), point, locationMatch,
            type: label(row.hotspot_type), priority: row.hotspot_priority, rating: row.hotspot_rating,
            typicalVisitMinutes: minutes(row.hotspot_duration),
            dviMasterHours: tripAdvisorMasterHours(hours.filter(entry => entry.hotspot_ID === row.hotspot_ID), weekday),
            previousOfficialEvidence: applicable ? { closed: applicable.closed ?? false, minutesSinceMidnight: applicable.windows, sources: applicable.sources } : null,
          };
        }),
      })),
    } };
  }

  private timelineRow(row: dvi_itinerary_route_hotspot_details, hotspotName?: string | null) {
    return { kind: row.allow_break_hours === 1 ? 'break or waiting' : timelineTypes[row.item_type] ?? 'schedule row',
      label: label(hotspotName || row.via_location_name) || null, hotspotId: row.hotspot_ID || null,
      start: clock(row.hotspot_start_time), end: clock(row.hotspot_end_time), distanceAsRecorded: label(row.hotspot_travelling_distance) || null,
      driveMinutesAsRecorded: minutes(row.hotspot_traveling_time), manual: row.hotspot_plan_own_way === 1 };
  }

  async addRoadFacts(context: Awaited<ReturnType<TripAdvisorContextService['load']>>['context']) {
    const travelDays: (typeof context.travelDays[number] & {
      roadTravel: (RoadTravel & { units: string[]; estimateSource: string }) | null;
    })[] = [];
    // Keep concurrent road requests bounded on longer quotations.
    for (let i = 0; i < context.travelDays.length; i += 4) {
      travelDays.push(...await Promise.all(context.travelDays.slice(i, i + 4).map(async day => {
        const points = [
          { ref: 'start', ...day.start }, ...day.waypoints.map((via, n) => ({ ref: `via${n + 1}`, ...via })),
          ...day.hotspots.map(({ id, name, point }) => ({ ref: `h${id}`, name, point })), { ref: 'end', ...day.end },
        ].flatMap(row => row.point ? [{ ...row, point: row.point }] : []);
        const matrix = await tripAdvisorRoadTable(points.map(row => row.point));
        return { ...day, roadTravel: matrix ? {
          units: ['drive minutes', 'road km'], estimateSource: 'OSRM routing profile, no live traffic',
          refs: points.map(({ ref }) => ref), matrix,
        } : null };
      })));
    }
    return { ...context, travelDays };
  }
}
