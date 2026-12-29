import assert from 'node:assert/strict';
import test from 'node:test';
import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../src/prisma.service';
import { HotelEngineService } from '../src/modules/itineraries/engines/hotel-engine.service';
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

  for (const destination of [kukke, 'Airport', null, '  ']) {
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

test('an overnight without local inventory is not assigned a hotel in another city', async () => {
  const tirupatiHotel = { hotel_id: 45077, hotel_city: '266', hotel_state: '2' };
  const parakulaHotel = { hotel_id: 501, hotel_city: '16595' };
  const pricing = new HotelPricingService({
    dvi_cities: { findMany: async () => [
      { id: 96004, name: 'Araku', state_id: 2 },
      { id: 16595, name: 'Parakula', state_id: 1117 },
    ] },
    dvi_hotel: { findMany: async ({ where }: { where: { hotel_state?: string; hotel_city?: string } }) => {
      if (where.hotel_state === '2') return [tirupatiHotel];
      return where.hotel_city === parakulaHotel.hotel_city ? [parakulaHotel] : [];
    } },
    dvi_hotel_room_price_book: { findMany: async () => [tirupatiHotel, parakulaHotel] },
  } as unknown as PrismaService);

  assert.deepEqual(await pricing.getHotelsByCategory(3, 'Araku', stayDate), []);
  assert.equal(await pricing.pickHotelByCategory(3, 'Araku', stayDate), null);
});

test('the itinerary can use a qualified destination and alternate local categories with rates', async () => {
  const hotels = [
    { hotel_id: 511, hotel_city: '96004' },
    { hotel_id: 512, hotel_city: '96005' },
    { hotel_id: 513, hotel_city: '96005' },
  ];
  const pricing = new HotelPricingService({
    dvi_cities: { findMany: async () => [
      { id: 96005, name: 'Araku Valley' },
      { id: 96004, name: 'Araku' },
    ] },
    dvi_hotel: { findMany: async ({ where }: { where: { hotel_category?: number; hotel_city?: string } }) =>
      where.hotel_category === undefined ? hotels.filter((hotel) => hotel.hotel_city === where.hotel_city) : [] },
    dvi_hotel_room_price_book: { findMany: async () => hotels.slice(0, 2) },
  } as unknown as PrismaService);

  assert.deepEqual(await pricing.getHotelsByCategory(3, 'Araku', stayDate), hotels.slice(0, 2));
  assert.deepEqual(await pricing.getHotelsByCategory(3, 'Araku', stayDate, 1), hotels.slice(0, 1));
});

test('Vizag maps to Visakhapatnam and unrated preferred hotels do not suppress a priced local alternative', async () => {
  const unpricedPreferred = { hotel_id: 45103, hotel_city: '287', hotel_category: 3 };
  const pricedAlternate = { hotel_id: 45156, hotel_city: '287', hotel_category: 2 };
  const pricing = new HotelPricingService({
    dvi_cities: { findMany: async ({ where }: any) => {
      assert.ok(where.OR.some((condition: any) => condition.name.contains === 'visakhapatnam'));
      return [{ id: 287, name: 'Visakhapatnam' }];
    } },
    dvi_hotel: { findMany: async ({ where, select }: {
      where: { hotel_category?: number; hotel_city?: string }; select: { hotel_category?: boolean };
    }) => {
      assert.equal(select.hotel_category, true);
      return [unpricedPreferred, pricedAlternate].filter(hotel => hotel.hotel_city === where.hotel_city &&
        (!where.hotel_category || hotel.hotel_category === where.hotel_category));
    } },
    dvi_hotel_room_price_book: { findMany: async ({ where }: { where: { hotel_id: { in: number[] } } }) =>
      where.hotel_id.in.includes(pricedAlternate.hotel_id) ? [pricedAlternate] : [] },
  } as unknown as PrismaService);

  assert.deepEqual(await pricing.getHotelsByCategory(3, 'Vizag, Andhra Pradesh, India', stayDate), [pricedAlternate]);
  assert.deepEqual(await pricing.getHotelsByCategory(3, 'Vizag, Andhra Pradesh, India'), [unpricedPreferred]);
});

test('the overnight hotel header records the actual category of an offline alternative', async () => {
  const hotel = { hotel_id: 45156, hotel_category: 2 };
  const pricing = Object.assign(new HotelPricingService({} as PrismaService), {
    getHotelsByCategory: async () => [hotel],
    getRoomPrices: async () => [{ room_id: 1, rate: 3000 }],
    getMealPrice: async () => ({}),
  });
  const headers: Array<{ hotel_id: number; hotel_category_id: number }> = [];
  const tx = {
    dvi_global_settings: { findFirst: async () => null },
    dvi_itinerary_plan_details: { findUnique: async () => ({ preferred_hotel_category: '3', no_of_nights: 1 }) },
    dvi_itinerary_route_details: { findMany: async () => [{
      itinerary_route_ID: 1, itinerary_route_date: stayDate, next_visiting_location: 'Vizag',
    }] },
    dvi_hotel_rooms: { findFirst: async () => ({ room_type_id: 1 }) },
    dvi_itinerary_plan_hotel_room_amenities: { deleteMany: async () => ({}) },
    dvi_itinerary_plan_hotel_room_details: {
      deleteMany: async () => ({}), create: async () => ({}), updateMany: async () => ({}),
      findMany: async ({ where }: { where: { group_type?: number } }) => where.group_type === 1 ? [hotel] : [],
      aggregate: async () => ({ _sum: { room_qty: 1, total_room_cost: 3000, total_breafast_cost: 0 } }),
    },
    dvi_itinerary_plan_hotel_details: {
      deleteMany: async () => ({}),
      create: async ({ data }: { data: typeof headers[number] }) => {
        headers.push({ hotel_id: data.hotel_id, hotel_category_id: data.hotel_category_id });
        return { itinerary_plan_hotel_details_ID: 1 };
      },
    },
  } as unknown as Prisma.TransactionClient;

  await new HotelEngineService(pricing).rebuildPlanHotels(1, tx, 1);
  assert.deepEqual(headers, [{ hotel_id: hotel.hotel_id, hotel_category_id: 2 }]);
});
