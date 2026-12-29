import assert from 'node:assert/strict';
import test from 'node:test';
import mysql from 'mysql2/promise';
import { HotelAvailabilitySnapshotService } from '../src/modules/itineraries/services/hotel-availability-snapshot.service';
import { autoSelectionIdentityMatches, buildAutoSelectionIdentity, hotelOptionKey, hotelSelectionKeyFromRow, selectionOriginFromRow } from '../src/modules/itineraries/utils/hotel-selection-identity.util';
import { projectHotelPayablePricing } from '../src/modules/itineraries/utils/hotel-payable-pricing.util';
import { prepareTboBatchRecommendation, projectTboBatchRecommendationNight } from '../src/modules/itineraries/utils/tbo-map-fallback.util';

// Isolated tests do not use these dependencies. Fail if a real read is attempted.
type SnapshotDependencies = ConstructorParameters<typeof HotelAvailabilitySnapshotService>;
const unusedOfflineCatalog = {
  fetchOfflineHotelsForRoutes: async () => {
    throw new Error('Unexpected offline catalog call in isolated test');
  },
} as Pick<SnapshotDependencies[2], 'fetchOfflineHotelsForRoutes'> as SnapshotDependencies[2];
const unusedPersistedHotelDetails = {
  getHotelDetailsByQuoteId: async () => {
    throw new Error('Unexpected persisted hotel reader call in isolated test');
  },
} as Pick<SnapshotDependencies[3], 'getHotelDetailsByQuoteId'> as SnapshotDependencies[3];

// The projection adds these fields to supplier inputs at runtime. Declare them
// in test fixtures without widening the production generic or changing prices.
type PricingProjectionFixture = Record<string, unknown> & {
  roomRate?: number;
  totalRoomCost?: number;
  basePricePerNight?: number;
  baseTotalPrice?: number;
  pricePerNight?: number;
  totalPrice?: number;
  hotelMarginBaseAmount?: number;
  hotelMarginAmount?: number;
  hotelMarginTotalAmount?: number;
  hotelMealPlanCost?: number;
  extraBedAmount?: number;
  amountIncludesHotelMargin?: boolean;
  rateOptions?: Array<Record<string, unknown> & {
    baseTotalPrice?: number;
    totalPrice?: number;
    amountIncludesHotelMargin?: boolean;
  }>;
};


test('persisted hotel cards mark only configured TBO fallback rates for their own property', (t) => {
  const key = 'TBO_AVAILABILITY_FALLBACK_HOTEL_CODES';
  const previous = process.env[key];
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
  process.env[key] = '{"1000001":"2000001","1000002":"2000002"}';
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, {} as any);
  const row = {
    hotelCode: '1000001', providerHotelCode: '1000001', provider: 'tbo',
    searchReference: '2000001!TB!room!TB!session', tboAvailabilityHotelCode: '9999999',
    rateOptions: [
      { searchReference: '2000001!TB!room!TB!session' },
      { searchReference: '9999999!TB!room!TB!session', tboAvailabilityHotelCode: '9999999' },
      { hotelCode: '1000002', searchReference: '2000002!TB!room!TB!session' },
      { searchReference: '1000001!TB!room!TB!session' },
    ],
  };
  const client = (service as any).toClientHotelRow(row);
  assert.equal(client.hotelCode, '1000001');
  assert.equal(client.tboAvailabilityHotelCode, '2000001');
  assert.deepEqual(client.rateOptions.map((rate: any) => rate.tboAvailabilityHotelCode),
    ['2000001', undefined, undefined, undefined]);
  process.env[key] = '{';
  assert.equal((service as any).toClientHotelRow(row).tboAvailabilityHotelCode, undefined);
});

function makePrisma() {
  const persistedRow = {
    id: 1,
    synced_at: new Date(),
    full_payload: JSON.stringify({
      groupType: 1,
      itineraryRouteId: 10,
      date: '2026-07-28',
      day: 'Day 1 | 2026-07-28',
      hotelCode: 'H-1',
      hotelId: 101,
      hotelName: 'Persisted Hotel',
      provider: 'tbo',
      totalHotelCost: 100,
      totalHotelTaxAmount: 5,
      isBookable: true,
      rateId: 'rate-1',
      roomId: 'room-1',
    }),
    sort_rank: 0,
  };
  const cache = {
    findFirst: async () => ({ synced_at: persistedRow.synced_at }),
    findMany: async () => [persistedRow],
  };
  return {
    $queryRaw: async () => [],
    dvi_global_settings: {
      findFirst: async () => ({ show_ep_hotels: 0, tbo_map_fallback_enabled: 1 }),
    },
    dvi_itinerary_plan_details: {
      findFirst: async () => ({ itinerary_plan_ID: 44, itinerary_quote_ID: 'DVI2026072701', hotel_rates_visibility: 1 }),
    },
    dvi_itinerary_hotel_search_cache: cache,
    dvi_itinerary_plan_hotel_details: {
      findFirst: async () => null,
      findMany: async () => [],
    },
  } as any;
}

function persistedReaderFromFixture(prisma: any) {
  return {
    getHotelDetailsByQuoteId: async (quoteId: string) => {
      const cacheRows = prisma?.dvi_itinerary_hotel_search_cache?.findMany
        ? await prisma.dvi_itinerary_hotel_search_cache.findMany()
        : [];
      const hotels = (cacheRows || []).map((row: any) => {
        try {
          return typeof row.full_payload === 'string' ? JSON.parse(row.full_payload) : row.full_payload;
        } catch {
          return null;
        }
      }).filter(Boolean);
      const groupTypes = Array.from(new Set(hotels.map((row: any) => Number(row.groupType || 0)).filter((value: number) => value > 0)));
      return {
        quoteId,
        planId: 44,
        hotelRatesVisible: true,
        showHotelMargins: false,
        hotelTabs: groupTypes.map((groupType: any) => ({
          groupType,
          label: `Recommended #${groupType}`,
          totalAmount: hotels
            .filter((row: any) => Number(row.groupType || 0) === Number(groupType))
            .reduce((sum: number, row: any) => sum + Number(row.totalHotelCost || row.totalStayPrice || 0), 0),
        })),
        hotels,
        totalRoomCount: hotels.length,
      };
    },
  } as any;
}

test('AxisRooms DOUBLE price is resolved from the matching occupancy row', async () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const tx = {
    dvi_hotel_occupancy_rate: {
      findMany: async () => [{
        occupancy_rates: JSON.stringify({ DOUBLE: 3500, SINGLE: 3500, TRIPLE: 4500 }),
      }],
    },
  } as any;

  const base = await (service as any).resolveAxisRoomsBasePrice(
    tx,
    {
      provider: 'axisrooms',
      canonicalHotelId: 231,
      roomId: 604,
      rateOptionId: 'axisrooms:231:604:CP_PLAN:2026-09-01',
      date: '2026-09-01',
    },
    { total_adult: 2, total_child_with_bed: 0, total_extra_bed: 0 },
    1,
  );

  assert.equal(base, 3500);
});

test('selected component pricing derives a missing child-without-bed amount from its rate', () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const pricing = (service as any).normalizeSelectedComponentPricing(
    {
      hotel_provider: 'axisrooms',
      room_extra_bed_count: 1,
      room_cnb_count: 1,
    },
    {
      provider: 'axisrooms',
      childWithoutBedRate: 2250,
    },
    {
      baseTotalPrice: 20200,
      extraBedCount: 1,
      extraBedRate: 1600,
      extraBedAmount: 1600,
      childWithoutBedCount: 1,
      childWithoutBedRate: 2250,
      childWithoutBedAmount: 0,
    },
    20200,
    6,
  );

  assert.equal(pricing.childWithoutBedAmount, 2250);
  assert.equal(pricing.hotelMarginBaseAmount, 24050);
  assert.equal(pricing.hotelMarginAmount, 1443);
  assert.equal(pricing.totalPrice, 25493);
});

test('AxisRooms base price is pure room cost and uses the plan room count', async () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const tx = {
    dvi_hotel_occupancy_rate: {
      findMany: async () => [{
        occupancy_rates: JSON.stringify({ DOUBLE: 6800, EXTRABED: 3500 }),
      }],
    },
  } as any;

  const base = await (service as any).resolveAxisRoomsBasePrice(
    tx,
    { provider: 'axisrooms', canonicalHotelId: 231, roomId: 604,
      rateOptionId: 'axisrooms:231:604:CP_PLAN:2026-09-01', date: '2026-09-01' },
    { total_adult: 5, preferred_room_count: 2, total_extra_bed: 1 },
    2,
  );

  assert.equal(base, 13600);
});

test('nested STAAH authoritative rate inherits only omitted parent identity fields', () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const rows = (service as any).expandRateOptions([{
    provider: 'staah', canonicalHotelId: 232, providerHotelCode: 'STAAHTESTHOTELPROD',
    roomId: 'DELUXEROOM', rateId: 'CP_PLAN', mealPlan: 'CP',
    rateOptionId: 'CP_PLAN', autoSelectionCandidate: true,
    autoSelectionIdentity: {
      provider: 'staah', canonicalHotelId: 232, providerHotelCode: 'STAAHTESTHOTELPROD',
      rateOptionId: 'CP_PLAN', roomId: 'DELUXEROOM', rateId: 'CP_PLAN', mealPlan: 'CP',
    },
    rateOptions: [{ roomId: 'DELUXEROOM', rateId: 'CP_PLAN', searchReference: '2026-09-03-token' }],
  }]);

  assert.equal(rows.length, 1);
  assert.equal(rows[0].rateOptionId, 'CP_PLAN');
  assert.equal(rows[0].searchReference, '2026-09-03-token');
  assert.equal(rows[0].autoSelectionCandidate, true);
});

test('persisted hotel read never invokes a live supplier', async () => {
  const prisma = makePrisma();
  let supplierCalls = 0;
  const service = new HotelAvailabilitySnapshotService(prisma, {
    getHotelDetailsByQuoteIdFromTbo: async () => {
      supplierCalls += 1;
      throw new Error('supplier must not be called by a read');
    },
  } as any, {} as any, persistedReaderFromFixture(prisma));

  const response = await service.readPersisted('DVI2026072701', { page: 1, pageSize: 20 });

  assert.equal(supplierCalls, 0);
  assert.equal(response.hotels.length, 1);
  assert.equal(response.hotels[0].hotelCode, 'H-1');
  assert.equal(response.hotelAvailability?.availabilityState, 'NOT_CHECKED');
});

test('persisted TBO cache stores a numeric category when the supplier sends a star label', async () => {
  const createdRows: any[] = [];
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, {} as any);
  await (service as any).persistHotelSearchCache(
    { dvi_itinerary_hotel_search_cache: {
      createMany: async ({ data }: any) => createdRows.push(...data),
    } },
    'MMT20260962',
    { itinerary_plan_ID: 10630 },
    [{
      itineraryRouteId: 14236,
      groupType: 1,
      provider: 'tbo',
      hotelCode: '6347537',
      hotelName: 'Hill Crest Resort Coorg',
      category: '4-Star',
      totalPrice: 9190.77,
      date: '2026-10-26',
    }],
    'test-search-run',
    new Date('2026-09-30T00:00:00.000Z'),
  );

  assert.equal(createdRows.length, 1);
  assert.equal(createdRows[0].rating, 4);
  assert.equal(JSON.parse(createdRows[0].full_payload).searchRunId, 'test-search-run');
});

test('complete split reconciliation publishes the hotel card page without applying selection changes', async (t) => {
  const quoteId = 'DVI20261156';
  const date = '2026-11-26';
  const roomType = 'Superior King + Deluxe Twin';
  const hotelCode = '6437125';
  const roomBatches = [6, 2].map((roomCount, index) => ({
    batchIndex: index, startRoomIndex: index * 6, roomCount,
    hotelCode, roomType: index === 0 ? 'Superior King' : 'Deluxe Twin',
    bookingCode: hotelCode + '!TB!fixture' + index, mealPlan: index === 0 ? 'CP' : 'EP',
    currency: 'INR', isRefundable: true, supplierTotalFare: roomCount * 1000,
    occupancies: Array.from({ length: roomCount }, () => ({ adults: 2, children: 0, childrenAges: [] })),
  }));
  const candidate = {
    itineraryRouteId: 10, groupType: 0, date, checkInDate: date, checkOutDate: '2026-11-28',
    completeStayRouteIds: [10, 11],
    provider: 'tbo', hotelCode, hotelName: 'Fortune Plaza Hotel', roomType, mealPlan: 'EP',
    roomCount: 8, totalPrice: 8000, isSelectable: false, tboRoomBatches: roomBatches,
  };
  const previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = 'mysql://fixture@localhost/fixture';
  t.after(() => {
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
  });
  const lockCommands: string[] = [];
  const connect = t.mock.method(mysql, 'createConnection', async () => ({
    query: async (sql: string) => {
      lockCommands.push(sql);
      return [[{ acquired: 1 }]];
    },
    end: async () => undefined,
  } as unknown as Awaited<ReturnType<typeof mysql.createConnection>>));
  const prisma = makePrisma();
  const plan = {
    itinerary_plan_ID: 44, preferred_room_count: 8, no_of_nights: 2,
    meal_plan_code: 'CP', total_adult: 16,
  };
  prisma.dvi_itinerary_plan_details.findFirst = async () => plan;
  prisma.dvi_itinerary_route_details = { findMany: async () => [
    { itinerary_route_ID: 10, itinerary_route_date: date },
    { itinerary_route_ID: 11, itinerary_route_date: '2026-11-27' },
  ] };
  let cache = await prisma.dvi_itinerary_hotel_search_cache.findMany();
  prisma.dvi_itinerary_hotel_search_cache = {
    findMany: async ({ where }: any = {}) => cache.filter((row: any) => !where?.route_id || row.route_id === where.route_id),
    deleteMany: async () => { cache = []; },
    createMany: async ({ data }: any) => { cache = data; },
  };
  let writeCount = 0;
  prisma.$transaction = async (callback: (tx: unknown) => Promise<void>) => {
    writeCount++;
    await callback({ dvi_itinerary_hotel_search_cache: prisma.dvi_itinerary_hotel_search_cache });
  };
  let providerErrors: Array<{ provider: string }> = [];
  const nextNight = { ...candidate, itineraryRouteId: 11, date: '2026-11-27' };
  let inventory = [candidate, nextNight];
  const service = new HotelAvailabilitySnapshotService(prisma, {
    getHotelDetailsByQuoteIdFromTbo: async () => ({
      __offlineHotelsByRoute: new Map(),
      hotelAvailability: { sharedHotelInventory: inventory, providerErrors },
    }),
  } as any, {} as any, unusedPersistedHotelDetails);
  const snapshot = service as any;
  snapshot.applyCompleteStayAvailability = async (rows: any[]) => rows;
  snapshot.reconcileSelections = async (...args: unknown[]) => {
    assert.equal(args[11], true);
    return { hasChanges: true, changes: [] };
  };
  snapshot.storeAvailabilityPreview = async () => 'saved-preview';
  snapshot.buildFreshResponse = async () => ({
    hotelAvailability: { emptySearchRoutes: inventory.length ? 0 : 1 },
  });
  const search = () => service.searchAndPersist(quoteId, 'CHECK_AVAILABILITY', 1, false, true);
  const result = await search();
  assert.equal(result.previewId, 'saved-preview');
  assert.equal(result.response.hotelAvailability?.inventorySearchRunId, result.searchRunId);
  assert.deepEqual(lockCommands, [
    'SELECT GET_LOCK(?, 0) AS acquired', 'SELECT RELEASE_LOCK(?) AS released',
  ]);
  const page = await service.readPersisted(quoteId, { page: 1, pageSize: 20, groupType: 2, itineraryRouteId: 10 },
    async () => ({ hotels: [], hotelTabs: [] } as any));
  assert.deepEqual(page.hotels.map(row => row.hotelName), ['Fortune Plaza Hotel']);
  assert.deepEqual((page.hotels[0] as any).tboRoomBatches, roomBatches);
  assert.equal(page.hotels[0].checkOutDate, '2026-11-28');
  const breakfast = (page.hotels[0] as any).batchMealPlanQuotes.find((quote: any) => quote.mealPlan === 'CP');
  assert.equal(breakfast.dviMealSupplement, 3200);
  const secondPage = await service.readPersisted(quoteId, { page: 1, pageSize: 20, groupType: 2, itineraryRouteId: 11 },
    async () => ({ hotels: [], hotelTabs: [] } as any));
  assert.equal(secondPage.hotels[0].date, '2026-11-27');
  const secondNight = secondPage.hotels[0] as (typeof secondPage.hotels)[number] & { checkInDate?: string };
  assert.equal(secondNight.checkInDate, date);
  assert.deepEqual(snapshot.normalizeRowsToCurrentRouteDates(
    [{ ...candidate, checkOutDate: '2026-11-29' }],
    await prisma.dvi_itinerary_route_details.findMany(),
  ), []);

  await search();
  assert.equal(cache.length, 2, 'repeated checks replace the inventory');
  providerErrors = [{ provider: 'tbo' }];
  assert.equal((await search()).response.hotelAvailability?.inventorySearchRunId, undefined);
  providerErrors = [];
  inventory = [];
  assert.equal((await search()).response.hotelAvailability?.inventorySearchRunId, undefined);
  plan.preferred_room_count = 6;
  inventory = [candidate];
  assert.equal((await search()).response.hotelAvailability?.inventorySearchRunId, undefined);
  assert.equal(writeCount, 2, 'partial, empty, and ordinary previews leave the cache intact');
  assert.equal(connect.mock.callCount(), 4, 'ordinary previews keep their existing lock-free path');
});

test('a proposed split stay leaves the saved offline room categories on both route rows', async () => {
  const prisma = makePrisma();
  const service = new HotelAvailabilitySnapshotService(prisma, {} as any, {} as any, unusedPersistedHotelDetails);
  const snapshot = service as any;
  const date = '2026-11-26';
  const routes = [
    { itinerary_route_ID: 10, itinerary_route_date: date },
    { itinerary_route_ID: 11, itinerary_route_date: '2026-11-27' },
  ];
  const saved = {
    itineraryRouteId: 10, groupType: 2, date, authoritativeRouteIds: [10, 11],
    provider: 'offline', hotelCode: 'DVIHTL751423', hotelName: 'The Ocean Pearl Times Square',
    roomType: 'Premium Deluxe Room', mealPlan: 'CP', isSelected: true, totalPrice: 45360,
  };
  const proposed = {
    ...saved, provider: 'tbo', hotelCode: '6437125', hotelName: 'Fortune Plaza Hotel',
    routeIds: [10, 11], roomType: 'Superior King + Deluxe Twin',
    tboMultiBatchStay: { schemaVersion: 1, provider: 'tbo', hotelCode: '6437125', batches: [] },
  };
  snapshot.readPersisted = async () => ({ hotels: [saved] });
  snapshot.applyCompleteStayAvailability = async (rows: any[]) => rows;
  const response = await snapshot.buildFreshResponse(
    'DVI20261156', { itinerary_plan_ID: 44, preferred_room_count: 8, no_of_nights: 2 },
    [], 'preview-search', new Date(), routes, 'FRESH', { authoritativeRecommendationRows: [proposed] },
  );
  assert.deepEqual(response.hotels.map((row: any) => [row.itineraryRouteId, row.hotelName, row.roomType]), [
    [10, saved.hotelName, saved.roomType], [11, saved.hotelName, saved.roomType],
  ]);
  assert.ok(response.hotels.every((row: any) => row.tboMultiBatchStay === undefined));
});

test('client hotel payload strips recommendation internals and shared inventory deduplicates groups', () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const rows = [1, 2, 3, 4].map((groupType) => ({
    groupType,
    itineraryRouteId: 10,
    date: '2026-07-28',
    provider: 'tbo',
    hotelCode: 'H-1',
    hotelName: 'Shared Hotel',
    roomType: 'Deluxe',
    mealPlan: 'CP',
    totalHotelCost: 100,
    rateOptions: [{ rateOptionId: 'rate-1', roomType: 'Deluxe', mealPlan: 'CP', totalPrice: 100 }],
    recommendationTabs: [{ groupType: 1, label: 'Recommended #1' }],
    authoritativeRecommendation: true,
    autoSelectionCandidate: groupType === 1,
    autoSelectionIdentity: { rateOptionId: 'rate-1' },
  }));

  const shared = (service as any).buildSharedHotelInventory(rows, 0);
  const clientRow = (service as any).toClientHotelRow(rows[0]);

  assert.equal(shared.length, 1);
  assert.equal(shared[0].groupType, 0);
  assert.equal(Object.prototype.hasOwnProperty.call(shared[0], 'recommendationTabs'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(shared[0], 'autoSelectionCandidate'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(clientRow, 'recommendationTabs'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(clientRow, 'authoritativeRecommendation'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(clientRow, 'autoSelectionIdentity'), false);
});

test('reset preserves explicit USER_REMOVED own-stay rows', async () => {
  const calls: Array<{ where: any; data: any }> = [];
  const tx = {
    dvi_itinerary_plan_hotel_room_details: {
      updateMany: async (args: any) => { calls.push(args); },
    },
    dvi_itinerary_plan_hotel_room_amenities: {
      updateMany: async (args: any) => { calls.push(args); },
    },
    dvi_itinerary_plan_hotel_details: {
      updateMany: async (args: any) => { calls.push(args); },
      count: async () => 0,
    },
  };
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);

  await (service as any).clearEditableHotelSelections(tx, 42);

  const selectionUpdate = calls.find((call) =>
    call.where?.itinerary_plan_id === 42 && call.where?.hotel_required === 1,
  );
  assert.ok(selectionUpdate);
  assert.deepEqual(selectionUpdate.where.OR, [
    { selection_origin: null },
    { selection_origin: { not: 'USER_REMOVED' } },
  ]);
});

test('reset keeps authoritative group rows separate from shared inventory rows', () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const rows = (service as any).extractAuthoritativeRecommendationRows({
    hotels: [
      { groupType: 0, hotelCode: 'shared' },
      { groupType: 1, hotelCode: 'g1', authoritativeRecommendation: true },
      { groupType: 2, hotelCode: 'g2', autoSelectionCandidate: true },
      { groupType: 3, hotelCode: 'g3', authoritativeRecommendation: false },
      { groupType: 4, hotelCode: 'g4', authoritativeRecommendation: true },
    ],
  });

  assert.deepEqual(rows.map((row: any) => row.hotelCode), ['g1', 'g2', 'g4']);
});

test('client hotel payload keeps every rate option but removes unused supplier fields', () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const clientRow = (service as any).toClientHotelRow({
    hotelName: 'Shared Hotel',
    rateOptions: [{
      rateOptionId: 'rate-1',
      roomType: 'Deluxe Room',
      mealPlan: 'CP',
      totalPrice: 100,
      bookingCode: 'BOOK-1',
      provider: 'tbo',
      tboRoomNightBreakdown: [{ date: '2026-11-20', roomNumber: 1, adults: 2, children: 0, allInAmount: 100 }],
      supplierRawResponse: { thousands: 'of unused fields' },
      roomAvailabilityBreakdown: Array.from({ length: 20 }, () => ({ rooms: 2 })),
    }],
  });

  assert.equal(clientRow.rateOptions.length, 1);
  assert.equal(clientRow.rateOptions[0].rateOptionId, 'rate-1');
  assert.equal(clientRow.rateOptions[0].roomType, 'Deluxe Room');
  assert.equal(clientRow.rateOptions[0].mealPlan, 'CP');
  assert.equal(clientRow.rateOptions[0].totalPrice, 100);
  assert.equal(clientRow.rateOptions[0].bookingCode, 'BOOK-1');
  assert.deepEqual(clientRow.rateOptions[0].tboRoomNightBreakdown, [
    { date: '2026-11-20', roomNumber: 1, adults: 2, children: 0, allInAmount: 100 },
  ]);
  assert.equal(Object.prototype.hasOwnProperty.call(clientRow.rateOptions[0], 'supplierRawResponse'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(clientRow.rateOptions[0], 'roomAvailabilityBreakdown'), false);
});

test('client hotel payload does not expose TBO room-night breakdown on other providers', () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const clientRow = (service as any).toClientHotelRow({
    provider: 'axisrooms',
    rateOptions: [{
      provider: 'axisrooms',
      rateOptionId: 'axis-rate-1',
      tboRoomNightBreakdown: [{ date: '2026-11-20', roomNumber: 1, allInAmount: 100 }],
    }],
  });

  assert.equal(Object.prototype.hasOwnProperty.call(clientRow.rateOptions[0], 'tboRoomNightBreakdown'), false);
});

test('canonicalizes raw and normalized HOBSE copies into one rate and one room identity', () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const reference = JSON.stringify({ provider: 'HOBSE', roomCode: 'supplier-room-1', ratePlanCode: 'ep-1' });
  const options = (service as any).canonicalizeRateOptions(
    { provider: 'HOBSE', hotelCode: 'fe1d1c893b009365', roomType: 'Superior Room', mealPlan: 'European Plan' },
    [
      { provider: 'HOBSE', searchReference: reference, roomType: 'Superior Room', mealPlan: 'European Plan', baseTotalPrice: 4020, totalPrice: 4422 },
      { provider: 'hobse', rateOptionId: reference, bookingCode: reference, searchReference: reference, roomTypeId: 'wrong-normalized-id', roomType: 'Superior Room', mealPlan: 'European Plan', baseTotalPrice: 4422, totalPrice: 4864.2 },
    ],
  );
  assert.equal(options.length, 1);
  assert.equal(options[0].baseTotalPrice, 4020);
  assert.equal(options[0].totalPrice, 4422);
  assert.equal(options[0].roomTypeId, 'supplier-room-1');
  assert.equal(options[0].roomCode, 'supplier-room-1');
});

