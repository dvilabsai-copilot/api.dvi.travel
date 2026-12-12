import assert from 'node:assert/strict';
import test from 'node:test';
import { ConflictException } from '@nestjs/common';
import { ItinerariesService } from '../src/modules/itineraries/itineraries.service';
import { describeTboBatchRoomPrices, makeTboMultiBatchStay, priceTboMultiBatchStay } from '../src/modules/hotels/utils/tbo-multi-batch-stay.util';
import { projectHotelPayablePricing } from '../src/modules/itineraries/utils/hotel-payable-pricing.util';
import { matchTboBatchHotels } from '../src/modules/hotels/utils/tbo-batch-hotel-matching.util';
import { ItineraryHotelDetailsTboService } from '../src/modules/itineraries/itinerary-hotel-details-tbo.service';
import { applyTboMapFallbackToRows, getTboStayMealSupplement, prepareTboBatchRecommendation } from '../src/modules/itineraries/utils/tbo-map-fallback.util';
import { TBOHotelProvider } from '../src/modules/hotels/providers/tbo-hotel.provider';
import { HotelSearchService } from '../src/modules/hotels/services/hotel-search.service';
import { SupplementNormalizerService } from '../src/modules/hotels/services/supplement-normalizer.service';
import { isHouseboatOnlyCity } from '../src/modules/itineraries/utils/houseboat-city-policy.util';

test('mapped city candidates supplement only ordinary TBO city searches', async (t) => {
  const envKey = 'TBO_ADDITIONAL_HOTEL_CODES_BY_CITY';
  const previousMapping = process.env[envKey];
  t.after(() => {
    if (previousMapping === undefined) delete process.env[envKey];
    else process.env[envKey] = previousMapping;
  });
  process.env[envKey] = JSON.stringify({
    '101204': ['2000001', '2000002', '2000002', '2000003'],
  });

  const requests: Array<[string, string]> = [];
  let lookups = 0;
  const provider: TBOHotelProvider = Object.assign(Object.create(TBOHotelProvider.prototype), {
    logger: { log() {}, warn() {}, debug() {}, error() {} },
    prisma: {
      tbo_hotel_master: {
        findMany: async ({ where }: any) => {
          lookups++;
          assert.deepEqual(where, {
            tbo_hotel_code: { in: ['2000001', '2000002', '2000003'] }, status: 1,
          });
          return [{ tbo_hotel_code: '2000002' }, { tbo_hotel_code: '2000001' }];
        },
      },
    },
    resolveTboCityCode: async (cityCode: string) => ({ tboCityCode: cityCode }),
    ensureCityAndHotelsInDb: async () => {},
    getHotelCodesForCityFromDb: async () => '1000001,2000001',
    getPriorityHotelCodesForCity: async () => new Set(),
    executeTBOSearch: async ({ CityCode, HotelCodes }: { CityCode: string; HotelCodes: string }) => {
      requests.push([CityCode, HotelCodes]);
      return [];
    },
  });
  const criteria = {
    cityCode: '101204', checkInDate: '2026-12-16', checkOutDate: '2026-12-17',
    roomCount: 1, guestCount: 2, guestNationality: 'IN',
    occupancies: [{ adults: 2, children: 0, childAges: [] }],
  };
  await provider.search(criteria);
  await provider.search({ ...criteria, cityCode: '999999' });
  await provider.search({ ...criteria, hotelCodes: '3000001' });
  await provider.search(criteria, { houseboatOnly: true });

  assert.equal(lookups, 1);
  assert.deepEqual(requests, [
    ['101204', '1000001,2000001,2000002'],
    ['999999', '1000001,2000001'],
    ['101204', '3000001'],
    ['101204', '1000001,2000001'],
  ]);
});

test('a single selected TBO hotel supplies the city for an unresolved four-night Vizag stay', async () => {
  const hotelCode = '1137678';
  const lookups: string[] = [];
  const supplierRequests: unknown[] = [];
  const provider: TBOHotelProvider = Object.assign(Object.create(TBOHotelProvider.prototype), {
    logger: { log() {}, warn() {}, debug() {}, error() {} },
    prisma: { tbo_hotel_master: {
      findUnique: async ({ where }: { where: { tbo_hotel_code: string } }) => {
        lookups.push(where.tbo_hotel_code);
        return where.tbo_hotel_code === hotelCode ? { tbo_city_code: '142198' } : null;
      },
    } },
    resolveTboCityCode: async (cityCode: string) => ({ tboCityCode: cityCode === '142198' ? cityCode : null }),
    ensureCityAndHotelsInDb: async () => {},
    getPriorityHotelCodesForCity: async () => new Set(),
    executeTBOSearch: async ({ CityCode, HotelCodes, CheckIn, CheckOut, PaxRooms }: any) => {
      supplierRequests.push({ CityCode, HotelCodes, CheckIn, CheckOut, PaxRooms });
      return [];
    },
  });
  const criteria = {
    cityCode: 'Vizag, Andhra Pradesh, India',
    hotelCodes: hotelCode,
    checkInDate: '2026-12-18',
    checkOutDate: '2026-12-22',
    roomCount: 1,
    guestCount: 2,
    guestNationality: 'IN',
    occupancies: [{ adults: 2, children: 0, childAges: [] }],
  };

  assert.deepEqual(await provider.search(criteria), []);
  assert.deepEqual(await provider.search({ ...criteria, cityCode: '142198' }), []);
  await assert.rejects(provider.search({ ...criteria, hotelCodes: '1234567' }), /Unable to resolve TBO city code/);
  await assert.rejects(provider.search({ ...criteria, hotelCodes: '1137678,1234567' }), /Unable to resolve TBO city code/);
  await assert.rejects(provider.search({ ...criteria, hotelCodes: undefined }), /Unable to resolve TBO city code/);

  assert.deepEqual(lookups, [hotelCode, '1234567']);
  const supplierRequest = {
    CityCode: '142198', HotelCodes: hotelCode, CheckIn: '2026-12-18', CheckOut: '2026-12-22',
    PaxRooms: [{ Adults: 2, Children: 0, ChildrenAges: [] }],
  };
  assert.deepEqual(supplierRequests, [supplierRequest, supplierRequest]);
});

