import { BadRequestException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '../../../prisma.service';
import { buildCandidateMap } from '../../../../scripts/analyze-itinerary-hotspot-scenarios';
import { parseHotelSelectionSnapshot } from '../utils/hotel-selection-identity.util';
import { buildHotelSelectionState } from '../utils/hotel-selection-view-state.util';
import { verifyAutomaticHotspots, type EvidenceCandidate } from './automatic-hotspot-luna';
import { optimizeAutomaticHotspotPreview, type VisitPreference } from './automatic-hotspot-preview.optimizer';
import { reviewSavedHotspotVisit } from './automatic-hotspot-schedule-review';
import { LUNCH_END_SECONDS, LUNCH_START_SECONDS, requiresLunch } from '../engines/helpers/timeline-lunch-policy';
import { approvedStops, hotspotRouteKey, hotspotVenueKey, matchingHours, validatedHoursRules, type TimingEvidence } from './automatic-hotspot-reuse';

type Point = { lat: number; lon: number };
type Candidate = EvidenceCandidate & { point: Point; phase: number; priority: number; rating: number; duration: number };
type Evidence = Awaited<ReturnType<typeof verifyAutomaticHotspots>>;
const START = 0;
const HOTEL = -1;
const HOURS_RECHECK_MS = 14 * 24 * 60 * 60_000;

type EvidenceUsage = { id: number; name: string; action: 'reused' | 'checked' | 'recent'; note: string; sources: string[] };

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
    if (cached && cached.expires > Date.now()) return { evidence: await cached.data, action: 'recent' as const };
    if (!key) throw new ServiceUnavailableException('Luna timing verification is unavailable. Configure OPENAI_API_KEY in the staging environment.');
    for (const [entry, value] of this.evidenceCache) if (value.expires <= Date.now()) this.evidenceCache.delete(entry);
    if (this.evidenceCache.size >= 32) throw new ServiceUnavailableException('Too many timing previews are in progress.');
    const verifiedAt = new Date();
    const data = verifyAutomaticHotspots(venues, date, party, key).then(async evidence => {
      const records = venues.flatMap(venue => {
        const rules = evidence.get(venue.id)?.rules;
        if (!rules?.some(rule => rule.date === null)) return [];
        const entry = { venue_key: hotspotVenueKey(venue), rules, verified_at: verifiedAt,
          recheck_at: new Date(verifiedAt.getTime() + HOURS_RECHECK_MS) };
        return [this.db.dvi_hotspot_verified_hours.createMany({ data: { hotspot_id: venue.id, ...entry }, skipDuplicates: true }),
          this.db.dvi_hotspot_verified_hours.updateMany({ where: { hotspot_id: venue.id, verified_at: { lt: verifiedAt } }, data: entry })];
      });
      if (records.length) await this.db.$transaction(records);
      return evidence;
    });
    this.evidenceCache.set(cacheKey, { data, expires: Date.now() + 5 * 60_000 });
    try { return { evidence: await data, action: 'checked' as const }; }
    catch {
      this.evidenceCache.delete(cacheKey);
      throw new ServiceUnavailableException('Luna could not finish verifying this day. Please try again.');
    }
  }

  private async timingForDay(venues: EvidenceCandidate[], date: string, party: number, key: string | undefined,
    allowLookup: (id: number) => boolean, evidence: Evidence, usage: Map<number, EvidenceUsage>) {
    const pending = venues.filter(venue => !usage.has(venue.id));
    if (!pending.length) return;
    const cached = await this.db.dvi_hotspot_verified_hours.findMany({ where: {
      hotspot_id: { in: pending.map(venue => venue.id) }, recheck_at: { gt: new Date() },
    } });
    const byId = new Map(cached.map(row => [row.hotspot_id, row]));
    const missing = pending.filter(venue => {
      const row = byId.get(venue.id);
      const hit = row?.venue_key === hotspotVenueKey(venue) ? matchingHours(validatedHoursRules(venue.id, row.rules), date) : undefined;
      if (!hit) return allowLookup(venue.id);
      evidence.set(venue.id, hit);
      usage.set(venue.id, { id: venue.id, name: venue.name, action: 'reused', note: hit.note, sources: hit.sources });
      return false;
    });
    if (!missing.length) return;
    const verified = await this.timing(missing, date, party, key);
    for (const venue of missing) {
      const result = verified.evidence.get(venue.id);
      if (result) evidence.set(venue.id, result);
      usage.set(venue.id, { id: venue.id, name: venue.name, action: verified.action,
        note: result?.note ?? 'No usable evidence was returned.', sources: result?.sources ?? [] });
    }
  }

  private async routeDay(quoteId: string, day: number) {
    const plan = await this.db.dvi_itinerary_plan_details.findFirst({ where: { itinerary_quote_ID: quoteId, deleted: 0 } });
    if (!plan) throw new NotFoundException('Itinerary not found.');
    const planId = plan.itinerary_plan_ID;
    const routes = await this.db.dvi_itinerary_route_details.findMany({
      where: { itinerary_plan_ID: planId, deleted: 0, status: 1 },
      orderBy: [{ itinerary_route_date: 'asc' }, { itinerary_route_ID: 'asc' }],
    });
    const route = routes[day - 1];
    if (!route?.itinerary_route_date) throw new NotFoundException('Itinerary day not found.');
    return { plan, routes, route, routeDate: route.itinerary_route_date };
  }

  async approveDayPlan(quoteId: string, day: number, input: unknown, userId: number) {
    const stops = approvedStops(input);
    if (!stops) throw new BadRequestException('Choose unique hotspots and at most one substitute per stop.');
    const { route } = await this.routeDay(quoteId, day);
    const ids = stops.flatMap(stop => stop.alternateId ? [stop.id, stop.alternateId] : [stop.id]);
    const [available, viaCount] = await Promise.all([
      this.db.dvi_hotspot_place.count({ where: { hotspot_ID: { in: ids }, deleted: 0, status: 1 } }),
      this.db.dvi_itinerary_via_route_details.count({ where: { itinerary_route_ID: route.itinerary_route_ID, deleted: 0, status: 1 } }),
    ]);
    if (viaCount) throw new BadRequestException('Approved day plans are available for routes without required via stops.');
    if (available !== ids.length) throw new BadRequestException('Some hotspots are no longer available in the catalogue.');
    const route_key = hotspotRouteKey(route.location_name, route.next_visiting_location);
    const approval = { stops, approved_by: userId, approved_at: new Date() };
    await this.db.dvi_approved_hotspot_day_plans.upsert({ where: { route_key }, create: { route_key, ...approval }, update: approval });
    return { stops };
  }

  async preview(quoteId: string, day: number, preferences: ReadonlyMap<number, VisitPreference>, testKey?: string, previewDate?: string) {
    const key = testKey || process.env.OPENAI_API_KEY?.trim();
    const { plan, routes, route, routeDate } = await this.routeDay(quoteId, day);
    const planId = plan.itinerary_plan_ID;
    const routeId = route.itinerary_route_ID;
    const savedDate = routeDate.toISOString().slice(0, 10);
    const date = previewDate ?? savedDate;
    const weekday = (new Date(date).getUTCDay() + 6) % 7;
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
    const [saved, viaCount, hotspots, hours, stored, endHotel, startHotel, approved] = await Promise.all([
      this.db.dvi_itinerary_route_hotspot_details.findMany({ where: { itinerary_plan_ID: planId, deleted: 0, status: 1 } }),
      this.db.dvi_itinerary_via_route_details.count({ where: { itinerary_route_ID: routeId, deleted: 0, status: 1 } }),
      this.db.dvi_hotspot_place.findMany({ where: { deleted: 0, status: 1 } }),
      this.db.dvi_hotspot_timing.findMany({ where: { hotspot_timing_day: weekday, deleted: 0, status: 1 } }),
      this.db.dvi_stored_locations.findUnique({ where: { location_ID: route.location_id } }),
      this.hotel(selectedRow(routeId), String(route.next_visiting_location || '').split('|')[0].trim()),
      previous ? this.hotel(selectedRow(previous.itinerary_route_ID), String(route.location_name || '').split('|')[0].trim()) : Promise.resolve(null),
      this.db.dvi_approved_hotspot_day_plans.findUnique({ where: { route_key: hotspotRouteKey(route.location_name, route.next_visiting_location) } }),
    ]);
    const dayPlan = approvedStops(approved?.stops);
    const preferred = new Map<number, VisitPreference>();
    dayPlan?.forEach(stop => {
      if (!stop.preference) return;
      preferred.set(stop.id, stop.preference);
      if (stop.alternateId) preferred.set(stop.alternateId, stop.preference);
    });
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
    const routeCandidates = [...pool.candidateMap.values()].flatMap(candidate => {
      const master = catalogue.get(candidate.hotspotId);
      const point = coordinates(master?.hotspot_latitude, master?.hotspot_longitude);
      if (!master || !point || candidate.manual || excluded.has(candidate.hotspotId)) return [];
      const phase = sameCity ? 0 : candidate.destinationMatch ? 2 : candidate.sourceMatch ? 0 : 1;
      const nearRoad = phase === 1 && (candidate.boundaryMatch || geometry.some((a, i) => i > 0 && distanceToSegment(point, geometry[i - 1], a) <= 1.5));
      if (!matched.has(candidate.hotspotId) && !nearRoad) return [];
      return [{ id: candidate.hotspotId, name: candidate.name, location: candidate.location,
        address: master.hotspot_address ?? '', point, phase, priority: candidate.rawPriority,
        rating: master.hotspot_rating, duration: Math.ceil(candidate.durationSeconds / 60) }];
    }).sort((a, b) => (a.priority || 9999) - (b.priority || 9999) || b.rating - a.rating || a.id - b.id);
    const approvedIds = new Set(dayPlan?.flatMap(stop => stop.alternateId ? [stop.id, stop.alternateId] : [stop.id]));
    const candidates = dayPlan ? routeCandidates.filter(candidate => approvedIds.has(candidate.id)) : routeCandidates.slice(0, 14);
    const points = [{ id: START, point: startPoint }, ...candidates, { id: HOTEL, point: endHotel.point }];
    const matrix = await previewRoadMatrix(points);
    const held = new Map<number, string>();
    const eligible = candidates.filter((candidate, i) => {
      if (isClosedOnTravelDay(candidate.id)) held.set(candidate.id, 'DVi marks this venue closed on the travel weekday.');
      else if (candidate.phase === 1 && !matrix.corridorFits(i + 1)) held.set(candidate.id, 'The road detour exceeds the corridor allowance.');
      return !held.has(candidate.id);
    });
    const evidence: Evidence = new Map<number, TimingEvidence>();
    const evidenceUsage = new Map<number, EvidenceUsage>();
    const primaryIds = new Set(dayPlan?.map(stop => stop.id));
    const verification = new Map<number, EvidenceCandidate>(candidates.filter(candidate => !dayPlan || primaryIds.has(candidate.id))
      .map(candidate => [candidate.id, candidate]));
    const reviewIds = new Set<number>();
    for (const row of !dayPlan && date === savedDate ? savedAutomatic : []) {
      const id = row.hotspot_ID;
      const venue = catalogue.get(id);
      if (!venue || isClosedOnTravelDay(id)) continue;
      reviewIds.add(id);
      if (verification.has(id)) continue;
      verification.set(id, { id, name: venue.hotspot_name || `Hotspot ${id}`, location: venue.hotspot_location ?? '', address: venue.hotspot_address ?? '' });
    }
    const allowLookup = (id: number) => !held.has(id) || reviewIds.has(id);
    await this.timingForDay([...verification.values()], date, party, key, allowLookup, evidence, evidenceUsage);
    const calculate = () => optimizeAutomaticHotspotPreview({ roads: matrix.roads, start, deadline, origin: START, hotel: HOTEL, reserveLunch,
      approvedStops: dayPlan,
      candidates: eligible.flatMap(candidate => {
        const result = evidence.get(candidate.id);
        if (!result?.windows.length || result.closed) return [];
        return [{ ...candidate, preference: preferences.get(candidate.id) ?? preferred.get(candidate.id), windows: result.windows }];
      }),
    });
    let schedule = calculate();
    if (dayPlan) {
      const used = new Set(schedule?.stops.map(stop => stop.id));
      const alternates = new Set(dayPlan.filter(stop => !used.has(stop.id)).map(stop => stop.alternateId));
      const options = candidates.filter(candidate => alternates.has(candidate.id));
      await this.timingForDay(options, date, party, key, allowLookup, evidence, evidenceUsage);
      if (options.length) schedule = calculate();
    }
    const selected = new Set(schedule?.stops.map(stop => stop.id));
    const latestRouteRows = [...routeRows].reverse();
    const savedSchedule = date === savedDate ? savedAutomatic.map(row => {
      const id = row.hotspot_ID;
      const inbound = latestRouteRows.find(item => item.item_type === 3 && item.hotspot_ID === id && item.hotspot_order < row.hotspot_order);
      const visit = { start: clock(row.hotspot_start_time), end: clock(row.hotspot_end_time), arrival: clock(inbound?.hotspot_end_time), closed: isClosedOnTravelDay(id) || evidence.get(id)?.closed === true, reserveLunch };
      return { id, rowId: row.route_hotspot_ID, name: catalogue.get(id)?.hotspot_name || `Hotspot ${id}`,
        start: visit.start ?? null, end: visit.end ?? null, ...reviewSavedHotspotVisit(visit, evidence.get(id)) };
    }) : undefined;
    const skippedIds = dayPlan ? [...approvedIds] : candidates.map(candidate => candidate.id);
    const usedAlternates = new Map(dayPlan?.filter(stop => stop.alternateId && selected.has(stop.alternateId)).map(stop => [stop.alternateId!, stop.id]));
    return {
      quoteId, day, date, savedDate, start, deadline, pickup: startHotel?.name || route.location_name, hotel: endHotel.name,
      approvedDayPlan: dayPlan ?? null, evidenceUsage: [...evidenceUsage.values()],
      planOptions: routeCandidates.slice(0, 14).map(({ id, name }) => ({ id, name })),
      savedSchedule, savedHotelArrival: clock(routeRows.find(row => row.item_type === 6)?.hotspot_start_time) ?? null,
      lunch: reserveLunch ? { start: LUNCH_START_SECONDS / 60, end: LUNCH_END_SECONDS / 60 } : null,
      hotelArrival: schedule?.hotelArrival ?? null,
      stops: (schedule?.stops ?? []).map(stop => ({ ...stop, sources: evidence.get(stop.id)?.sources ?? [],
        ...(usedAlternates.has(stop.id) ? { substituteFor: catalogue.get(usedAlternates.get(stop.id)!)?.hotspot_name } : {}) })),
      skipped: skippedIds.filter(id => !selected.has(id)).map(id => {
        const result = evidence.get(id);
        const alternate = dayPlan?.find(stop => stop.alternateId === id);
        const reason = result?.closed ? result.note : held.get(id) || (!candidates.some(candidate => candidate.id === id)
          ? 'The hotspot is unavailable or ineligible for this quote’s route.' : alternate && selected.has(alternate.id)
            ? 'The approved primary stop fits.' : result?.windows.length
              ? 'The stop could not be included in the feasible route and time schedule.' : result?.note || 'Timing or admission is unverified.');
        return { id, name: catalogue.get(id)?.hotspot_name || `Hotspot ${id}`, reason, sources: result?.sources ?? [] };
      }),
    };
  }
}