test('client recommendation tabs never carry nested hotel inventories', () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const tab = (service as any).toClientHotelTab({
    groupType: 1,
    label: 'Recommended #1',
    totalAmount: 1234,
    hotels: Array.from({ length: 100 }, () => ({ hotelName: 'duplicated payload' })),
    fullPackage: { hotels: [{ hotelName: 'duplicated payload' }] },
    stayResults: [{
      stayKey: '10|2026-07-28',
      parentRouteId: 10,
      routeIds: [10],
      destination: 'Ooty',
      checkInDate: '2026-07-28',
      checkOutDate: '2026-07-29',
      nights: 1,
      state: 'SELECTED',
      totalPrice: 1234,
    }],
  });

  assert.equal(tab.groupType, 1);
  assert.equal(tab.totalAmount, 1234);
  assert.equal(Object.prototype.hasOwnProperty.call(tab, 'hotels'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(tab, 'fullPackage'), false);
  assert.equal(tab.stayResults.length, 1);
});

test('complete persisted reads expose one hotel summary row per recommendation group and stay', () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const rows = [1, 2, 3, 4].map((groupType) => ({
    groupType,
    itineraryRouteId: 10,
    date: '2026-07-28',
    hotelName: `Hotel ${groupType}`,
    isBookable: true,
    isSelectable: true,
    isSelected: groupType === 3,
  }));

  const summary = (service as any).buildClientStaySummaryRows(rows);

  assert.equal(summary.length, 4);
  assert.deepEqual(
    summary.map((row: any) => row.groupType),
    [1, 2, 3, 4],
  );
  assert.equal(summary.find((row: any) => row.groupType === 3)?.hotelName, 'Hotel 3');
});

test('complete persisted reads prefer a live supplier over offline fallback per stay', () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const summary = (service as any).buildClientStaySummaryRows([
    {
      itineraryRouteId: 10,
      date: '2026-07-28',
      provider: 'offline',
      hotelName: 'Offline Hotel',
      isBookable: true,
      isSelectable: true,
    },
    {
      itineraryRouteId: 10,
      date: '2026-07-28',
      provider: 'staah',
      hotelName: 'Live Hotel',
      isBookable: true,
      isSelectable: true,
    },
  ]);

  assert.equal(summary.length, 1);
  assert.equal(summary[0].hotelName, 'Live Hotel');
});

test('canonical selected rate id never falls back to another nested option', () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const selected = (service as any).selectedRateOption(
    {
      selected_rate_option_id: 'fresh-suite-map',
      selected_price_snapshot: JSON.stringify({ rateOptionId: 'fresh-suite-map' }),
    },
    {
      rateOptions: [
        { rateOptionId: 'old-deluxe-cp', roomType: 'Deluxe Room', mealPlan: 'CP', totalPrice: 1450 },
        { rateOptionId: 'fresh-suite-map', roomType: 'Suite Room', mealPlan: 'MAP', totalPrice: 1630 },
      ],
    },
  );

  assert.equal(selected.rateOptionId, 'fresh-suite-map');
  assert.equal(selected.roomType, 'Suite Room');
  assert.equal(selected.mealPlan, 'MAP');

  const stale = (service as any).selectedRateOption(
    {
      selected_rate_option_id: 'missing-rate',
      selected_price_snapshot: JSON.stringify({ rateOptionId: 'missing-rate' }),
    },
    { rateOptions: [{ rateOptionId: 'old-deluxe-cp', roomType: 'Deluxe Room', mealPlan: 'CP', totalPrice: 1450 }] },
  );
  assert.equal(stale, null);
});

test('authoritative unavailable groups do not invent a cheapest automatic selection', async () => {
  const created: any[] = [];
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const tx: any = {
    dvi_itinerary_plan_hotel_details: {
      findMany: async () => [],
      create: async ({ data }: any) => { created.push(data); return data; },
    },
    dvi_itinerary_plan_hotel_room_details: {
      findMany: async () => [],
      create: async () => ({}),
      updateMany: async () => ({}),
    },
  };

  await (service as any).ensureAutoSelections(tx, 44, [{
    groupType: 3,
    itineraryRouteId: 10,
    date: '2026-07-28',
    hotelCode: 'H-1',
    hotelName: 'Lower category hotel',
    provider: 'tbo',
    rateOptionId: 'rate-1',
    totalStayPrice: 100,
    isBookable: true,
    isSelectable: true,
    authoritativeRecommendation: true,
    autoSelectionStatus: 'UNAVAILABLE',
  }], 'run-authoritative-empty', 1);

  assert.equal(created.length, 0);
});

test('authoritative identity rejects a different nested room or meal rate', () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const identity = {
    provider: 'staah',
    canonicalHotelId: 101,
    providerHotelCode: 'H1',
    rateOptionId: 'suite-map',
    roomId: 'suite',
    rateId: 'map-rate',
    mealPlan: 'MAP',
  };

  assert.equal((service as any).autoSelectionIdentityMatches({
    provider: 'staah', hotelId: 101, hotelCode: 'H1', rateOptionId: 'suite-map',
    roomId: 'suite', rateId: 'map-rate', mealPlan: 'MAP',
  }, identity), true);
  assert.equal((service as any).autoSelectionIdentityMatches({
    provider: 'staah', hotelId: 101, hotelCode: 'H1', rateOptionId: 'deluxe-cp',
    roomId: 'deluxe', rateId: 'cp-rate', mealPlan: 'CP',
  }, identity), false);
});

test('strict authoritative identity rejects a different rate when room fields are absent', () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const identity = {
    provider: 'staah', canonicalHotelId: 101, providerHotelCode: 'H1',
    rateOptionId: 'suite-map', mealPlan: 'MAP', roomId: '', roomType: '', rateId: '',
  };
  assert.equal((service as any).autoSelectionIdentityMatches({
    provider: 'staah', hotelId: 101, hotelCode: 'H1', rateOptionId: 'suite-map', mealPlan: 'MAP',
  }, identity), true);
  assert.equal((service as any).autoSelectionIdentityMatches({
    provider: 'staah', hotelId: 101, hotelCode: 'H1', rateOptionId: 'deluxe-cp', mealPlan: 'MAP',
  }, identity), false);
});

test('continuous logical stay persists one parent selection and one full-stay total', async () => {
  const created: any[] = [];
  const tx: any = {
    dvi_itinerary_plan_hotel_details: {
      findMany: async () => [],
      create: async ({ data }: any) => { created.push(data); return data; },
    },
    dvi_itinerary_plan_hotel_room_details: {
      findMany: async () => [],
      create: async ({ data }: any) => data,
      updateMany: async () => ({}),
    },
  };
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  await (service as any).ensureAutoSelections(tx, 44, [{
    itineraryRouteId: 102,
    routeId: 102,
    routeIds: [101, 102],
    groupType: 1,
    authoritativeRecommendation: true,
    autoSelectionStatus: 'AVAILABLE',
    autoSelectionCandidate: true,
    autoSelectionIdentity: {
      provider: 'tbo', canonicalHotelId: 501, providerHotelCode: 'H-501',
      rateOptionId: 'suite-map', searchReference: '', bookingCode: '',
      roomId: 'suite', roomTypeId: '', roomType: 'Suite', rateId: 'map-rate', mealPlan: 'MAP',
    },
    authoritativeStayKey: '101|2026-08-02|2026-08-04',
    authoritativeParentRouteId: 101,
    authoritativeRouteIds: [101, 102],
    authoritativeCheckInDate: '2026-08-02',
    authoritativeCheckOutDate: '2026-08-04',
    provider: 'tbo', hotelId: 501, hotelCode: 'H-501', hotelName: 'Hotel A',
    rateOptionId: 'suite-map', roomId: 'suite', roomType: 'Suite', rateId: 'map-rate', mealPlan: 'MAP',
    pricePerNight: 2500, totalStayPrice: 5000,
    nightlyRates: [
      { date: '2026-08-02', baseAmount: 2400, sellAmount: 2500 },
      { date: '2026-08-03', baseAmount: 2400, sellAmount: 2500 },
    ],
    checkInDate: '2026-08-02', checkOutDate: '2026-08-04',
    isBookable: true, isSelectable: true,
  }], 'logical-stay-run', 7);

  assert.equal(created.length, 1);
  assert.equal(created[0].itinerary_route_id, 101);
  assert.equal(created[0].selected_total_price, 5000);
  const snapshot = JSON.parse(created[0].selected_price_snapshot);
  assert.equal(snapshot.authoritativeStayKey, '101|2026-08-02|2026-08-04');
  assert.deepEqual(snapshot.authoritativeRouteIds, [101, 102]);
  assert.deepEqual(snapshot.nightlyRates, [
    { date: '2026-08-02', baseAmount: 2400, sellAmount: 2500 },
    { date: '2026-08-03', baseAmount: 2400, sellAmount: 2500 },
  ]);
  assert.equal(snapshot.rateOptionId, 'suite-map');
});

test('canonical Chennai city mapping keeps one online property across Chennai Central nights', async () => {
  const created: any[] = [];
  const tx: any = {
    dvi_global_settings: { findFirst: async () => ({ hotel_margin: 6 }) },
    dvi_stored_locations: {
      findMany: async () => [
        { location_ID: 1n, destination_location_city: 'Chennai' },
        { location_ID: 2n, destination_location_city: 'Chennai' },
      ],
    },
    dvi_itinerary_plan_hotel_details: {
      findMany: async () => [],
      create: async ({ data }: any) => { created.push(data); return data; },
    },
    dvi_itinerary_plan_hotel_room_details: {
      findMany: async () => [],
      create: async ({ data }: any) => data,
      updateMany: async () => ({}),
    },
  };
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const routes = [
    { itinerary_route_ID: 101, location_id: 1n, itinerary_route_date: '2026-08-02', next_visiting_location: 'Chennai' },
    { itinerary_route_ID: 102, location_id: 2n, itinerary_route_date: '2026-08-03', next_visiting_location: 'Chennai Central' },
  ];
  const rows = [101, 102].flatMap((routeId) => ([
    {
      itineraryRouteId: routeId,
      groupType: 1,
      provider: 'axisrooms',
      hotelId: 501,
      hotelCode: 'PATIO',
      hotelName: 'The Patio',
      rateOptionId: `patio-${routeId}`,
      mealPlan: 'CP',
      pricePerNight: 500,
      totalHotelCost: 500,
      isBookable: true,
      isSelectable: true,
    },
    {
      itineraryRouteId: routeId,
      groupType: 1,
      provider: 'offline',
      hotelId: 601,
      hotelCode: 'CHEAPER',
      hotelName: 'Cheaper Offline Hotel',
      rateOptionId: `offline-${routeId}`,
      mealPlan: 'CP',
      pricePerNight: 100,
      totalHotelCost: 100,
      isBookable: true,
      isSelectable: true,
    },
  ]));

  await (service as any).ensureAutoSelections(tx, 44, rows, 'route-derived-stay-run', 7, true, undefined, 'CP', undefined, routes);

  assert.equal(created.length, 2);
  assert.deepEqual(created.map((row) => row.hotel_provider), ['axisrooms', 'axisrooms']);
  assert.deepEqual(created.map((row) => row.hotel_id), [501, 501]);
});

test('genuine G4 recommendation clears stale G3 fallback metadata', () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const fallbackSelection: any = {
    hotel_id: 101,
    hotel_code: 'A',
    hotel_provider: 'staah',
    selected_total_price: 100,
    total_hotel_cost: 100,
    selected_price_snapshot: JSON.stringify({
      selectionOrigin: 'AUTO_SELECTED',
      autoSelectionFallbackFromGroup: 3,
      hotelName: 'Hotel A',
    }),
  };
  const fallbackOption = {
    provider: 'staah', hotelId: 101, hotelCode: 'A', hotelName: 'Hotel A',
    rateOptionId: 'a-cp', roomId: 'a-room', rateId: 'a-rate', mealPlan: 'CP',
    totalPrice: 100, autoSelectionFallbackFromGroup: 3,
  };
  const first = (service as any).buildSelectionUpdate(fallbackSelection, fallbackOption, 'AUTO_SELECTED', 'run-1');
  Object.assign(fallbackSelection, first);
  assert.equal(JSON.parse(fallbackSelection.selected_price_snapshot).autoSelectionFallbackFromGroup, 3);

  const genuineG4 = {
    provider: 'staah', hotelId: 202, hotelCode: 'B', hotelName: 'Hotel B',
    rateOptionId: 'b-map', roomId: 'b-room', rateId: 'b-rate', mealPlan: 'MAP',
    totalPrice: 200,
  };
  const second = (service as any).buildSelectionUpdate(fallbackSelection, genuineG4, 'AUTO_SELECTED', 'run-2');
  const refreshedSnapshot = JSON.parse(second.selected_price_snapshot);
  assert.equal(refreshedSnapshot.hotelName, 'Hotel B');
  assert.equal(Object.prototype.hasOwnProperty.call(refreshedSnapshot, 'autoSelectionFallbackFromGroup'), false);
});

test('persisted read does not synthesize recommendation groups from unscoped inventory', async () => {
  const syncedAt = new Date('2026-07-29T10:00:00.000Z');
  const prisma = makePrisma();
  prisma.dvi_itinerary_plan_details.findFirst = async () => ({
    itinerary_plan_ID: 44,
    itinerary_quote_ID: 'DVI2026072701',
    hotel_rates_visibility: 1,
    no_of_nights: 1,
  });
  prisma.dvi_itinerary_route_details = {
    findMany: async () => [{
      itinerary_route_ID: 10,
      itinerary_route_date: new Date('2026-07-28T00:00:00.000Z'),
      next_visiting_location: 'Munnar',
    }],
  };
  prisma.dvi_itinerary_hotel_search_cache.findFirst = async () => ({
    synced_at: syncedAt,
    full_payload: JSON.stringify({ searchRunId: 'offline-run' }),
  });
  prisma.dvi_itinerary_hotel_search_cache.findMany = async () => [{
    id: 1,
    group_type: 0,
    synced_at: syncedAt,
    sort_rank: 0,
    full_payload: JSON.stringify({
      itineraryRouteId: 10,
      date: '2026-07-28',
      hotelCode: 'OFF-1',
      hotelId: 101,
      hotelName: 'Offline Munnar Hotel',
      provider: 'offline',
      totalHotelCost: 100,
      isBookable: true,
    }),
  }];
  prisma.dvi_itinerary_plan_hotel_details.findMany = async () => [1, 2, 3, 4].map((groupType) => ({
    itinerary_plan_hotel_details_ID: groupType,
    itinerary_plan_id: 44,
    itinerary_route_id: 10,
    itinerary_route_date: new Date('2026-07-28T00:00:00.000Z'),
    group_type: groupType,
    hotel_required: 1,
    hotel_id: 101,
  }));

  const service = new HotelAvailabilitySnapshotService(prisma, {} as any, {} as any, persistedReaderFromFixture(prisma));
  const response = await service.readPersisted('DVI2026072701', { page: 1, pageSize: 20 });

  assert.deepEqual(response.hotelTabs, []);
  assert.equal(response.hotels.length, 1);
  assert.equal(response.hotels[0].groupType, undefined);
});

test('offline materialization creates rows for valid recommendation groups only', () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const rows = (service as any).materializeOfflineRows(
    new Map([[10, [{ hotelId: 101, hotelName: 'Offline Hotel', provider: 'offline' }]]]),
    [{ itinerary_route_ID: 10, itinerary_route_date: new Date('2026-07-28T00:00:00.000Z'), next_visiting_location: 'Munnar' }],
    [1, 2, 3, 4, 5, 0],
  );

  assert.deepEqual(rows.map((row: any) => row.groupType), [1, 2, 3, 4]);
  assert.deepEqual(
    (service as any).dedupeRows(rows).map((row: any) => row.groupType),
    [1, 2, 3, 4],
  );
});

test('authoritative recommendation metadata wins when generic and authoritative rows dedupe', () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const rows = (service as any).dedupeRows([
    {
      itineraryRouteId: 10,
      groupType: 1,
      canonicalHotelId: 101,
      hotelCode: 'JEEVAN',
      hotelName: 'JEEVAN BEACH RESORT',
      provider: 'offline',
      rateOptionId: 'CP_PLAN',
      optionKey: 'offline|JEEVAN|CP_PLAN',
      price: 2530,
    },
    {
      itineraryRouteId: 10,
      groupType: 1,
      canonicalHotelId: 101,
      hotelCode: 'JEEVAN',
      hotelName: 'JEEVAN BEACH RESORT',
      provider: 'offline',
      rateOptionId: 'CP_PLAN',
      optionKey: 'offline|JEEVAN|CP_PLAN',
      price: 2530,
      authoritativeRecommendation: true,
      autoSelectionCandidate: true,
      requestedCategory: 3,
      selectedCategory: 2,
      categoryFallbackApplied: true,
      categoryFallbackReason: '2* selected — 3* not available',
      selectedPriceSnapshot: JSON.stringify({ rateOptionId: 'CP_PLAN' }),
    },
  ]);

  assert.equal(rows.length, 1);
  assert.equal(rows[0].requestedCategory, 3);
  assert.equal(rows[0].selectedCategory, 2);
  assert.equal(rows[0].categoryFallbackApplied, true);
  assert.equal(rows[0].categoryFallbackReason, '2* selected — 3* not available');
});

test('decorated nested MAP selection replaces parent CP identity and money atomically', () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const date = '2026-08-25';
  const row: any = {
    itineraryRouteId: 10,
    groupType: 1,
    itineraryRouteDate: date,
    provider: 'axisrooms',
    canonicalHotelId: 101,
    hotelCode: 'HAVELI',
    hotelName: 'HAVELI BACKWATER RESORT',
    roomId: 'ROOM-1',
    rateId: 'CP-RATE',
    rateOptionId: 'CP_PLAN',
    optionKey: 'axisrooms|HAVELI|CP_PLAN',
    mealPlan: 'CP',
    price: 3424,
    pricePerNight: 3424,
    totalPrice: 3424,
    rateOptions: [
      { provider: 'axisrooms', hotelCode: 'HAVELI', canonicalHotelId: 101, roomId: 'ROOM-1', rateId: 'CP-RATE', rateOptionId: 'CP_PLAN', bookingCode: 'CP-BOOK', mealPlan: 'CP', pricePerNight: 3424, totalPrice: 3424 },
      { provider: 'axisrooms', hotelCode: 'HAVELI', canonicalHotelId: 101, roomId: 'ROOM-1', rateId: 'MAP-RATE', rateOptionId: 'MAP_PLAN', bookingCode: 'MAP-BOOK', searchReference: 'MAP-REF', mealPlan: 'MAP', pricePerNight: 4708, totalPrice: 4708 },
    ],
  };
  const selection: any = {
    itinerary_plan_hotel_details_ID: 99,
    itinerary_plan_id: 44,
    itinerary_route_id: 10,
    group_type: 1,
    itinerary_route_date: date,
    hotel_provider: 'axisrooms',
    hotel_id: 101,
    hotel_code: 'HAVELI',
    selected_rate_option_id: 'MAP_PLAN',
    selected_price_per_night: 4708,
    selected_total_price: 4708,
    selected_price_snapshot: JSON.stringify({ rateOptionId: 'MAP_PLAN', mealPlan: 'MAP', optionKey: 'axisrooms|HAVELI|MAP_PLAN' }),
  };
  const decorated = (service as any).decorateSelection(
    row,
    new Map([[hotelSelectionKeyFromRow(44, row), selection]]),
    44,
  );

  assert.equal(decorated.rateOptionId, 'MAP_PLAN');
  assert.equal(decorated.selectedRateOptionId, 'MAP_PLAN');
  assert.equal(decorated.mealPlan, 'MAP');
  assert.equal(decorated.price, 4708);
  assert.equal(decorated.pricePerNight, 4708);
  assert.equal(decorated.totalPrice, 4708);
  assert.equal(decorated.totalAmount, 4708);
  assert.match(String(decorated.optionKey), /map_plan/i);
  assert.doesNotMatch(String(decorated.optionKey), /cp_plan/i);
  const snapshot = JSON.parse(decorated.selectedPriceSnapshot);
  assert.equal(snapshot.rateOptionId, 'MAP_PLAN');
  assert.match(String(snapshot.optionKey), /map_plan/i);
});

test('persisted early-arrival selection exposes Day 0 metadata without changing selection identity', () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const row: any = {
    itineraryRouteId: 11045,
    itineraryRouteDate: '2026-08-31',
    provider: 'offline',
    hotelId: 277,
    hotelCode: '277',
    hotelName: 'MAMALLA HERITAGE',
    roomType: 'Standard Double',
    mealPlan: 'CP',
    rateOptionId: 'offline:277:733:445:2026-08-31:2026-09-03',
    pricePerNight: 15213,
    totalPrice: 15213,
  };
  const selection: any = {
    itinerary_plan_hotel_details_ID: 19977,
    itinerary_plan_id: 10176,
    itinerary_route_id: 11045,
    itinerary_route_date: '2026-08-31',
    group_type: 1,
    hotel_id: 277,
    hotel_code: '277',
    hotel_provider: 'offline',
    selected_rate_option_id: row.rateOptionId,
    selected_price_per_night: 15213,
    selected_total_price: 15213,
    early_checkin: 1,
    early_checkin_extra_payment_applicable: 1,
    early_checkin_payment_status: 'EXTRA_PAYMENT_APPLICABLE',
    hotel_check_in_date: '2026-08-30',
    hotel_check_out_date: '2026-09-01',
    actual_guest_arrival_at: new Date('2026-08-31T01:00:00.000Z'),
    early_checkin_note: 'Room to be blocked from 2026-08-30.',
  };

  const key = hotelSelectionKeyFromRow(10176, row);
  const decorated = (service as any).decorateSelection(row, new Map([[key, selection]]), 10176);

  assert.equal(decorated.isSelected, true);
  assert.equal(decorated.hotelName, 'MAMALLA HERITAGE');
  assert.equal(decorated.roomType, 'Standard Double');
  assert.equal(decorated.mealPlan, 'CP');
  assert.equal(decorated.earlyCheckIn, true);
  assert.equal(decorated.earlyCheckInExtraPaymentApplicable, true);
  assert.equal(decorated.hotelCheckInDate, '2026-08-30');
  assert.equal(decorated.hotelCheckOutDate, '2026-09-01');
  assert.equal(decorated.actualGuestArrivalAt.toISOString(), '2026-08-31T01:00:00.000Z');
  assert.equal(decorated.previousDayBillingSynthetic, false);
  assert.equal(decorated.totalPrice, 15213);
  assert.equal(decorated.selection.earlyCheckIn, undefined);
});

test('fresh reset response keeps the Day 0 billing marker on the selected arrival row', () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const planId = 12081;
  const marker = {
    itinerary_route_id: 25944,
    group_type: 1,
    itinerary_route_date: '2026-11-21',
    hotel_required: 2,
    hotel_id: 0,
    hotel_check_in_date: '2026-11-21',
    actual_guest_arrival_at: '2026-11-21T21:30:00.000Z',
    early_checkin_extra_payment_applicable: 1,
    early_checkin_payment_status: 'EXTRA_PAYMENT_APPLICABLE',
    early_checkin_note: 'Room blocked from the previous night.',
  };
  const selectedArrivalRow = {
    itineraryRouteId: 25944,
    groupType: 1,
    date: '2026-11-22',
    hotelName: 'Green Ridge',
    totalHotelCost: 6366.8,
    selectedTotalPrice: 6366.8,
  };
  const nextNight = {
    itineraryRouteId: 25945,
    groupType: 1,
    date: '2026-11-23',
    hotelName: 'Green Ridge',
    totalHotelCost: 6366.8,
  };
  const metadataByRouteGroup = (service as any).buildPreviousDayBillingByRouteGroup(
    planId,
    [marker],
  );
  const rows = (service as any).mergePreviousDayBillingMetadata(
    [selectedArrivalRow, nextNight],
    metadataByRouteGroup,
    planId,
  );

  assert.equal(rows.length, 2);
  assert.equal(rows[0].previousDayBilling.date, '2026-11-21');
  assert.equal(rows[0].earlyCheckIn, true);
  assert.equal(rows[0].earlyCheckInExtraPaymentApplicable, false);
  assert.equal(rows[0].earlyCheckInPaymentStatus, 'RATE_PENDING');
  assert.equal(rows[0].totalHotelCost, 6366.8);
  assert.equal(rows[1].previousDayBilling, undefined);
  assert.equal(rows[1].totalHotelCost, 6366.8);
});

test('fresh reset response exposes Day 0 markers for routes without selected hotel rows', () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const markers = (service as any).buildEarlyArrivalMarkers([
    {
      itinerary_route_id: 25944,
      group_type: 1,
      itinerary_route_date: new Date('2026-11-21T00:00:00.000Z'),
    },
    {
      itinerary_route_id: 0,
      group_type: 1,
      itinerary_route_date: new Date('2026-11-21T00:00:00.000Z'),
    },
  ], [
    {
      itinerary_route_ID: 25944,
      next_visiting_location: 'Munnar',
    },
  ]);

  assert.deepEqual(markers, [{
    routeId: 25944,
    groupType: 1,
    blockedFromDate: '2026-11-21',
    location: 'Munnar',
  }]);
});

test('fresh recommendation groups are preserved when reset has no persisted selections', async () => {
  const prisma: any = {
    dvi_itinerary_plan_hotel_details: {
      findMany: async () => [],
    },
  };
  const service = new HotelAvailabilitySnapshotService(prisma, {} as any, {} as any, unusedPersistedHotelDetails);

  const groups = await (service as any).getRecommendationGroupTypes(44, [], [
    { groupType: 1 },
    { groupType: 2 },
    { groupType: 3 },
    { groupType: 4 },
  ]);

  assert.deepEqual(groups, [1, 2, 3, 4]);
});