test('expanded VSR results quote the same occupancy as the default room search', async () => {
  const hotelCode = '1234309';
  const requestedLimits: number[] = [];
  const provider: TBOHotelProvider = Object.assign(Object.create(TBOHotelProvider.prototype), {
    logger: { log() {}, warn() {}, debug() {}, error() {} },
    prisma: { tbo_hotel_master: {
      findMany: async () => [{ tbo_hotel_code: hotelCode, hotel_name: 'Chariot Beach Resort', star_rating: 4 }],
    } },
    resolveTboCityCode: async () => ({ tboCityCode: '126117' }),
    ensureCityAndHotelsInDb: async () => {},
    getPriorityHotelCodesForCity: async () => new Set(),
    getLegacyHotelMasterData: async () => null,
    tboMasterGallery: { getHotelImagesForCodes: async () => new Map(), enqueueMissingFromSearchResults() {} },
    supplementNormalizer: new SupplementNormalizerService(),
    executeTBOSearch: async ({ Filters, PaxRooms }: any) => {
      requestedLimits.push(Filters.NoOfRooms);
      assert.deepEqual(PaxRooms, [{ Adults: 2, Children: 0, ChildrenAges: [] }]);
      const rates = [
        { Name: ['Executive Deluxe Room'], TotalFare: 18933.4 },
        { Name: ['Poolside Cottage'], TotalFare: 24351.99 },
      ].slice(0, Filters.NoOfRooms);
      return [{ HotelCode: hotelCode, Currency: 'INR', Rooms: rates.map((rate, index) => ({
        ...rate, MealType: 'BreakFast', BookingCode: `${hotelCode}!TB!${index}!TB!session`,
      })) }];
    },
  });
  const criteria = {
    hotelCodes: hotelCode, cityCode: '126117', checkInDate: '2026-12-08', checkOutDate: '2026-12-10',
    roomCount: 1, guestCount: 2, guestNationality: 'IN',
    occupancies: [{ adults: 2, children: 0, childAges: [] }],
  };
  const standard = await provider.search(criteria, { tboNoOfRooms: 1 });
  const expanded = await provider.search(criteria, { tboRoomOptionLimit: 6 });
  assert.deepEqual(requestedLimits, [1, 6]);
  assert.equal(standard.length, 1);
  assert.deepEqual(expanded.map(rate => [rate.roomType, rate.totalFare, rate.totalNoOfRooms, rate.amountIncludesRoomCount]), [
    ['Executive Deluxe Room', 18933.4, 1, true],
    ['Poolside Cottage', 24351.99, 1, true],
  ]);
});

