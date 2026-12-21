/** Explicit cab booking pricing. Legacy Tour calculations do not call these helpers. */
export const LOCAL_PACKAGES = [{ hours: 4, km: 40 }, { hours: 8, km: 80 }, { hours: 12, km: 120 }] as const;
export type LocalPackage = { hours: number; km: number };
export function isLocalPackage(hours: unknown, km: unknown): boolean {
  return LOCAL_PACKAGES.some(p => p.hours === hours && p.km === km);
}
/** Missing legacy fields preserve persisted values; switching to another mode clears them. */
export function localPackageWriteData(mode: unknown, hours: unknown, km: unknown): {
  transport_local_package_hours?: number | null; transport_local_package_km?: number | null;
} {
  if (hours != null || km != null) {
    if (mode !== 'local' || !isLocalPackage(hours, km)) throw new Error('Local: select a valid 4h/40km, 8h/80km or 12h/120km package.');
    return { transport_local_package_hours: hours as number, transport_local_package_km: km as number };
  }
  if (mode === 'outstation' || mode === 'transfer') return { transport_local_package_hours: null, transport_local_package_km: null };
  return {};
}
function nonnegative(value: number, label: string): number {
  if (!Number.isFinite(value) || value < 0) throw new Error('Invalid ' + label);
  return value;
}
function positive(value: number, label: string): number {
  if (nonnegative(value, label) <= 0) throw new Error('Missing or invalid ' + label);
  return value;
}
function money(value: number): number { return Math.round((nonnegative(value, 'amount') + Number.EPSILON) * 100) / 100; }
function parseDate(date: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Invalid service date');
  const d = new Date(date + 'T00:00:00.000Z');
  if (!Number.isFinite(d.getTime()) || d.toISOString().slice(0, 10) !== date) throw new Error('Invalid service date');
  return d;
}
type RateScope = { vendorId: number; branchId: number; vendorVehicleTypeId: number; date: string };
function validateScope(scope: RateScope): Date {
  for (const id of [scope.vendorId, scope.branchId, scope.vendorVehicleTypeId]) if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Invalid vendor tariff scope');
  return parseDate(scope.date);
}
/** Exact vendor/package/date rate. Conflicting prices require configuration review. */
export async function resolveExplicitLocalRate(prisma: any, scope: RateScope, selected: LocalPackage) {
  const date = validateScope(scope);
  if (!isLocalPackage(selected.hours, selected.km)) throw new Error('Invalid Local package');
  const slabs = await prisma.dvi_time_limit.findMany({ where: { vendor_id: scope.vendorId, vendor_vehicle_type_id: scope.vendorVehicleTypeId, hours_limit: selected.hours, km_limit: selected.km, status: 1, deleted: 0 }, select: { time_limit_id: true } });
  if (!slabs.length) throw new Error('Local package not configured for this vendor vehicle type');
  const rows = await prisma.dvi_vehicle_local_pricebook.findMany({ where: { vendor_id: scope.vendorId, vendor_branch_id: scope.branchId, vehicle_type_id: scope.vendorVehicleTypeId, time_limit_id: { in: slabs.map((r: any) => r.time_limit_id) }, year: String(date.getUTCFullYear()), month: ['January','February','March','April','May','June','July','August','September','October','November','December'][date.getUTCMonth()], status: 1, deleted: 0 }, orderBy: { vehicle_price_book_id: 'asc' } });
  const day = 'day_' + date.getUTCDate();
  const priced = rows.map((r: any) => ({ price: Number(r[day]), timeLimitId: Number(r.time_limit_id), pricebookId: Number(r.vehicle_price_book_id) })).filter((r: any) => Number.isFinite(r.price) && r.price > 0);
  if (!priced.length) throw new Error('No active Local price for selected package and date');
  if (new Set(priced.map((r: any) => money(r.price))).size !== 1) throw new Error('Conflicting Local pricebook rates; review vendor tariff configuration');
  return { ...priced[0], price: money(priced[0].price) };
}
/** Do not silently upgrade the requested package; charge overages separately. */
export function calculateExplicitLocalFare(selected: LocalPackage, basePrice: number, actualHours: number, actualKm: number, extraHourRate: number, extraKmRate: number) {
  if (!isLocalPackage(selected.hours, selected.km)) throw new Error('Invalid Local package');
  const baseFare = money(positive(basePrice, 'Local package rate'));
  const extraHours = Math.ceil(Math.max(0, nonnegative(actualHours, 'hours') - selected.hours) * 2) / 2;
  const extraKm = Math.ceil(Math.max(0, nonnegative(actualKm, 'kilometres') - selected.km));
  const extraHourCharge = money(extraHours * (extraHours ? positive(extraHourRate, 'extra-hour rate') : nonnegative(extraHourRate, 'extra-hour rate')));
  const extraKmCharge = money(extraKm * (extraKm ? positive(extraKmRate, 'extra-KM rate') : nonnegative(extraKmRate, 'extra-KM rate')));
  return { baseFare, includedHours: selected.hours, includedKm: selected.km, extraHours, extraKm, extraHourCharge, extraKmCharge, rentalFare: money(baseFare + extraHourCharge + extraKmCharge) };
}
/** Allocate one package per service day across its route rows. */
export function allocateExplicitLocalFare(
  selected: LocalPackage, basePrice: number,
  previous: { hours: number; km: number } | undefined,
  hours: number, km: number, extraHourRate: number, extraKmRate: number,
) {
  const prior = previous ?? { hours: 0, km: 0 };
  const usage = { hours: prior.hours + nonnegative(hours, 'hours'), km: prior.km + nonnegative(km, 'kilometres') };
  const current = calculateExplicitLocalFare(selected, basePrice, usage.hours, usage.km, extraHourRate, extraKmRate);
  const before = previous
    ? calculateExplicitLocalFare(selected, basePrice, prior.hours, prior.km, extraHourRate, extraKmRate)
    : null;
  return {
    usage,
    baseFare: previous ? 0 : current.baseFare,
    extraHours: current.extraHours - (before?.extraHours ?? 0),
    extraKm: current.extraKm - (before?.extraKm ?? 0),
    extraHourCharge: Math.round((current.extraHourCharge - (before?.extraHourCharge ?? 0)) * 100) / 100,
    extraKmCharge: Math.round((current.extraKmCharge - (before?.extraKmCharge ?? 0)) * 100) / 100,
  };
}
/** One Way has an independent directional, date-effective fixed tariff. */
export async function resolveExplicitOneWayRate(prisma: any, scope: RateScope, pickupCityId: number, dropCityId: number) {
  const date = validateScope(scope);
  if (![pickupCityId, dropCityId].every(id => Number.isSafeInteger(id) && id > 0) || pickupCityId === dropCityId) throw new Error('One Way: different valid pickup and drop cities required');
  const rows = await prisma.dvi_vehicle_one_way_tariff.findMany({ where: { vendor_id: scope.vendorId, vendor_branch_id: scope.branchId, vendor_vehicle_type_id: scope.vendorVehicleTypeId, pickup_city_id: pickupCityId, drop_city_id: dropCityId, valid_from: { lte: date }, valid_to: { gte: date }, status: 1, deleted: 0 }, take: 2 });
  if (!rows.length) throw new Error('No active One Way tariff for selected direction and date');
  if (rows.length !== 1) throw new Error('Overlapping One Way tariffs; review vendor configuration');
  return { tariffId: Number(rows[0].one_way_tariff_id), fixedFare: money(positive(Number(rows[0].fixed_fare), 'One Way tariff')) };
}
export function calculateExplicitOneWayFare(fixedFare: number, passengerKm: number) {
  return { rentalFare: money(positive(fixedFare, 'One Way tariff')), passengerKm: positive(passengerKm, 'passenger route distance'), customerReturnKm: 0, customerDailyMinimumKm: 0 };
}