test('tab totals use one full-stay recommendation per logical stay', () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const routes = [
    {
      itinerary_route_ID: 10,
      itinerary_route_date: new Date('2026-07-28T00:00:00.000Z'),
      next_visiting_location: 'Munnar',
    },
    {
      itinerary_route_ID: 11,
      itinerary_route_date: new Date('2026-07-29T00:00:00.000Z'),
      next_visiting_location: 'Munnar',
    },
  ];
  const rows = [
    // The same two-night rate is materialized once for each night. It must
    // contribute ₹10,000 once, not ₹20,000.
    { groupType: 1, itineraryRouteId: 10, provider: 'tbo', hotelCode: 'H-1', totalHotelCost: 5000, totalStayPrice: 10000 },
    { groupType: 1, itineraryRouteId: 11, provider: 'tbo', hotelCode: 'H-1', totalHotelCost: 5000, totalStayPrice: 10000 },
    { groupType: 1, itineraryRouteId: 10, provider: 'tbo', hotelCode: 'H-2', totalHotelCost: 6000, totalStayPrice: 12000 },
    { groupType: 1, itineraryRouteId: 11, provider: 'tbo', hotelCode: 'H-2', totalHotelCost: 6000, totalStayPrice: 12000 },
  ];

  const tabs = (service as any).buildTabs(rows, routes, 2);

  assert.deepEqual(tabs, [{ groupType: 1, label: 'Recommended #1', totalAmount: 10000 }]);
});

test('persisted recommendation totals are preferred over availability-row sums', () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const tabs = (service as any).buildTabs(
    [
      { groupType: 1, itineraryRouteId: 10, provider: 'tbo', totalHotelCost: 500000 },
      { groupType: 1, itineraryRouteId: 11, provider: 'tbo', totalHotelCost: 500000 },
    ],
    [],
    2,
    [{ groupType: 1, label: 'Budget Hotels', totalAmount: 3520, complete: true }],
  );

  assert.equal(tabs[0].totalAmount, 3520);
});

test('route-specific selected totals do not inherit the itinerary night count', () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const tabs = (service as any).buildTabs(
    [{
      groupType: 1,
      itineraryRouteId: 10,
      provider: 'tbo',
      hotelCode: 'HABLIS',
      checkInDate: '2026-08-08',
      checkOutDate: '2026-08-09',
      pricePerNight: 7179.38,
      totalStayPrice: 14358.76,
    }],
    [{ itinerary_route_ID: 10, itinerary_route_date: '2026-08-08', next_visiting_location: 'Chennai' }],
    2,
  );

  assert.equal(tabs[0].totalAmount, 7179.38);
});

test('incomplete persisted packages use partial totals instead of returning null tab rates', () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const tabs = (service as any).buildTabs(
    [],
    [],
    2,
    [{ groupType: 1, label: 'Recommended #1', totalAmount: null, partialTotal: 3900, complete: false }],
  );

  assert.equal(tabs[0].totalAmount, 3900);
});

test('incomplete persisted packages cannot retain totals from unavailable stays', () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const tabs = (service as any).buildTabs(
    [],
    [],
    2,
    [{
      groupType: 1,
      label: 'Recommended #1',
      totalAmount: 19793.4,
      partialTotal: 19793.4,
      complete: false,
      stayResults: [
        { stayKey: '10|2026-08-17', state: 'UNAVAILABLE' },
        { stayKey: '11|2026-08-18', state: 'UNAVAILABLE' },
      ],
    }],
  );

  assert.equal(tabs[0].totalAmount, 0);
  assert.equal(tabs[0].partialTotal, 0);
});

test('an explicitly empty recommendation tab is not rebuilt from shared group inventory', () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const route = {
    itinerary_route_ID: 10,
    itinerary_route_date: new Date('2026-08-17T00:00:00.000Z'),
    next_visiting_location: 'Ooty',
  };
  const populatedTab = (groupType: number) => ({
    groupType,
    label: `Recommended #${groupType}`,
    totalAmount: groupType * 1000,
    partialTotal: groupType * 1000,
    complete: true,
    stayResults: [{ parentRouteId: 10, state: 'AVAILABLE', totalPrice: groupType * 1000 }],
  });
  const tabs = (service as any).buildTabs(
    [{
      groupType: 4,
      itineraryRouteId: 10,
      provider: 'offline',
      hotelCode: '211',
      totalStayPrice: 6741,
      selectionOrigin: 'USER_SELECTED',
      isSelected: true,
    }],
    [route],
    1,
    [
      populatedTab(1),
      populatedTab(2),
      populatedTab(3),
      {
        groupType: 4,
        label: 'Recommended #4',
        hotels: [],
        stayResults: [],
        totalAmount: null,
        partialTotal: 0,
        complete: false,
        distinctFromPrevious: false,
      },
    ],
  );

  assert.equal(tabs[3].totalAmount, 0);
  assert.deepEqual(tabs[3].stayResults, []);
});

test('recommendation tabs retain category group identity instead of payable-total ranking', () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const persistedTabs = [
    {
      groupType: 1,
      label: 'Recommended #1',
      totalAmount: 100,
      partialTotal: 100,
      complete: true,
      stayResults: [{ parentRouteId: 10, state: 'AVAILABLE', totalPrice: 100 }],
    },
    {
      groupType: 2,
      label: 'Recommended #2',
      totalAmount: 300,
      partialTotal: 300,
      complete: true,
      stayResults: [{ parentRouteId: 10, state: 'AVAILABLE', totalPrice: 300 }],
    },
    {
      groupType: 3,
      label: 'Recommended #3',
      totalAmount: 200,
      partialTotal: 200,
      complete: true,
      stayResults: [{ parentRouteId: 10, state: 'AVAILABLE', totalPrice: 200 }],
    },
    {
      groupType: 4,
      label: 'Recommended #4',
      hotels: [],
      stayResults: [],
      totalAmount: null,
      partialTotal: 0,
      complete: false,
      distinctFromPrevious: false,
    },
  ];

  const tabs = (service as any).buildTabs([], [], 1, persistedTabs);

  assert.deepEqual(
    tabs.map((tab: any) => ({
      groupType: tab.groupType,
      label: tab.label,
      totalAmount: tab.totalAmount,
    })),
    [
      { groupType: 1, label: 'Recommended #1', totalAmount: 100 },
      { groupType: 2, label: 'Recommended #2', totalAmount: 300 },
      { groupType: 3, label: 'Recommended #3', totalAmount: 200 },
      { groupType: 4, label: 'Recommended #4', totalAmount: 0 },
    ],
  );
});

test('persisted hotel read does not rewrite authoritative route identity', async () => {
  const prisma = makePrisma();
  prisma.dvi_itinerary_plan_details.findFirst = async () => ({
    itinerary_plan_ID: 44,
    itinerary_quote_ID: 'DVI2026072701',
    hotel_rates_visibility: 1,
    no_of_nights: 1,
  });
  prisma.dvi_itinerary_route_details = {
    findMany: async () => [
      {
        itinerary_route_ID: 20,
        itinerary_route_date: new Date('2026-07-28T00:00:00.000Z'),
        next_visiting_location: 'Munnar',
      },
      {
        itinerary_route_ID: 21,
        itinerary_route_date: new Date('2026-07-29T00:00:00.000Z'),
        next_visiting_location: 'Thekkady',
      },
    ],
  };
  prisma.dvi_itinerary_hotel_search_cache.findMany = async () => [{
    id: 1,
    synced_at: new Date(),
    sort_rank: 0,
    full_payload: JSON.stringify({
      groupType: 1,
      itineraryRouteId: 10,
      date: '2026-07-28',
      hotelCode: 'H-1',
      hotelId: 101,
      hotelName: 'Rebuilt Route Hotel',
      provider: 'tbo',
      totalHotelCost: 100,
    }),
  }];

  const service = new HotelAvailabilitySnapshotService(prisma, {} as any, {} as any, persistedReaderFromFixture(prisma));
  const response = await service.readPersisted('DVI2026072701', { page: 1, pageSize: 20 });

  assert.equal(response.hotels.length, 1);
  assert.equal(response.hotels[0].itineraryRouteId, 10);
  assert.equal(response.hotels[0].date, '2026-07-28');
  assert.equal((response.hotelAvailability as any)?.emptySearchRoutes, 1);
});

test('persisted read sanitizes only the supplied persisted-selection response', async () => {
  const syncedAt = new Date('2026-07-29T10:00:00.000Z');
  const prisma = makePrisma();
  prisma.dvi_itinerary_plan_details.findFirst = async () => ({
    itinerary_plan_ID: 44,
    itinerary_quote_ID: 'DVI2026072701',
    hotel_rates_visibility: 1,
    no_of_nights: 1,
  });
  prisma.dvi_itinerary_route_details = {
    findMany: async () => [{
      itinerary_route_ID: 11,
      itinerary_route_date: new Date('2026-07-29T00:00:00.000Z'),
      next_visiting_location: 'Chennai',
    }],
  };
  prisma.dvi_itinerary_hotel_search_cache.findFirst = async () => ({
    synced_at: syncedAt,
    full_payload: JSON.stringify({ searchRunId: 'current-run' }),
  });
  prisma.dvi_itinerary_hotel_search_cache.findMany = async () => [
    {
      id: 1,
      route_id: 11,
      check_in_date: new Date('2026-07-28T00:00:00.000Z'),
      check_out_date: new Date('2026-07-30T00:00:00.000Z'),
      synced_at: syncedAt,
      sort_rank: 0,
      full_payload: JSON.stringify({
        groupType: 1,
        itineraryRouteId: 11,
        date: '2026-07-28',
        hotelName: 'Stale TBO Hotel',
        hotelCode: 'STALE',
        provider: 'tbo',
        totalStayPrice: 4531.68,
      }),
    },
    {
      id: 2,
      route_id: 11,
      check_in_date: new Date('2026-07-29T00:00:00.000Z'),
      check_out_date: new Date('2026-07-30T00:00:00.000Z'),
      synced_at: syncedAt,
      sort_rank: 1,
      full_payload: JSON.stringify({
        groupType: 1,
        itineraryRouteId: 11,
        date: '2026-07-29',
        hotelName: 'Current Lemon Tree',
        hotelCode: 'CURRENT',
        provider: 'offline',
        totalStayPrice: 7350,
        pricePerNight: 7350,
        roomType: 'Superior Double',
        mealPlan: 'CP',
      }),
    },
  ];
  prisma.dvi_itinerary_plan_hotel_details.findMany = async () => [{
    itinerary_plan_hotel_details_ID: 99,
    itinerary_plan_id: 44,
    itinerary_route_id: 11,
    itinerary_route_date: new Date('2026-07-28T00:00:00.000Z'),
    group_type: 1,
    hotel_required: 1,
    hotel_id: 1498639,
    hotel_provider: 'tbo',
    selected_total_price: 4531.68,
  }];

  const service = new HotelAvailabilitySnapshotService(prisma, {} as any, {} as any, persistedReaderFromFixture(prisma));
  const response = await service.readPersisted('DVI2026072701', { page: 1, pageSize: 20 });

  assert.equal(response.hotels.length, 2);
  assert.equal((response.hotels as any[]).some((row) => row.hotelName === 'Current Lemon Tree'), true);
  assert.equal((response.hotels as any[]).some((row) => row.hotelName === 'Stale TBO Hotel'), true);
  assert.equal((response.hotels[0] as any).selectionStatus, undefined);
});

test('option identity includes provider, property, room and rate dimensions', () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, unusedOfflineCatalog, unusedPersistedHotelDetails);
  const first = service.optionKey({ provider: 'tbo', hotelCode: 'H-1', roomId: 'room-1', rateId: 'rate-1', mealPlan: 'BB' });
  const second = service.optionKey({ provider: 'tbo', hotelCode: 'H-1', roomId: 'room-2', rateId: 'rate-1', mealPlan: 'BB' });
  assert.notEqual(first, second);
});

test('persisted-first read does not infer unavailable before fresh validation', async () => {
  const syncedAt = new Date('2026-07-27T10:00:00.000Z');
  const prisma = makePrisma();
  prisma.dvi_itinerary_hotel_search_cache.findFirst = async () => ({
    synced_at: syncedAt,
    recommendation_algorithm_version: 'v2',
    recommendation_search_run_id: 'hotel-run-stable',
    recommendation_generated_at: syncedAt,
    full_payload: JSON.stringify({ searchRunId: 'hotel-run-stable' }),
  });
  prisma.dvi_itinerary_hotel_search_cache.findMany = async () => [{
    id: 1,
    synced_at: syncedAt,
    sort_rank: 0,
    full_payload: JSON.stringify({
      groupType: 1,
      itineraryRouteId: 10,
      date: '2026-07-28',
      day: 'Day 2',
      destination: 'Munnar',
      hotelCode: 'H-2',
      hotelId: 102,
      hotelName: 'Current Hotel',
      provider: 'tbo',
      rateOptionId: 'rate-new',
      totalHotelCost: 120,
    }),
  }];
  prisma.dvi_itinerary_plan_hotel_details.findMany = async () => [{
    itinerary_plan_hotel_details_ID: 99,
    itinerary_plan_id: 44,
    itinerary_route_id: 10,
    itinerary_route_date: new Date('2026-07-28T00:00:00.000Z'),
    itinerary_route_location: 'Munnar',
    group_type: 1,
    hotel_required: 1,
    hotel_id: 101,
    hotel_code: 'H-1',
    hotel_provider: 'tbo',
    selected_rate_option_id: 'rate-old',
    selected_total_price: 100,
    selected_price_snapshot: JSON.stringify({
      selectionOrigin: 'USER_SELECTED',
      hotelName: 'Old Hotel',
      optionKey: 'tbo|h-1|room-1|rate-old||||2026-07-28|',
    }),
  }];

  const service = new HotelAvailabilitySnapshotService(prisma, {} as any, {} as any, persistedReaderFromFixture(prisma));
  const response = await service.readPersisted('DVI2026072701', { page: 1, pageSize: 20 });

  assert.equal(response.hotels.length, 1);
  assert.equal(response.hotels[0].hotelName, 'Current Hotel');
  assert.equal((response.hotels[0] as any).selectionStatus, undefined);
  assert.equal((response.hotels[0] as any).selection, undefined);
  assert.equal((response.hotels as any[]).some((row) => String(row.hotelName).includes('Previously selected')), false);
  assert.equal((response.hotelAvailability as any)?.searchRunId, undefined);
  assert.equal((response as any).recommendationGeneration, undefined);
});

test('explicit persisted fallback is authoritative and is not merged with old inventory', async () => {
  const syncedAt = new Date('2026-07-27T10:00:00.000Z');
  const prisma = makePrisma();
  prisma.$queryRaw = async () => [
    { route_id: 11, group_type: 1, hotel_code: 'H-3', provider: 'offline',
      hotel_name: 'Partial Stay Hotel', check_in_date: '2026-07-29', hotelStayCompleteStayBookable: 'false' },
    { route_id: 11, group_type: 1, hotel_code: 'H-4', provider: 'tbo',
      hotel_name: 'Complete Stay Hotel', check_in_date: '2026-07-29', hotelStayCompleteStayBookable: 'true',
      hotelStayIsSelectable: 'true', completeStayBookable: 'false' },
  ];
  prisma.dvi_itinerary_hotel_search_cache.findFirst = async () => ({
    synced_at: syncedAt,
    full_payload: JSON.stringify({ searchRunId: 'hotel-run-partial' }),
  });
  prisma.dvi_itinerary_hotel_search_cache.findMany = async () => [{
    id: 1,
    synced_at: syncedAt,
    sort_rank: 0,
    full_payload: JSON.stringify({
      groupType: 1,
      itineraryRouteId: 10,
      date: '2026-07-28',
      day: 'Day 1 | 2026-07-28',
      destination: 'Munnar',
      hotelCode: 'H-1',
      hotelId: 101,
      hotelName: 'Current Hotel',
      provider: 'tbo',
      totalHotelCost: 100,
    }),
  }];
  prisma.dvi_itinerary_plan_hotel_details.findMany = async () => [{
    itinerary_plan_hotel_details_ID: 99,
    itinerary_plan_id: 44,
    itinerary_route_id: 11,
    itinerary_route_date: new Date('2026-07-29T00:00:00.000Z'),
    itinerary_route_location: 'Thekkady',
    group_type: 1,
    hotel_required: 1,
    hotel_id: 102,
    hotel_code: 'H-2',
    hotel_provider: 'tbo',
    selected_rate_option_id: 'rate-old',
    selected_total_price: 150,
    selected_price_snapshot: JSON.stringify({
      selectionOrigin: 'USER_SELECTED',
      hotelName: 'Selected Hotel',
      optionKey: 'tbo|h-2||||rate-old||2026-07-29|',
    }),
  }];

  const service = new HotelAvailabilitySnapshotService(prisma, {} as any, unusedOfflineCatalog, unusedPersistedHotelDetails);
  const response = await service.readPersisted(
    'DVI2026072701',
    // A complete read returns saved selections; paged reads request inventory.
    { page: 1, pageSize: 0 },
    async () => ({
      quoteId: 'DVI2026072701',
      planId: 44,
      hotelRatesVisible: true,
      showHotelMargins: false,
      hotelTabs: [],
      hotels: [{
        groupType: 1,
        itineraryRouteId: 11,
        day: 'Day 2 | 2026-07-29',
        date: '2026-07-29',
        destination: 'Thekkady',
        hotelId: 102,
        hotelName: 'Selected Hotel',
        provider: 'tbo',
        totalHotelCost: 150,
      }],
      totalRoomCount: 1,
    } as any),
  );

  assert.equal(response.hotels.length, 1);
  assert.deepEqual(response.hotels.map((row: any) => row.itineraryRouteId), [11]);
  assert.equal((response.hotels[0] as any).selectionStatus, undefined);
  assert.equal((response.hotelAvailability as any)?.availabilityState, 'NOT_CHECKED');
  const dropdowns = new Map((response as any).hotelIndex.map((row: any) => [row.hotelName, row.hotelDropdownBookable]));
  assert.equal(dropdowns.get('Partial Stay Hotel'), false);
  assert.equal(dropdowns.get('Complete Stay Hotel'), true);
});

test('ambiguous legacy selection does not fabricate a placeholder hotel identity', async () => {
  const syncedAt = new Date('2026-07-27T10:00:00.000Z');
  const prisma = makePrisma();
  prisma.dvi_itinerary_plan_details.findFirst = async () => ({
    itinerary_plan_ID: 44,
    itinerary_quote_ID: 'DVI2026072701',
    hotel_rates_visibility: 1,
    no_of_nights: 1,
  });
  prisma.dvi_itinerary_route_details = {
    findMany: async () => [{
      itinerary_route_ID: 11,
      itinerary_route_date: new Date('2026-07-29T00:00:00.000Z'),
      next_visiting_location: 'Trichy',
    }],
  };
  prisma.dvi_itinerary_hotel_search_cache.findFirst = async () => ({
    synced_at: syncedAt,
    full_payload: JSON.stringify({ searchRunId: 'hotel-run-missing-selection' }),
  });
  prisma.dvi_itinerary_hotel_search_cache.findMany = async () => [];
  prisma.dvi_itinerary_plan_hotel_details.findMany = async () => [{
    itinerary_plan_hotel_details_ID: 99,
    itinerary_plan_id: 44,
    itinerary_route_id: 11,
    itinerary_route_date: new Date('2026-07-29T00:00:00.000Z'),
    group_type: 1,
    hotel_required: 1,
    hotel_id: 690,
    total_hotel_cost: 4935,
  }];
  prisma.dvi_hotel = { findMany: async () => [] };

  const service = new HotelAvailabilitySnapshotService(prisma, {} as any, {} as any, persistedReaderFromFixture(prisma));
  const response = await service.readPersisted('DVI2026072701', { page: 1, pageSize: 20 });
  assert.equal(response.hotels.length, 0);
  assert.equal((response.hotelAvailability as any).placeholderRowCount, 0);
});

test('persisted read omits missing-night placeholders and reports empty routes as metadata', async () => {
  const prisma = makePrisma();
  prisma.dvi_itinerary_plan_details.findFirst = async () => ({
    itinerary_plan_ID: 44,
    itinerary_quote_ID: 'DVI2026072701',
    hotel_rates_visibility: 1,
    no_of_nights: 2,
  });
  prisma.dvi_itinerary_route_details = {
    findMany: async () => [
      { itinerary_route_ID: 10, itinerary_route_date: new Date('2026-07-28T00:00:00.000Z'), next_visiting_location: 'Munnar' },
      { itinerary_route_ID: 11, itinerary_route_date: new Date('2026-07-29T00:00:00.000Z'), next_visiting_location: 'Thekkady' },
      { itinerary_route_ID: 12, itinerary_route_date: new Date('2026-07-30T00:00:00.000Z'), next_visiting_location: 'Kochi' },
    ],
  };

  const service = new HotelAvailabilitySnapshotService(prisma, {} as any, {} as any, persistedReaderFromFixture(prisma));
  const response = await service.readPersisted('DVI2026072701', { page: 1, pageSize: 20 });

  assert.equal(response.hotels.length, 1);
  assert.equal(response.hotels.some((row: any) => row.hotelName === 'No Hotels Available'), false);
  assert.equal((response.hotelAvailability as any)?.emptySearchRoutes, 2);
  assert.equal((response.hotelAvailability as any)?.placeholderRowCount, 0);
});

function makeReconciliationTx() {
  let lastUpdateData: any = null;
  const selections: any[] = [{
    itinerary_plan_hotel_details_ID: 1,
    itinerary_plan_id: 44,
    itinerary_route_id: 10,
    itinerary_route_date: new Date('2026-07-28T00:00:00.000Z'),
    itinerary_route_location: 'Munnar',
    group_type: 1,
    hotel_required: 1,
    hotel_id: 101,
    hotel_code: 'H-1',
    hotel_provider: 'tbo',
    selected_rate_option_id: 'rate-1',
    selected_total_price: 100,
    total_hotel_cost: 100,
    total_no_of_rooms: 1,
    status: 1,
    deleted: 0,
    selected_price_snapshot: JSON.stringify({
      optionKey: 'tbo|h-1|room-1|rate-1||||2026-07-28|',
      selectionOrigin: 'USER_SELECTED',
      hotelName: 'Stable Hotel',
      roomType: 'Deluxe',
      mealPlan: 'CP',
    }),
  }];
  const rooms: any[] = [{
    itinerary_plan_hotel_room_details_ID: 1,
    itinerary_plan_hotel_details_id: 1,
    deleted: 0,
    status: 1,
  }];
  const tx: any = {
      dvi_itinerary_plan_hotel_details: {
      findMany: async () => selections.filter((row) => row.deleted === 0 && row.status === 1),
      update: async ({ where, data }: any) => {
        lastUpdateData = data;
        const row = selections.find((entry) => entry.itinerary_plan_hotel_details_ID === where.itinerary_plan_hotel_details_ID);
          Object.assign(row, data);
          return row;
      },
    },
    dvi_itinerary_plan_hotel_room_details: {
      findMany: async ({ where }: any) => rooms.filter((row) => row.itinerary_plan_hotel_details_id === where.itinerary_plan_hotel_details_id && row.deleted === 0 && row.status === 1),
      update: async ({ where, data }: any) => {
        const row = rooms.find((entry) => entry.itinerary_plan_hotel_room_details_ID === where.itinerary_plan_hotel_room_details_ID);
        Object.assign(row, data);
        return row;
      },
      updateMany: async ({ where, data }: any) => {
        rooms.filter((row) => row.itinerary_plan_hotel_details_id === where.itinerary_plan_hotel_details_id && row.deleted === 0 && row.status === 1).forEach((row) => Object.assign(row, data));
      },
      create: async ({ data }: any) => {
        const row = { ...data, itinerary_plan_hotel_room_details_ID: rooms.length + 1 };
        rooms.push(row);
        return row;
      },
    },
  };
  return { tx, selections, rooms, getLastUpdateData: () => lastUpdateData };
}

test('AxisRooms reconciliation compares the margin-inclusive payable price', async () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const { tx, selections } = makeReconciliationTx();
  const selection = selections[0];
  Object.assign(selection, {
    hotel_provider: 'axisrooms',
    hotel_code: '231',
    hotel_id: 231,
    selected_rate_option_id: 'axisrooms:231:604:CP_PLAN:2026-07-28',
    selected_total_price: 10918,
    selected_price_per_night: 10918,
    hotel_margin_percentage: 6,
    hotel_margin_rate: 618,
    selected_price_snapshot: JSON.stringify({
      provider: 'axisrooms',
      hotelCode: '231',
      canonicalHotelId: 231,
      hotelName: 'AURUM RESORT',
      roomType: 'Garden Cottage',
      mealPlan: 'CP',
      rateOptionId: 'axisrooms:231:604:CP_PLAN:2026-07-28',
      totalPrice: 10918,
      pricePerNight: 10918,
      optionKey: 'axisrooms|231|604|604|cp_plan|axisrooms:231:604:cp_plan:2026-07-28',
      selectionOrigin: 'AUTO_SELECTED',
    }),
  });
  tx.dvi_itinerary_plan_details = {
    findUnique: async () => ({ total_adult: 3, preferred_room_count: 1 }),
  };
  tx.dvi_hotel_occupancy_rate = {
    findMany: async () => [{
      occupancy_rates: JSON.stringify({ DOUBLE: 6800 }),
      start_date: new Date('2026-07-01'),
      received_at: new Date('2026-07-01'),
    }],
  };

  const refreshed: any = {
    groupType: 1,
    itineraryRouteId: 10,
    date: '2026-07-28',
    provider: 'axisrooms',
    hotelCode: '231',
    hotelId: 231,
    canonicalHotelId: 231,
    hotelName: 'AURUM RESORT',
    roomId: 604,
    roomType: 'Garden Cottage',
    mealPlan: 'CP',
    rateOptionId: 'axisrooms:231:604:CP_PLAN:2026-07-28',
    baseTotalPrice: 6800,
    extraBedAmount: 3500,
    hotelMarginPercentage: 6,
    pricePerNight: 10300,
    totalPrice: 10300,
  };
  refreshed.optionKey = hotelOptionKey(refreshed);
  selection.selected_price_snapshot = JSON.stringify({
    ...JSON.parse(selection.selected_price_snapshot),
    optionKey: refreshed.optionKey,
  });

  const summary = await (service as any).reconcileSelections(
    tx, 44, [refreshed], 'run-axis-stable-price', 1,
    false, undefined, undefined, undefined, new Set(), [], true,
  );

  assert.equal(summary.hasChanges, false);
  assert.equal(selection.selected_total_price, 10918);
});