test('VSR hotel fallback preserves the active five-star hotel and the original supplier rate', async (t) => {
  const key = 'TBO_AVAILABILITY_FALLBACK_HOTEL_CODES';
  const previous = process.env[key];
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
  const current = '1000001';
  const older = '2000001';
  const other = '3000001';
  process.env[key] = JSON.stringify({ [current]: older, [other]: '4000001' });
  const requests: Array<[string, string, number]> = [];
  let primaryAvailable = false;
  let fallbackFails = false;
  const rate = (hotelCode: string) => ({
    HotelCode: hotelCode, Currency: 'INR',
    Rooms: [{ BookingCode: `${hotelCode}!TB!room!TB!session`, MealType: 'BreakFast', TotalFare: 5000 }],
  });
  const provider = Object.assign(Object.create(TBOHotelProvider.prototype), {
    logger: { log() {}, warn() {}, debug() {}, error() {} },
    prisma: { tbo_hotel_master: {
      findUnique: async () => ({ tbo_city_code: '101204' }),
      findMany: async ({ where }: any) => where.tbo_hotel_code.in.includes(current)
        ? [{ tbo_hotel_code: current, hotel_name: 'Current hotel', star_rating: 5 }] : [],
    } },
    resolveTboCityCode: async (cityCode: string) => ({ tboCityCode: cityCode }),
    ensureCityAndHotelsInDb: async () => {},
    getHotelCodesForCityFromDb: async () => `${current},${older},${other}`,
    getPriorityHotelCodesForCity: async () => new Set([current]),
    getLegacyHotelMasterData: async () => null,
    tboMasterGallery: { getHotelImagesForCodes: async () => new Map(), enqueueMissingFromSearchResults() {} },
    supplementNormalizer: new SupplementNormalizerService(),
    executeTBOSearch: async ({ HotelCodes, Filters }: any) => {
      requests.push([HotelCodes, Filters.MealType, Filters.StarRating]);
      if (HotelCodes === older) {
        if (fallbackFails) throw new Error('Supplier fallback unavailable');
        return [rate(older)];
      }
      return primaryAvailable ? [rate(current)] : [];
    },
  }) as TBOHotelProvider;
  const criteria = {
    cityCode: '101204', checkInDate: '2026-12-16', checkOutDate: '2026-12-17',
    roomCount: 1, guestCount: 2, guestNationality: 'IN',
    occupancies: [{ adults: 2, children: 0, childAges: [] }],
  };
  const preferences = { starRatings: [5], mealPlanCode: 'CP' };
  const [fallback] = await provider.search(criteria, preferences);
  assert.deepEqual(requests.splice(0), [[`${current},${other}`, 'WithMeal', 5], [older, 'WithMeal', 0]]);
  assert.equal(fallback.hotelName, 'Current hotel');
  assert.equal(fallback.hotelCode, current);
  assert.equal(fallback.providerHotelCode, current);
  assert.equal(fallback.rating, 5);
  assert.equal(fallback.isPriority, true);
  assert.equal(fallback.isSelectable, true);
  assert.equal(fallback.mealPlan, 'CP');
  assert.equal(fallback.searchReference, `${older}!TB!room!TB!session`);
  assert.equal(fallback.selectionKey, `tbo:${older}:room`);

  const [refreshed] = await provider.search({ ...criteria, hotelCodes: current }, preferences, { refreshSelectedRate: true });
  assert.equal(refreshed.searchReference, fallback.searchReference);
  assert.deepEqual(requests.splice(0), [[current, 'WithMeal', 5], [older, 'WithMeal', 0]]);

  primaryAvailable = true;
  const [primary] = await provider.search({ ...criteria, hotelCodes: current }, preferences);
  assert.equal(primary.searchReference, `${current}!TB!room!TB!session`);
  assert.deepEqual(requests.splice(0), [[current, 'WithMeal', 5]]);

  primaryAvailable = false;
  assert.deepEqual(await provider.search({ ...criteria, hotelCodes: current }, preferences, { splitStaySearch: true }), []);
  assert.deepEqual(await provider.search({ ...criteria, hotelCodes: current }, { ...preferences, houseboatOnly: true }), []);
  assert.deepEqual(await provider.search({ ...criteria, hotelCodes: other }, preferences), []);
  assert.deepEqual(requests.splice(0), [[current, 'WithMeal', 5], [current, 'WithMeal', 5], [other, 'WithMeal', 5]]);

  fallbackFails = true;
  assert.deepEqual(await provider.search({ ...criteria, hotelCodes: current }, preferences), []);
  assert.deepEqual(requests, [[current, 'WithMeal', 5], [older, 'WithMeal', 0]]);
});

