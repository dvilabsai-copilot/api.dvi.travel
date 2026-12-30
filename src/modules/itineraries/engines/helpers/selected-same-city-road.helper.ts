import { MIN_TRAVEL_MINUTES, parseDurationToMinutes, type DistanceResult } from './distance.helper';
import { minutesToDurationTime } from './time.helper';

type Point = { lat: number; lon: number };
type MasterReader = {
  dvi_stored_locations: {
    findFirst(args: any): Promise<any>;
  };
};

const cityKey = (value: unknown) =>
  String(value ?? '').split('|')[0].trim().toLowerCase().replace(/\s+/g, ' ');

function validPoint(point: Point): boolean {
  return Number.isFinite(point.lat) && Number.isFinite(point.lon) &&
    Math.abs(point.lat) <= 90 && Math.abs(point.lon) <= 180 &&
    (point.lat !== 0 || point.lon !== 0);
}

function matchesPoint(point: Point, lat: unknown, lon: unknown): boolean {
  if (lat == null || lon == null || !String(lat).trim() || !String(lon).trim()) return false;
  const stored = { lat: Number(lat), lon: Number(lon) };
  const coordinateTolerance = 0.000001;

  return validPoint(stored) &&
    Math.abs(point.lat - stored.lat) <= coordinateTolerance &&
    Math.abs(point.lon - stored.lon) <= coordinateTolerance;
}

/** Resolve only the exact selected, active city-to-same-city route.
 * Caller must prove the timeline is at its original city endpoints, with
 * no actual hotel, sightseeing or via journey to substitute.
 * Missing/invalid master data remains unverified, never a fabricated zero.
 */
export async function resolveSelectedSameCityRoad(
  tx: MasterReader,
  input: {
    locationId: unknown;
    source: string;
    destination: string;
    origin: Point;
    destinationPoint: Point;
    bufferTime: string;
  },
): Promise<DistanceResult | null> {
  const idText = String(input.locationId ?? '').trim();
  const locationId = Number(idText);
  const source = cityKey(input.source);
  if (!/^\d+$/.test(idText) || !Number.isSafeInteger(locationId) || locationId <= 0 ||
      !source || source !== cityKey(input.destination) ||
      !validPoint(input.origin) || !validPoint(input.destinationPoint)) return null;

  const master = await tx.dvi_stored_locations.findFirst({
    where: { location_ID: locationId, status: 1, deleted: 0 },
  });
  if (!master || Number(master.location_ID) !== locationId ||
      Number(master.status) !== 1 || Number(master.deleted) !== 0 ||
      cityKey(master.source_location) !== source ||
      cityKey(master.destination_location) !== source ||
      !matchesPoint(input.origin, master.source_location_lattitude, master.source_location_longitude) ||
      !matchesPoint(input.destinationPoint, master.destination_location_lattitude, master.destination_location_longitude)) {
    return null;
  }

  const distanceText = String(master.distance ?? '').trim();
  const distanceKm = Number(distanceText);
  const durationText = String(master.duration ?? '').trim().toLowerCase();
  const durationValid = /^(?:\d+(?:\.\d+)?|(?=\d)(?:\d+\s*days?\s*)?(?:\d+\s*hours?\s*)?(?:\d+\s*mins?\s*)?)$/.test(durationText);
  const minutes = durationValid ? parseDurationToMinutes(master.duration) : null;
  if (!/^\d+(?:\.\d+)?$/.test(distanceText) ||
      !Number.isSafeInteger(Math.round(distanceKm * 100)) ||
      minutes == null || !Number.isSafeInteger(minutes) || minutes >= 1440 ||
      (distanceKm <= 0.5 && minutes > 30)) return null;

  if (distanceKm === 0) {
    const sameStoredEndpoint =
      Number(master.source_location_lattitude) === Number(master.destination_location_lattitude) &&
      Number(master.source_location_longitude) === Number(master.destination_location_longitude);
    // A verified stationary leg has no travel or road buffer. The duration
    // parser rounds numeric minutes down, so also require an explicit zero.
    if (!sameStoredEndpoint || minutes !== 0 || /[1-9]/.test(durationText)) return null;
    return { distanceKm: 0, travelTime: '00:00:00', bufferTime: '00:00:00' };
  }

  if (minutes === 0) return null;

  return {
    distanceKm,
    travelTime: minutesToDurationTime(Math.max(minutes, MIN_TRAVEL_MINUTES)),
    bufferTime: input.bufferTime,
  };
}