test('reconciliation is idempotent and updates the existing selected room in place', async () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, unusedOfflineCatalog, unusedPersistedHotelDetails);
  const { tx, selections, rooms } = makeReconciliationTx();
  const option = {
    groupType: 1,
    itineraryRouteId: 10,
    date: '2026-07-28',
    provider: 'tbo',
    hotelCode: 'H-1',
    hotelId: 101,
    roomId: 'room-1',
    rateId: 'rate-1',
    rateOptionId: 'rate-1',
    hotelName: 'Stable Hotel',
    roomType: 'Deluxe',
    mealPlan: 'CP',
    pricePerNight: 100,
    totalStayPrice: 100,
  };
  Object.assign(option, { optionKey: hotelOptionKey(option) });

  await (service as any).reconcileSelections(tx, 44, [option], 'run-1', 1);
  await (service as any).reconcileSelections(tx, 44, [option], 'run-2', 1);

  assert.equal(selections.filter((row) => row.deleted === 0 && row.status === 1).length, 1);
  assert.equal(rooms.filter((row) => row.deleted === 0 && row.status === 1).length, 1);
  assert.equal(selections[0].itinerary_plan_hotel_details_ID, 1);
  assert.equal(rooms[0].itinerary_plan_hotel_details_id, 1);
});

test('same hotel with unchanged rate does not rewrite the durable selection', async () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, unusedOfflineCatalog, unusedPersistedHotelDetails);
  const { tx, selections } = makeReconciliationTx();
  const refreshed: any = {
    groupType: 1,
    itineraryRouteId: 10,
    date: '2026-07-28',
    provider: 'tbo',
    hotelCode: 'H-1',
    hotelId: 101,
    hotelName: 'Stable Hotel',
    roomType: 'Deluxe',
    mealPlan: 'CP',
    pricePerNight: 100,
    totalStayPrice: 100,
    rateOptionId: 'rate-1-new-search',
    searchReference: 'search-reference-new',
    bookingCode: 'search-reference-new',
    roomId: 'room-1',
    rateId: 'rate-1',
  };
  refreshed.optionKey = hotelOptionKey(refreshed);

  const summary = await (service as any).reconcileSelections(tx, 44, [refreshed], 'run-refreshed', 1);

  assert.equal(summary.hasChanges, false);
  assert.equal(selections[0].selected_rate_option_id, 'rate-1');
  assert.equal(JSON.parse(selections[0].selected_price_snapshot).searchReference, undefined);
});

test('Check Availability ignores equivalent refreshed references and reviews material offer changes', async () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails) as any;
  const baseOption = {
    groupType: 1, itineraryRouteId: 10, date: '2026-07-28',
    provider: 'tbo', hotelCode: 'H-1', hotelId: 101, hotelName: 'Stable Hotel',
    roomType: 'Deluxe', mealPlan: 'Continental Plan',
    roomId: 'new-room-reference', rateId: 'new-rate-reference', rateOptionId: 'new-search-reference',
    pricePerNight: 100.72, totalPrice: 100.72,
    isRefundable: true, cancellationPolicy: 'Free cancellation until July 25',
    rateConditions: ['Pay at hotel', 'ID required'],
  };
  const cases = [
    { option: {}, type: null },
    { option: { isRefundable: undefined, cancellationPolicy: undefined }, type: null },
    { option: { hotelId: 102, hotelCode: 'H-2', hotelName: 'Other Hotel' }, type: 'AUTO_SELECTION_CHANGED' },
    { option: { roomType: 'Suite' }, type: 'ROOM_TYPE_CHANGED' },
    { option: { mealPlan: 'MAP' }, type: 'MEAL_PLAN_CHANGED' },
    { option: { pricePerNight: 100.73, totalPrice: 100.73 }, type: 'PRICE_CHANGED' },
    { option: { isRefundable: false, rateOptionId: 'rate-1' }, type: 'BOOKING_TERMS_CHANGED', term: 'Refundability' },
    { option: { cancellationPolicy: 'Free cancellation until July 24' }, type: 'BOOKING_TERMS_CHANGED', term: 'Cancellation policy' },
  ];
  for (const { option, type, term } of cases) {
    const { tx, selections } = makeReconciliationTx();
    const selection = selections[0];
    const saved = {
      ...JSON.parse(selection.selected_price_snapshot),
      selectionOrigin: 'AUTO_SELECTED', roomId: 'saved-room', rateId: 'saved-rate', totalPrice: 100.72,
      isRefundable: true, cancellationPolicy: ['Free cancellation until July 25'],
      rateConditions: ['ID required', 'Pay at hotel'],
    };
    selection.selected_price_snapshot = JSON.stringify(saved);
    selection.selected_total_price = 100.72;
    const proposals = new Map();
    const summary = await service.reconcileSelections(
      tx, 44, [{ ...baseOption, ...option }], 'fresh-run', 1,
      false, undefined, undefined, undefined, new Set(), [], true, proposals,
    );
    assert.equal(summary.changes[0]?.changeType ?? null, type);
    assert.equal(proposals.size, type ? 1 : 0);
    if (type) assert.equal(summary.changes[0].requiresAcceptance, true);
    if (term) assert.deepEqual(summary.changes[0].bookingTermChanges.map((change: any) => change.label), [term]);
    assert.equal(selection.selected_total_price, 100.72);
    assert.equal(selection.selected_price_snapshot, JSON.stringify(saved));
  }
});

test('persisted selection matches a nested supplier rate without marking the hotel unavailable', async () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, unusedOfflineCatalog, unusedPersistedHotelDetails);
  const selection = {
    hotel_id: 101,
    hotel_code: 'H-1',
    hotel_provider: 'tbo',
    selected_total_price: 6373.71,
    selected_price_snapshot: JSON.stringify({
      hotelCode: 'H-1',
      provider: 'tbo',
      roomType: 'Compact',
      mealPlan: 'Room Only',
      totalPrice: 2124.57,
    }),
  };
  const row = {
    hotelId: 101,
    hotelCode: 'H-1',
    provider: 'tbo',
    hotelName: 'Stable Hotel',
    totalHotelCost: 1712.55,
    rateOptions: [{
      hotelId: 101,
      hotelCode: 'H-1',
      provider: 'tbo',
      roomType: 'Compact',
      mealPlan: 'Room Only',
      pricePerNight: 2124.57,
      totalStayPrice: 2124.57,
    }],
  };

  assert.equal((service as any).rowMatchesSelection(selection, row), true);
});

test('price reconciliation stages the complete nested option until acknowledgement', async () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const { tx, selections, getLastUpdateData } = makeReconciliationTx();
  selections[0].selected_rate_option_id = 'rate-1';
  selections[0].selected_total_price = 2304;
  selections[0].selected_price_per_night = 1152;
  selections[0].selected_price_snapshot = JSON.stringify({
    provider: 'staah',
    hotelCode: 'H-1',
    roomType: 'Suite Room',
    mealPlan: 'MAP',
    rateOptionId: 'rate-1',
    totalPrice: 2304,
    pricePerNight: 1152,
  });

  const refreshed: any = {
    groupType: 1,
    itineraryRouteId: 10,
    date: '2026-07-28',
    provider: 'tbo',
    hotelCode: 'H-1',
    hotelId: 101,
    hotelName: 'Stable Hotel',
    // The parent intentionally describes another option. Reconciliation must
    // use the nested rate matching selected_rate_option_id instead.
    roomType: 'Suite Room',
    mealPlan: 'MAP',
    rateOptionId: 'rate-2',
    pricePerNight: 999,
    totalPrice: 999,
    rateOptions: [
      {
        provider: 'tbo',
        hotelCode: 'H-1',
        hotelId: 101,
        hotelName: 'Stable Hotel',
        roomType: 'Deluxe Room',
        mealPlan: 'CP',
        roomId: 'deluxe-room',
        rateId: 'cp-rate',
        rateOptionId: 'rate-1',
        pricePerNight: 1600,
        totalStayPrice: 3200,
        totalPrice: 3200,
      },
      {
        provider: 'tbo',
        hotelCode: 'H-1',
        hotelId: 101,
        hotelName: 'Stable Hotel',
        roomType: 'Suite Room',
        mealPlan: 'MAP',
        roomId: 'suite-room',
        rateId: 'map-rate',
        rateOptionId: 'rate-2',
        pricePerNight: 1800,
        totalStayPrice: 3600,
        totalPrice: 3600,
      },
    ],
  };

  const summary = await (service as any).reconcileSelections(tx, 44, [refreshed], 'run-nested-rate', 1);
  const snapshot = JSON.parse(selections[0].selected_price_snapshot);

  assert.equal(summary.hasChanges, true);
  assert.equal(selections[0].selected_rate_option_id, 'rate-1');
  assert.equal(selections[0].selected_price_per_night, 1152);
  assert.equal(selections[0].selected_total_price, 2304);
  assert.equal(snapshot.pendingAvailabilityChange.requiresAcceptance, true);
  assert.equal(snapshot.pendingAvailabilityChange.option.rateOptionId, 'rate-1');
  assert.equal(snapshot.pendingAvailabilityChange.option.roomType, 'Deluxe Room');

  const applied = await (service as any).applyPendingSelectionChanges(tx, 44, [1], 1);
  assert.deepEqual(applied, [1]);
  assert.equal(Number.isInteger(getLastUpdateData().hotel_category_id), true);
  assert.equal(selections[0].selected_price_per_night, 1600);
  assert.equal(selections[0].selected_total_price, 3200);
  assert.equal(selections[0].hotel_category_id, 0);
  const acceptedSnapshot = JSON.parse(selections[0].selected_price_snapshot);
  assert.equal(acceptedSnapshot.roomType, 'Deluxe Room');
  assert.equal(acceptedSnapshot.mealPlan, 'CP');
  assert.equal(Object.prototype.hasOwnProperty.call(acceptedSnapshot, 'pendingAvailabilityChange'), false);
});

test('reconciliation preview checks USER_SELECTED price changes without mutating them', async () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const { tx, selections } = makeReconciliationTx();
  const refreshed: any = {
    groupType: 1,
    itineraryRouteId: 10,
    date: '2026-07-28',
    provider: 'tbo',
    hotelCode: 'H-1',
    hotelId: 101,
    hotelName: 'Stable Hotel',
    roomType: 'Deluxe',
    mealPlan: 'CP',
    rateOptionId: 'rate-1',
    pricePerNight: 125,
    totalPrice: 125,
  };
  refreshed.optionKey = hotelOptionKey(refreshed);

  const summary = await (service as any).reconcileSelections(
    tx, 44, [refreshed], 'run-manual-preview', 1,
    false, undefined, undefined, undefined, new Set(), [], true,
  );

  assert.equal(summary.hasChanges, true);
  assert.equal(summary.changes.some((change: any) =>
    change.changeType === 'PRICE_CHANGED' && change.selectionOrigin === 'USER_SELECTED',
  ), true);
  assert.equal(selections[0].selected_total_price, 100);
  assert.equal(JSON.parse(selections[0].selected_price_snapshot).pendingAvailabilityChange, undefined);
});

test('ordinary availability checks keep the saved payable until the exact proposal is accepted', async () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails) as any;
  const { tx, selections } = makeReconciliationTx();
  selections[0].selected_total_price = 100.72;
  const refreshed = {
    groupType: 0, itineraryRouteId: 10, date: '2026-07-28', provider: 'tbo', hotelCode: 'H-1', hotelId: 101,
    hotelName: 'Stable Hotel', roomType: 'Deluxe', mealPlan: 'CP', rateOptionId: 'rate-1', pricePerNight: 125.34, totalPrice: 125.34,
  };
  const proposals = new Map();
  const summary = await service.reconcileSelections(
    tx, 44, [refreshed], 'run-plain-review', 1, false, undefined, undefined, undefined, new Set(), [], false, proposals,
  );
  assert.equal(summary.changes[0].requiresAcceptance, true);
  assert.equal(selections[0].selected_total_price, 100.72);
  assert.equal(JSON.parse(selections[0].selected_price_snapshot).pendingAvailabilityChange, undefined);
  assert.deepEqual(await service.applyPendingSelectionChanges(tx, 44, [1], 1), []);
  await assert.rejects(() => service.applyPendingSelectionChanges(tx, 44, [1, 2], 1, proposals), /preview has changed/);
  selections[0].selected_total_price = 101.72;
  await assert.rejects(() => service.applyPendingSelectionChanges(tx, 44, [1], 1, proposals), /preview has changed/);
  assert.equal(selections[0].selected_total_price, 101.72);
  selections[0].selected_total_price = 100.72;
  assert.deepEqual(await service.applyPendingSelectionChanges(tx, 44, [1], 1, proposals), [1]);
  assert.equal(selections[0].selected_total_price, 125.34);
  await assert.rejects(() => service.applyPendingSelectionChanges(tx, 44, [1], 1, proposals), /preview has changed/);
});

test('VSR availability proposes the configured margin once across the exact supplier nights', async () => {
  const { tx, selections, getLastUpdateData } = makeReconciliationTx();
  tx.dvi_global_settings = { findFirst: async () => ({ hotel_margin: 5 }) };
  const service = new HotelAvailabilitySnapshotService(tx, {} as any, {} as any, {} as any) as any;
  const dates = ['2027-01-10', '2027-01-11'];
  const savedSnapshot = {
    provider: 'tbo', hotelName: 'Tea Castle Munnar', roomType: 'Executive Room', mealPlan: 'MAP',
    selectionOrigin: 'AUTO_SELECTED', hotelMarginPercentage: 0, hotelMarginAmount: 0,
    pricePerNight: 8543.11, totalPrice: 8543.11, baseTotalPrice: 8543.11,
    authoritativeStayKey: 'tea-castle-stay', authoritativeParentRouteId: 10,
    authoritativeRouteIds: [10, 11], authoritativeCheckInDate: dates[0], authoritativeCheckOutDate: '2027-01-12',
    nightlyRates: dates.map((date) => ({ date, baseAmount: 8543.11, sellAmount: 8543.11 })),
  };
  Object.assign(selections[0], {
    itinerary_route_date: new Date(dates[0]), selection_origin: 'AUTO_SELECTED', total_no_of_rooms: 2,
    hotel_margin_percentage: 0, selected_price_per_night: 8543.11, selected_total_price: 17086.22,
    total_hotel_cost: 17086.22, selected_price_snapshot: JSON.stringify(savedSnapshot),
  });
  const savedSelection = { ...selections[0] };
  const freshOption = {
    ...savedSnapshot, groupType: 1, itineraryRouteId: 10, date: dates[0],
    checkInDate: dates[0], checkOutDate: '2027-01-12', hotelCode: 'H-1', hotelId: 101,
    rateOptionId: 'rate-1', roomCount: 2, amountIncludesHotelMargin: true,
    tboRoomNightBreakdown: dates.flatMap((date) => [4271.56, 4271.55].map((allInAmount, index) => ({
      date, roomNumber: index + 1, allInAmount, nightTotal: 8543.11,
    }))),
  };
  const proposals = new Map();
  const summary = await service.reconcileSelections(
    tx, 44, [freshOption], 'run-vsr-margin', 1, false, undefined, undefined, undefined, new Set(), [], true, proposals,
  );

  assert.equal(summary.totalChanges, 1);
  assert.equal(summary.changes[0].changeType, 'PRICE_CHANGED');
  assert.equal(summary.changes[0].requiresAcceptance, true);
  assert.equal(summary.changes[0].previous.totalPrice, 17086.22);
  assert.equal(summary.changes[0].current.totalPrice, 17940.53);
  assert.equal(summary.changes[0].priceDelta, 854.31);
  const proposed = proposals.get(1).option;
  assert.equal(proposed.hotelMarginPercentage, 5);
  assert.equal(proposed.hotelMarginAmount, 854.31);
  assert.deepEqual(proposed.nightlyRates.map((night: any) => night.sellAmount), [8970.27, 8970.26]);
  assert.deepEqual(selections[0], savedSelection);
  assert.equal(getLastUpdateData(), null);

  const repriced = await service.pricePendingSelectionOption(tx, savedSelection, proposed);
  assert.equal(repriced.totalPrice, proposed.totalPrice);
  assert.equal(repriced.hotelMarginAmount, proposed.hotelMarginAmount);

  const singleNightSelection = { ...savedSelection, itinerary_route_date: new Date(dates[1]), selected_price_snapshot: '{}' };
  const singleNight = await service.pricePendingSelectionOption(tx, singleNightSelection, freshOption);
  assert.equal(singleNight.totalPrice, 8970.26);
  assert.equal(singleNight.checkInDate, dates[1]);

  // Exercise approval only with the in-memory transaction, then check that the
  // persisted fields use the exact amount already shown in the proposal.
  assert.deepEqual(await service.applyPendingSelectionChanges(tx, 44, [1], 1, proposals), [1]);
  assert.equal(selections[0].selected_total_price, 17940.53);
  assert.equal(selections[0].hotel_margin_rate, 854.31);
  assert.deepEqual(JSON.parse(selections[0].selected_price_snapshot).nightlyRates.map((night: any) => night.marginAmount), [427.16, 427.15]);
});

test('VSR meal fallback previews margin on the exact supplier fare plus meals without changing saved pricing', async () => {
  const { tx, selections, getLastUpdateData } = makeReconciliationTx();
  tx.dvi_global_settings = { findFirst: async () => ({ hotel_margin: 5 }) };
  const service = new HotelAvailabilitySnapshotService(tx, {} as any, {} as any, {} as any) as any;
  const dates = ['2026-12-06', '2026-12-07'];
  const checkOutDate = '2026-12-08';
  const roomFares = [18620.88, 18620.87];
  const savedNights = [21220.88, 21220.87];
  const mealAmount = 2600;
  const savedSnapshot = {
    provider: 'tbo', hotelName: 'Ayur County', roomType: 'Valley Room', mealPlan: 'MAP',
    selectionOrigin: 'AUTO_SELECTED', hotelMarginPercentage: 0, hotelMarginAmount: 0,
    pricePerNight: savedNights[0], totalPrice: savedNights[0], baseTotalPrice: roomFares[0],
    tboMapFallbackApplied: true, tboMapFallbackSourceMealPlan: 'EP', tboMapFallbackTargetMealPlan: 'MAP',
    tboMapFallbackDinnerPerNight: mealAmount, tboMapFallbackDinnerTotal: mealAmount * dates.length,
    authoritativeStayKey: 'ayur-county-stay', authoritativeParentRouteId: 10,
    authoritativeRouteIds: [10, 11], authoritativeCheckInDate: dates[0], authoritativeCheckOutDate: checkOutDate,
    nightlyRates: dates.map((date, index) => ({ date, baseAmount: roomFares[index], sellAmount: savedNights[index] })),
  };
  Object.assign(selections[0], {
    itinerary_route_date: new Date(dates[0]), selection_origin: 'AUTO_SELECTED', total_no_of_rooms: 1,
    hotel_margin_percentage: 0, selected_price_per_night: savedNights[0], selected_total_price: 42441.75,
    total_hotel_cost: 42441.75, selected_price_snapshot: JSON.stringify(savedSnapshot),
  });
  const savedSelection = { ...selections[0] };
  const freshOption = {
    ...savedSnapshot, groupType: 1, itineraryRouteId: 10, date: dates[0],
    checkInDate: dates[0], checkOutDate, hotelCode: 'H-1', hotelId: 101,
    rateOptionId: 'rate-1', roomCount: 1,
    tboRoomNightBreakdown: dates.map((date, index) => ({
      date, roomNumber: 1, allInAmount: roomFares[index], nightTotal: roomFares[index],
      fallbackMealPlanAmount: mealAmount, payableAmount: savedNights[index],
    })),
  };
  const proposals = new Map();
  const summary = await service.reconcileSelections(
    tx, 44, [freshOption], 'run-vsr-meal-margin', 1, false, undefined, undefined, undefined, new Set(), [], true, proposals,
  );

  assert.equal(summary.totalChanges, 1);
  assert.equal(summary.changes[0].changeType, 'PRICE_CHANGED');
  assert.equal(summary.changes[0].requiresAcceptance, true);
  assert.equal(summary.changes[0].previous.totalPrice, 42441.75);
  assert.equal(summary.changes[0].current.totalPrice, 44563.84);
  assert.equal(summary.changes[0].priceDelta, 2122.09);
  const proposed = proposals.get(1).option;
  assert.equal(proposed.baseTotalPrice, 37241.75);
  assert.equal(proposed.totalHotelMealPlanCost, 5200);
  assert.equal(proposed.hotelMarginBaseAmount, 42441.75);
  assert.equal(proposed.hotelMarginPercentage, 5);
  assert.equal(proposed.hotelMarginAmount, 2122.09);
  assert.deepEqual(proposed.nightlyRates.map((night: any) => night.sellAmount), [22281.93, 22281.91]);
  assert.deepEqual(selections[0], savedSelection);
  assert.equal(getLastUpdateData(), null);

  const repriced = await service.pricePendingSelectionOption(tx, savedSelection, proposed);
  assert.deepEqual(repriced.nightlyRates, proposed.nightlyRates);
  assert.equal(repriced.totalPrice, proposed.totalPrice);

  const singleNightSelection = { ...savedSelection, itinerary_route_date: new Date(dates[1]), selected_price_snapshot: '{}' };
  const singleNight = await service.pricePendingSelectionOption(tx, singleNightSelection, freshOption);
  assert.equal(singleNight.totalPrice, 22281.91);
  assert.equal(singleNight.tboMapFallbackDinnerTotal, mealAmount);

  assert.deepEqual(await service.applyPendingSelectionChanges(tx, 44, [1], 1, proposals), [1]);
  assert.equal(selections[0].selected_total_price, 44563.84);
  assert.equal(selections[0].hotel_margin_rate, 2122.09);
  assert.equal(selections[0].total_hotel_meal_plan_cost, 5200);
  const repeat = await service.reconcileSelections(
    tx, 44, [freshOption], 'run-vsr-meal-margin-repeat', 1, false, undefined, undefined, undefined, new Set(), [], true, new Map(),
  );
  assert.equal(repeat.totalChanges, 0);
});

test('VSR meal fallback compares a legacy single night with its saved meals already included', async () => {
  const { tx, selections, getLastUpdateData } = makeReconciliationTx();
  tx.dvi_global_settings = { findFirst: async () => ({ hotel_margin: 5 }) };
  const service = new HotelAvailabilitySnapshotService(tx, {} as any, {} as any, {} as any) as any;
  const date = '2026-12-09';
  const savedSnapshot = {
    provider: 'tbo', hotelName: 'The Lake Resort by Maat Hotels', roomType: 'Deluxe Room', mealPlan: 'MAP',
    selectionOrigin: 'AUTO_SELECTED', hotelMarginPercentage: 0, baseTotalPrice: 3091.17,
    pricePerNight: 3091.17, totalPrice: 3091.17,
    tboMapFallbackApplied: true, tboMapFallbackDinnerPerNight: 2600, tboMapFallbackDinnerTotal: 2600,
  };
  Object.assign(selections[0], {
    itinerary_route_date: new Date(date), selection_origin: 'AUTO_SELECTED', total_no_of_rooms: 1,
    hotel_margin_percentage: 0, selected_price_per_night: 3091.17, selected_total_price: 3091.17,
    total_hotel_cost: 3091.17, selected_price_snapshot: JSON.stringify(savedSnapshot),
  });
  const freshOption = {
    ...savedSnapshot, groupType: 1, itineraryRouteId: 10, date, hotelCode: 'H-1', hotelId: 101,
    rateOptionId: 'rate-1', roomCount: 1,
    tboRoomNightBreakdown: [{ date, roomNumber: 1, allInAmount: 3091.17, nightTotal: 3091.17 }],
  };
  const summary = await service.reconcileSelections(
    tx, 44, [freshOption], 'run-vsr-single-meal-margin', 1, false, undefined, undefined, undefined, new Set(), [], true, new Map(),
  );
  assert.equal(summary.totalChanges, 1);
  assert.equal(summary.changes[0].previous.totalPrice, 5691.17);
  assert.equal(summary.changes[0].current.totalPrice, 5975.73);
  assert.equal(summary.changes[0].priceDelta, 284.56);
  assert.equal(getLastUpdateData(), null);
});

test('unavailable exact USER_SELECTED rate is preserved and reports the fresh same-hotel proposal', async () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, unusedOfflineCatalog, unusedPersistedHotelDetails);
  const { tx, selections } = makeReconciliationTx();
  const refreshed: any = {
    groupType: 1,
    itineraryRouteId: 10,
    date: '2026-07-28',
    provider: 'tbo',
    hotelCode: 'H-1',
    hotelId: 101,
    hotelName: 'Stable Hotel',
    roomType: 'Deluxe',
    mealPlan: 'CP',
    pricePerNight: 125,
    totalStayPrice: 125,
    rateOptionId: 'rate-2',
    searchReference: 'search-reference-2',
    roomId: 'room-1',
    rateId: 'rate-2',
  };
  refreshed.optionKey = hotelOptionKey(refreshed);

  const summary = await (service as any).reconcileSelections(tx, 44, [refreshed], 'run-rate-change', 1);

  assert.equal(summary.hasChanges, true);
  assert.equal(summary.totalChanges, 1);
  assert.equal(summary.changes.some((change: any) => change.changeType === 'SELECTION_UNAVAILABLE'), true);
  assert.equal(summary.changes.some((change: any) => change.previous?.hotelName === 'Stable Hotel' && change.current?.hotelName === 'Stable Hotel'), true);
  assert.equal(selections[0].selected_total_price, 100);
  assert.equal(selectionOriginFromRow(selections[0]), 'USER_SELECTED');
});

