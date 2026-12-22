import type { DistanceResult } from './distance.helper';
import { parseDurationToMinutes } from './distance.helper';

export type ViaPoint = { lat: number; lon: number };
const key = (s: unknown) => String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
const positive = (s: unknown) => {
  const v = String(s ?? '').trim();
  return /^\d+(?:\.\d+)?$/.test(v) && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null;
};
const minutes = (s: unknown) => {
  const v = String(s ?? '').trim().toLowerCase();
  if (!/^(?:\d+|(?:\d+\s*hours?\s*)?(?:\d+\s*mins?)?)$/.test(v) || !v) return null;
  const n = parseDurationToMinutes(v);
  return n != null && Number.isSafeInteger(n) && n > 0 ? n : null;
};
const point = (lat: unknown, lon: unknown): ViaPoint | null => {
  if (lat == null || lon == null || !String(lat).trim() || !String(lon).trim()) return null;
  const a = Number(lat), b = Number(lon);
  return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a) <= 90 && Math.abs(b) <= 180 && (a !== 0 || b !== 0) ? { lat: a, lon: b } : null;
};
const equal = (a: ViaPoint | null, b: ViaPoint | null) => !!a && !!b && a.lat === b.lat && a.lon === b.lon;
const id = (v: unknown) => /^\d+$/.test(String(v ?? '')) && Number.isSafeInteger(Number(v)) && Number(v) > 0 ? Number(v) : null;

/** Only an unmoved, exact city-anchor loop with one explicitly selected waypoint.
 * Never substitute the direct city master, a submitted KM, or unrelated via data. */
export async function resolveEmptySameCityViaRoad(tx: any, input: {
  locationId: unknown; city: string; origin: ViaPoint; destination: ViaPoint;
  vias: readonly any[]; bufferTime: string;
}): Promise<DistanceResult | null> {
  const locationId = id(input.locationId);
  if (!locationId || !key(input.city) || input.vias.length !== 1 || !equal(input.origin, input.destination)) return null;
  const via = input.vias[0], viaId = id(via.itinerary_via_location_ID);
  if (!viaId || !key(via.itinerary_via_location_name)) return null;
  const base = await tx.dvi_stored_locations.findFirst({ where: { location_ID: locationId, status: 1, deleted: 0 } });
  if (!base || key(base.source_location) !== key(input.city) || key(base.destination_location) !== key(input.city) ||
      !equal(point(base.source_location_lattitude, base.source_location_longitude), input.origin) ||
      !equal(point(base.destination_location_lattitude, base.destination_location_longitude), input.destination)) return null;
  const master = await tx.dvi_stored_location_via_routes.findFirst({ where: {
    via_route_location_ID: BigInt(viaId), location_id: BigInt(locationId), status: 1, deleted: 0,
  } });
  if (!master || key(master.via_route_location) !== key(via.itinerary_via_location_name)) return null;
  const waypoint = point(master.via_route_location_lattitude, master.via_route_location_longitude);
  if (!waypoint || equal(waypoint, input.origin)) return null;
  const a = positive(master.distance_from_source_to_via_route), b = positive(master.distance_from_via_route_to_destination);
  const am = minutes(master.duration_from_source_to_via_route), bm = minutes(master.duration_from_via_route_to_destination);
  if (a == null || b == null || am == null || bm == null || (a <= 0.5 && am > 30) || (b <= 0.5 && bm > 30)) {
    return resolveVerifiedViaRoad(
      input.origin,
      waypoint,
      input.destination,
      input.bufferTime,
    );
  }
  const total = am + bm;
  if (!Number.isSafeInteger(total) || total >= 1440 || !Number.isSafeInteger(Math.round((a + b) * 100))) return null;
  return { distanceKm: a + b, travelTime: `${String(Math.floor(total / 60)).padStart(2,'0')}:${String(total % 60).padStart(2,'0')}:00`, bufferTime: input.bufferTime };
}


async function resolveVerifiedViaRoad(
  origin: ViaPoint,
  waypoint: ViaPoint,
  destination: ViaPoint,
  bufferTime: string,
): Promise<DistanceResult | null> {
  try {
    const base = String(process.env.OSRM_BASE_URL ?? '')
      .trim()
      .replace(/\/+$/, '');

    if (!/\/route\/v1\/[^/?#]+$/.test(base)) return null;

    const url = new URL(base);

    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username || url.password || url.search || url.hash
    ) return null;

    const coordinates = [origin, waypoint, destination]
      .map(p => `${p.lon.toFixed(6)},${p.lat.toFixed(6)}`)
      .join(';');

    const response = await fetch(
      `${base}/${coordinates}?overview=false&steps=false`,
      {
        signal: AbortSignal.timeout(8000),
        redirect: 'error',
      },
    );

    if (!response.ok) return null;

    const data = await response.json();
    const route = data?.code === 'Ok'
      ? data.routes?.[0]
      : null;

    if (!route || !Array.isArray(route.legs) ||
        route.legs.length !== 2) return null;

    const legs = route.legs;

    if (legs.some((leg: any) =>
      typeof leg?.distance !== 'number' ||
      !Number.isFinite(leg.distance) ||
      leg.distance <= 0 ||
      typeof leg?.duration !== 'number' ||
      !Number.isFinite(leg.duration) ||
      leg.duration <= 0
    )) return null;

    const distanceKm =
      (legs[0].distance + legs[1].distance) / 1000;

    const totalMinutes = Math.ceil(
      (legs[0].duration + legs[1].duration) / 60,
    );

    if (
      !Number.isFinite(distanceKm) ||
      !Number.isSafeInteger(Math.round(distanceKm * 100)) ||
      distanceKm <= 0 ||
      !Number.isSafeInteger(totalMinutes) ||
      totalMinutes <= 0 ||
      totalMinutes >= 1440
    ) return null;

    return {
      distanceKm,
      travelTime:
        `${String(Math.floor(totalMinutes / 60)).padStart(2, '0')}:${String(totalMinutes % 60).padStart(2, '0')}:00`,
      bufferTime,
    };
  } catch {
    return null;
  }
}