test('split CP and MAP searches request WithMeal and retain room-only fallback and saved rates', async () => {
  const requests: Array<[number, string]> = [];
  const hotelCode = '6181508';
  let supplierRating = 4;
  const rate = (rooms: number, meal: string) => ({
    BookingCode: `${hotelCode}!TB!${rooms}-${meal}`,
    MealType: meal, Name: ['Standard Room'], TotalFare: rooms * 1000, IsRefundable: false,
  });
  const provider = Object.assign(Object.create(TBOHotelProvider.prototype), {
    logger: { log() {}, warn() {}, debug() {}, error() {} },
    prisma: {
      dvi_hotel: { findFirst: async () => ({ hotel_name: 'Legacy hotel', hotel_category: 3 }) },
      tbo_hotel_master: { findMany: async ({ where }: any) => {
        assert.deepEqual(where, { tbo_hotel_code: { in: [hotelCode] }, status: 1 });
        return [{ tbo_hotel_code: hotelCode, star_rating: supplierRating }];
      } },
    },
    resolveTboCityCode: async () => ({ tboCityCode: '123456' }),
    ensureCityAndHotelsInDb: async () => {},
    getPriorityHotelCodesForCity: async () => new Set(),
    tboMasterGallery: { getHotelImagesForCodes: async () => new Map(), enqueueMissingFromSearchResults() {} },
    supplementNormalizer: new SupplementNormalizerService(),
    executeTBOSearch: async ({ Filters, PaxRooms }: any) => {
      const rooms = PaxRooms.length;
      const filter = Filters.MealType;
      requests.push([rooms, filter]);
      const rates = filter === 'WithMeal' ? [rate(rooms, 'BreakFast')]
        : [rate(rooms, 'Room_Only'), rate(rooms, 'BreakFast')];
      return [{ HotelCode: hotelCode, Currency: 'INR', Rooms: rates }];
    },
  });
  const search = Object.assign(Object.create(HotelSearchService.prototype), {
    tboProvider: provider,
    prisma: {
      dvi_global_settings: {
        findFirst: async () => ({
          block_oyo_hotels: false,
        }),
      },
    },
  });
  const details = Object.create(ItineraryHotelDetailsTboService.prototype);
  const criteria = {
    hotelCodes: hotelCode, cityCode: '123456', checkInDate: '2026-12-17', checkOutDate: '2026-12-19',
    roomCount: 9, guestNationality: 'IN',
    occupancies: Array.from({ length: 9 }, (_, index) => ({
      adults: 2, children: index < 2 ? 1 : 0, childrenAges: index < 2 ? [7] : [],
      ...(index === 0 ? { childWithBedIndices: [0] } : {}),
    })),
  };
  const config = {
    enabled: true, breakfastRate: 400, dinnerRate3Star: 900, dinnerRate4Star: 1500, dinnerRate5Star: 2500,
    lunchRate3Star: 900, lunchRate4Star: 1500, lunchRate5Star: 2500,
  };
  for (const target of ['CP', 'MAP']) {
    requests.length = 0;
    const matches = await search.searchBookableTboRoomBatches({ ...criteria, preferences: { mealPlanCode: target } });
    assert.deepEqual(requests, [[6, 'WithMeal'], [6, 'RoomOnly'], [3, 'WithMeal'], [3, 'RoomOnly']]);
    const offers = details.toTboMultiBatchPreviewRows(matches, 9);
    assert.deepEqual(offers.map(offer => offer.mealPlan).sort(), ['CP', 'EP']);
    const cp = offers.find(offer => offer.mealPlan === 'CP');
    assert.ok(cp);
    assert.equal(cp.rating, 4);
    assert.equal(cp.category, '4-Star');
    assert.deepEqual(cp.tboRoomBatches.map(batch => [batch.roomCount, batch.mealPlan]), [[6, 'CP'], [3, 'CP']]);
    assert.deepEqual(cp.tboRoomBatches[0].occupancies[0], {
      adults: 2, children: 1, childrenAges: [7], childWithBedIndices: [0],
    });
    assert.deepEqual(getTboStayMealSupplement(cp, 'MAP', config), {
      mealPlan: 'MAP', breakfastRate: 0, breakfastPerNight: 0, dinnerRate: 1500, dinnerPerNight: 30000,
    });
  }
  requests.length = 0;
  const saved = await search.searchBookableTboRoomBatches(
    { ...criteria, preferences: { mealPlanCode: 'CP' } },
    [{ roomType: 'Standard Room', mealPlan: 'CP' }, { roomType: 'Standard Room', mealPlan: 'EP' }],
  );
  assert.deepEqual(requests, [[6, 'WithMeal'], [6, 'RoomOnly'], [3, 'WithMeal'], [3, 'RoomOnly']]);
  assert.deepEqual(details.toTboMultiBatchPreviewRows(saved, 9)[0].tboRoomBatches.map(batch => batch.mealPlan), ['CP', 'EP']);
  const mixedMap = await search.searchBookableTboRoomBatches(
    { ...criteria, preferences: { mealPlanCode: 'MAP' } },
    [{ roomType: 'Standard Room', mealPlan: 'EP' }, { roomType: 'Standard Room', mealPlan: 'CP' }],
  );
  const [mixedOffer] = details.toTboMultiBatchPreviewRows(mixedMap, 9);
  assert.deepEqual(getTboStayMealSupplement(mixedOffer, 'MAP', config), {
    mealPlan: 'MAP', breakfastRate: 400, breakfastPerNight: 5600, dinnerRate: 1500, dinnerPerNight: 30000,
  });
  requests.length = 0;
  supplierRating = 0;
  const savedRoomOnly = await search.searchBookableTboRoomBatches(
    { ...criteria, preferences: { mealPlanCode: 'CP' } },
    Array.from({ length: 2 }, () => ({ roomType: 'Standard Room', mealPlan: 'EP' })),
  );
  assert.deepEqual(requests, [[6, ''], [3, '']]);
  const [legacyOffer] = details.toTboMultiBatchPreviewRows(savedRoomOnly, 9);
  assert.equal(legacyOffer.mealPlan, 'EP');
  assert.equal(legacyOffer.rating, 3);
  assert.equal(getTboStayMealSupplement(legacyOffer, 'MAP', config)?.dinnerRate, 900);
});