test('authoritative identity treats CP and Continental Plan as the same meal plan', () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const identity = {
    provider: 'axisrooms', canonicalHotelId: 232, providerHotelCode: 'AX_DVI_HOTEL_232',
    rateOptionId: 'axisrooms:232:605:CP_PLAN:2026-09-06',
    mealPlan: 'CONTINENTAL PLAN',
  };

  assert.equal((service as any).autoSelectionIdentityMatches({
    provider: 'axisrooms', hotelId: 232, hotelCode: 'AX_DVI_HOTEL_232',
    rateOptionId: 'axisrooms:232:605:CP_PLAN:2026-09-06', mealPlan: 'CP',
  }, identity), true);
  assert.equal(autoSelectionIdentityMatches({
    provider: 'axisrooms', hotelId: 232, hotelCode: 'AX_DVI_HOTEL_232',
    rateOptionId: 'axisrooms:232:605:CP_PLAN:2026-09-06', mealPlan: 'CP',
  }, identity), true);
});

test('unavailable USER_SELECTED hotel is not replaced automatically', async () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, unusedOfflineCatalog, unusedPersistedHotelDetails);
  const { tx, selections } = makeReconciliationTx();
  const nearest: any = {
    groupType: 1,
    itineraryRouteId: 10,
    date: '2026-07-28',
    provider: 'tbo',
    hotelCode: 'H-2',
    hotelId: 202,
    hotelName: 'Nearest Hotel',
    roomType: 'Deluxe',
    mealPlan: 'CP',
    pricePerNight: 110,
    totalStayPrice: 110,
    rateOptionId: 'rate-near',
    searchReference: 'search-near',
    isBookable: true,
    isSelectable: true,
  };
  nearest.optionKey = hotelOptionKey(nearest);
  const farther: any = { ...nearest, hotelCode: 'H-3', hotelId: 303, hotelName: 'Farther Hotel', totalStayPrice: 160, pricePerNight: 160 };
  farther.optionKey = hotelOptionKey(farther);

  const summary = await (service as any).reconcileSelections(tx, 44, [nearest, farther], 'run-unavailable', 1);

  assert.equal(summary.changes.some((change: any) => change.changeType === 'SELECTION_UNAVAILABLE'), true);
  assert.equal(selections[0].hotel_id, 101);
  assert.equal(selections[0].hotel_code, 'H-1');
  assert.equal(selectionOriginFromRow(selections[0]), 'USER_SELECTED');

  const repeated = await (service as any).reconcileSelections(tx, 44, [nearest, farther], 'run-unavailable-2', 1);
  assert.equal(repeated.hasChanges, false);
  assert.equal(repeated.totalChanges, 0);
});

test('provider failure preserves the selection as unknown instead of treating it as sold out', async () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, unusedOfflineCatalog, unusedPersistedHotelDetails);
  const { tx, selections } = makeReconciliationTx();
  selections[0].selected_price_snapshot = JSON.stringify({
    selectionOrigin: 'AUTO_SELECTED',
    hotelName: 'Saved TBO Hotel',
    totalPrice: 100,
  });

  const summary = await (service as any).reconcileSelections(
    tx,
    44,
    [{
      groupType: 1,
      itineraryRouteId: 10,
      date: '2026-07-28',
      provider: 'axisrooms',
      hotelId: 202,
      hotelCode: 'AX-202',
      hotelName: 'Other Available Hotel',
      totalStayPrice: 90,
      isBookable: true,
      isSelectable: true,
    }],
    'run-provider-failed',
    1,
    false,
    undefined,
    undefined,
    undefined,
    new Set(['tbo']),
  );

  assert.equal(summary.hasChanges, false);
  assert.equal(selections[0].hotel_provider, 'tbo');
  assert.equal(selections[0].hotel_id, 101);
  const snapshot = JSON.parse(selections[0].selected_price_snapshot);
  assert.equal(snapshot.availabilityStatus, 'UNKNOWN');
  assert.match(snapshot.availabilityMessage, /could not be verified/i);
});

test('initial availability creates one canonical auto-selection per missing stay/group', async () => {
  const createdSelections: any[] = [];
  const createdRooms: any[] = [];
  const tx: any = {
    dvi_itinerary_plan_hotel_details: {
      findMany: async () => [],
      create: async ({ data }: any) => {
        const row = {
          ...data,
          itinerary_plan_hotel_details_ID: 501,
          itinerary_plan_id: 44,
          hotel_required: 1,
        };
        createdSelections.push(row);
        return row;
      },
    },
    dvi_itinerary_plan_hotel_room_details: {
      findMany: async () => [],
      create: async ({ data }: any) => {
        createdRooms.push(data);
        return data;
      },
    },
  };
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, unusedOfflineCatalog, unusedPersistedHotelDetails);

  await (service as any).ensureAutoSelections(tx, 44, [{
    itineraryRouteId: 10,
    groupType: 1,
    date: '2026-07-28',
    provider: 'tbo',
    hotelId: 987,
    hotelCode: 'PROVIDER-HOTEL-987',
    hotelName: 'Auto Hotel',
    roomId: 'room-1',
    rateId: 'rate-1',
    rateOptionId: 'rate-1',
    totalHotelCost: 1200,
    totalHotelTaxAmount: 120,
    isBookable: true,
    isSelectable: true,
  }], 'hotel-run-1', 7);

  assert.equal(createdSelections.length, 1);
  assert.equal(createdSelections[0].hotel_id, 987);
  assert.equal(createdSelections[0].hotel_code, 'PROVIDER-HOTEL-987');
  assert.equal(createdSelections[0].selected_price_snapshot.includes('AUTO_SELECTED'), true);
  assert.equal(createdRooms.length, 1);
  assert.equal(createdRooms[0].hotel_id, 987);
  assert.equal(createdRooms[0].room_id, 0);
});

test('materializes a missing recommendation group from the nearest valid prior group', async () => {
  const createdSelections: any[] = [];
  const retiredSelections: any[] = [];
  const tx: any = {
    dvi_itinerary_plan_details: {
      findUnique: async () => ({ preferred_room_count: 1, total_adult: 2 }),
    },
    dvi_itinerary_plan_hotel_details: {
      findMany: async ({ where }: any) => where?.selection_origin === 'USER_REMOVED'
        ? []
        : [{
            itinerary_plan_hotel_details_ID: 599,
            itinerary_route_id: 24868,
            itinerary_route_date: '2026-12-21',
            group_type: 3,
            hotel_id: 303,
            hotel_code: 'TBO-303',
            hotel_provider: 'tbo',
            selected_total_price: 0,
            total_hotel_cost: 0,
            selection_origin: 'AUTO_SELECTED',
            selected_price_snapshot: JSON.stringify({
              totalPrice: 0,
              availabilityStatus: 'UNAVAILABLE',
              isSelectable: false,
              selectionOrigin: 'AUTO_SELECTED',
            }),
          }],
      update: async ({ where }: any) => {
        retiredSelections.push(where);
        return {};
      },
      create: async ({ data }: any) => {
        createdSelections.push(data);
        return { ...data, itinerary_plan_hotel_details_ID: 600 + createdSelections.length };
      },
    },
    dvi_itinerary_plan_hotel_room_details: {
      findMany: async () => [],
      create: async ({ data }: any) => data,
    },
  };
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, unusedOfflineCatalog, unusedPersistedHotelDetails);
  const makeOption = (groupType: number, hotelId: number, totalHotelCost: number, overrides: any = {}) => {
    const option: any = {
      itineraryRouteId: 24868,
      groupType,
      date: '2026-12-21',
      provider: 'tbo',
      hotelId,
      hotelCode: `TBO-${hotelId}`,
      hotelName: `Cochin Hotel ${hotelId}`,
      roomType: 'Deluxe Room',
      mealPlan: 'MAP',
      rateOptionId: `rate-${hotelId}`,
      totalHotelCost,
      pricePerNight: totalHotelCost,
      isBookable: true,
      isSelectable: true,
      authoritativeRecommendation: true,
      autoSelectionCandidate: true,
      ...overrides,
    };
    option.autoSelectionIdentity = {
      provider: 'tbo',
      canonicalHotelId: hotelId,
      providerHotelCode: `TBO-${hotelId}`,
      rateOptionId: `rate-${hotelId}`,
      mealPlan: 'MAP',
    };
    return option;
  };

  await (service as any).ensureAutoSelections(tx, 44, [
    makeOption(1, 101, 1000),
    makeOption(2, 202, 2000),
    makeOption(3, 303, 0, { isSelectable: false }),
    makeOption(4, 404, 4000),
  ], 'group-fallback-run', 7);

  const group3 = createdSelections.find((row) => row.group_type === 3);
  assert.ok(group3, 'Group 3 should receive an automatic hotel');
  assert.equal(group3.hotel_id, 202);
  assert.equal(group3.hotel_provider, 'tbo');
  assert.equal(JSON.parse(group3.selected_price_snapshot).autoSelectionFallbackFromGroup, 2);
  assert.deepEqual(retiredSelections, [{ itinerary_plan_hotel_details_ID: 599 }]);
});

test('does not materialize a fallback for a user-removed recommendation group', async () => {
  const createdSelections: any[] = [];
  const tx: any = {
    dvi_itinerary_plan_details: {
      findUnique: async () => ({ preferred_room_count: 1, total_adult: 2 }),
    },
    dvi_itinerary_plan_hotel_details: {
      findMany: async ({ where }: any) => where?.selection_origin === 'USER_REMOVED'
        ? [{ itinerary_route_id: 24868, group_type: 3, selected_price_snapshot: null }]
        : [],
      create: async ({ data }: any) => {
        createdSelections.push(data);
        return { ...data, itinerary_plan_hotel_details_ID: 700 + createdSelections.length };
      },
    },
    dvi_itinerary_plan_hotel_room_details: {
      findMany: async () => [],
      create: async ({ data }: any) => data,
    },
  };
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, unusedOfflineCatalog, unusedPersistedHotelDetails);
  const makeOption = (groupType: number, hotelId: number) => ({
    itineraryRouteId: 24868,
    groupType,
    date: '2026-12-21',
    provider: 'tbo',
    hotelId,
    hotelCode: `TBO-${hotelId}`,
    hotelName: `Cochin Hotel ${hotelId}`,
    mealPlan: 'MAP',
    rateOptionId: `rate-${hotelId}`,
    totalHotelCost: 1000,
    pricePerNight: 1000,
    isBookable: true,
    isSelectable: true,
    authoritativeRecommendation: true,
    autoSelectionCandidate: true,
    autoSelectionIdentity: {
      provider: 'tbo',
      canonicalHotelId: hotelId,
      providerHotelCode: `TBO-${hotelId}`,
      rateOptionId: `rate-${hotelId}`,
      mealPlan: 'MAP',
    },
  });

  await (service as any).ensureAutoSelections(tx, 44, [makeOption(2, 202)], 'removed-group-run', 7);

  assert.equal(createdSelections.some((row) => row.group_type === 3), false);
});

test('uses Group 1 when Group 2 has no usable authoritative hotel', async () => {
  const createdSelections: any[] = [];
  const tx: any = {
    dvi_itinerary_plan_details: {
      findUnique: async () => ({ preferred_room_count: 1, total_adult: 2 }),
    },
    dvi_itinerary_plan_hotel_details: {
      findMany: async () => [],
      create: async ({ data }: any) => {
        createdSelections.push(data);
        return { ...data, itinerary_plan_hotel_details_ID: 800 + createdSelections.length };
      },
    },
    dvi_itinerary_plan_hotel_room_details: {
      findMany: async () => [],
      create: async ({ data }: any) => data,
    },
  };
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const groupOne: any = {
    itineraryRouteId: 24868,
    groupType: 1,
    date: '2026-12-21',
    provider: 'tbo',
    hotelId: 101,
    hotelCode: 'TBO-101',
    hotelName: 'Cochin Hotel 101',
    mealPlan: 'MAP',
    rateOptionId: 'rate-101',
    totalHotelCost: 1000,
    pricePerNight: 1000,
    isBookable: true,
    isSelectable: true,
    authoritativeRecommendation: true,
    autoSelectionCandidate: true,
    autoSelectionIdentity: {
      provider: 'tbo', canonicalHotelId: 101,
      providerHotelCode: 'TBO-101', rateOptionId: 'rate-101', mealPlan: 'MAP',
    },
  };
  const unusableGroupTwo = {
    ...groupOne,
    groupType: 2,
    hotelId: 202,
    hotelCode: 'TBO-202',
    hotelName: 'Cochin Hotel 202',
    rateOptionId: 'rate-202',
    totalHotelCost: 0,
    pricePerNight: 0,
    isSelectable: false,
    autoSelectionIdentity: {
      ...groupOne.autoSelectionIdentity,
      canonicalHotelId: 202,
      providerHotelCode: 'TBO-202',
      rateOptionId: 'rate-202',
    },
  };

  await (service as any).ensureAutoSelections(tx, 44, [groupOne, unusableGroupTwo], 'group-two-fallback-run', 7);

  const groupTwo = createdSelections.find((row) => row.group_type === 2);
  assert.ok(groupTwo, 'Group 2 should receive the Group 1 fallback');
  assert.equal(groupTwo.hotel_id, 101);
  assert.equal(JSON.parse(groupTwo.selected_price_snapshot).autoSelectionFallbackFromGroup, 1);
});

test('authoritative normal hotel is not discarded by an unrelated houseboat in the same stay bucket', async () => {
  const createdSelections: any[] = [];
  const tx: any = {
    dvi_itinerary_plan_details: {
      findUnique: async () => ({ preferred_room_count: 1, total_adult: 2 }),
    },
    dvi_itinerary_plan_hotel_details: {
      findMany: async ({ where }: any) => where?.selection_origin === 'USER_REMOVED' ? [] : [],
      create: async ({ data }: any) => {
        createdSelections.push(data);
        return data;
      },
    },
    dvi_itinerary_plan_hotel_room_details: {
      findMany: async () => [],
      create: async ({ data }: any) => data,
    },
  };
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, unusedOfflineCatalog, unusedPersistedHotelDetails);
  const normalHotel: any = {
    itineraryRouteId: 24804,
    groupType: 1,
    date: '2026-12-29',
    destination: 'Alleppey',
    provider: 'tbo',
    hotelId: 801,
    hotelCode: 'NORMAL-801',
    providerHotelCode: 'NORMAL-801',
    hotelName: 'Alleppey Lakeside Hotel',
    roomType: 'Deluxe Room',
    mealPlan: 'CP',
    rateOptionId: 'normal-cp-801',
    totalHotelCost: 12000,
    pricePerNight: 12000,
    isBookable: true,
    isSelectable: true,
    authoritativeRecommendation: true,
    autoSelectionCandidate: true,
  };
  normalHotel.autoSelectionIdentity = {
    provider: 'tbo',
    canonicalHotelId: 801,
    providerHotelCode: 'NORMAL-801',
    rateOptionId: 'normal-cp-801',
    mealPlan: 'CP',
  };
  const houseboat = {
    ...normalHotel,
    hotelId: 802,
    hotelCode: 'HOUSEBOAT-802',
    providerHotelCode: 'HOUSEBOAT-802',
    hotelName: 'Alleppey Houseboat',
    rateOptionId: 'houseboat-ap-802',
    mealPlan: 'AP',
    hotelCategoryName: 'Houseboat',
    canonicalHotelId: 802,
    authoritativeRecommendation: false,
    autoSelectionCandidate: false,
    autoSelectionIdentity: undefined,
  };

  await (service as any).ensureAutoSelections(
    tx,
    44,
    [normalHotel, houseboat],
    'universal-category-run',
    7,
  );

  assert.equal(createdSelections.length, 1);
  assert.equal(createdSelections[0].hotel_id, 801);
  assert.equal(createdSelections[0].hotel_provider, 'tbo');
});

test('empty persisted placeholder does not reserve an authoritative recommendation key', async () => {
  const createdSelections: any[] = [];
  const tx: any = {
    dvi_itinerary_plan_details: {
      findUnique: async () => ({ preferred_room_count: 2, total_adult: 5 }),
    },
    dvi_itinerary_plan_hotel_details: {
      findMany: async ({ where }: any) => where?.selection_origin === 'USER_REMOVED'
        ? []
        : [{ itinerary_plan_hotel_details_ID: 21918, itinerary_route_id: 11326,
            itinerary_route_date: '2026-09-03', group_type: 2, hotel_id: 0, hotel_code: null,
            hotel_provider: null, selected_price_snapshot: null }],
      create: async ({ data }: any) => { createdSelections.push(data); return { ...data, itinerary_plan_hotel_details_ID: 21919 }; },
    },
    dvi_itinerary_plan_hotel_room_details: { findMany: async () => [], create: async ({ data }: any) => data },
  };
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const option: any = {
    itineraryRouteId: 11326, groupType: 2, date: '2026-09-03', provider: 'staah',
    hotelId: 232, hotelCode: 'STAAH-232', hotelName: 'STAAH TEST HOTEL PROD',
    roomType: 'Garden Cottage', mealPlan: 'CP', rateOptionId: 'rate-2026-09-03',
    totalHotelCost: 20034, pricePerNight: 20034, isBookable: true, isSelectable: true,
    authoritativeRecommendation: true, autoSelectionCandidate: true,
    authoritativeParentRouteId: 11326, authoritativeRouteIds: [11326, 11327],
    authoritativeCheckInDate: '2026-09-03', authoritativeCheckOutDate: '2026-09-05',
  };
  option.autoSelectionIdentity = { provider: 'staah', canonicalHotelId: 232,
    providerHotelCode: 'STAAH-232', rateOptionId: 'rate-2026-09-03', mealPlan: 'CP' };

  await (service as any).ensureAutoSelections(tx, 44, [option], 'placeholder-run', 7);

  assert.equal(createdSelections.length, 1);
  assert.equal(createdSelections[0].hotel_id, 232);
  assert.equal(createdSelections[0].group_type, 2);
});

test('legacy hotel-engine rows do not block a fresh automatic selection', async () => {
  const createdSelections: any[] = [];
  const retiredSelections: any[] = [];
  const tx: any = {
    dvi_itinerary_plan_details: {
      findUnique: async () => ({ preferred_room_count: 1, total_adult: 2 }),
    },
    dvi_itinerary_plan_hotel_details: {
      findMany: async ({ where }: any) => where?.selection_origin === 'USER_REMOVED'
        ? []
        : [{
            itinerary_plan_hotel_details_ID: 21920,
            itinerary_route_id: 24803,
            itinerary_route_date: '2026-12-28',
            group_type: 1,
            hotel_id: 45355,
            hotel_code: null,
            hotel_provider: null,
            selection_origin: null,
            selected_price_snapshot: null,
          }],
      update: async ({ where, data }: any) => { retiredSelections.push({ where, data }); },
      create: async ({ data }: any) => {
        createdSelections.push(data);
        return { ...data, itinerary_plan_hotel_details_ID: 21921 };
      },
    },
    dvi_itinerary_plan_hotel_room_details: {
      findMany: async () => [],
      create: async ({ data }: any) => data,
      updateMany: async () => ({}),
    },
  };
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);

  await (service as any).ensureAutoSelections(tx, 44, [{
    itineraryRouteId: 24803,
    groupType: 1,
    date: '2026-12-28',
    provider: 'axisrooms',
    hotelId: 234,
    hotelCode: '234',
    providerHotelCode: 'AX_DVI_HOTEL_234',
    hotelName: 'THE PATIO',
    roomType: 'Deluxe Room',
    mealPlan: 'CP',
    rateOptionId: 'axisrooms:234:616:616|CP_PLAN:2026-12-28',
    totalHotelCost: 24840,
    pricePerNight: 24840,
    isBookable: true,
    isSelectable: true,
    authoritativeRecommendation: true,
    autoSelectionCandidate: true,
    autoSelectionIdentity: {
      provider: 'axisrooms',
      canonicalHotelId: 234,
      providerHotelCode: 'AX_DVI_HOTEL_234',
      rateOptionId: 'axisrooms:234:616:616|CP_PLAN:2026-12-28',
      mealPlan: 'CP',
    },
  }], 'legacy-placeholder-run', 7);

  assert.equal(retiredSelections.length, 1);
  assert.equal(retiredSelections[0].where.itinerary_plan_hotel_details_ID, 21920);
  assert.equal(retiredSelections[0].data.deleted, 1);
  assert.equal(createdSelections.length, 1);
  assert.equal(createdSelections[0].hotel_id, 234);
  assert.equal(createdSelections[0].hotel_provider, 'axisrooms');
  assert.equal(createdSelections[0].group_type, 1);
});

test('explicit legacy USER_SELECTED rows remain protected from automatic replacement', async () => {
  const createdSelections: any[] = [];
  const tx: any = {
    dvi_itinerary_plan_details: { findUnique: async () => ({ preferred_room_count: 1, total_adult: 2 }) },
    dvi_itinerary_plan_hotel_details: {
      findMany: async ({ where }: any) => where?.selection_origin === 'USER_REMOVED'
        ? []
        : [{
            itinerary_plan_hotel_details_ID: 21922,
            itinerary_route_id: 24803,
            itinerary_route_date: '2026-12-28',
            group_type: 1,
            hotel_id: 45355,
            hotel_code: null,
            hotel_provider: null,
            selection_origin: 'USER_SELECTED',
            selected_price_snapshot: null,
          }],
      create: async ({ data }: any) => { createdSelections.push(data); return data; },
    },
    dvi_itinerary_plan_hotel_room_details: { findMany: async () => [], create: async ({ data }: any) => data },
  };
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);

  await (service as any).ensureAutoSelections(tx, 44, [{
    itineraryRouteId: 24803,
    groupType: 1,
    date: '2026-12-28',
    provider: 'axisrooms',
    hotelId: 234,
    hotelCode: '234',
    hotelName: 'THE PATIO',
    mealPlan: 'CP',
    rateOptionId: 'axisrooms:234:cp',
    totalHotelCost: 24840,
    isBookable: true,
    isSelectable: true,
  }], 'protected-legacy-run', 7);

  assert.equal(createdSelections.length, 0);
});

test('initial availability persists the authoritative offline category selection even when live inventory exists', async () => {
  const createdSelections: any[] = [];
  const tx: any = {
    dvi_itinerary_plan_hotel_details: {
      findMany: async () => [],
      create: async ({ data }: any) => {
        createdSelections.push(data);
        return { ...data, itinerary_plan_hotel_details_ID: 511 };
      },
    },
    dvi_itinerary_plan_hotel_room_details: {
      findMany: async () => [],
      create: async ({ data }: any) => data,
      updateMany: async () => ({}),
    },
  };
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const authoritativeOffline = {
    itineraryRouteId: 10,
    groupType: 2,
    date: '2026-07-28',
    provider: 'offline',
    hotelId: 232,
    hotelCode: 'OFFLINE-232',
    hotelName: 'Exact Category Hotel',
    rateOptionId: 'offline-232-cp',
    mealPlan: 'CP',
    totalHotelCost: 1200,
    isBookable: true,
    isSelectable: true,
    authoritativeRecommendation: true,
    autoSelectionCandidate: true,
  };
  Object.assign(authoritativeOffline, { autoSelectionIdentity: {
    provider: 'offline', canonicalHotelId: 232, providerHotelCode: 'OFFLINE-232',
    rateOptionId: 'offline-232-cp', mealPlan: 'CONTINENTAL PLAN',
  } });

  await (service as any).ensureAutoSelections(tx, 44, [authoritativeOffline, {
    itineraryRouteId: 10,
    groupType: 2,
    date: '2026-07-28',
    provider: 'axisrooms',
    hotelId: 563,
    hotelCode: 'AX-563',
    hotelName: 'Higher Category Live Hotel',
    rateOptionId: 'axis-563-cp',
    mealPlan: 'CP',
    totalHotelCost: 1800,
    isBookable: true,
    isSelectable: true,
  }], 'authoritative-offline-run', 7, false, undefined, 'CP');

  assert.equal(createdSelections.length, 1);
  assert.equal(createdSelections[0].hotel_provider, 'offline');
  assert.equal(createdSelections[0].hotel_id, 232);
});

test('persists authoritative offline selections used to fill later recommendation groups', async () => {
  const createdSelections: any[] = [];
  const tx: any = {
    dvi_itinerary_plan_hotel_details: {
      findMany: async () => [],
      create: async ({ data }: any) => {
        createdSelections.push(data);
        return { ...data, itinerary_plan_hotel_details_ID: 512 + createdSelections.length };
      },
    },
    dvi_itinerary_plan_hotel_room_details: {
      findMany: async () => [],
      create: async ({ data }: any) => data,
      updateMany: async () => ({}),
    },
  };
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const rows = [
    { groupType: 1, provider: 'tbo', hotelId: 801, hotelCode: 'LIVE-801', hotelName: 'Live Hotel A' },
    { groupType: 2, provider: 'axisrooms', hotelId: 802, hotelCode: 'LIVE-802', hotelName: 'Live Hotel B' },
    { groupType: 3, provider: 'offline', hotelId: 803, hotelCode: 'OFFLINE-803', hotelName: 'Offline Hotel C' },
    { groupType: 4, provider: 'offline', hotelId: 804, hotelCode: 'OFFLINE-804', hotelName: 'Offline Hotel D' },
  ].map((row) => ({
    itineraryRouteId: 10,
    date: '2026-07-28',
    mealPlan: 'CP',
    totalHotelCost: 1200,
    isBookable: true,
    isSelectable: true,
    authoritativeRecommendation: true,
    autoSelectionCandidate: true,
    autoSelectionIdentity: {
      provider: row.provider,
      canonicalHotelId: row.hotelId,
      providerHotelCode: row.hotelCode,
      rateOptionId: `${row.provider}-${row.hotelId}-cp`,
      mealPlan: 'CP',
    },
    rateOptionId: `${row.provider}-${row.hotelId}-cp`,
    ...row,
  }));

  await (service as any).ensureAutoSelections(
    tx,
    44,
    rows,
    'authoritative-live-then-offline-run',
    7,
    true,
    undefined,
    'CP',
  );

  assert.deepEqual(
    createdSelections.map((selection) => [selection.group_type, selection.hotel_provider, selection.hotel_id]),
    [[1, 'tbo', 801], [2, 'axisrooms', 802], [3, 'offline', 803], [4, 'offline', 804]],
  );
});

