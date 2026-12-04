import assert from 'node:assert/strict';
import test from 'node:test';
import type { PrismaService } from '../src/prisma.service';
import { HotelPricingService } from '../src/modules/itineraries/hotels/hotel-pricing.service';

const stayDate = new Date('2026-12-22T12:00:00Z');
const kukke = 'Kukke Shri Subrahmanya Temple, Karnataka, India';
const keralaHotel = { hotel_id: 604, hotel_city: '2045', hotel_state: '17' };

test('unmapped or blank destinations never use the unfiltered hotel catalog', async () => {
  const criteria: Array<{ hotel_city?: string; hotel_state?: string }> = [];
  const pricing = new HotelPricingService({
    dvi_cities: { findMany: async () => [] },
    dvi_hotel: { findMany: async ({ where }: { where: typeof criteria[number] }) => {
      criteria.push(where);
      return where.hotel_city || where.hotel_state ? [] : [keralaHotel];
    } },
    dvi_hotel_room_price_book: { findMany: async () => [keralaHotel] },
  } as unknown as PrismaService);

  for (const destination of [kukke, null, '  ']) {
    assert.deepEqual(await pricing.getHotelsByCategory(1, destination, stayDate), []);
    assert.equal(await pricing.pickHotelByCategory(1, destination), null);
  }
  assert.ok(criteria.length > 0);
  assert.ok(criteria.every(({ hotel_city }) => Boolean(hotel_city)));
});

test('mapped cities still return dated local hotels', async () => {
  const ootyHotel = { hotel_id: 100, hotel_city: '2075', hotel_state: '35' };
  const pricing = new HotelPricingService({
    dvi_cities: { findMany: async () => [{ id: 2075, name: 'Udhagamandalam', state_id: 35 }] },
    dvi_hotel: { findMany: async ({ where }: { where: { hotel_city?: string } }) =>
      where.hotel_city === ootyHotel.hotel_city ? [ootyHotel] : [] },
    dvi_hotel_room_price_book: { findMany: async () => [ootyHotel] },
  } as unknown as PrismaService);

  assert.deepEqual(await pricing.getHotelsByCategory(1, 'Ooty', stayDate), [ootyHotel]);
  assert.deepEqual(await pricing.pickHotelByCategory(1, 'Ooty', stayDate), ootyHotel);
});