test('VSR cards keep the active supplier rating and explicitly assigned categories', async () => {
  const details = Object.assign(Object.create(ItineraryHotelDetailsTboService.prototype), {
    prisma: {
      dvi_hotel: { findMany: async () => [
        { tbo_hotel_code: 'rated', hotel_category: 3 },
        { tbo_hotel_code: 'unrated', hotel_category: 3 },
        { tbo_hotel_code: 'boat', hotel_category: 6 },
      ] },
      tbo_hotel_master: { findMany: async () => [
        { tbo_hotel_code: 'rated', star_rating: 4, status: 1 },
        { tbo_hotel_code: 'unrated', star_rating: 0, status: 1 },
        { tbo_hotel_code: 'assigned', hotel_category_id: 5, star_rating: 4, status: 1 },
        { tbo_hotel_code: 'boat', star_rating: 4, status: 1 },
      ] },
      dvi_hotel_category: { findMany: async () => [
        { hotel_category_id: 3, hotel_category_title: '3 Star' },
        { hotel_category_id: 5, hotel_category_title: '5 Star' },
        { hotel_category_id: 6, hotel_category_title: 'Houseboat' },
      ] },
    },
  });
  const candidates = ['rated', 'unrated', 'assigned', 'boat'].map(hotelCode => ({
    hotelCode, provider: 'tbo', category: hotelCode === 'unrated' ? '-' : '4-Star',
  }));
  const categories = await details.enrichHotelCategoryMetadata(new Map([[1, candidates]]));
  assert.deepEqual(categories.get(1).map(hotel => [hotel.hotelCategoryName, hotel.category]), [
    [null, '4-Star'], ['3 Star', '-'], ['5 Star', '4-Star'], ['Houseboat', 'Houseboat'],
  ]);
});

test('houseboat city matches aliases and respects state qualifications', () => {
  const cities = [
    { id: 70761, name: 'Alleppey', stateName: 'Kerala' },
    { id: 1341, name: 'Srinagar', stateName: 'Jammu and Kashmir' },
  ];
  assert.equal(isHouseboatOnlyCity('Alappuzha, Kerala, India', cities), true);
  assert.equal(isHouseboatOnlyCity('70761', cities), true);
  assert.equal(isHouseboatOnlyCity('Srinagar, Uttarakhand, India', cities), false);
  assert.equal(isHouseboatOnlyCity('Munnar', cities), false);
  assert.equal(isHouseboatOnlyCity('Alleppey', []), false);
});

test('both batches of a houseboat search use the restricted master pool without changing regular cache entries', async () => {
  const cache = new Map<string, string>();
  const provider = Object.assign(Object.create(TBOHotelProvider.prototype), {
    logger: { log() {}, warn() {}, error() {} },
    referenceCache: { get: async (key: string) => cache.get(key), set: async (key: string, value: string) => cache.set(key, value) },
    prisma: {
      dvi_global_settings: { findFirst: async () => ({ vsr_hotel_card_limit: 50 }) },
      tbo_hotel_master: { findMany: async ({ where }: any) => (where.is_houseboat ? ['boat'] : ['hotel', 'boat'])
        .map(code => ({ tbo_hotel_code: code })) },
    },
  });
  assert.equal(await provider.getHotelCodesForCityFromDb('148363'), 'hotel,boat');
  provider.search = async (_criteria: unknown, preferences: any, options: any) => {
    return (await provider.getHotelCodesForCityFromDb('148363', options.splitStaySearch, preferences.houseboatOnly)).split(',');
  };
  const result = await provider.searchRoomBatches({
    occupancies: Array.from({ length: 8 }, () => ({ adults: 2, children: 0, childrenAges: [] })),
  }, { houseboatOnly: true });
  assert.deepEqual(result.map(batch => [batch.batch.roomCount, batch.hotels]), [[6, ['boat']], [2, ['boat']]]);
  assert.equal(await provider.getHotelCodesForCityFromDb('148363'), 'hotel,boat');
});

test('split VSR searches consider hotels beyond the configured display card limit', async () => {
  const store = new Map<string, string>();
  const provider = Object.assign(Object.create(TBOHotelProvider.prototype), {
    logger: { log() {}, warn() {}, error() {} },
    referenceCache: {
      get: async (key: string) => store.get(key),
      set: async (key: string, value: string) => store.set(key, value),
    },
    prisma: {
      dvi_global_settings: { findFirst: async () => ({ vsr_hotel_card_limit: 50 }) },
      tbo_hotel_master: { findMany: async ({ take }: { take: number }) =>
        Array.from({ length: 51 }, (_, index) => ({ tbo_hotel_code: String(index + 1) })).slice(0, take) },
    },
  });
  assert.equal((await provider.getHotelCodesForCityFromDb('148363')).split(',').length, 50);
  provider.search = async (_criteria: unknown, preferences: any, options: any) => {
    assert.equal(options.splitStaySearch, true);
    assert.ok([6, 2].includes(preferences.tboNoOfRooms));
    return (await provider.getHotelCodesForCityFromDb('148363', options.splitStaySearch)).split(',');
  };
  const batches = await provider.searchRoomBatches({
    occupancies: Array.from({ length: 8 }, () => ({ adults: 2, children: 0, childrenAges: [] })),
  });
  assert.deepEqual(batches.map(batch => batch.hotels.includes('51')), [true, true]);
  assert.equal((await provider.getHotelCodesForCityFromDb('148363')).split(',').length, 50);
});