test('MAP fallback auto-selects live CP without relabelling it as MAP', async () => {
  const createdSelections: any[] = [];
  const tx: any = {
    dvi_itinerary_plan_hotel_details: {
      findMany: async () => [],
      create: async ({ data }: any) => {
        createdSelections.push(data);
        return { ...data, itinerary_plan_hotel_details_ID: 502 };
      },
    },
    dvi_itinerary_plan_hotel_room_details: {
      findMany: async () => [],
      create: async ({ data }: any) => data,
    },
  };
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, unusedOfflineCatalog, unusedPersistedHotelDetails);

  await (service as any).ensureAutoSelections(tx, 44, [{
    itineraryRouteId: 10,
    groupType: 2,
    date: '2026-07-28',
    provider: 'tbo',
    hotelId: 988,
    hotelCode: 'PROVIDER-HOTEL-988',
    hotelName: 'Group Two Hotel',
    mealPlan: 'CP',
    roomId: 'room-2',
    rateId: 'rate-2',
    rateOptionId: 'rate-2',
    totalHotelCost: 1300,
    isBookable: true,
    isSelectable: true,
  }], 'hotel-run-meal-fallback', 7, false, undefined, 'MAP');

  assert.equal(createdSelections.length, 1);
  const snapshot = JSON.parse(createdSelections[0].selected_price_snapshot);
  assert.equal(snapshot.mealPlan, 'CP');
  assert.equal(snapshot.selectionOrigin, 'AUTO_SELECTED');
});

test('Reset saves each VSR MAP night with one dinner supplement and one margin', async () => {
  const created: any[] = [];
  const tx: any = {
    dvi_itinerary_plan_details: { findUnique: async () => ({ preferred_room_count: 2, total_adult: 5 }) },
    dvi_global_settings: { findFirst: async () => ({ hotel_margin: 5 }) },
    dvi_itinerary_plan_hotel_details: {
      findMany: async () => [],
      create: async ({ data }: any) => {
        created.push(data);
        return { ...data, itinerary_plan_hotel_details_ID: 502 };
      },
    },
    dvi_itinerary_plan_hotel_room_details: {
      findMany: async () => [],
      create: async ({ data }: any) => data,
    },
  };
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, unusedOfflineCatalog, unusedPersistedHotelDetails);
  const dates = ['2027-01-10', '2027-01-11'];
  await (service as any).ensureAutoSelections(tx, 12235, [{
    itineraryRouteId: 26685, groupType: 4, date: dates[0],
    provider: 'tbo', hotelCode: '1089764', hotelName: 'Tea Castle Munnar',
    roomType: 'Executive Room', rateOptionId: 'test-map', mealPlan: 'MAP',
    isBookable: true, isSelectable: true,
    authoritativeStayKey: 'test-stay', authoritativeParentRouteId: 26685,
    authoritativeRouteIds: [26685, 26686],
    authoritativeCheckInDate: dates[0], authoritativeCheckOutDate: '2027-01-12',
    baseTotalPrice: 7448.42, pricePerNight: 11948.42,
    tboMapFallbackApplied: true, tboMapFallbackSourceMealPlan: 'CP',
    tboMapFallbackDinnerPerNight: 4500, tboMapFallbackDinnerTotal: 9000,
    nightlyRates: dates.map(date => ({ date, baseAmount: 7448.42, sellAmount: 11948.42 })),
    tboRoomNightBreakdown: dates.flatMap(date => [1, 2].map(roomNumber => ({
      date, roomNumber, allInAmount: 3724.21, nightTotal: 7448.42,
    }))),
  }], 'reset-run', 7, false, undefined, 'MAP');

  assert.equal(created.length, 1);
  assert.equal(created[0].selected_price_per_night, 12545.84);
  assert.equal(created[0].selected_total_price, 25091.68);
  assert.equal(created[0].hotel_dinner_cost, 9000);
  assert.equal(created[0].hotel_margin_rate, 1194.84);
  const snapshot = JSON.parse(created[0].selected_price_snapshot);
  assert.deepEqual(snapshot.nightlyRates.map((night: any) => [
    night.sellAmount, night.tboMapFallbackDinnerPerNight, night.marginAmount,
  ]), [[12545.84, 4500, 597.42], [12545.84, 4500, 597.42]]);
});

test('MAP fallback auto-selects EP when CP is unavailable without relabelling it as MAP', async () => {
  const createdSelections: any[] = [];
  const tx: any = {
    dvi_itinerary_plan_hotel_details: {
      findMany: async () => [],
      create: async ({ data }: any) => {
        createdSelections.push(data);
        return { ...data, itinerary_plan_hotel_details_ID: 505 };
      },
    },
    dvi_itinerary_plan_hotel_room_details: {
      findMany: async () => [],
      create: async ({ data }: any) => data,
    },
  };
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, unusedOfflineCatalog, unusedPersistedHotelDetails);

  await (service as any).ensureAutoSelections(tx, 44, [{
    itineraryRouteId: 10,
    groupType: 2,
    date: '2026-07-28',
    provider: 'tbo',
    hotelId: 989,
    hotelCode: 'PROVIDER-HOTEL-989',
    hotelName: 'Group Two EP Hotel',
    mealPlan: 'EP',
    roomId: 'room-ep',
    rateId: 'rate-ep',
    rateOptionId: 'rate-ep',
    totalHotelCost: 1200,
    isBookable: true,
    isSelectable: true,
  }], 'hotel-run-meal-ep-fallback', 7, false, undefined, 'MAP');

  assert.equal(createdSelections.length, 1);
  const snapshot = JSON.parse(createdSelections[0].selected_price_snapshot);
  assert.equal(snapshot.mealPlan, 'EP');
  assert.equal(snapshot.selectionOrigin, 'AUTO_SELECTED');
});

test('an explicitly auto-selected offline snapshot remains automatic', () => {
  assert.equal(selectionOriginFromRow({ selection_origin: 'AUTO_SELECTED' }), 'AUTO_SELECTED');
  assert.equal(selectionOriginFromRow({ selection_origin: 'USER_SELECTED' }), 'USER_SELECTED');
  assert.equal(selectionOriginFromRow({
    hotel_provider: 'offline',
    selected_price_snapshot: JSON.stringify({ selectionOrigin: 'AUTO_SELECTED' }),
  }), 'AUTO_SELECTED');
  assert.equal(selectionOriginFromRow({
    hotel_provider: 'offline',
    selected_price_snapshot: JSON.stringify({ selectionOrigin: 'USER_SELECTED' }),
  }), 'USER_SELECTED');
  assert.equal(selectionOriginFromRow({
    hotel_provider: 'offline',
    hotel_booking_mode: 'OFFLINE_MANUAL',
    price_source: 'OFFLINE_DB',
  }), 'AUTO_SELECTED');
  assert.equal(selectionOriginFromRow({
    hotel_provider: 'offline',
    hotel_booking_mode: 'MANUAL_APPROVAL',
    price_source: 'DATABASE',
  }), 'USER_SELECTED');
});

test('auto-selection falls back to CP without relabelling it when MAP has no priced option', async () => {
  const createdSelections: any[] = [];
  const createdRooms: any[] = [];
  const tx: any = {
    dvi_itinerary_plan_hotel_details: {
      findMany: async () => [],
      create: async ({ data }: any) => {
        createdSelections.push(data);
        return { ...data, itinerary_plan_hotel_details_ID: 503 };
      },
    },
    dvi_itinerary_plan_hotel_room_details: {
      findMany: async () => [],
      create: async ({ data }: any) => {
        createdRooms.push(data);
        return data;
      },
    },
  };
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, unusedOfflineCatalog, unusedPersistedHotelDetails);

  await (service as any).ensureAutoSelections(tx, 44, [{
    itineraryRouteId: 10,
    groupType: 2,
    date: '2026-07-28',
    provider: 'offline',
    hotelId: 322,
    hotelCode: '322',
    hotelName: 'Offline CP Hotel',
    mealPlan: 'CP',
    roomId: 834,
    roomType: 'Vinayaga Superior',
    rateOptionId: 'offline-322-834-cp',
    totalHotelCost: 1300,
    isBookable: true,
    isSelectable: true,
  }], 'hotel-run-map-offline-fallback', 7, false, undefined, 'MAP', {
    breakfast: 1,
    lunch: 0,
    dinner: 1,
  });

  assert.equal(createdSelections.length, 1);
  assert.equal(createdRooms.length, 1);
  const snapshot = JSON.parse(createdSelections[0].selected_price_snapshot);
  assert.equal(snapshot.mealPlan, 'CP');
  assert.equal(snapshot.selectionOrigin, 'AUTO_SELECTED');
  assert.equal(createdSelections[0].selected_rate_option_id, 'offline-322-834-cp');
});

test('meal-plan notice keeps CP inventory selectable and explains the MAP fallback', () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, unusedOfflineCatalog, unusedPersistedHotelDetails);
  const cpOption = {
    itineraryRouteId: 10,
    groupType: 1,
    date: '2026-07-28',
    provider: 'offline',
    hotelId: 322,
    hotelName: 'CP Hotel',
    roomType: 'Superior',
    mealPlan: 'CP',
    totalHotelCost: 1300,
    isBookable: true,
    isSelectable: true,
  };

  const [decorated] = (service as any).decorateMealPlanAutoSelectionBlockers(
    [cpOption],
    'MAP',
    new Map(),
    44,
  );

  assert.equal(decorated.autoSelectionBlocked, true);
  assert.equal(decorated.autoSelectionBlockCode, 'REQUESTED_MEAL_PLAN_PRICE_UNAVAILABLE');
  assert.equal(decorated.autoSelectionBlockMessage, 'MAP requested — price unavailable.');
  assert.deepEqual(decorated.availableMealPlanCodes, ['CP']);
  assert.equal(decorated.isSelectable, true);
  assert.equal(decorated.mealPlan, 'CP');
});

test('meal-plan blocker is absent when an exact MAP option is priced', () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, unusedOfflineCatalog, unusedPersistedHotelDetails);
  const rows = (service as any).decorateMealPlanAutoSelectionBlockers([{
    itineraryRouteId: 10,
    groupType: 1,
    date: '2026-07-28',
    provider: 'staah',
    hotelId: 500,
    hotelName: 'MAP Hotel',
    roomType: 'Deluxe',
    mealPlan: 'MAP',
    totalHotelCost: 1800,
    isBookable: true,
    isSelectable: true,
  }], 'MAP', new Map(), 44);

  assert.equal(rows[0].autoSelectionBlocked, undefined);
});

test('authoritative recommendation scope falls back to complete CP inventory when MAP is unavailable', () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, unusedOfflineCatalog, unusedPersistedHotelDetails);
  const authoritativeEp = {
    provider: 'tbo',
    hotelId: 24188,
    hotelCode: 'TBO-24188',
    roomId: 'ep-room',
    rateOptionId: 'ep-rate',
    roomType: 'Standard Room',
    mealPlan: 'EP',
    totalHotelCost: 2200,
  };
  const completeCp = {
    provider: 'tbo',
    hotelId: 24188,
    hotelCode: 'TBO-24188',
    roomId: 'cp-room',
    rateOptionId: 'cp-rate',
    roomType: 'Standard Room',
    mealPlan: 'CP',
    totalHotelCost: 2400,
  };

  const pool = (service as any).getEffectiveAutoSelectionPool(
    [authoritativeEp, completeCp],
    'MAP',
    undefined,
    [authoritativeEp],
  );

  assert.deepEqual(pool, [completeCp]);
});

test('empty authoritative MAP scope uses complete CP inventory when available', () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, unusedOfflineCatalog, unusedPersistedHotelDetails);
  const completeCp = {
    provider: 'tbo',
    hotelId: 24188,
    hotelCode: 'TBO-24188',
    roomId: 'cp-room',
    rateOptionId: 'cp-rate',
    roomType: 'Standard Room',
    mealPlan: 'CP',
    totalHotelCost: 2400,
  };

  const pool = (service as any).getEffectiveAutoSelectionPool(
    [completeCp],
    'MAP',
    undefined,
    [],
    true,
  );

  assert.deepEqual(pool, [completeCp]);
});

test('refresh replaces an incompatible AUTO_SELECTED rate with the permitted CP fallback', async () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, unusedOfflineCatalog, unusedPersistedHotelDetails);
  const { tx, selections, rooms } = makeReconciliationTx();
  selections[0].selected_price_snapshot = JSON.stringify({
    selectionOrigin: 'AUTO_SELECTED',
    hotelName: 'Old EP Hotel',
    roomType: 'Deluxe - OTA EP Plan',
    mealPlan: 'EP',
  });
  selections[0].selected_rate_option_id = 'rate-ep';

  const cpOnly: any = {
    groupType: 1,
    itineraryRouteId: 10,
    date: '2026-07-28',
    provider: 'resavenue',
    hotelCode: 'H-CP',
    hotelId: 202,
    roomId: 'room-cp',
    rateId: 'rate-cp',
    rateOptionId: 'rate-cp',
    hotelName: 'CP Only Hotel',
    roomType: 'Deluxe - OTA CP Plan',
    mealPlan: 'CP',
    pricePerNight: 140,
    totalStayPrice: 140,
    isBookable: true,
    isSelectable: true,
  };
  cpOnly.optionKey = hotelOptionKey(cpOnly);

  const summary = await (service as any).reconcileSelections(
    tx,
    44,
    [cpOnly],
    'run-map-mismatch',
    1,
    false,
    undefined,
    'MAP',
  );

  const activeSelection = selections.find((row) => row.deleted === 0 && row.status === 1);
  assert.ok(activeSelection);
  assert.equal(activeSelection.selected_rate_option_id, 'rate-ep');
  assert.equal(JSON.parse(activeSelection.selected_price_snapshot).pendingAvailabilityChange.option.rateOptionId, 'rate-cp');
  await (service as any).applyPendingSelectionChanges(tx, 44, [1], 1);
  assert.equal(activeSelection.selected_rate_option_id, 'rate-cp');
  assert.equal(JSON.parse(activeSelection.selected_price_snapshot).mealPlan, 'CP');
  assert.equal(rooms.filter((row) => row.deleted === 0 && row.status === 1).length, 1);
  assert.equal(summary.changes.some((change: any) => change.changeType === 'AUTO_SELECTION_CHANGED'), true);
});

test('auto-selection uses a requested nested rate option instead of the parent display meal plan', async () => {
  const createdSelections: any[] = [];
  const tx: any = {
    dvi_itinerary_plan_hotel_details: {
      findMany: async () => [],
      create: async ({ data }: any) => {
        createdSelections.push(data);
        return { ...data, itinerary_plan_hotel_details_ID: 504 };
      },
    },
    dvi_itinerary_plan_hotel_room_details: {
      findMany: async () => [],
      create: async ({ data }: any) => data,
    },
  };
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, unusedOfflineCatalog, unusedPersistedHotelDetails);

  await (service as any).ensureAutoSelections(tx, 44, [{
    itineraryRouteId: 10,
    groupType: 2,
    date: '2026-07-28',
    provider: 'tbo',
    hotelId: 988,
    hotelCode: 'PROVIDER-HOTEL-988',
    hotelName: 'Group Two Hotel',
    mealPlan: 'CP',
    roomType: 'Standard Room',
    totalHotelCost: 1300,
    isBookable: true,
    isSelectable: true,
    rateOptions: [
      {
        roomId: 'room-cp',
        rateId: 'rate-cp',
        rateOptionId: 'rate-cp',
        mealPlan: 'CP',
        totalHotelCost: 1300,
      },
      {
        roomId: 'room-map',
        rateId: 'rate-map',
        rateOptionId: 'rate-map',
        mealPlan: 'MAP',
        totalHotelCost: 1600,
      },
    ],
  }], 'hotel-run-nested-map', 7, false, undefined, 'MAP');

  assert.equal(createdSelections.length, 1);
  assert.equal(createdSelections[0].selected_rate_option_id, 'rate-map');
  assert.equal(JSON.parse(createdSelections[0].selected_price_snapshot).mealPlan, 'MAP');
});

test('auto-selection accepts explicit offline approval candidates when no meal plan is constrained', async () => {
  const createdSelections: any[] = [];
  const tx: any = {
    dvi_itinerary_plan_hotel_details: {
      findMany: async () => [],
      create: async ({ data }: any) => {
        createdSelections.push(data);
        return { ...data, itinerary_plan_hotel_details_ID: 503 };
      },
    },
    dvi_itinerary_plan_hotel_room_details: {
      findMany: async () => [],
      create: async ({ data }: any) => data,
    },
  };
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, unusedOfflineCatalog, unusedPersistedHotelDetails);

  await (service as any).ensureAutoSelections(tx, 44, [{
    itineraryRouteId: 10,
    groupType: 3,
    date: '2026-07-28',
    provider: 'offline',
    hotelId: 989,
    hotelCode: 'OFFLINE-HOTEL-989',
    hotelName: 'Approval Hotel',
    mealPlan: 'CP',
    roomType: 'Queen Bed',
    totalHotelCost: 12000,
    isBookable: false,
    isSelectable: true,
    availabilityStatus: 'OFFLINE_APPROVAL_REQUIRED',
    bookingMode: 'MANUAL_APPROVAL',
    requiresHotelApproval: true,
  }], 'hotel-run-approval-fallback', 7, false, undefined, undefined);

  assert.equal(createdSelections.length, 1);
  assert.equal(createdSelections[0].group_type, 3);
  assert.equal(createdSelections[0].hotel_id, 989);
  assert.equal(createdSelections[0].selected_price_snapshot.includes('AUTO_SELECTED'), true);
});

test('reset retries the live availability rebuild when the first snapshot has no hotels', async () => {
  let offlineCacheCleared = 0;
  const service = new HotelAvailabilitySnapshotService(
    {} as any,
    {} as any,
    { clearCache: () => { offlineCacheCleared += 1; } } as any, unusedPersistedHotelDetails,
  );
  const calls: any[] = [];
  (service as any).searchAndPersist = async (
    quoteId: string,
    requestType: string,
    createdBy: number,
    resetSelections: boolean,
  ) => {
    calls.push({ quoteId, requestType, createdBy, resetSelections });
    return calls.length === 1
      ? { searchRunId: 'empty-run', response: { hotels: [] }, changeSummary: { hasChanges: false, totalChanges: 0, changes: [] } }
      : { searchRunId: 'live-run', response: { hotels: [{ hotelName: 'Live Hotel' }] }, changeSummary: { hasChanges: false, totalChanges: 0, changes: [] } };
  };

  const result = await service.resetAndPersist('DVI20260893', 7);

  assert.equal(result.searchRunId, 'live-run');
  assert.equal(offlineCacheCleared, 0);
  assert.deepEqual(calls, [
    { quoteId: 'DVI20260893', requestType: 'CREATE', createdBy: 7, resetSelections: true },
    { quoteId: 'DVI20260893', requestType: 'CHECK_AVAILABILITY', createdBy: 7, resetSelections: true },
  ]);
});

test('live reset rows exclude synthetic departure-route availability rows', () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const searchableRouteIds = (service as any).getSearchableRouteIds([
    { itinerary_route_ID: 10208 },
    { itinerary_route_ID: 10209 },
    { itinerary_route_ID: 10210 },
  ], 2);
  const rows = (service as any).filterSearchableLiveRows([
    { itineraryRouteId: 10208, hotelName: 'Live Hotel' },
    { itineraryRouteId: 10210, hotelName: 'No hotel available', provider: 'external' },
  ], searchableRouteIds);

  assert.deepEqual(rows.map((row: any) => row.itineraryRouteId), [10208]);
});

test('missing auto selection is replaced in place and reports AUTO_SELECTION_CHANGED', async () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, unusedOfflineCatalog, unusedPersistedHotelDetails);
  const { tx, selections, rooms } = makeReconciliationTx();
  selections[0].selected_price_snapshot = JSON.stringify({ selectionOrigin: 'AUTO_SELECTED', hotelName: 'Old Auto Hotel' });
  selections[0].selected_rate_option_id = 'rate-old';
  const replacement: any = {
    groupType: 1,
    itineraryRouteId: 10,
    date: '2026-07-28',
    provider: 'axisrooms',
    hotelCode: 'H-2',
    hotelId: 202,
    roomId: 'room-2',
    rateId: 'rate-2',
    rateOptionId: 'rate-2',
    hotelName: 'New Auto Hotel',
    roomType: 'Suite',
    mealPlan: 'MAP',
    pricePerNight: 140,
    totalStayPrice: 140,
    isBookable: true,
    isSelectable: true,
  };
  replacement.optionKey = hotelOptionKey(replacement);

  const summary = await (service as any).reconcileSelections(tx, 44, [replacement], 'run-auto', 1);

  assert.equal(summary.hasChanges, true);
  assert.equal(summary.changes.some((change: any) => change.changeType === 'AUTO_SELECTION_CHANGED'), true);
  assert.equal(selections.filter((row) => row.deleted === 0 && row.status === 1).length, 1);
  assert.equal(selections[0].hotel_id, 101);
  assert.equal(JSON.parse(selections[0].selected_price_snapshot).pendingAvailabilityChange.option.hotelId, 202);
  await (service as any).applyPendingSelectionChanges(tx, 44, [1], 1);
  assert.equal(selections[0].hotel_id, 202);
  assert.equal(rooms.filter((row) => row.deleted === 0 && row.status === 1).length, 1);
});

test('AUTO_SELECTED replacement prefers comparable room and closest payable total over lowest price', async () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, unusedOfflineCatalog, unusedPersistedHotelDetails);
  const { tx, selections } = makeReconciliationTx();
  selections[0].selected_total_price = 9000;
  selections[0].total_hotel_cost = 9000;
  selections[0].selected_price_snapshot = JSON.stringify({ selectionOrigin: 'AUTO_SELECTED', roomType: 'Suite', mealPlan: 'CP', totalPrice: 9000 });
  selections[0].selected_rate_option_id = 'old-suite';
  const deluxe: any = {
    groupType: 1, itineraryRouteId: 10, date: '2026-07-28', provider: 'staah',
    hotelCode: 'H-2', hotelId: 202, roomId: 'deluxe', rateId: 'deluxe-rate',
    rateOptionId: 'deluxe-rate', hotelName: 'New Hotel', roomType: 'Deluxe',
    mealPlan: 'CP', pricePerNight: 5000, totalStayPrice: 5000,
    isBookable: true, isSelectable: true,
  };
  deluxe.optionKey = hotelOptionKey(deluxe);
  const suite: any = { ...deluxe, roomType: 'Suite', roomId: 'suite', rateId: 'suite-rate', rateOptionId: 'suite-rate', pricePerNight: 9500, totalStayPrice: 9500 };
  suite.optionKey = hotelOptionKey(suite);

  await (service as any).reconcileSelections(tx, 44, [deluxe, suite], 'run-auto-price', 1);

  assert.equal(selections[0].hotel_id, 101);
  assert.equal(JSON.parse(selections[0].selected_price_snapshot).pendingAvailabilityChange.option.rateOptionId, 'suite-rate');
  await (service as any).applyPendingSelectionChanges(tx, 44, [1], 1);
  assert.equal(selections[0].hotel_id, 202);
  assert.equal(selections[0].selected_rate_option_id, 'suite-rate');
  assert.equal(JSON.parse(selections[0].selected_price_snapshot).roomType, 'Suite');
  assert.equal(Number(selections[0].selected_total_price), 9500);
});

test('AUTO_SELECTED chooses the cheapest eligible live provider before deterministic tie-breaks', async () => {
  const createdSelections: any[] = [];
  const tx: any = {
    dvi_itinerary_plan_hotel_details: {
      findMany: async () => [],
      create: async ({ data }: any) => { createdSelections.push(data); return { ...data, itinerary_plan_hotel_details_ID: 777 }; },
    },
    dvi_itinerary_plan_hotel_room_details: {
      findMany: async () => [],
      create: async ({ data }: any) => data,
    },
  };
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, unusedOfflineCatalog, unusedPersistedHotelDetails);
  const rows = ['axisrooms', 'tbo', 'staah'].map((provider, index) => ({
    itineraryRouteId: 10, groupType: 1, date: '2026-07-28', provider,
    hotelId: 300 + index, hotelCode: `${provider}-hotel`, hotelName: provider,
    roomId: provider, rateId: `${provider}-rate`, rateOptionId: `${provider}-rate`,
    totalStayPrice: provider === 'staah' ? 2800 : provider === 'tbo' ? 3000 : 4000,
    isBookable: true, isSelectable: true,
  }));
  rows.forEach((row: any) => { row.optionKey = hotelOptionKey(row); });

  await (service as any).ensureAutoSelections(tx, 44, rows, 'run-provider-price', 7);

  assert.equal(createdSelections.length, 1);
  assert.equal(createdSelections[0].hotel_provider, 'staah');
  assert.equal(Number(createdSelections[0].selected_total_price), 2800);
});

