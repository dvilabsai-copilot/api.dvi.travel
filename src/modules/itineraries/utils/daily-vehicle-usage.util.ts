/** Daily service status is distinct from vehicle reservation and tariff KM. */
export enum DailyVehicleUsage {
  ACTIVE = 'ACTIVE',
  STANDBY = 'STANDBY',
}

type RouteUsageInput = {
  vehicle_usage?: unknown;
  own_transport_confirmed?: unknown;
  location_name?: unknown;
  next_visiting_location?: unknown;
  via_route?: unknown;
  via_routes?: unknown;
  direct_to_next_visiting_place?: unknown;
  prefer_houseboats?: unknown;
};

/**
 * Temporary server-side release gate. Do not remove until timeline, local/outstation
 * rental, repositioning, hotel transfers and confirmed allocation are integrated.
 * Missing status keeps legacy bookings ACTIVE; invalid values never silently pass.
 */
export function getDailyVehicleUsageBookingError(
  rows: readonly RouteUsageInput[] | undefined,
  allowStationaryDraft = false,
): string | undefined {
  for (const [index, row] of (rows ?? []).entries()) {
    const usage = row.vehicle_usage === undefined ? DailyVehicleUsage.ACTIVE : row.vehicle_usage;
    if (usage !== DailyVehicleUsage.ACTIVE && usage !== DailyVehicleUsage.STANDBY) {
      return `Day ${index + 1}: Invalid vehicle usage.`;
    }
    if (row.own_transport_confirmed !== undefined && typeof row.own_transport_confirmed !== 'boolean') {
      return `Day ${index + 1}: Invalid own transport confirmation.`;
    }
    if (usage === DailyVehicleUsage.STANDBY) {
      if (!allowStationaryDraft) return `Day ${index + 1}: No Vehicle booking is not enabled yet. Select Active to continue.`;
      const error = getStationaryNoVehicleError(rows ?? [], index);
      if (error) return error;
      continue;
    }
    if (row.own_transport_confirmed === true) {
      return `Day ${index + 1}: Own transport confirmation requires No Vehicle.`;
    }
  }
  return undefined;
}

/** A service-only edit must not delete route IDs or reset selected hotels. */
export function resolveDailyVehicleUsage(row: RouteUsageInput | undefined) {
  return {
    vehicle_usage: row?.vehicle_usage === DailyVehicleUsage.STANDBY
      ? DailyVehicleUsage.STANDBY : DailyVehicleUsage.ACTIVE,
    own_transport_confirmed: row?.own_transport_confirmed === true,
  };
}

export function hasDailyVehicleUsageChanged(
  previous: RouteUsageInput | undefined,
  next: RouteUsageInput | undefined,
): boolean {
  const before = resolveDailyVehicleUsage(previous);
  const after = resolveDailyVehicleUsage(next);
  return before.vehicle_usage !== after.vehicle_usage ||
    before.own_transport_confirmed !== after.own_transport_confirmed;
}

export function localStationaryNoVehicleEnabled(env: Record<string, string | undefined>): boolean {
  try {
    const url = new URL(env.DATABASE_URL ?? '');
    if (url.protocol !== 'mysql:') return false;
    if (env.DVI_STAGING_NO_VEHICLE_DRAFTS === 'yes' && url.pathname === '/dvi_staging_preview') return true;
    return env.DVI_LOCAL_STATIONARY_NO_VEHICLE === 'yes' && env.NODE_ENV !== 'production' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && url.pathname === '/dvi_main';
  } catch { return false; }
}
const place = (value: unknown) => String(value ?? '').trim().toLowerCase();
export function getStationaryNoVehicleError(rows: readonly RouteUsageInput[], index: number): string | undefined {
  const row = rows[index];
  const source = place(row?.location_name);
  const destination = place(row?.next_visiting_location);
  if (!source || !destination || (index > 0 && source !== place(rows[index-1]?.next_visiting_location)) || (index < rows.length - 1 && destination !== place(rows[index+1]?.location_name)))
    return `Day ${index + 1}: No Vehicle requires a complete day with continuous locations.`;
  if (source !== destination && row?.own_transport_confirmed !== true)
    return `Day ${index + 1}: Confirm own transport before changing cities without passenger vehicle service.`;
  if (source === destination && row?.own_transport_confirmed === true)
    return `Day ${index + 1}: Own transfer confirmation is not needed for a stay day.`;
  if (String(row?.via_route ?? '').trim() || (Array.isArray(row?.via_routes) && row.via_routes.length) || Number(row?.direct_to_next_visiting_place || 0) !== 0)
    return `Day ${index + 1}: Remove Via stops and Explore Destination before choosing No Vehicle.`;
  return undefined;
}