test('same-hotel supplier batches can use different room types with compatible terms', () => {
  const group = (batchIndex: number, roomCount: number, roomType: string, isRefundable = true, mealPlan = 'CP') => ({
    batch: {
      batchIndex, startRoomIndex: batchIndex * 6, roomCount, guestCount: roomCount * 2,
      occupancies: Array.from({ length: roomCount }, () => ({ adults: 2, children: 0, childrenAges: [] })),
    },
    hotels: [{
      hotelCode: '6437125', roomType, price: roomCount * 1000, searchReference: '6437125!TB!rate' + batchIndex,
      mealPlan, currency: 'INR', isRefundable, isLiveBookable: true,
      supplierSearchCompletedAt: new Date().toISOString(),
    } as any],
  });
  const six = group(0, 6, 'Superior Twin');
  const two = group(1, 2, 'Deluxe Twin');
  const matches = matchTboBatchHotels([six, two]);
  const details = Object.create(ItineraryHotelDetailsTboService.prototype);
  const [preview] = details.toTboMultiBatchPreviewRows(matches, 8);
  assert.equal(preview.roomType, 'Superior Twin + Deluxe Twin');
  assert.deepEqual(preview.tboRoomBatches.map(batch => [batch.roomType, batch.bookingCode]), [
    ['Superior Twin', '6437125!TB!rate0'], ['Deluxe Twin', '6437125!TB!rate1'],
  ]);
  assert.equal(matchTboBatchHotels([six, group(1, 2, 'Deluxe Twin', false)]).length, 0);
  assert.equal(matchTboBatchHotels([six, { ...two, hotels: [] }]).length, 0);
  assert.deepEqual(matchTboBatchHotels([six, group(1, 2, 'Superior Twin')]).map(match => match.roomType), ['Superior Twin']);
  const mixedMeals = matchTboBatchHotels([six, group(1, 2, 'Deluxe Twin', true, 'EP')]);
  const [mixedOffer] = details.toTboMultiBatchPreviewRows(mixedMeals, 8);
  const dates = { checkInDate: '2026-11-26', checkOutDate: '2026-11-28' };
  const config = { enabled: true, breakfastRate: 400 } as any;
  const [cpOffer] = applyTboMapFallbackToRows([{ ...mixedOffer, ...dates, provider: 'tbo' }], {
    preferredMealPlanCode: 'CP', adultCount: 16, childCount: 0, roomCount: 8, numberOfNights: 2,
  }, config);
  const recommendation = prepareTboBatchRecommendation(cpOffer,
    { ...dates, parentRouteId: 10, routeIds: [10, 11] }, {
      config, roomCount: 8, margin: 5,
    });
  const snapshot = recommendation?.tboMultiBatchStay;
  assert.ok(snapshot);
  assert.deepEqual(snapshot.batches.map(batch => batch.mealPlan), ['CP', 'EP']);
  assert.equal(snapshot.dviMealSupplement?.breakfastPerNight, 1600);
  assert.deepEqual(describeTboBatchRoomPrices(snapshot, 5).map(batch => batch.amount), [6300, 5300]);
  assert.equal(recommendation.totalPrice, 11600);
  const apConfig = { ...config, lunchRate3Star: 600, dinnerRate3Star: 800 };
  const [apOffer] = applyTboMapFallbackToRows([{ ...preview, ...dates, provider: 'tbo', rating: 3, houseboatOnly: true }], {
    preferredMealPlanCode: 'AP', adultCount: 16, childCount: 0, roomCount: 8, numberOfNights: 2,
  }, apConfig);
  assert.ok(apOffer);
  const ap = prepareTboBatchRecommendation(apOffer,
    { ...dates, parentRouteId: 10, routeIds: [10, 11] }, { config: apConfig, roomCount: 8, margin: 5 });
  assert.ok(ap);
  assert.equal(ap.mealPlan, 'AP');
  assert.deepEqual(ap.tboMultiBatchStay.batches.map(batch => [batch.mealPlan, batch.bookingCode]), [
    ['CP', '6437125!TB!rate0'], ['CP', '6437125!TB!rate1'],
  ]);
  assert.equal(ap.tboMultiBatchStay.dviMealSupplement?.lunchPerNight, 9600);
  assert.equal(ap.tboMultiBatchStay.dviMealSupplement?.dinnerPerNight, 12800);
  assert.equal(ap.totalPrice, 53200);
  assert.deepEqual(describeTboBatchRoomPrices(ap.tboMultiBatchStay, 5).map(batch => batch.amount), [39900, 13300]);
  assert.equal(matchTboBatchHotels([six, group(1, 2, 'Deluxe Twin', true, 'MAP')]).length, 0);
});