test('selected totals include a positive supplement cost when the normalized amount is zero', async () => {
  const createdSelections: any[] = [];
  const tx: any = {
    dvi_global_settings: { findFirst: async () => ({ hotel_margin: 6 }) },
    dvi_itinerary_plan_hotel_details: {
      findMany: async () => [],
      create: async ({ data }: any) => { createdSelections.push(data); return { ...data, itinerary_plan_hotel_details_ID: 778 }; },
    },
    dvi_itinerary_plan_hotel_room_details: {
      findMany: async () => [],
      create: async ({ data }: any) => data,
    },
  };
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const row: any = {
    itineraryRouteId: 10, groupType: 1, date: '2026-07-28', provider: 'offline',
    hotelId: 301, hotelCode: 'axis-hotel', hotelName: 'Axis Hotel', roomId: 'room-1',
    rateId: 'axis-rate', rateOptionId: 'axis-rate', totalStayPrice: 10000,
    baseTotalPrice: 10000, totalRoomCost: 10000,
    extraBedCount: 1, extraBedRate: 2000, extraBedAmount: 0, totalExtraBedCost: 2000,
    childWithoutBedCount: 1, childWithoutBedRate: 0, childWithoutBedAmount: 0,
    totalChildWithoutBedCost: 1500,
    isBookable: false, isLiveBookable: false, requiresHotelApproval: true,
    bookingMode: 'MANUAL_APPROVAL', isSelectable: true,
  };
  row.optionKey = hotelOptionKey(row);

  await (service as any).ensureAutoSelections(tx, 44, [row], 'run-supplement-normalization', 6);

  assert.equal(createdSelections.length, 1);
  assert.equal(Number(createdSelections[0].total_room_cost), 10000);
  assert.equal(Number(createdSelections[0].total_extra_bed_cost), 2000);
  assert.equal(Number(createdSelections[0].total_childwithout_bed_cost), 1500);
  const snapshot = JSON.parse(createdSelections[0].selected_price_snapshot);
  assert.equal(Number(snapshot.childWithoutBedRate), 1500);
  assert.equal(Number(snapshot.childWithoutBedCount), 1);
  assert.equal(Number(snapshot.childWithoutBedAmount), 1500);
  assert.equal(Number(createdSelections[0].hotel_margin_rate), 810);
  assert.equal(Number(createdSelections[0].total_hotel_cost), 14310);
});

test('automatic offline MAP selection persists meal breakdown and aggregate meal costs', async () => {
  const createdSelections: any[] = [];
  const tx: any = {
    dvi_global_settings: { findFirst: async () => ({ hotel_margin: 5 }) },
    dvi_itinerary_plan_hotel_details: {
      findMany: async () => [],
      create: async ({ data }: any) => { createdSelections.push(data); return { ...data, itinerary_plan_hotel_details_ID: 779 }; },
    },
    dvi_itinerary_plan_hotel_room_details: {
      findMany: async () => [],
      create: async ({ data }: any) => data,
    },
  };
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const row: any = {
    itineraryRouteId: 25603,
    groupType: 4,
    date: '2026-10-25',
    checkInDate: '2026-10-25',
    checkOutDate: '2026-10-28',
    provider: 'offline',
    hotelId: 148,
    hotelCode: '148',
    hotelName: 'SHOLA CROWN RESORT',
    roomId: 208,
    roomTypeId: 7,
    roomType: 'King Bed',
    rateOptionId: 'offline:148:208:7:2026-10-25:2026-10-28',
    mealPlan: 'MAP',
    baseTotalPrice: 13500,
    totalRoomCost: 13500,
    totalStayPrice: 13500,
    roomCount: 2,
    isBookable: true,
    isSelectable: true,
    bookingMode: 'MANUAL_APPROVAL',
    mealPlanBreakdown: {
      breakfast: true,
      lunch: false,
      dinner: true,
      mealPlanCode: 'MAP',
      totalBreakfastCost: 1.8,
      totalLunchCost: 0,
      totalDinnerCost: 14400,
      totalMealPlanCost: 14401.8,
    },
    nightlyMealPlanBreakdown: [
      { mealPlanCode: 'MAP', totalBreakfastCost: 0.6, totalLunchCost: 0, totalDinnerCost: 4800, totalMealPlanCost: 4800.6 },
      { mealPlanCode: 'MAP', totalBreakfastCost: 0.6, totalLunchCost: 0, totalDinnerCost: 4800, totalMealPlanCost: 4800.6 },
      { mealPlanCode: 'MAP', totalBreakfastCost: 0.6, totalLunchCost: 0, totalDinnerCost: 4800, totalMealPlanCost: 4800.6 },
    ],
  };
  row.optionKey = hotelOptionKey(row);

  await (service as any).ensureAutoSelections(tx, 44, [row], 'run-offline-map-meals', 7);

  assert.equal(createdSelections.length, 1);
  assert.equal(Number(createdSelections[0].hotel_breakfast_cost), 1.8);
  assert.equal(Number(createdSelections[0].hotel_lunch_cost), 0);
  assert.equal(Number(createdSelections[0].hotel_dinner_cost), 14400);
  assert.equal(Number(createdSelections[0].total_hotel_meal_plan_cost), 14401.8);
  assert.equal(Number(createdSelections[0].hotel_margin_rate), 675);
  assert.equal(Number(createdSelections[0].total_hotel_cost), 28576.8);
  const snapshot = JSON.parse(createdSelections[0].selected_price_snapshot);
  assert.equal(snapshot.mealPlan, 'MAP');
  assert.equal(snapshot.mealPlanBreakdown.totalMealPlanCost, 14401.8);
  assert.equal(snapshot.hotelMarginBaseAmount, 27901.8);
  assert.equal(snapshot.totalPrice, 28576.8);
  assert.equal(snapshot.nightlyMealPlanBreakdown.length, 3);
});

test('refresh replaces a persisted AUTO_SELECTED offline row when live exists for the same day', async () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const { tx, selections } = makeReconciliationTx();
  selections[0].hotel_id = 987;
  selections[0].hotel_code = 'OFFLINE-987';
  selections[0].hotel_provider = 'offline';
  selections[0].selected_rate_option_id = 'offline-rate';
  selections[0].selected_price_snapshot = JSON.stringify({
    optionKey: 'offline|offline-987|room-1|offline-rate||||2026-07-28|',
    selectionOrigin: 'AUTO_SELECTED',
    hotelName: 'Offline Hotel',
    roomType: 'Deluxe',
    mealPlan: 'CP',
  });

  await (service as any).reconcileSelections(tx, 44, [{
    groupType: 1,
    itineraryRouteId: 10,
    date: '2026-07-28',
    provider: 'offline',
    hotelId: 987,
    hotelCode: 'OFFLINE-987',
    hotelName: 'Offline Hotel',
    roomId: 'room-1',
    rateId: 'offline-rate',
    rateOptionId: 'offline-rate',
    totalStayPrice: 1200,
    isBookable: true,
    isSelectable: true,
  }, {
    groupType: 1,
    itineraryRouteId: 10,
    date: '2026-07-28',
    provider: 'staah',
    hotelId: 988,
    hotelCode: 'LIVE-988',
    hotelName: 'Live Hotel',
    roomId: 'room-2',
    rateId: 'live-rate',
    rateOptionId: 'live-rate',
    totalStayPrice: 1800,
    isBookable: true,
    isSelectable: true,
  }], 'live-refresh', 7, false);

  assert.equal(selections[0].hotel_provider, 'offline');
  assert.equal(JSON.parse(selections[0].selected_price_snapshot).pendingAvailabilityChange.option.provider, 'staah');
  await (service as any).applyPendingSelectionChanges(tx, 44, [1], 7);
  assert.equal(selections[0].hotel_provider, 'staah');
  assert.equal(selections[0].hotel_id, 988);
});

function splitRecommendations(mixed = false) {
  const hotelCode = '1141249';
  const roomType = 'Executive Room';
  const stay = { parentRouteId: 10, routeIds: [10, 11], checkInDate: '2026-07-28', checkOutDate: '2026-07-30' };
  const option = prepareTboBatchRecommendation({
    provider: 'tbo', hotelCode, hotelId: 988, hotelName: 'Metro Plaza',
    roomType: mixed ? roomType + ' + Deluxe Twin' : roomType,
    mealPlan: 'CP', currency: 'INR', roomCount: 8,
    checkInDate: stay.checkInDate, checkOutDate: stay.checkOutDate,
    supplierSearchCompletedAt: new Date().toISOString(), isSelectable: false,
    tboRoomBatches: [6, 2].map((roomCount, batchIndex) => ({
      hotelCode, roomType: mixed && batchIndex === 1 ? 'Deluxe Twin' : roomType, mealPlan: 'EP', currency: 'INR', isRefundable: false,
      batchIndex, startRoomIndex: batchIndex * 6, roomCount, bookingCode: hotelCode + '!TB!test' + batchIndex,
      supplierNetAmount: roomCount * 900, supplierTotalFare: roomCount * 1000,
      occupancies: Array.from({ length: roomCount }, () => ({ adults: 2, children: 0, childrenAges: [] })),
    })),
  }, stay, { roomCount: 8, margin: 5, config: {
  enabled: true,
  breakfastRate: 400,
  dinnerRate3Star: 0,
  dinnerRate4Star: 0,
  dinnerRate5Star: 0,
  lunchRate3Star: 0,
  lunchRate4Star: 0,
  lunchRate5Star: 0,
} });
  assert.ok(option);
  const recommendation = {
    ...option, groupType: 1, authoritativeRecommendation: true, autoSelectionCandidate: true,
    authoritativeParentRouteId: stay.parentRouteId, authoritativeRouteIds: stay.routeIds,
    authoritativeStayKey: '10|2026-07-28|2026-07-30',
    autoSelectionIdentity: buildAutoSelectionIdentity(option),
  };
  return stay.routeIds.map(id => projectTboBatchRecommendationNight(recommendation, id));
}

test('auto-selection saves all split nights with the original batch codes and breakfast', async () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const { tx, selections, rooms } = makeReconciliationTx();
  selections.length = 0;
  rooms.length = 0;
  tx.dvi_itinerary_plan_hotel_details.create = async ({ data }: any) => {
    const row = { ...data, itinerary_plan_hotel_details_ID: selections.length + 1 };
    selections.push(row);
    return row;
  };
  const rows = splitRecommendations(true);
  await (service as any).ensureAutoSelections(tx, 44, rows.slice(0, 1), 'partial', 7);
  assert.equal(selections.length, 0);
  await (service as any).ensureAutoSelections(tx, 44, rows, 'complete', 7);
  assert.deepEqual(selections.map(row => row.itinerary_route_id), [10, 11]);
  for (const row of selections) {
    const snapshot = JSON.parse(row.selected_price_snapshot);
    assert.equal(row.selected_total_price, 10600);
    assert.equal(row.hotel_breakfast_cost, 6400);
    assert.equal(row.hotel_dinner_cost, 0);
    assert.equal(snapshot.mealPlan, 'CP');
    assert.equal(snapshot.supplierMealPlan, 'EP');
    assert.equal(snapshot.roomType, 'Executive Room + Deluxe Twin');
    assert.deepEqual(snapshot.tboMultiBatchStay.batches.map((batch: any) => batch.bookingCode),
      ['1141249!TB!test0', '1141249!TB!test1']);
  }
  assert.deepEqual(rooms.map(row => [row.room_qty, row.breakfast_required, row.lunch_required]), [[8, 1, 0], [8, 1, 0]]);
  await (service as any).ensureAutoSelections(tx, 44, rows, 'repeat', 7);
  assert.equal(selections.length, 2);
});

test('availability review proposes an online upgrade and saves both nights only after approval', async () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const { tx, selections } = makeReconciliationTx();
  const offline = { ...selections[0], hotel_provider: 'offline', hotel_approval_status: 'PENDING',
    selected_price_snapshot: JSON.stringify({ selectionOrigin: 'AUTO_SELECTED', hotelName: 'Offline hotel',
      mealPlan: 'CP', totalPrice: 30000, authoritativeRouteIds: [10, 11] }) };
  selections[0] = offline;
  tx.dvi_itinerary_plan_hotel_details.create = async ({ data }: any) => {
    const row = { ...data, itinerary_plan_hotel_details_ID: 2 };
    selections.push(row);
    return row;
  };
  const rows = splitRecommendations(true);
  const proposals = new Map();
  const reconcile = () => (service as any).reconcileSelections(tx, 44, rows, 'preview-6-plus-2', 7,
    false, undefined, 'CP', undefined, new Set(), [], true, proposals);
  const acknowledge = () => (service as any).applyPendingSelectionChanges(tx, 44, [1], 7, proposals);
  const originalSnapshot = offline.selected_price_snapshot;
  const review = await reconcile();
  assert.equal(review.changes[0].current.totalPrice, 21200);
  assert.equal(review.changes[0].current.roomBatchPriceNights, 2);
  assert.deepEqual(review.changes[0].current.roomBatchPrices, [
    { batchIndex: 0, roomCount: 6, roomType: 'Executive Room', amount: 15900, currency: 'INR' },
    { batchIndex: 1, roomCount: 2, roomType: 'Deluxe Twin', amount: 5300, currency: 'INR' },
  ]);
  assert.equal(selections[0].selected_price_snapshot, originalSnapshot);
  assert.equal(selections[0].hotel_provider, 'offline');

  tx.dvi_hotel_block_request = { findMany: async () => [{ selection_ids: '[1]' }] };
  await assert.rejects(acknowledge);
  proposals.clear();
  assert.equal((await reconcile()).hasChanges, false);
  assert.equal(selections.length, 1);
  tx.dvi_hotel_block_request = { findMany: async () => [] };

  await reconcile();
  assert.deepEqual(await acknowledge(), [1]);
  assert.deepEqual(selections.map(row => row.hotel_provider), ['tbo', 'tbo']);
  assert.deepEqual(selections.map(row => row.selected_total_price), [10600, 10600]);
  assert.deepEqual(selections.map(row => row.hotel_breakfast_cost), [6400, 6400]);
});

test('live reconciliation falls back to offline inventory only when live is absent', async () => {
  const createdSelections: any[] = [];
  const tx: any = {
    dvi_itinerary_plan_hotel_details: {
      findMany: async () => [],
      create: async ({ data }: any) => {
        createdSelections.push(data);
        return { ...data, itinerary_plan_hotel_details_ID: 900 };
      },
    },
    dvi_itinerary_plan_hotel_room_details: {
      findMany: async () => [],
      create: async ({ data }: any) => data,
    },
  };
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);

  await (service as any).ensureAutoSelections(tx, 44, [{
    itineraryRouteId: 10,
    groupType: 1,
    date: '2026-07-28',
    provider: 'offline',
    hotelId: 987,
    hotelCode: 'OFFLINE-987',
    hotelName: 'Offline Hotel',
    totalHotelCost: 1200,
    isBookable: true,
    isSelectable: true,
  }], 'live-run', 7);

  assert.equal(createdSelections.length, 1);
  assert.equal(createdSelections[0].hotel_provider, 'offline');
});

test('TBO/VSR complete fare stays ahead of offline when supplements are requested', async () => {
  const createdSelections: any[] = [];
  const tx: any = {
    dvi_itinerary_plan_details: {
      findUnique: async () => ({
        preferred_room_count: 1,
        total_adult: 2,
        total_extra_bed: 1,
        total_child_with_bed: 1,
        total_child_without_bed: 1,
      }),
    },
    dvi_itinerary_plan_hotel_details: {
      findMany: async () => [],
      create: async ({ data }: any) => {
        createdSelections.push(data);
        return { ...data, itinerary_plan_hotel_details_ID: 901 };
      },
    },
    dvi_itinerary_plan_hotel_room_details: {
      findMany: async () => [],
      create: async ({ data }: any) => data,
    },
  };
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);

  await (service as any).ensureAutoSelections(tx, 44, [{
    itineraryRouteId: 10,
    groupType: 1,
    date: '2026-07-28',
    provider: 'tbo',
    hotelId: 988,
    hotelCode: 'TBO-988',
    hotelName: 'Live VSR Hotel',
    roomType: 'Deluxe Room',
    mealPlan: 'CP',
    totalHotelCost: 1800,
    isBookable: true,
    isSelectable: true,
  }, {
    itineraryRouteId: 10,
    groupType: 1,
    date: '2026-07-28',
    provider: 'offline',
    hotelId: 987,
    hotelCode: 'OFFLINE-987',
    hotelName: 'Cheaper Offline Hotel',
    roomType: 'Deluxe Room',
    mealPlan: 'CP',
    totalHotelCost: 1200,
    extraBedRate: 200,
    childWithBedRate: 150,
    childWithoutBedRate: 100,
    isBookable: true,
    isSelectable: true,
  }], 'tbo-complete-fare', 7);

  assert.equal(createdSelections.length, 1);
  assert.equal(createdSelections[0].hotel_provider, 'tbo');
  assert.equal(createdSelections[0].hotel_id, 988);
});

test('authoritative live recommendation may include an explicitly free child-with-bed supplement', async () => {
  const createdSelections: any[] = [];
  const tx: any = {
    dvi_itinerary_plan_details: {
      findUnique: async () => ({
        preferred_room_count: 3,
        total_adult: 6,
        total_child_with_bed: 3,
        total_child_without_bed: 0,
        total_extra_bed: 0,
      }),
    },
    dvi_itinerary_plan_hotel_details: {
      findMany: async ({ where }: any) => where?.selection_origin === 'USER_REMOVED' ? [] : [],
      create: async ({ data }: any) => {
        createdSelections.push(data);
        return { ...data, itinerary_plan_hotel_details_ID: 904 };
      },
    },
    dvi_itinerary_plan_hotel_room_details: {
      findMany: async () => [],
      create: async ({ data }: any) => data,
    },
  };
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const option: any = {
    itineraryRouteId: 24803,
    groupType: 1,
    date: '2026-12-28',
    provider: 'axisrooms',
    hotelId: 234,
    hotelCode: '234',
    providerHotelCode: 'AX_DVI_HOTEL_234',
    hotelName: 'THE PATIO',
    roomType: 'Deluxe AC',
    mealPlan: 'CP',
    rateOptionId: 'axisrooms:234:616:616|CP_PLAN:2026-12-28',
    totalHotelCost: 24840,
    childWithBedCount: 3,
    childWithBedRate: 0,
    childWithBedAmount: 0,
    isBookable: true,
    isSelectable: true,
    authoritativeRecommendation: true,
    autoSelectionCandidate: true,
  };
  option.autoSelectionIdentity = {
    provider: 'axisrooms',
    canonicalHotelId: 234,
    providerHotelCode: 'AX_DVI_HOTEL_234',
    rateOptionId: option.rateOptionId,
    mealPlan: 'CP',
  };

  await (service as any).ensureAutoSelections(tx, 44, [option], 'free-child-run', 7);

  assert.equal(createdSelections.length, 1);
  assert.equal(createdSelections[0].hotel_id, 234);
  assert.equal(createdSelections[0].hotel_provider, 'axisrooms');
});

test('ordinary live inventory with a missing child-with-bed supplement remains rejected', async () => {
  const createdSelections: any[] = [];
  const tx: any = {
    dvi_itinerary_plan_details: {
      findUnique: async () => ({ preferred_room_count: 3, total_child_with_bed: 3 }),
    },
    dvi_itinerary_plan_hotel_details: {
      findMany: async () => [],
      create: async ({ data }: any) => { createdSelections.push(data); return data; },
    },
    dvi_itinerary_plan_hotel_room_details: { findMany: async () => [], create: async ({ data }: any) => data },
  };
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);

  await (service as any).ensureAutoSelections(tx, 44, [{
    itineraryRouteId: 24803,
    groupType: 1,
    date: '2026-12-28',
    provider: 'staah',
    hotelId: 234,
    hotelCode: '234',
    hotelName: 'THE PATIO',
    mealPlan: 'CP',
    rateOptionId: 'staah:234:cp',
    childWithBedCount: 3,
    childWithBedRate: 0,
    childWithBedAmount: 0,
    isBookable: true,
    isSelectable: true,
  }], 'missing-child-run', 7);

  assert.equal(createdSelections.length, 0);
});

test('stay-level live inventory does not fabricate a missing recommendation group', async () => {
  const createdSelections: any[] = [];
  const tx: any = {
    dvi_itinerary_plan_hotel_details: {
      findMany: async () => [],
      create: async ({ data }: any) => {
        createdSelections.push(data);
        return { ...data, itinerary_plan_hotel_details_ID: 903 };
      },
    },
    dvi_itinerary_plan_hotel_room_details: {
      findMany: async () => [],
      create: async ({ data }: any) => data,
      updateMany: async () => ({}),
    },
  };
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);

  await (service as any).ensureAutoSelections(tx, 44, [{
    itineraryRouteId: 10,
    groupType: 1,
    date: '2026-07-28',
    provider: 'offline',
    hotelId: 987,
    hotelCode: 'OFFLINE-987',
    hotelName: 'Offline Hotel',
    totalHotelCost: 1200,
    isBookable: true,
    isSelectable: true,
  }, {
    itineraryRouteId: 10,
    groupType: 2,
    date: '2026-07-28',
    provider: 'staah',
    hotelId: 988,
    hotelCode: 'LIVE-988',
    hotelName: 'Live Hotel',
    mealPlan: 'CP',
    totalHotelCost: 1800,
    isBookable: true,
    isSelectable: true,
    authoritativeRecommendation: true,
    autoSelectionCandidate: true,
    autoSelectionIdentity: {
      provider: 'staah',
      canonicalHotelId: 988,
      providerHotelCode: 'LIVE-988',
      mealPlan: 'CP',
    },
  }], 'stay-live-run', 7);

  assert.equal(createdSelections.length, 1);
  assert.equal(createdSelections[0].hotel_provider, 'staah');
  assert.equal(createdSelections[0].group_type, 2);
});

test('automatic replacement prefers live providers even when offline is cheaper', async () => {
  const createdSelections: any[] = [];
  const tx: any = {
    dvi_itinerary_plan_hotel_details: {
      findMany: async () => [],
      create: async ({ data }: any) => {
        createdSelections.push(data);
        return { ...data, itinerary_plan_hotel_details_ID: 902 };
      },
    },
    dvi_itinerary_plan_hotel_room_details: {
      findMany: async () => [],
      create: async ({ data }: any) => data,
    },
  };
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);

  await (service as any).ensureAutoSelections(tx, 44, [{
    itineraryRouteId: 10,
    groupType: 1,
    date: '2026-07-28',
    provider: 'offline',
    hotelId: 987,
    hotelCode: 'OFFLINE-987',
    hotelName: 'Offline Hotel',
    totalHotelCost: 1200,
    isBookable: true,
    isSelectable: true,
  }, {
    itineraryRouteId: 10,
    groupType: 1,
    date: '2026-07-28',
    provider: 'staah',
    hotelId: 988,
    hotelCode: 'LIVE-988',
    hotelName: 'Live Hotel',
    totalHotelCost: 1800,
    isBookable: true,
    isSelectable: true,
  }], 'live-run-with-offline', 7);

  assert.equal(createdSelections.length, 1);
  assert.equal(createdSelections[0].hotel_provider, 'staah');
});

test('a live rate remains the automatic choice when offline has the requested meal plan', async () => {
  const createdSelections: any[] = [];
  const tx: any = {
    dvi_itinerary_plan_hotel_details: {
      findMany: async () => [],
      create: async ({ data }: any) => {
        createdSelections.push(data);
        return { ...data, itinerary_plan_hotel_details_ID: 903 };
      },
    },
    dvi_itinerary_plan_hotel_room_details: {
      findMany: async () => [],
      create: async ({ data }: any) => data,
    },
  };
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);

  await (service as any).ensureAutoSelections(tx, 44, [{
    itineraryRouteId: 10,
    groupType: 1,
    date: '2026-07-28',
    provider: 'offline',
    hotelId: 987,
    hotelCode: 'OFFLINE-CP-987',
    hotelName: 'Offline CP Hotel',
    mealPlan: 'CP',
    totalHotelCost: 1200,
    isBookable: true,
    isSelectable: true,
  }, {
    itineraryRouteId: 10,
    groupType: 1,
    date: '2026-07-28',
    provider: 'resavenue',
    hotelId: 988,
    hotelCode: 'LIVE-EP-988',
    hotelName: 'Live EP Hotel',
    mealPlan: 'EP',
    totalHotelCost: 900,
    isBookable: true,
    isSelectable: true,
  }], 'live-ep-offline-cp', 7, false, undefined, 'CP');

  assert.equal(createdSelections.length, 1);
  assert.equal(createdSelections[0].hotel_provider, 'resavenue');
  assert.equal(createdSelections[0].hotel_id, 988);
  assert.equal(JSON.parse(createdSelections[0].selected_price_snapshot).mealPlan, 'EP');
});

test('explicit offline fetch can auto-select only its requested stay group', async () => {
  const createdSelections: any[] = [];
  const tx: any = {
    dvi_itinerary_plan_hotel_details: {
      findMany: async () => [],
      create: async ({ data }: any) => {
        createdSelections.push(data);
        return { ...data, itinerary_plan_hotel_details_ID: 901 };
      },
    },
    dvi_itinerary_plan_hotel_room_details: {
      findMany: async () => [],
      create: async ({ data }: any) => data,
    },
  };
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const offline = (routeId: number) => ({
    itineraryRouteId: routeId,
    groupType: 1,
    date: '2026-07-28',
    provider: 'offline',
    hotelId: 987,
    hotelCode: 'OFFLINE-987',
    hotelName: 'Offline Hotel',
    totalHotelCost: 1200,
    isBookable: true,
    isSelectable: true,
  });

  await (service as any).ensureAutoSelections(
    tx,
    44,
    [offline(10), offline(11)],
    'offline-run',
    7,
    true,
    new Set([11]),
  );

  assert.equal(createdSelections.length, 1);
  assert.equal(createdSelections[0].itinerary_route_id, 11);
  assert.equal(createdSelections[0].hotel_provider, 'offline');
});

test('empty availability is reported as one continuous destination stay block', () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const routes = [
    { itinerary_route_ID: 10, itinerary_route_date: new Date('2026-07-28T00:00:00.000Z'), next_visiting_location: 'Munnar', day_number: 1 },
    { itinerary_route_ID: 11, itinerary_route_date: new Date('2026-07-29T00:00:00.000Z'), next_visiting_location: 'Kabini', day_number: 2 },
    { itinerary_route_ID: 12, itinerary_route_date: new Date('2026-07-30T00:00:00.000Z'), next_visiting_location: 'Kabini', day_number: 3 },
    { itinerary_route_ID: 13, itinerary_route_date: new Date('2026-07-31T00:00:00.000Z'), next_visiting_location: 'Bengaluru', day_number: 4 },
  ];
  const blocks = (service as any).buildEmptyStayBlocks(routes, [{
    itineraryRouteId: 10,
    provider: 'tbo',
    isBookable: true,
    isPlaceholder: false,
  }], 3);

  assert.deepEqual(blocks, [{
    routeIds: [11, 12],
    dayNumbers: [2, 3],
    dates: ['2026-07-29', '2026-07-30'],
    destination: 'Kabini',
  }]);
});

