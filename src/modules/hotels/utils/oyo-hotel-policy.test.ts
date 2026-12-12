import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { PrismaService } from '../../../prisma.service';
import { isOyoHotel, filterOyoHotels, filterOyoHotelsByRoute } from './oyo-hotel-policy.util';

function database(enabled: boolean) {
  let masterQueries = 0;
  const prisma = {
    dvi_global_settings: { findFirst: async () => ({ block_oyo_hotels: enabled }) },
    dvi_hotel: { findMany: async () => {
      masterQueries++;
      return [{ hotel_id: 9, hotel_name: 'OYO 9', hotel_code: 'H9', tbo_hotel_code: 'T9', resavenue_hotel_code: 'R9', axisrooms_property_id: 'A9', staah_property_id: 'S9' }];
    } },
    tbo_hotel_master: { findMany: async () => [{ tbo_hotel_code: 'T8', hotel_name: 'Oyo 8' }] },
  } as unknown as PrismaService;
  return { prisma, queries: () => masterQueries };
}

test('recognises OYO names and brand variants without substring false positives', () => {
  for (const name of ['OYO 123', 'oyo123', 'Hotel by OYO', 'O.Y.O Rooms', 'O-Y-O', 'ＯＹＯ']) assert.equal(isOyoHotel({ hotelName: name }), true, name);
  for (const name of ['TOYO Hotel', 'OYON Hotel', 'Royal Hotel']) assert.equal(isOyoHotel({ hotelName: name }), false, name);
  assert.equal(isOyoHotel({ brand: { name: 'OYO' } }), true);
});
test('blocks mapped supplier identities and keeps eligible hotels', async () => {
  const { prisma } = database(true);
  const rows = [{ provider: 'tbo', hotelCode: 'T8', hotelName: 'Renamed' }, { provider: 'staah', providerHotelCode: 'S9', hotelName: 'Renamed' }, { provider: 'hobse', hotelCode: 'H9', hotelName: 'Renamed' }, { provider: 'resavenue', hotelCode: 'R9', hotelName: 'Renamed' }, { provider: 'axisrooms', providerHotelCode: 'A9', hotelName: 'Renamed' }, { provider: 'offline', canonicalHotelId: 9, hotelName: 'Renamed' }, { provider: 'tbo', hotelCode: 'T10', hotelName: 'Toyo Hotel' }];
  assert.deepEqual(await filterOyoHotels(prisma, rows), [rows[6]]);
});
test('disabled policy preserves original array and avoids hotel master lookup', async () => {
  const { prisma, queries } = database(false);
  const rows = [{ hotelName: 'OYO 123' }];
  assert.equal(await filterOyoHotels(prisma, rows), rows);
  assert.equal(queries(), 0);
});
test('route map preserves failed supplier nulls and removes blocked hotels', async () => {
  const { prisma } = database(true);
  const rows = new Map<number, { hotelName: string }[] | null>([[1, [{ hotelName: 'OYO 1' }]], [2, null], [3, [{ hotelName: 'Royal' }]]]);
  assert.deepEqual(await filterOyoHotelsByRoute(prisma, rows), new Map([[1, []], [2, null], [3, [{ hotelName: 'Royal' }]]]));
});
test('database errors are not silently treated as policy disabled', async () => {
  const prisma = { dvi_global_settings: { findFirst: async () => { throw new Error('DB unavailable'); } } } as unknown as PrismaService;
  await assert.rejects(filterOyoHotels(prisma, [{ hotelName: 'OYO' }]), /DB unavailable/);
});