/** Direct master data only; no client KM or straight-line fallback for repositioning. */
export function resolveNoVehicleRepositioningMetrics(row: { distance?: unknown; duration?: unknown } | null | undefined): { km: number; seconds: number } | undefined {
  if (!row || row.distance == null || String(row.distance).trim() === '') return undefined;
  const rawKm = Number(row.distance);
  const km = Math.round(rawKm * 100) / 100;
  if (!Number.isFinite(km) || km <= 0) return undefined;
  const raw = String(row.duration ?? '').trim().toLowerCase();
  let seconds = 0;
  const clock = /^(\d{1,3}):(\d{2})(?::(\d{2}))?$/.exec(raw);
  if (clock && Number(clock[2]) < 60 && Number(clock[3] ?? 0) < 60) {
    seconds = Number(clock[1]) * 3600 + Number(clock[2]) * 60 + Number(clock[3] ?? 0);
  } else if (/^\d+(?:\.\d+)?$/.test(raw)) {
    seconds = Math.round(Number(raw) * 60);
  } else if (/^(?:(?:\d+\s*days?\s*)?(?:\d+\s*hours?\s*)?(?:\d+\s*mins?(?:utes?)?\s*)?)$/.test(raw)) {
    seconds = (Number(raw.match(/(\d+)\s*day/)?.[1] ?? 0) * 1440 + Number(raw.match(/(\d+)\s*hour/)?.[1] ?? 0) * 60 + Number(raw.match(/(\d+)\s*min/)?.[1] ?? 0)) * 60;
  }
  return Number.isSafeInteger(seconds) && seconds > 0 ? { km, seconds } : undefined;
}

// Bare city spelling aliases only. Do not strip airport, railway or locality suffixes.
const bareCityAliases: Readonly<Record<string, string>> = {
  "trivandrum": "thiruvananthapuram",
  "bangalore": "bengaluru",
  "bengalore": "bengaluru",
  "mangalore": "mangaluru",
  "mysore": "mysuru",
  "calicut": "kozhikode",
  "cochin": "kochi",
  "trichy": "tiruchirappalli",
  "bombay": "mumbai",
  "calcutta": "kolkata",
  "madras": "chennai",
  "pondicherry": "puducherry",
  "pondichery": "puducherry",
  "hubli": "hubballi",
  "belgaum": "belagavi",
  "bellary": "ballari",
  "alleppey": "alappuzha",
  "tumkur": "tumakuru",
  "guruvayoor": "guruvayur",
  "tirupathi": "tirupati",
  "tirupathy": "tirupati",
  "tirupati": "tirupati",
  "tirupur": "tiruppur",
  "tuticorin": "thoothukudi",
  "tutukudi": "thoothukudi",
  "kanyakumari": "kanniyakumari",
  "murudeshwar": "murdeshwar",
  "rajahmundry": "rajamahendravaram",
  "gulbarga": "kalaburagi",
  "vizag": "visakhapatnam",
  "kutralam": "courtallam",
  "kutrallam": "courtallam",
  "coonor": "coonoor",
  "mahabubnagar": "mahbubnagar"
};
export function sameNoVehicleCity(source: unknown, destination: unknown): boolean {
  const a = place(source), b = place(destination);
  if (!a || !b) return false;
  return (bareCityAliases[a] ?? a) === (bareCityAliases[b] ?? b);
}
function cityCandidates(value: string): string[] {
  const key = place(value), canonical = bareCityAliases[key] ?? key;
  return [...new Set([value.trim(), canonical, ...Object.keys(bareCityAliases).filter(alias => bareCityAliases[alias] === canonical)])];
}
type DirectMasterRow = { location_ID: bigint; distance: unknown; duration: unknown };
/** Use exact directional master matches, then known bare-city spelling aliases. No reverse or air-distance guess. */
export async function findNoVehicleRepositioning(source: string, destination: string, lookup: (source: string, destination: string) => Promise<DirectMasterRow | null>) {
  if (sameNoVehicleCity(source, destination)) return { km: 0, seconds: 0, locationId: undefined };
  for (const a of cityCandidates(source)) for (const b of cityCandidates(destination)) {
    const row = await lookup(a, b);
    const metrics = resolveNoVehicleRepositioningMetrics(row);
    if (row && metrics) return { ...metrics, locationId: row.location_ID };
  }
  return undefined;
}