test('validated complete logical child route is excluded from empty diagnostics', () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const routes = [
    { itinerary_route_ID: 101, itinerary_route_date: new Date('2026-09-04T00:00:00.000Z'), next_visiting_location: 'Pondicherry' },
    { itinerary_route_ID: 102, itinerary_route_date: new Date('2026-09-05T00:00:00.000Z'), next_visiting_location: 'Pondicherry' },
  ];
  const rows = [{
    itineraryRouteId: 101,
    provider: 'staah',
    hotelName: 'Hotel X',
    totalPrice: 8808.99,
    completeStayBookable: true,
    completeStayRouteIds: [101, 102],
  }];
  const covered = (service as any).buildEffectiveCoveredRouteIds(routes, rows, [], 2);
  const blocks = (service as any).buildEmptyStayBlocks(routes, rows, 2, covered);
  assert.deepEqual([...covered].sort(), [101, 102]);
  assert.deepEqual(blocks, []);
});

test('missing physical logical-stay route remains in empty diagnostics', () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const routes = [
    { itinerary_route_ID: 101, itinerary_route_date: new Date('2026-09-04T00:00:00.000Z'), next_visiting_location: 'Thekkady' },
    { itinerary_route_ID: 102, itinerary_route_date: new Date('2026-09-05T00:00:00.000Z'), next_visiting_location: 'Thekkady' },
  ];
  const rows = [{ itineraryRouteId: 101, provider: 'staah', hotelName: 'Hotel X', totalPrice: 5000 }];
  const covered = (service as any).buildEffectiveCoveredRouteIds(routes, rows, [], 2);
  const blocks = (service as any).buildEmptyStayBlocks(routes, rows, 2, covered);
  assert.deepEqual([...covered], [101]);
  assert.deepEqual(blocks.map((block: any) => block.routeIds), [[102]]);
});

test('partial continuous hotel coverage is unavailable on every linked route pane', async () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const routes = [
    { itinerary_route_ID: 101, itinerary_route_date: new Date('2026-09-05T00:00:00.000Z'), next_visiting_location: 'Thekkady', day_number: 3 },
    { itinerary_route_ID: 102, itinerary_route_date: new Date('2026-09-06T00:00:00.000Z'), next_visiting_location: 'Thekkady', day_number: 4 },
  ];
  const rows = [{
    itineraryRouteId: 101,
    routeId: 101,
    date: '2026-09-05',
    provider: 'axisrooms',
    canonicalHotelId: 234,
    hotelName: 'The Patio',
    roomType: 'Deluxe Room NON AC',
    mealPlan: 'CP',
    totalPrice: 5100,
    isBookable: true,
    isSelectable: true,
    rateOptions: [{ roomType: 'Deluxe Room NON AC', mealPlan: 'CP', totalPrice: 5100 }],
  }];

  const result = await (service as any).applyCompleteStayAvailability(rows, routes, 2);
  assert.equal(result.length, 2);
  assert.deepEqual(result.map((row: any) => Number(row.itineraryRouteId)).sort(), [101, 102]);
  assert.ok(result.every((row: any) => row.availabilityStatus === 'NO_AVAILABILITY'));
  assert.ok(result.every((row: any) => row.availabilityState === 'UNAVAILABLE'));
  assert.ok(result.every((row: any) => row.selectionStatus === 'UNAVAILABLE'));
  assert.ok(result.every((row: any) => row.hotelStayCompleteStayBookable === false));
  assert.ok(result.every((row: any) => row.hotelStayIsSelectable === false));
});

test('partial offline catalog coverage keeps both route rows and reports the exact missing night', async () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const routes = [
    { itinerary_route_ID: 201, itinerary_route_date: new Date('2026-09-05T00:00:00.000Z'), next_visiting_location: 'Thekkady' },
    { itinerary_route_ID: 202, itinerary_route_date: new Date('2026-09-06T00:00:00.000Z'), next_visiting_location: 'Thekkady' },
  ];
  const rows = [
    {
      itineraryRouteId: 201,
      routeId: 201,
      date: '2026-09-05',
      provider: 'offline',
      canonicalHotelId: 734,
      hotelName: 'Offline Hotel',
      roomType: 'Deluxe',
      mealPlan: 'CP',
      completeStayBookable: false,
      isSelectable: false,
      stayCoverageAvailable: true,
      rateOptions: [{ roomType: 'Deluxe', mealPlan: 'CP' }],
    },
    {
      itineraryRouteId: 202,
      routeId: 202,
      date: '2026-09-06',
      provider: 'offline',
      canonicalHotelId: 734,
      hotelName: 'Offline Hotel',
      roomType: 'Deluxe',
      mealPlan: 'CP',
      completeStayBookable: false,
      isSelectable: false,
      stayCoverageAvailable: false,
      rateOptions: [{ roomType: 'Deluxe', mealPlan: 'CP' }],
    },
  ];

  const result = await (service as any).applyCompleteStayAvailability(rows, routes, 2);
  assert.equal(result.length, 2);
  assert.ok(result.every((row: any) => row.hotelStayCompleteStayBookable === false));
  assert.ok(result.every((row: any) => row.hotelStayIsSelectable === false));
  assert.ok(result.every((row: any) => row.hotelStayAvailabilityMessage ===
    'Not available on 2026-09-06. The continuous stay is unavailable because rates are missing for another linked night.'));
});

test('TBO selection normalization exposes canonical room pricing', () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const projected = projectHotelPayablePricing<PricingProjectionFixture>({
    provider: 'tbo',
    totalStayPrice: 1562.37,
    roomCount: 1,
    isSelected: true,
  }, 10);
  assert.equal(projected.roomRate, 1562.37);
  assert.equal(projected.totalRoomCost, 1562.37);
  assert.equal(projected.hotelMarginBaseAmount, 1562.37);
  assert.equal(projected.hotelMarginAmount, 156.24);
  assert.equal(projected.totalPrice, 1718.61);
});
test('property reconciliation keeps the current availability price', () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const row = {
    provider: 'offline',
    hotelId: 687,
    hotelCode: '687',
    hotelName: 'Lemon Tree Shimona',
    roomType: 'Superior Double',
    mealPlan: 'CP',
    totalHotelCost: 7350,
    totalPrice: 7350,
    pricePerNight: 7350,
    isSelectable: true,
  };
  const staleSelection = {
    itinerary_plan_hotel_details_ID: 12201,
    hotel_id: 687,
    hotel_code: '687',
    hotel_provider: 'tbo',
    room_type: 'Superior Double',
    meal_plan: 'CP',
    selected_total_price: 4531.68,
    selected_price_per_night: 4531.68,
    selected_price_snapshot: JSON.stringify({
      provider: 'tbo',
      optionKey: 'tbo|687|old-rate',
      totalPrice: 4531.68,
      pricePerNight: 4531.68,
    }),
  };

  const decorated = (service as any).decoratePropertySelection(row, staleSelection, 10039);

  assert.equal(decorated.totalPrice, 7350);
  assert.equal(decorated.totalHotelCost, 7350);
  assert.equal(decorated.selectedTotalPrice, 7350);
  assert.equal(decorated.pricePerNight, 7350);
  assert.equal(decorated.selectedPricePerNight, 7350);
  assert.equal(decorated.provider, 'offline');
});

test('property reconciliation keeps the persisted payable total for the same provider', () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const row = {
    provider: 'offline',
    hotelId: 618,
    hotelCode: '618',
    hotelName: 'GOKULAM PARK - ASHOK NAGAR',
    roomType: 'Deluxe Rooms',
    mealPlan: 'CP',
    totalHotelCost: 3990,
    totalPrice: 3990,
    pricePerNight: 3990,
    hotelMarginPercentage: 0,
    isSelectable: true,
  };
  const persistedSelection = {
    itinerary_plan_hotel_details_ID: 12225,
    hotel_id: 618,
    hotel_code: '618',
    hotel_provider: 'offline',
    room_type: 'Deluxe Rooms',
    meal_plan: 'CP',
    selected_total_price: 4389,
    selected_price_per_night: 3990,
    hotel_margin_percentage: 7,
    selected_price_snapshot: JSON.stringify({
      provider: 'offline',
      optionKey: 'offline|618|current-rate',
      totalPrice: 4389,
      pricePerNight: 3990,
    }),
  };

  const decorated = (service as any).decoratePropertySelection(row, persistedSelection, 10039);

  assert.equal(decorated.totalPrice, 4389);
  assert.equal(decorated.totalHotelCost, 4389);
  assert.equal(decorated.selectedTotalPrice, 4389);
  assert.equal(decorated.pricePerNight, 3990);
  assert.equal(decorated.selectedPricePerNight, 3990);
  assert.equal(decorated.hotelMarginPercentage, 7);
  assert.equal(decorated.provider, 'offline');
});

test('persisted selected rows expose per-room category assignments', () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const roomSelections = [
    { room_number: 1, room_type_title: 'Suite Room', room_qty: 1 },
    { room_number: 2, room_type_title: 'Club Room', room_qty: 1 },
    { room_number: 3, room_type_title: 'Club Room', room_qty: 1 },
    { room_number: 4, room_type_title: 'Club Room', room_qty: 1 },
    { room_number: 5, room_type_title: 'Club Room', room_qty: 1 },
  ];
  const row = {
    provider: 'offline',
    hotelId: 315,
    hotelCode: '315',
    hotelName: 'GREEN PALACE',
    itineraryRouteId: 11048,
    itineraryRouteDate: '2026-09-03',
    groupType: 1,
    roomType: 'Club Room',
    mealPlan: 'CP',
    totalHotelCost: 20900,
    totalPrice: 20900,
    pricePerNight: 20900,
    isSelectable: true,
    rateOptions: [{ roomType: 'Club Room', totalPrice: 20900, pricePerNight: 20900 }],
  };
  const selection = {
    __roomCategorySelection: true,
    itinerary_plan_hotel_details_ID: 19920,
    hotel_id: 315,
    hotel_code: '315',
    hotel_provider: 'offline',
    itinerary_route_id: 11048,
    itinerary_route_date: '2026-09-03',
    group_type: 1,
    room_type: 'Club Room',
    selected_total_price: 20900,
    selected_price_per_night: 20900,
    total_no_of_rooms: 5,
    roomSelections,
    selected_price_snapshot: JSON.stringify({
      provider: 'offline',
      roomType: 'Club Room',
      totalPrice: 20900,
      pricePerNight: 20900,
    }),
  };

  const decorated = (service as any).decorateSelection(
    row,
    new Map([[hotelSelectionKeyFromRow(10039, row), selection]]),
    10039,
  );

  assert.deepEqual(decorated.roomSelections, roomSelections);
  assert.deepEqual(decorated.selection.roomSelections, roomSelections);
});

test('room-category reconciliation uses the current nested rate instead of a stale selected total', () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const row = {
    provider: 'tbo',
    itineraryRouteId: 10107,
    itineraryRouteDate: '2026-08-08',
    date: '2026-08-08',
    groupType: 1,
    hotelId: 687,
    hotelCode: '687',
    hotelName: 'Park Hyatt Chennai',
    roomType: 'Room, 1 King Bed, Park View',
    totalHotelCost: 11700.15,
    totalPrice: 11700.15,
    pricePerNight: 11700.15,
    rateOptions: [{
      provider: 'tbo',
      hotelId: 687,
      roomType: 'Room, 1 King Bed, Park View',
      roomId: 'park-view',
      mealPlan: 'UNKNOWN',
      totalPrice: 11700.15,
      pricePerNight: 11700.15,
    }],
    // Simulate the stale selected-price fields that can survive on the
    // canonical parent row after a reset.
    selectedTotalPrice: 9983.46,
    selectedPricePerNight: 9983.46,
    isSelectable: true,
  };
  const staleRoomSelection = {
    __roomCategorySelection: true,
    itinerary_plan_hotel_details_ID: 12201,
    hotel_id: 687,
    hotel_provider: 'tbo',
    selected_total_price: 9983.46,
    selected_price_per_night: 9983.46,
    selected_price_snapshot: JSON.stringify({
      hotelId: 687,
      roomType: 'Room, 1 King Bed, Park View',
      roomTypeKeys: ['room1kingbedparkview'],
      totalPrice: 9983.46,
      pricePerNight: 9983.46,
    }),
  };

  const decorated = (service as any).decorateSelection(
    row,
    new Map([['10039|10107|1|2026-08-08|NORMAL', staleRoomSelection]]),
    10039,
  );

  assert.equal(decorated.totalPrice, 11700.15);
  assert.equal(decorated.totalHotelCost, 11700.15);
  assert.equal(decorated.selectedTotalPrice, 11700.15);
  assert.equal(decorated.pricePerNight, 11700.15);
});

test('supplier rows are normalized to the current route date before persistence', () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const [normalized] = (service as any).normalizeRowsToCurrentRouteDates([
    {
      itineraryRouteId: 10107,
      routeIds: [10107],
      date: '2026-08-03',
      checkInDate: '2026-08-03',
      checkOutDate: '2026-08-05',
      provider: 'tbo',
      hotelCode: 'old-rate',
      totalPrice: 4531.68,
    },
  ], [
    {
      itinerary_route_ID: 10107,
      itinerary_route_date: new Date('2026-08-08T00:00:00.000Z'),
    },
  ]);

  assert.equal(normalized.date, '2026-08-08');
  assert.equal(normalized.checkInDate, '2026-08-08');
  assert.equal(normalized.checkOutDate, '2026-08-09');
  assert.equal(normalized.itinerary_route_date, '2026-08-08');
  assert.equal(normalized.totalPrice, 4531.68);
});

test('offline catalogue exposes both nights without reconciling hotel selections', async () => {
  const routes = [
    { itinerary_route_ID: 10, itinerary_route_date: '2026-12-06', next_visiting_location: 'Munnar' },
    { itinerary_route_ID: 11, itinerary_route_date: '2026-12-07', next_visiting_location: 'Munnar' },
    { itinerary_route_ID: 12, itinerary_route_date: '2026-12-08', next_visiting_location: 'Alleppey' },
    { itinerary_route_ID: 13, itinerary_route_date: '2026-12-09', next_visiting_location: 'Cochin' },
  ];
  const prisma = makePrisma();
  prisma.dvi_itinerary_plan_details.findFirst = async () => ({
    itinerary_plan_ID: 44, no_of_nights: 3, preferred_room_count: 1, total_adult: 2, meal_plan_code: 'CP',
  });
  prisma.dvi_itinerary_route_details = { findMany: async () => routes };
  prisma.$transaction = async () => assert.fail('A catalogue read must not reconcile selections');
  const service = new HotelAvailabilitySnapshotService(
    prisma,
    {} as any,
    {
      fetchOfflineHotelsForRoutes: async (scope: typeof routes, nights: number) => {
        assert.deepEqual(scope.map((route) => route.itinerary_route_ID), [10, 11]);
        assert.equal(nights, 2);
        return new Map(scope.map((route) => [route.itinerary_route_ID, [{
          provider: 'offline',
          hotelCode: '207',
          hotelId: 207,
          hotelName: 'Bellmount Resorts',
          roomType: 'Deluxe',
          mealPlan: 'CP',
          pricePerNight: 2675,
          totalPrice: 5350,
          totalHotelCost: 2675,
          isBookable: true,
          availableDates: ['2026-12-06', '2026-12-07'],
        }]]));
      },
    } as any,
    {} as any,
    undefined,
    { resolveEffectiveHotelMarginPercentage: async () => 0 } as any,
  );

  const { hotels } = await service.readOfflineCatalogue('DVI20261117', 11);
  assert.ok(hotels.length > 0);
  assert.deepEqual([...new Set(hotels.map((row) => row.itineraryRouteId))].sort(), [10, 11]);
  for (const row of hotels) {
    assert.equal(row.hotelName, 'Bellmount Resorts');
    assert.equal(row.provider, 'offline');
    assert.equal(row.groupType, 0);
    assert.equal(row.isSelected, false);
  }

  await assert.rejects(service.readOfflineCatalogue('DVI20261117', 13), /Hotel stay route was not found/);
});
test('prices both supplier nights and both meal supplements for early arrival', async () => {
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, {} as any) as any;
  const arrival = '2027-01-01';
  const option = {
    provider: 'tbo',
    authoritativeRouteIds: [27252],
    authoritativeCheckInDate: '2026-12-31',
    authoritativeCheckOutDate: '2027-01-02',
    tboMapFallbackApplied: true,
    tboMapFallbackDinnerPerNight: 800,
    tboRoomNightBreakdown: [
      { date: '2026-12-31', roomNumber: 1, allInAmount: 3237.76, nightTotal: 3237.76 },
      { date: arrival, roomNumber: 1, allInAmount: 3237.75, nightTotal: 3237.75 },
    ],
  };
  const selection = { itinerary_route_date: arrival, selected_price_snapshot: JSON.stringify(option) };
  const pricing = await service.priceVsrAvailabilityOption(selection, option, 1, 5);
  assert.equal(pricing.baseTotalPrice, 6475.51);
  assert.equal(pricing.tboMapFallbackDinnerTotal, 1600);
  assert.equal(pricing.hotelMarginAmount, 403.78);
  assert.equal(pricing.totalPrice, 8479.29);
  assert.equal(pricing.nightlyRates.length, 2);
  assert.equal(await service.priceVsrAvailabilityOption(selection, {
    ...option, tboRoomNightBreakdown: option.tboRoomNightBreakdown.slice(1),
  }, 1, 5), undefined);
});
test('offline catalogue requires the extra night for the property and each room rate', async () => {
  const prisma = makePrisma();
  prisma.dvi_itinerary_plan_details.findFirst = async () => ({
    itinerary_plan_ID: 44, no_of_nights: 1, preferred_room_count: 1, total_adult: 2, meal_plan_code: 'CP',
  });
  prisma.dvi_itinerary_route_details = { findMany: async () => [
    { itinerary_route_ID: 10, itinerary_route_date: '2027-01-01', next_visiting_location: 'Chennai' },
    { itinerary_route_ID: 11, itinerary_route_date: '2027-01-02', next_visiting_location: 'Chennai' },
  ] };
  (prisma.dvi_itinerary_plan_hotel_details as any).findFirst = async () => ({ itinerary_plan_hotel_details_ID: 99 });
  const service = new HotelAvailabilitySnapshotService(prisma, {} as any, {
    fetchOfflineHotelsForRoutes: async (scope: any[]) => {
      assert.equal(scope[0].hotelCheckInDate, '2026-12-31');
      return new Map([[10, [false, true].map((complete, index) => ({
        provider: 'offline', roomType: 'Deluxe', mealPlan: 'CP', hotelId: index + 1,
        hotelName: complete ? 'Both nights' : 'One night',
        rateOptionId: 'offline-rate-' + index, pricePerNight: 1000,
        isSelectable: complete, completeStayBookable: complete,
        availableDates: complete ? ['2026-12-31', '2027-01-01'] : ['2027-01-01'],
      }))]]);
    },
  } as any, {} as any, undefined, { resolveEffectiveHotelMarginPercentage: async () => 0 } as any);
  const { hotels } = await service.readOfflineCatalogue('DVI202611104', 10);
  const unavailable = hotels.find(row => row.hotelName === 'One night');
  assert.equal(unavailable.hotelStayIsSelectable, false);
  assert.deepEqual(unavailable.hotelStayUnavailableDates, ['2026-12-31']);
  assert.equal(unavailable.rateOptions[0].completeStayBookable, false);
  assert.equal(hotels.find(row => row.hotelName === 'Both nights').hotelStayIsSelectable, true);
});




test('Reset preserves actual nightly rates for native TBO stays', async () => {
  const created: any[] = [];

  const tx: any = {
    dvi_itinerary_plan_details: {
      findUnique: async () => ({
        preferred_room_count: 1,
        total_adult: 2,
      }),
    },
    dvi_global_settings: {
      findFirst: async () => ({
        hotel_margin: 10,
      }),
    },
    dvi_itinerary_plan_hotel_details: {
      findMany: async () => [],
      create: async ({ data }: any) => {
        created.push(data);
        return {
          ...data,
          itinerary_plan_hotel_details_ID: 502,
        };
      },
    },
    dvi_itinerary_plan_hotel_room_details: {
      findMany: async () => [],
      create: async ({ data }: any) => data,
    },
  };
  const service = new HotelAvailabilitySnapshotService(
    {} as any,
    {} as any,
    {} as any,
    {} as any,
  );

  const dates = [
    '2026-12-18',
    '2026-12-19',
    '2026-12-20',
    '2026-12-21',
  ];

  const actualRates = [
    16033.21,
    9567.34,
    9567.33,
    9567.33,
  ];

  const averageRates = [
    11183.80,
    11183.80,
    11183.80,
    11183.81,
  ];

  await (service as any).ensureAutoSelections(
    tx,
    12235,
    [{
      itineraryRouteId: 26685,
      groupType: 4,
      date: dates[0],
      provider: 'tbo',
      hotelCode: 'TEST-HOTEL',
      hotelName: 'Variable Nightly Rate Hotel',
      roomType: 'Deluxe Room',
      rateOptionId: 'test-native-cp',
      mealPlan: 'CP',

      isBookable: true,
      isSelectable: true,

      authoritativeStayKey: 'test-stay',
      authoritativeParentRouteId: 26685,
      authoritativeRouteIds: [
        26685, 26686, 26687, 26688
      ],
      authoritativeCheckInDate: dates[0],
      authoritativeCheckOutDate: '2026-12-22',

      baseTotalPrice: 44735.21,
      totalStayPrice: 44735.21,
      pricePerNight: 11183.80,
      tboMapFallbackApplied: false,

      nightlyRates: dates.map((date, index) => ({
        date,
        baseAmount: averageRates[index],
        sellAmount: averageRates[index],
      })),

      tboRoomNightBreakdown: dates.map(
        (date, index) => ({
          date,
          roomNumber: 1,
          allInAmount: actualRates[index],
          nightTotal: actualRates[index],
        })
      ),
    }],
    'native-tbo-reset-test',
    7,
    false,
    undefined,
    'CP'
  );

  assert.equal(created.length, 1);

  const snapshot = JSON.parse(
    created[0].selected_price_snapshot
  );

  assert.deepEqual(
    snapshot.nightlyRates.map(
      (night: any) => night.baseAmount
    ),
    actualRates
  );

  assert.deepEqual(
    snapshot.nightlyRates.map(
      (night: any) => night.sellAmount
    ),
    [17636.53, 10524.08, 10524.06, 10524.06]
  );

  assert.equal(
    created[0].selected_total_price,
    49208.73
  );

  assert.equal(
    created[0].selected_price_per_night,
    17636.53
  );

  assert.equal(
    created[0].hotel_margin_rate,
    4473.52
  );
});

test('AxisRooms auto selection persists the child supplement from the selected night', async () => {
  const selected: any[] = [];
  const tx = {
    dvi_itinerary_plan_details: {
      findUnique: async () => ({ preferred_room_count: 2, total_adult: 4, total_child_with_bed: 1, total_extra_bed: 1 }),
    },
    dvi_hotel: { findUnique: async () => ({ hotel_margin: 6 }) },
    dvi_hotel_occupancy_rate: {
      findMany: async () => [{ occupancy_rates: JSON.stringify({ DOUBLE: 8280 }) }],
    },
    dvi_itinerary_plan_hotel_details: {
      findMany: async () => [],
      create: async ({ data }: any) => {
        selected.push(data);
        return { ...data, itinerary_plan_hotel_details_ID: 1 };
      },
    },
    dvi_itinerary_plan_hotel_room_details: {
      findMany: async () => [],
      create: async ({ data }: any) => data,
      updateMany: async () => ({}),
    },
  };
  const service = new HotelAvailabilitySnapshotService({} as any, {} as any, {} as any, unusedPersistedHotelDetails);
  const date = '2027-01-03';
  const rate = {
    provider: 'axisrooms', canonicalHotelId: 234, providerHotelCode: 'AX_DVI_HOTEL_234',
    rateOptionId: 'axisrooms:234:616:CP_PLAN:2027-01-03', mealPlan: 'CP',
  };
  await (service as any).ensureAutoSelections(tx, 44, [{
    ...rate, hotelId: 234, hotelCode: '234', hotelName: 'The Patio', roomType: 'Deluxe AC',
    roomId: '616', ratePlanId: 'CP_PLAN', date, itineraryRouteId: 101, groupType: 1,
    authoritativeRecommendation: true, autoSelectionCandidate: true, autoSelectionIdentity: rate,
    isBookable: true, isSelectable: true, totalHotelCost: 18260, pricePerNight: 18260,
    authoritativeStayKey: '101|2027-01-03|2027-01-05', authoritativeParentRouteId: 101,
    authoritativeRouteIds: [101, 102], authoritativeCheckInDate: date,
    authoritativeCheckOutDate: '2027-01-05',
    nightlyRates: [date, '2027-01-04'].map(night => ({
      date: night, baseAmount: 16560, sellAmount: 18260, extraBedAmount: 700,
      childWithBedCount: 1, childWithBedAmount: 0, childWithoutBedAmount: 0,
      extraChildCount: 1, extraChildAmount: 1000,
    })),
  }], 'axisrooms-child-supplement', 7);

  assert.equal(selected.length, 1);
  assert.equal(selected[0].total_childwith_bed_cost, 1000);
  assert.equal(selected[0].total_childwithout_bed_cost, 0);
  assert.equal(selected[0].selected_price_per_night, 19355.60);
});
