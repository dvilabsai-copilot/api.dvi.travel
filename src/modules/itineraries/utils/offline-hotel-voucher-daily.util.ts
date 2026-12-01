// DVI SCRUM-466 daily offline hotel voucher
import { BadRequestException } from '@nestjs/common';
import type { PrismaService } from '../../../prisma.service';
import type { OfflineHotelBookingDetailsDto, OfflineVoucherStayDto } from '../dto/offline-hotel-booking.dto';

type Room = OfflineHotelBookingDetailsDto['rooms'][number];
export type VoucherMealPlans = ReadonlyMap<string, string>;
const DAY = 86400000;
const clean = (value: unknown) => typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
const normalized = (value: unknown) => clean(value).toLowerCase();
const iso = (value: Date | string | null | undefined) => value instanceof Date && Number.isFinite(value.getTime())
  ? value.toISOString().slice(0, 10) : typeof value === 'string' ? (/^\d{4}-\d{2}-\d{2}/.exec(value)?.[0] || '') : '';
function snapshotOf(raw: string | null): Record<string, unknown> {
  try { const value: unknown = raw ? JSON.parse(raw) : null; return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
  catch { return {}; }
}
function providerOf(value: unknown) { const p = normalized(value); return p === 'vsr' ? 'tbo' : p; }
export function voucherNights(stay: Pick<OfflineVoucherStayDto, 'checkIn' | 'checkOut'>): string[] {
  const start = Date.parse(stay.checkIn + 'T00:00:00Z');
  const end = Date.parse(stay.checkOut + 'T00:00:00Z');
  const count = (end - start) / DAY;
  if (!Number.isSafeInteger(count) || count < 1 || count > 3660) throw new BadRequestException('Invalid or excessive hotel voucher stay range.');
  return Array.from({ length: count }, (_, i) => new Date(start + i * DAY).toISOString().slice(0, 10));
}
// The source is the selected hotel within this itinerary and recommendation group, never a guessed default meal plan.
export async function loadOfflineVoucherMealPlans(prisma: PrismaService, planId: number, groupType: number, stay: OfflineVoucherStayDto): Promise<VoucherMealPlans> {
  const dates = voucherNights(stay);
  const [rawProvider, ...parts] = stay.hotelKey.split(':');
  const provider = providerOf(rawProvider), code = normalized(parts.join(':'));
  if (!provider || !code) return new Map();
  const rows = await prisma.dvi_itinerary_plan_hotel_details.findMany({
    where: { itinerary_plan_id: planId, group_type: groupType, deleted: 0,
      OR: [{ itinerary_route_id: stay.routeId }, { itinerary_route_date: { gte: new Date(stay.checkIn), lt: new Date(stay.checkOut) } }] },
    select: { itinerary_route_id: true, itinerary_route_date: true, hotel_check_in_date: true,
      hotel_check_out_date: true, hotel_id: true, hotel_code: true, hotel_provider: true, selected_price_snapshot: true },
  });
  const candidates = rows.flatMap(row => {
    const snap = snapshotOf(row.selected_price_snapshot);
    const rowProvider = providerOf(row.hotel_provider || snap.provider || (row.hotel_id ? 'offline' : ''));
    const snapshotProvider = providerOf(snap.provider);
    if (rowProvider !== provider || (snapshotProvider && snapshotProvider !== provider)) return [];
    const identity = provider === 'offline' && row.hotel_id ? normalized(row.hotel_id) : normalized(snap.providerHotelCode || row.hotel_code || snap.hotelCode);
    if (identity !== code) return [];
    // Explicit selection values only; no fallback to breakfast or an inferred tax/meal rate.
    const meal = clean(snap.mealPlanCode || snap.mealPlan || snap.meal_plan).toUpperCase();
    if (!meal || meal === '-' || meal === '—') return [];
    return [{ routeId: row.itinerary_route_id, date: iso(row.itinerary_route_date),
      checkIn: iso(typeof snap.authoritativeCheckInDate === 'string' ? snap.authoritativeCheckInDate : row.hotel_check_in_date),
      checkOut: iso(typeof snap.authoritativeCheckOutDate === 'string' ? snap.authoritativeCheckOutDate : row.hotel_check_out_date), meal }];
  });
  return new Map(dates.flatMap(night => {
    const exact = candidates.filter(row => row.date === night);
    const covered = candidates.filter(row => row.routeId === stay.routeId && row.checkIn && row.checkOut && row.checkIn <= night && night < row.checkOut);
    const plans = [...new Set((exact.length ? exact : covered).map(row => row.meal))];
    return plans.length ? [[night, plans.join(' / ')] as const] : [];
  }));
}
function toPaise(rate: number): number {
  const value = Math.round(rate * 100);
  if (!Number.isFinite(rate) || rate < 0 || !Number.isSafeInteger(value)) throw new BadRequestException('Invalid hotel voucher room price.');
  return value;
}
function count(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new BadRequestException('Invalid hotel voucher room quantity.');
  return value;
}
export function dailyVoucherRows(stay: Pick<OfflineVoucherStayDto, 'checkIn' | 'checkOut'>, rooms: readonly Room[]) {
  const dates = voucherNights(stay);
  const validDates = new Set(dates);
  if (rooms.some(room => room.nightDate && !validDates.has(room.nightDate))) throw new BadRequestException('Each room night must be within the hotel stay dates.');
  const expectedRows = rooms.reduce((sum, room) => sum + (room.nightDate ? 1 : dates.length), 0);
  if (expectedRows > 10000) throw new BadRequestException('Too many room-night rows to render in one voucher.');
  const rows = dates.flatMap(night => rooms.filter(room => !room.nightDate || room.nightDate === night).map(room => {
    const paise = count(room.quantity) * toPaise(room.rate) + count(room.extraBeds) * toPaise(room.extraBedRate) + count(room.childrenWithoutBed) * toPaise(room.childWithoutBedRate);
    if (!Number.isSafeInteger(paise)) throw new BadRequestException('Hotel voucher room total is too large.');
    return { night, room, paise };
  }));
  const totalPaise = rows.reduce((total, row) => total + row.paise, 0);
  if (!Number.isSafeInteger(totalPaise)) throw new BadRequestException('Hotel voucher total is too large.');
  const dailyTotals = dates.flatMap(night => {
    const nightlyRows = rows.filter(row => row.night === night);
    return nightlyRows.length ? [{ night, paise: nightlyRows.reduce((sum, row) => sum + row.paise, 0) }] : [];
  });
  return { rows, totalPaise, dailyTotals, complete: dates.every(night => rows.some(row => row.night === night)) };
}