test('a changed 6+2 card fare needs approval before either the existing hotel or holds change', async () => {
  const writes: any[] = [];
  const processedHolds: any[] = [];
  const hotelCode = '1141249';
  const routeId = 26765;
  const service = Object.create(ItinerariesService.prototype) as any;
  Object.assign(service, {
    prisma: {
      dvi_global_settings: { findFirst: async () => ({ hotel_margin: 5 }) },
      dvi_itinerary_plan_hotel_details: { findMany: async () => writes.map((selection) => ({
        itinerary_route_id: selection.routeId,
        selected_price_snapshot: JSON.stringify({ tboMultiBatchStay: selection.tboMultiBatchStay }),
      })) },
    },
    hotelDetailsTboService: {
      searchSelectedHotelForContinuousStay: async () => [{
        hotelCode, hotelName: 'Metro Plaza Hotel', roomType: 'Executive Room', mealPlan: 'CP', currency: 'INR',
        tboRoomBatches: [6, 2].map((roomCount, batchIndex) => ({
          hotelCode, roomType: 'Executive Room', mealPlan: 'CP', currency: 'INR', isRefundable: false,
          batchIndex, startRoomIndex: batchIndex * 6, roomCount, bookingCode: hotelCode + '!TB!fixture' + batchIndex,
          supplierNetAmount: 2000 * roomCount, supplierTotalFare: 2500 * roomCount,
          occupancies: Array.from({ length: roomCount }, () => ({ adults: 2, children: 0, childrenAges: [] })),
        })),
      }],
    },
    selectionWorkflowService: { bulkSaveHotels: async (_planId: number, selections: any[]) => writes.push(...selections) },
    hotelBlockingService: { cancelHoldsAfterHotelChange: async (details: unknown) => processedHolds.push(details) },
    itineraryDetails: { getItineraryDetailsForSelectedHotelRates: async () => null },
  });
  const params = {
    planId: 12254, quoteId: 'DVI20261156', anchorRouteId: routeId, groupType: 1, hotelCode, intent: 'ROOM_TYPE',
    data: { roomType: 'Executive Room', mealPlanCode: 'CP' },
    plan: { preferred_room_count: 8 },
    stay: { routeIds: [routeId], nights: 1, checkInDate: '2026-11-25', checkOutDate: '2026-11-26', stayDates: ['2026-11-25'] },
  };
  const select = (amount: number | null) => service.selectTboMultiBatchStayIntent({
    ...params, data: { ...params.data, expectedBatchFare: { amount, currency: 'INR' } },
  });
  for (const previousAmount of [19957.39, null]) {
    await assert.rejects(() => select(previousAmount), (error: ConflictException) => {
      const response = error.getResponse() as Record<string, unknown>;
      assert.equal(response.code, 'TBO_BATCH_CARD_FARE_CHANGED');
      assert.equal(response.previousAmount, previousAmount);
      assert.equal(response.amount, 21000);
      return true;
    });
    assert.deepEqual(writes, []);
    assert.deepEqual(processedHolds, []);
  }

  const result = await select(21000);
  assert.equal(result.status, 'AVAILABLE');
  assert.deepEqual(result.affectedRouteIds, [routeId]);
  assert.equal(writes.length, 1);
  assert.equal(processedHolds.length, 1);
  assert.equal(writes[0].totalPrice, 21000);
  assert.deepEqual(writes[0].tboMultiBatchStay.batches.map((batch: any) => batch.roomCount), [6, 2]);
  assert.equal(writes[0].bookingCode, undefined);
});

test('Fortune Plaza reviews the mixed 6+2 rate and charges breakfast for only the four EP guests', async () => {
  const hotelCode = '6437125';
  const roomTypes = ['Superior King Room,1 King Bed', 'Deluxe Twin Room,2 Twin Beds'];
  const roomType = roomTypes.join(' + ');
  const routeIds = [26510, 26511];
  const offer = (firstBatchMeal: 'EP' | 'CP', firstBatchFare: number) => ({
    hotelCode, hotelName: 'Fortune Plaza Hotel', roomType, mealPlan: 'EP', currency: 'INR',
    totalFare: firstBatchFare + 14243.97,
    tboRoomBatches: [6, 2].map((roomCount, batchIndex) => {
      const mealPlan = batchIndex === 0 ? firstBatchMeal : 'EP';
      const supplierTotalFare = batchIndex === 0 ? firstBatchFare : 14243.97;
      return {
        hotelCode, roomType: roomTypes[batchIndex], mealPlan, currency: 'INR', isRefundable: false,
        batchIndex, startRoomIndex: batchIndex * 6, roomCount, bookingCode: hotelCode + '!TB!' + mealPlan + batchIndex,
        supplierNetAmount: supplierTotalFare, supplierTotalFare,
        occupancies: Array.from({ length: roomCount }, () => ({ adults: 2, children: 0, childrenAges: [] })),
      };
    }),
  });
  const service = Object.assign(Object.create(ItinerariesService.prototype), {
    prisma: { dvi_global_settings: { findFirst: async () => ({ hotel_margin: 5 }) } },
    hotelDetailsTboService: {
      searchSelectedHotelForContinuousStay: async () => [offer('EP', 48068.63), offer('CP', 53409.71)],
      getTboMapFallbackConfig: async () => ({ enabled: true, breakfastRate: 400 }),
    },
  });
  const result = await service.selectTboMultiBatchStayIntent({
    planId: 12214, quoteId: 'QA-SB-DVI20261156', anchorRouteId: routeIds[0], groupType: 2,
    hotelCode, intent: 'ROOM_TYPE', plan: { preferred_room_count: 8 },
    data: { roomType, mealPlanCode: 'CP', previewOnly: true },
    stay: { routeIds, nights: 2, checkInDate: '2026-11-26', checkOutDate: '2026-11-28',
      stayDates: ['2026-11-26', '2026-11-27'] },
  });
  assert.equal(result.status, 'AVAILABLE');
  assert.equal(result.groupType, 2);
  assert.equal(result.totals.totalPrice, 74236.36);
  assert.deepEqual(result.selections.map(selection => selection.hotelMealPlanCost), [1600, 1600]);
  assert.deepEqual(result.selections[0].tboMultiBatchStay.batches.map(batch => [batch.mealPlan, batch.bookingCode]), [
    ['CP', hotelCode + '!TB!CP0'], ['EP', hotelCode + '!TB!EP1'],
  ]);
});

