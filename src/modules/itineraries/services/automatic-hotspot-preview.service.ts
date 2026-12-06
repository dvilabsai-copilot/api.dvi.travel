import { BadRequestException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '../../../prisma.service';
import { buildCandidateMap } from '../../../../scripts/analyze-itinerary-hotspot-scenarios';
import { parseHotelSelectionSnapshot } from '../utils/hotel-selection-identity.util';
import { buildHotelSelectionState } from '../utils/hotel-selection-view-state.util';
import { verifyAutomaticHotspots, type EvidenceCandidate } from './automatic-hotspot-luna';
import { optimizeAutomaticHotspotPreview, type VisitPreference } from './automatic-hotspot-preview.optimizer';
import { reviewSavedHotspotVisit } from './automatic-hotspot-schedule-review';
import { LUNCH_END_SECONDS, LUNCH_START_SECONDS, requiresLunch } from '../engines/helpers/timeline-lunch-policy';

type Point = { lat: number; lon: number };
type Candidate = EvidenceCandidate & { point: Point; phase: number; priority: number; rating: number; duration: number };
type Evidence = Awaited<ReturnType<typeof verifyAutomaticHotspots>>;
const START = 0;
const HOTEL = -1;

function coordinates(lat: unknown, lon: unknown): Point | null {
  const latitude = Number(lat);
  const longitude = Number(lon);
  return latitude && longitude && Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180 ? { lat: latitude, lon: longitude } : null;
}

function clock(value: Date | null | undefined): number | undefined {
  return value instanceof Date ? value.getUTCHours() * 60 + value.getUTCMinutes() : undefined;
}

function roadPoint(point: Point) { return `${point.lon.toFixed(6)},${point.lat.toFixed(6)}`; }

function distanceToSegment(point: Point, a: number[], b: number[]) {
  const xScale = 111 * Math.cos(point.lat * Math.PI / 180);
  const x = (point.lon - a[0]) * xScale;
  const y = (point.lat - a[1]) * 111;
  const dx = (b[0] - a[0]) * xScale;
  const dy = (b[1] - a[1]) * 111;
  const t = Math.max(0, Math.min(1, (x * dx + y * dy) / (dx * dx + dy * dy || 1)));
  return Math.hypot(x - t * dx, y - t * dy);
}

function roadUrl(): string {
  return (process.env.OSRM_BASE_URL?.trim() || 'https://router.project-osrm.org/route/v1/driving').replace(/\/+$/, '');
}

type RoadTable = { code: string; durations?: (number | null)[][]; distances?: (number | null)[][] };

async function fetchRoadTable(points: Point[], request: typeof fetch) {
  const configured = process.env.ROUTE_OPT_OSRM_TABLE_URL?.trim().replace(/\/+$/, '');
  const endpoints = [...new Set([configured, roadUrl().replace('/route/v1/', '/table/v1/'),
    'https://routing.openstreetmap.de/routed-car/table/v1/driving', 'https://router.project-osrm.org/table/v1/driving']
    .filter((url): url is string => Boolean(url) && /\/table\/v1\/[^/?#]+$/.test(url!)))];
  const coordinates = points.map(roadPoint).join(';');
  const errors: string[] = [];
  for (const endpoint of endpoints) {
    try {
      const response = await request(`${endpoint}/${coordinates}?annotations=distance,duration`, {
        signal: AbortSignal.timeout(4500),
      });
      if (!response.ok) { errors.push(`HTTP ${response.status}`); continue; }
      const { code, durations, distances } = await response.json() as RoadTable;
      if (code === 'Ok' && durations?.length === points.length && distances?.length === points.length &&
          Number.isFinite(durations[0]?.[points.length - 1]) && Number.isFinite(distances[0]?.[points.length - 1])) {
        return { durations, distances };
      }
      errors.push('incomplete matrix');
    } catch (error) { errors.push(error instanceof Error ? error.name : 'connection error'); }
  }
  throw new ServiceUnavailableException(`Road travel times are unavailable (${errors.join(', ')}).`);
}

export async function previewRoadMatrix(points: { id: number; point: Point }[], request: typeof fetch = fetch) {
  const { durations, distances } = await fetchRoadTable(points.map(row => row.point), request);
  const roads = new Map<number, Map<number, number>>();
  points.forEach((from, i) => roads.set(from.id, new Map(points.flatMap((to, j) => {
    const seconds = durations[i]?.[j];
    return typeof seconds === 'number' ? [[to.id, Math.ceil(seconds / 60 * 1.35) + (to.id === HOTEL ? 15 : 5)]] : [];
  }))));
  const destination = points.length - 1;
  const corridorFits = (index: number) => {
    const legs = [durations[0]?.[index], durations[index]?.[destination], durations[0]?.[destination],
      distances[0]?.[index], distances[index]?.[destination], distances[0]?.[destination]];
    if (!legs.every(value => typeof value === 'number')) return false;
    const [first, second, direct, firstDistance, secondDistance, directDistance] = legs as number[];
    return first + second - direct <= 900 && firstDistance + secondDistance - directDistance <= 5000;
  };
  return { roads, corridorFits };
}

@Injectable()
export class AutomaticHotspotPreviewService {
  private readonly evidenceCache = new Map<string, { expires: number; data: Promise<Evidence> }>();

  constructor(private readonly db: PrismaService) {}

  private async hotel(row: Awaited<ReturnType<PrismaService['dvi_itinerary_plan_hotel_details']['findFirst']>> | undefined, city: string) {
    if (!row) return null;
    const snapshot = parseHotelSelectionSnapshot(row);
    const hotel = row.hotel_id ? await this.db.dvi_hotel.findUnique({ where: { hotel_id: row.hotel_id } }) : null;
    const name = snapshot.hotelName || hotel?.hotel_name;
    const code = [row.hotel_code, snapshot.providerHotelCode, snapshot.hotelCode, hotel?.tbo_hotel_code]
      .map(value => String(value ?? '').trim()).find(value => value && value !== '0');
    const supplier = code ? await this.db.tbo_hotel_master.findUnique({ where: { tbo_hotel_code: code } }) : null;
    const linkedHotel = !supplier && code && hotel?.tbo_hotel_code !== code
      ? await this.db.dvi_hotel.findFirst({ where: { tbo_hotel_code: code, deleted: false } }) : null;
    const point = coordinates(supplier?.hotel_latitude, supplier?.hotel_longitude) ||
      coordinates(linkedHotel?.hotel_latitude, linkedHotel?.hotel_longitude) || coordinates(hotel?.hotel_latitude, hotel?.hotel_longitude);
    if (point) return { point, name: name || supplier?.hotel_name || 'Selected hotel' };
    if (!name) return null;
    const matches = await this.db.tbo_hotel_master.findMany({
      where: { city_name: city, OR: [{ hotel_name: name }, { hotel_name: `${name} ${city}` }] }, take: 2,
    });
    const match = matches.length === 1 ? matches[0] : null;
    const matchedPoint = coordinates(match?.hotel_latitude, match?.hotel_longitude);
    return matchedPoint ? { name, point: matchedPoint } : null;
  }

  private async timing(candidates: EvidenceCandidate[], date: string, party: number, key?: string) {
    const venues = candidates.map(({ id, name, location, address }) => ({ id, name, location, address }));
    const cacheKey = JSON.stringify({ date, party, venues });
    const cached = this.evidenceCache.get(cacheKey);
    if (cached && cached.expires > Date.now()) return cached.data;
    if (!key) throw new ServiceUnavailableException('Luna timing verification is unavailable. Configure OPENAI_API_KEY in the staging environment.');
    for (const [entry, value] of this.evidenceCache) if (value.expires <= Date.now()) this.evidenceCache.delete(entry);
    if (this.evidenceCache.size >= 32) throw new ServiceUnavailableException('Too many timing previews are in progress.');
    const data = verifyAutomaticHotspots(venues, date, party, key);
    this.evidenceCache.set(cacheKey, { data, expires: Date.now() + 5 * 60_000 });
    try { return await data; }
    catch {
      this.evidenceCache.delete(cacheKey);
      throw new ServiceUnavailableException('Luna could not finish verifying this day. Please try again.');
    }
  }

  async preview(quoteId: string, day: number, preferences: ReadonlyMap<number, VisitPreference>, testKey?: string) {
    const key = testKey || process.env.OPENAI_API_KEY?.trim();
    const plan = await this.db.dvi_itinerary_plan_details.findFirst({ where: { itinerary_quote_ID: quoteId, deleted: 0 } });
    if (!plan) throw new NotFoundException('Itinerary not found.');
    const planId = plan.itinerary_plan_ID;
    const routes = await this.db.dvi_itinerary_route_details.findMany({
      where: { itinerary_plan_ID: planId, deleted: 0, status: 1 },
      orderBy: [{ itinerary_route_date: 'asc' }, { itinerary_route_ID: 'asc' }],
    });
    const route = routes[day - 1];
    if (!route?.itinerary_route_date) throw new NotFoundException('Itinerary day not found.');
    const routeId = route.itinerary_route_ID;
    const date = route.itinerary_route_date.toISOString().slice(0, 10);
    const weekday = (route.itinerary_route_date.getUTCDay() + 6) % 7;
    const hotelRows = await this.db.dvi_itinerary_plan_hotel_details.findMany({
      where: { itinerary_plan_id: planId, deleted: 0, status: 1, hotel_required: 1, group_type: { gt: 0 } },
      orderBy: [{ group_type: 'asc' }, { itinerary_plan_hotel_details_ID: 'desc' }],
    });
    const group = hotelRows.some(row => row.group_type === plan.selected_hotel_group_type)
      ? plan.selected_hotel_group_type! : hotelRows[0]?.group_type ?? 1;
    const party = Math.max(1, plan.total_adult + plan.total_children);
    const previous = routes[day - 2];
    const [selection] = buildHotelSelectionState({ tabs: [{ groupType: group }], rows: hotelRows,
      requiredRoutes: [route, ...(previous ? [previous] : [])] });
    const selectedRow = (id: number) => {
      const selectedId = selection?.routes.find(item => item.routeId === id)?.selected?.itineraryPlanHotelDetailsId;
      return hotelRows.find(item => item.itinerary_plan_hotel_details_ID === selectedId) ??
        hotelRows.find(item => item.group_type === group && item.itinerary_route_id === id && Boolean(item.hotel_id || item.hotel_code));
    };
    const [saved, viaCount, hotspots, hours, stored, endHotel, startHotel] = await Promise.all([
      this.db.dvi_itinerary_route_hotspot_details.findMany({ where: { itinerary_plan_ID: planId, deleted: 0, status: 1 } }),
      this.db.dvi_itinerary_via_route_details.count({ where: { itinerary_route_ID: routeId, deleted: 0, status: 1 } }),
      this.db.dvi_hotspot_place.findMany({ where: { deleted: 0, status: 1 } }),
      this.db.dvi_hotspot_timing.findMany({ where: { hotspot_timing_day: weekday, deleted: 0, status: 1 } }),
      this.db.dvi_stored_locations.findUnique({ where: { location_ID: route.location_id } }),
      this.hotel(selectedRow(routeId), String(route.next_visiting_location || '').split('|')[0].trim()),
      previous ? this.hotel(selectedRow(previous.itinerary_route_ID), String(route.location_name || '').split('|')[0].trim()) : Promise.resolve(null),
    ]);
    if (viaCount) throw new BadRequestException('This preview supports routes without required via stops.');
    const startPoint = startHotel?.point || coordinates(stored?.source_location_lattitude, stored?.source_location_longitude);
    if (!startPoint) throw new BadRequestException('Pickup coordinates are unavailable.');
    if (!endHotel) throw new BadRequestException('Coordinates for the selected overnight hotel are unavailable.');
    const routeRows = saved.filter(row => row.itinerary_route_ID === routeId).sort((a, b) => a.hotspot_order - b.hotspot_order || a.route_hotspot_ID - b.route_hotspot_ID);
    const savedAutomatic = routeRows.filter(row => row.item_type === 4 && row.hotspot_ID > 0 && row.hotspot_plan_own_way !== 1);
    const before = new Set(routes.slice(0, day - 1).map(item => item.itinerary_route_ID));
    const visited = new Set(saved.filter(row => row.item_type === 4 && before.has(row.itinerary_route_ID)).map(row => row.hotspot_ID));
    const excluded = new Set(Array.isArray(route.excluded_hotspot_ids) ? route.excluded_hotspot_ids.map(Number) : []);
    const start = Math.max(clock(route.route_start_time) ?? 0, ...routeRows.filter(row => row.item_type === 1).map(row => clock(row.hotspot_end_time) ?? 0));
    const deadline = clock(route.route_end_time);
    if (deadline == null || deadline <= start) throw new BadRequestException('This preview requires a same-day hotel deadline.');
    const reserveLunch = requiresLunch({ isArrivalDay: day === 1, isDepartureDay: day === routes.length,
      arrivalSeconds: (clock(plan.trip_start_date_and_time) ?? clock(plan.pick_up_date_and_time) ?? start) * 60,
      routeStartSeconds: (clock(route.route_start_time) ?? start) * 60, routeEndSeconds: deadline * 60 });
    const catalogue = new Map(hotspots.map(row => [row.hotspot_ID, row]));
    const isClosedOnTravelDay = (id: number) => {
      const timing = hours.filter(row => row.hotspot_ID === id);
      return timing.length > 0 && timing.every(row => row.hotspot_closed === 1);
    };
    const pool = buildCandidateMap(route, routeRows, [], hotspots, stored, visited);
    const sameCity = route.location_name?.split('|')[0].trim().toLowerCase() === route.next_visiting_location?.split('|')[0].trim().toLowerCase();
    let geometry: number[][] = [];
    if (!sameCity) {
      try {
        const response = await fetch(`${roadUrl()}/${roadPoint(startPoint)};${roadPoint(endHotel.point)}?overview=simplified&geometries=geojson`, { signal: AbortSignal.timeout(7000) });
        if (response.ok) geometry = (await response.json()).routes?.[0]?.geometry?.coordinates ?? [];
      } catch { /* The city candidate pool can still be previewed. */ }
    }
    const matched = new Set(pool.mergedCandidates.map(candidate => candidate.hotspotId));
    const candidates = [...pool.candidateMap.values()].flatMap(candidate => {
      const master = catalogue.get(candidate.hotspotId);
      const point = coordinates(master?.hotspot_latitude, master?.hotspot_longitude);
      if (!master || !point || candidate.manual || excluded.has(candidate.hotspotId)) return [];
      const phase = sameCity ? 0 : candidate.destinationMatch ? 2 : candidate.sourceMatch ? 0 : 1;
      const nearRoad = phase === 1 && (candidate.boundaryMatch || geometry.some((a, i) => i > 0 && distanceToSegment(point, geometry[i - 1], a) <= 1.5));
      if (!matched.has(candidate.hotspotId) && !nearRoad) return [];
      return [{ id: candidate.hotspotId, name: candidate.name, location: candidate.location,
        address: master.hotspot_address ?? '', point, phase, priority: candidate.rawPriority,
        rating: master.hotspot_rating, duration: Math.ceil(candidate.durationSeconds / 60) }];
    }).sort((a, b) => (a.priority || 9999) - (b.priority || 9999) || b.rating - a.rating || a.id - b.id).slice(0, 14);
    const points = [{ id: START, point: startPoint }, ...candidates, { id: HOTEL, point: endHotel.point }];
    const matrix = await previewRoadMatrix(points);
    const held = new Map<number, string>();
    const eligible = candidates.filter((candidate, i) => {
      if (isClosedOnTravelDay(candidate.id)) held.set(candidate.id, 'DVi marks this venue closed on the travel weekday.');
      else if (candidate.phase === 1 && !matrix.corridorFits(i + 1)) held.set(candidate.id, 'The road detour exceeds the corridor allowance.');
      return !held.has(candidate.id);
    });
    const verification = new Map<number, EvidenceCandidate>(eligible.map(candidate => [candidate.id, candidate]));
    for (const row of savedAutomatic) {
      const id = row.hotspot_ID;
      const venue = catalogue.get(id);
      if (!venue || verification.has(id) || isClosedOnTravelDay(id)) continue;
      verification.set(id, { id, name: venue.hotspot_name || `Hotspot ${id}`, location: venue.hotspot_location ?? '', address: venue.hotspot_address ?? '' });
    }
    const evidence = verification.size ? await this.timing([...verification.values()], date, party, key) : new Map() as Evidence;
    const schedule = optimizeAutomaticHotspotPreview({ roads: matrix.roads, start, deadline, origin: START, hotel: HOTEL, reserveLunch,
      candidates: eligible.flatMap(candidate => {
        const result = evidence.get(candidate.id);
        if (!result?.windows.length) {
          held.set(candidate.id, result?.note || 'Timing or admission is unverified.');
          return [];
        }
        return [{ ...candidate, preference: preferences.get(candidate.id), windows: result.windows }];
      }),
    });
    const selected = new Set(schedule?.stops.map(stop => stop.id));
    const latestRouteRows = [...routeRows].reverse();
    const savedSchedule = savedAutomatic.map(row => {
      const id = row.hotspot_ID;
      const inbound = latestRouteRows.find(item => item.item_type === 3 && item.hotspot_ID === id && item.hotspot_order < row.hotspot_order);
      const visit = { start: clock(row.hotspot_start_time), end: clock(row.hotspot_end_time), arrival: clock(inbound?.hotspot_end_time), closed: isClosedOnTravelDay(id), reserveLunch };
      return { id, rowId: row.route_hotspot_ID, name: catalogue.get(id)?.hotspot_name || `Hotspot ${id}`,
        start: visit.start ?? null, end: visit.end ?? null, ...reviewSavedHotspotVisit(visit, evidence.get(id)) };
    });
    return {
      quoteId, day, date, start, deadline, pickup: startHotel?.name || route.location_name, hotel: endHotel.name,
      savedSchedule, savedHotelArrival: clock(routeRows.find(row => row.item_type === 6)?.hotspot_start_time) ?? null,
      lunch: reserveLunch ? { start: LUNCH_START_SECONDS / 60, end: LUNCH_END_SECONDS / 60 } : null,
      hotelArrival: schedule?.hotelArrival ?? null,
      stops: (schedule?.stops ?? []).map(stop => ({ ...stop, sources: evidence.get(stop.id)?.sources ?? [] })),
      skipped: candidates.filter(candidate => !selected.has(candidate.id)).map(candidate => ({
        id: candidate.id, name: candidate.name, reason: held.get(candidate.id) || 'Omitted by route and time optimization.',
        sources: evidence.get(candidate.id)?.sources ?? [],
      })),
    };
  }
}