test('EP batches save the selected DVI meal plan and preserve supplier amounts and codes through repricing', async () => {
  const writes: any[] = [];
  const hotelCode = '1738421';
  const roomType = 'Deluxe Double Room';
  const routes = [26765, 26766];
  const batch = (mealPlan: string, roomCount: number, batchIndex: number) => ({
    hotelCode, roomType, mealPlan, currency: 'INR', isRefundable: false,
    batchIndex, startRoomIndex: batchIndex * 6, roomCount, bookingCode: hotelCode + '!TB!' + mealPlan + batchIndex,
    supplierNetAmount: roomCount * 1000, supplierTotalFare: roomCount * 1250,
    occupancies: Array.from({ length: roomCount }, (_, index) => ({ adults: 2, children: Number(index === 0), childrenAges: index === 0 ? [7] : [] })),
  });
  const offer = (mealPlan: string) => ({
    hotelCode, hotelName: 'Hotel Citywalk Residency', roomType, mealPlan, currency: 'INR', rating: 3,
    totalFare: 10000, tboRoomBatches: [6, 2].map((count, index) => batch(mealPlan, count, index)),
  });
  let supplierRows = [offer('EP')];
  const service = Object.assign(Object.create(ItinerariesService.prototype), {
    prisma: {
      dvi_global_settings: { findFirst: async () => ({ hotel_margin: 5 }) },
      dvi_itinerary_plan_hotel_details: { findMany: async () => writes.map(selection => ({
        itinerary_route_id: selection.routeId,
        selected_price_snapshot: JSON.stringify({ tboMultiBatchStay: selection.tboMultiBatchStay }),
      })) },
    },
    hotelDetailsTboService: {
      searchSelectedHotelForContinuousStay: async () => supplierRows,
      getTboMapFallbackConfig: async () => ({ enabled: true, breakfastRate: 400, dinnerRate3Star: 900 }),
    },
    selectionWorkflowService: { bulkSaveHotels: async (_id: number, selections: any[]) => writes.push(...selections) },
    hotelBlockingService: { cancelHoldsAfterHotelChange: async () => {} },
    itineraryDetails: { getItineraryDetailsForSelectedHotelRates: async () => null },
  });
  const run = (mealPlanCode: string, expectedAmount?: number) => service.selectTboMultiBatchStayIntent({
    planId: 12254, quoteId: 'DVI20261156', anchorRouteId: routes[0], groupType: 1,
    hotelCode, intent: 'MEAL_PLAN', plan: { preferred_room_count: 8, meal_plan_code: 'CP' },
    data: { roomType, mealPlanCode, previewOnly: expectedAmount === undefined,
      expectedBatchFare: { amount: expectedAmount, currency: 'INR' } },
    stay: { routeIds: routes, nights: 2, checkInDate: '2026-11-25', checkOutDate: '2026-11-27', stayDates: ['2026-11-25', '2026-11-26'] },
  });
  const cp = await run('CP');
  assert.equal(cp.totals.totalPrice, 24900);
  assert.equal(cp.selections[0].tboMapFallbackBreakfastPerNight, 7200);
  assert.equal(cp.selections[0].mealPlan, 'CP');
  assert.equal(cp.selections[0].supplierMealPlan, 'EP');
  const map = await run('MAP');
  assert.deepEqual(map.selections.map(row => row.pricePerNight), [28650, 28650]);
  assert.equal(map.totals.totalPrice, 57300);
  await assert.rejects(() => run('MAP', 10500), (error: ConflictException) =>
    (error.getResponse() as any).mealSupplement === 46800);
  assert.deepEqual(writes, []);
  await run('MAP', 57300);
  const saved = writes[0].tboMultiBatchStay;
  assert.equal(saved.mealPlan, 'EP');
  assert.equal(writes[0].mealPlanCode, 'MAP');
  assert.deepEqual(saved.batches.map(row => row.bookingCode), [hotelCode + '!TB!EP0', hotelCode + '!TB!EP1']);
  assert.equal(projectHotelPayablePricing(writes[0], 5).totalPrice, 28650);
  const updated = makeTboMultiBatchStay({ ...saved, batches: saved.batches.map(row => ({
    ...row, supplierTotalFare: row.supplierTotalFare + 50,
  })) });
  assert.equal(priceTboMultiBatchStay(updated, 5).totalPrice, 57405);
  assert.equal(updated.dviMealSupplement?.breakfastPerNight, 7200);
  supplierRows = [offer('EP'), offer('CP')];
  const native = await run('CP');
  assert.equal(native.totals.totalPrice, 10500);
  assert.equal(native.selections[0].supplierMealPlan, 'CP');
  assert.equal(native.selections[0].tboMultiBatchStay.dviMealSupplement, undefined);
});
