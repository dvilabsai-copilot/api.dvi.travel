import assert from 'node:assert/strict';
import test from 'node:test';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { HotelSearchService } from '../src/modules/hotels/services/hotel-search.service';
import { ItineraryHotelApprovalService } from '../src/modules/itineraries/services/itinerary-hotel-approval.service';
import { OfflineHotelCatalogService, resolveOfflineRouteCharge } from '../src/modules/itineraries/services/offline-hotel-catalog.service';
import { ItineraryConfirmationService } from '../src/modules/itineraries/services/itinerary-confirmation.service';

test('axis-only search never invokes registered forbidden suppliers and rejects conflicting flags', async (t) => {
  const calls = { tbo: 0, resavenue: 0, hobse: 0 };
  const provider = (name: string) => ({
    getName: () => name,
    search: async () => { calls[name as keyof typeof calls] += 1; return []; },
  });
  const prisma = {
    dvi_hotel: { findMany: async () => [] },
    dvi_global_settings: { findFirst: async () => null },
  } as any;
  const offline = { searchOfflineHotels: async () => [] } as any;
  const service = new HotelSearchService(prisma, provider('tbo') as any, provider('resavenue') as any, provider('hobse') as any, offline);
  const previousAxis = process.env.HOTEL_FETCH_AXIS_ONLY;
  const previousTbo = process.env.HOTEL_FETCH_TBO_ONLY;
  t.after(() => {
    if (previousAxis === undefined) delete process.env.HOTEL_FETCH_AXIS_ONLY;
    else process.env.HOTEL_FETCH_AXIS_ONLY = previousAxis;
    if (previousTbo === undefined) delete process.env.HOTEL_FETCH_TBO_ONLY;
    else process.env.HOTEL_FETCH_TBO_ONLY = previousTbo;
  });
  process.env.HOTEL_FETCH_AXIS_ONLY = 'true';
  process.env.HOTEL_FETCH_TBO_ONLY = 'false';
  await service.searchHotels({ cityCode: 'Munnar', checkInDate: '2099-01-01', checkOutDate: '2099-01-02', roomCount: 1, guestCount: 2 } as any);
  assert.deepEqual(calls, { tbo: 0, resavenue: 0, hobse: 0 });
  process.env.HOTEL_FETCH_TBO_ONLY = 'true';
  await assert.rejects(() => service.searchHotels({ cityCode: 'Munnar', checkInDate: '2099-01-01', checkOutDate: '2099-01-02', roomCount: 1, guestCount: 2 } as any), /cannot both be enabled/);
});

test('offline option is priced from every requested night and missing nights are rejected', async () => {
  const prisma = {
    dvi_itinerary_plan_details: { findUnique: async () => ({ itinerary_plan_ID: 1 }) },
    // The route may be any night in the continuous stay represented by the
    // rate option, not only the first night.
    dvi_itinerary_route_details: {
      findFirst: async () => ({ itinerary_route_ID: 10, itinerary_route_date: new Date('2099-01-02') }),
      findMany: async () => [{ itinerary_route_ID: 10, itinerary_route_date: new Date('2099-01-02') }],
    },
    dvi_itinerary_plan_hotel_details: { findFirst: async () => null },
    dvi_hotel: { findFirst: async () => ({ hotel_id: 153, hotel_code: 'GREENRIDGE-153', hotel_name: 'GREENRIDGE', hotel_category: 2, hotel_margin: 0, hotel_margin_gst_type: 0, hotel_margin_gst_percentage: 0 }) },
    dvi_hotel_rooms: { findMany: async () => [{ room_ID: 22, room_type_id: 7, room_title: 'Deluxe', room_ref_code: 'D', breakfast_included: 1, lunch_included: 0, dinner_included: 0 }] },
    dvi_hotel_room_price_book: { findMany: async () => [{ room_type_id: 7, price_type: 0, year: '2099', month: 'January', day_1: '4500', day_2: '3000' }] },
  } as any;
  const pricing = {
    resolveEffectiveHotelMarginPercentage: async () => 0,
    marginBreakdown: (value: number) => ({ baseAmount: value, marginPercentage: 0, marginAmount: 0, sellAmount: value }),
    money: (value: number) => Number(value.toFixed(2)),
  } as any;
  const service = new OfflineHotelCatalogService(prisma, pricing);
  const resolved = await service.resolveOfflineRateOption({ planId: 1, routeId: 10, canonicalHotelId: 153, rateOptionId: 'offline:153:22:7:2099-01-01:2099-01-03', roomCount: 1 });
  assert.equal(resolved.pricePerNight, 3000);
  assert.equal(resolved.routeId, 10);
  assert.equal(resolved.totalStayPrice, 7500);
  assert.equal(resolved.nightlyRates.length, 2);
  assert.deepEqual(resolved.nightlyRates.map((night) => night.sellAmount), [4500, 3000]);
  assert.deepEqual({
    provider: resolved.provider,
    hotelId: resolved.hotelId,
    canonicalHotelId: resolved.canonicalHotelId,
    hotelCode: resolved.hotelCode,
    providerHotelCode: resolved.providerHotelCode,
    hotelName: resolved.hotelName,
    category: resolved.category,
  }, {
    provider: 'offline',
    hotelId: 153,
    canonicalHotelId: 153,
    hotelCode: 'GREENRIDGE-153',
    providerHotelCode: 'GREENRIDGE-153',
    hotelName: 'GREENRIDGE',
    category: 2,
  });
  prisma.dvi_itinerary_plan_details.findUnique = async () => ({ itinerary_plan_ID: 1, no_of_nights: 1 });
  prisma.dvi_itinerary_plan_hotel_details.findFirst = async ({ where }: any) => {
    assert.equal(where.itinerary_route_id, 10);
    assert.equal(where.itinerary_route_date.toISOString().slice(0, 10), '2099-01-01');
    return { itinerary_plan_hotel_details_ID: 91 };
  };
  const earlyArrival = {
    planId: 1, routeId: 10, canonicalHotelId: 153,
    rateOptionId: 'offline:153:22:7:2099-01-01:2099-01-03',
  };
  await assert.rejects(() => service.resolveOfflineRateOption({
    ...earlyArrival, rateOptionId: 'offline:153:22:7:2099-01-02:2099-01-03',
  }), /must cover the full stay from 2099-01-01/);
  const complete = await service.resolveOfflineRateOption(earlyArrival);
  assert.equal(complete.earlyArrivalCheckInDate, '2099-01-01');
  assert.equal(resolveOfflineRouteCharge(
    complete.nightlyRates, complete.routeDate, complete.earlyArrivalCheckInDate,
  )?.sellAmount, 7500);

  prisma.dvi_hotel_room_price_book.findMany = async () => [{ room_type_id: 7, price_type: 0, year: '2099', month: 'January', day_2: '3000' }];
  await assert.rejects(() => service.resolveOfflineRateOption({ planId: 1, routeId: 10, canonicalHotelId: 153, rateOptionId: 'offline:153:22:7:2099-01-01:2099-01-03', roomCount: 1 }), /no longer priced/);
});

test('offline pricing does not reject a room because of configured capacity', async () => {
  const pricing = {
    resolveEffectiveHotelMarginPercentage: async () => 0,
    marginBreakdown: (value: number) => ({ baseAmount: value, marginPercentage: 0, marginAmount: 0, sellAmount: value }),
    money: (value: number) => Number(value.toFixed(2)),
  } as any;
  const service = new OfflineHotelCatalogService({} as any, pricing);
  const offers = (service as any).buildRoomOffersFromLegacyPricebook(
    { hotel_id: 153 },
    ['2099-01-01'],
    2,
    20,
    10,
    {
      roomsByHotel: new Map([[153, [{
        room_ID: 22,
        room_type_id: 7,
        room_title: 'Deluxe',
        total_max_adults: 1,
        total_max_childrens: 0,
      }]]]),
      activeRoomTypeIds: new Set([7]),
      legacyPricebookByRoom: new Map([['153|22|7', [{ price_type: 0, year: '2099', month: 'January', day_1: '4500' }]]]),
      ratePlansByRoom: new Map(),
      mealPricebookByHotelDate: new Map(),
    },
    0,
  );
  assert.equal(offers.length, 1);
  assert.equal(offers[0].totalStayPrice, 9000);
});

test('offline occupancy supplements come from DB rates and are included before margin', async () => {
  const pricing = {
    resolveEffectiveHotelMarginPercentage: async () => 7,
    marginBreakdown: (value: number, marginPercentage: number) => ({
      baseAmount: value,
      marginPercentage,
      marginAmount: Number((value * marginPercentage / 100).toFixed(2)),
      sellAmount: Number((value * (1 + marginPercentage / 100)).toFixed(2)),
    }),
    money: (value: number) => Number(value.toFixed(2)),
  } as any;
  const service = new OfflineHotelCatalogService({} as any, pricing);
  const catalogRows = {
    roomsByHotel: new Map([[95, [{ room_ID: 951, room_type_id: 9, room_title: 'Deluxe' }]]]),
    activeRoomTypeIds: new Set([9]),
    ratePlansByRoom: new Map([[951, [{ room_id: 951, rateplan_id: 'CP', rateplan_name: 'CP' }]]]),
    occupancyRatesByRoomPlan: new Map([['95|951|CP', [{
      start_date: new Date('2099-01-01'),
      end_date: new Date('2099-01-02'),
      received_at: new Date('2098-01-01'),
      occupancy_rates: {
        DOUBLE: 3600,
        EXTRABED: 5500,
        CHILDWITHBED: 2200,
        CHILDWITHOUTBED: 1600,
      },
    }]]]),
  };
  const offers = await (service as any).buildRoomOffersFromCatalogRows(
    { hotel_id: 95 },
    ['2099-01-01'],
    1,
    2,
    2,
    catalogRows,
    7,
    'CP',
    { extraBedCount: 1, childWithBedCount: 1, childWithoutBedCount: 1 },
  );
  assert.equal(offers.length, 1);
  assert.equal(offers[0].extraBedRate, 5500);
  assert.equal(offers[0].childWithBedRate, 2200);
  assert.equal(offers[0].childWithoutBedRate, 1600);
  assert.equal(offers[0].nightlyBase[0], 12900);
  assert.equal(offers[0].nightlyRoomCost[0], 3600);
  assert.equal(offers[0].nightlyExtraBedCost[0], 5500);
  assert.equal(offers[0].nightlyChildWithBedCost[0], 2200);
  assert.equal(offers[0].nightlyChildWithoutBedCost[0], 1600);
  assert.equal(offers[0].nightlySell[0], 13803);
  assert.equal(offers[0].totalStayPrice, 13803);
});

test('offline continuous stay keeps every room type as a rate option', async () => {
  const pricing = {
    resolveEffectiveHotelMarginPercentage: async () => 0,
    marginBreakdown: (value: number) => ({ baseAmount: value, marginPercentage: 0, marginAmount: 0, sellAmount: value }),
    money: (value: number) => Number(value.toFixed(2)),
  } as any;
  const service = new OfflineHotelCatalogService({} as any, pricing);
  const rates = (double: number) => [{
    start_date: new Date('2099-01-01'),
    end_date: new Date('2099-01-03'),
    occupancy_rates: { DOUBLE: double, EXTRABED: 4500, CHILDWITHOUTBED: 1800 },
  }];
  const offers = await (service as any).buildRoomOffersFromCatalogRows(
    { hotel_id: 95 },
    ['2099-01-01', '2099-01-02'],
    1,
    2,
    1,
    {
      roomsByHotel: new Map([[95, [
        { room_ID: 951, room_type_id: 9, room_title: 'Club Rooms Non AC' },
        { room_ID: 952, room_type_id: 10, room_title: 'Club room A/C' },
      ]]]),
      activeRoomTypeIds: new Set([9, 10]),
      ratePlansByRoom: new Map([
        [951, [{ room_id: 951, rateplan_id: 'CP', rateplan_name: 'CP' }]],
        [952, [{ room_id: 952, rateplan_id: 'CP', rateplan_name: 'CP' }]],
      ]),
      occupancyRatesByRoomPlan: new Map([
        ['95|951|CP', rates(5000)],
        ['95|952|CP', rates(6200)],
      ]),
    },
    0,
    'CP',
    { childWithoutBedCount: 1 },
  );

  assert.deepEqual(offers.map((offer: any) => offer.roomTitle), ['Club Rooms Non AC', 'Club room A/C']);
  assert.deepEqual(offers.map((offer: any) => offer.totalStayPrice), [13600, 16000]);
});

test('offline option remains selectable when a DB supplement rate is missing', async () => {
  const pricing = {
    resolveEffectiveHotelMarginPercentage: async () => 0,
    marginBreakdown: (value: number) => ({ baseAmount: value, marginPercentage: 0, marginAmount: 0, sellAmount: value }),
    money: (value: number) => Number(value.toFixed(2)),
  } as any;
  const service = new OfflineHotelCatalogService({} as any, pricing);
  const offers = await (service as any).buildRoomOffersFromCatalogRows(
    { hotel_id: 95 },
    ['2099-01-01'],
    1,
    2,
    1,
    {
      roomsByHotel: new Map([[95, [{ room_ID: 951, room_type_id: 9, room_title: 'Deluxe' }]]]),
      activeRoomTypeIds: new Set([9]),
      ratePlansByRoom: new Map([[951, [{ room_id: 951, rateplan_id: 'CP' }]]]),
      occupancyRatesByRoomPlan: new Map([['95|951|CP', [{
        start_date: new Date('2099-01-01'),
        end_date: new Date('2099-01-02'),
        occupancy_rates: { DOUBLE: 3600, CHILDWITHBED: 2200 },
      }]]]),
    },
    0,
    'CP',
    { childWithBedCount: 0, childWithoutBedCount: 1 },
  );
  assert.equal(offers.length, 1);
  assert.equal(offers[0].completeStayBookable, true);
  assert.equal(offers[0].nightlySell[0], 3600);
  assert.equal(offers[0].childWithoutBedRate, 0);
  assert.equal(offers[0].childWithoutBedAmount, 0);
});

test('legacy offline pricebook uses the base room rate as the availability gate', () => {
  const pricing = {
    resolveEffectiveHotelMarginPercentage: async () => 0,
    marginBreakdown: (value: number) => ({ baseAmount: value, marginPercentage: 0, marginAmount: 0, sellAmount: value }),
    money: (value: number) => Number(value.toFixed(2)),
  } as any;
  const service = new OfflineHotelCatalogService({} as any, pricing);
  const offers = (service as any).buildRoomOffersFromLegacyPricebook(
    { hotel_id: 96 },
    ['2099-01-01'],
    1,
    2,
    1,
    {
      roomsByHotel: new Map([[96, [{ room_ID: 961, room_type_id: 9, room_title: 'Deluxe' }]]]),
      activeRoomTypeIds: new Set([9]),
      ratePlansByRoom: new Map(),
      occupancyRatesByRoomPlan: new Map(),
      legacyPricebookByRoom: new Map([['96|961|9', [{
        hotel_id: 96,
        room_id: 961,
        room_type_id: 9,
        price_type: 0,
        year: '2099',
        month: 'January',
        day_1: '3600',
      }]]]),
      mealPricebookByHotelDate: new Map(),
    },
    0,
    'CP',
    { childWithBedCount: 0, childWithoutBedCount: 1 },
  );

  assert.equal(offers.length, 1);
  assert.equal(offers[0].completeStayBookable, true);
  assert.equal(offers[0].totalStayPrice, 3600);
  assert.equal(offers[0].childWithoutBedRate, 0);
});

test('offline option uses the itinerary room count when the request omits or understates it', async () => {
  const prisma = {
    dvi_itinerary_plan_details: {
      findUnique: async () => ({
        itinerary_plan_ID: 1,
        preferred_room_count: 2,
        total_adult: 4,
        total_children: 0,
      }),
    },
    dvi_itinerary_plan_hotel_details: { findFirst: async () => null },
    dvi_itinerary_route_details: {
      findMany: async () => [{ itinerary_route_ID: 10, itinerary_route_date: new Date('2099-01-02') }],
      findFirst: async () => ({ itinerary_route_ID: 10, itinerary_route_date: new Date('2099-01-01') }),
    },
    dvi_hotel: {
      findFirst: async () => ({
        hotel_id: 153,
        hotel_name: 'GREENRIDGE',
        hotel_category: 2,
        hotel_margin: 0,
        hotel_margin_gst_type: 0,
        hotel_margin_gst_percentage: 0,
      }),
    },
    dvi_hotel_rooms: {
      findMany: async () => [{
        room_ID: 22,
        room_type_id: 7,
        room_title: 'Deluxe',
        room_ref_code: 'D',
        total_max_adults: 3,
        total_max_childrens: 2,
        breakfast_included: 1,
        lunch_included: 0,
        dinner_included: 0,
      }],
    },
    dvi_hotel_room_price_book: {
      findMany: async () => [{
        room_type_id: 7,
        price_type: 0,
        year: '2099',
        month: 'January',
        day_1: 4500,
        day_2: 4500,
      }],
    },
  } as any;
  const pricing = {
    resolveEffectiveHotelMarginPercentage: async () => 0,
    marginBreakdown: (value: number) => ({ baseAmount: value, marginPercentage: 0, marginAmount: 0, sellAmount: value }),
    money: (value: number) => Number(value.toFixed(2)),
  } as any;
  const service = new OfflineHotelCatalogService(prisma, pricing);

  const resolved = await service.resolveOfflineRateOption({
    planId: 1,
    routeId: 10,
    canonicalHotelId: 153,
    rateOptionId: 'offline:153:22:7:2099-01-01:2099-01-03',
    // Simulate a stale client value. The plan's two-room requirement must win.
    roomCount: 1,
  });

  assert.equal(resolved.roomType, 'Deluxe');
  assert.equal(resolved.roomCount, 2);
  assert.equal(resolved.pricePerNight, 9000);
  assert.equal(resolved.totalStayPrice, 18000);
  assert.deepEqual(resolved.nightlyRates.map((night) => night.sellAmount), [9000, 9000]);
});

test('offline selection rejects a route outside the itinerary even with a valid stay date', async () => {
  const calls: any[] = [];
  const prisma = {
    dvi_itinerary_plan_details: { findUnique: async () => ({ itinerary_plan_ID: 1 }) },
    dvi_itinerary_route_details: {
      findFirst: async ({ where }: any) => {
        calls.push(where);
        return null;
      },
    },
    dvi_hotel: { findFirst: async () => ({ hotel_id: 153, hotel_name: 'GREENRIDGE', hotel_category: 2, hotel_margin: 0, hotel_margin_gst_type: 0, hotel_margin_gst_percentage: 0 }) },
    dvi_hotel_rooms: { findMany: async () => [{ room_ID: 22, room_type_id: 7, room_title: 'Deluxe', room_ref_code: 'D', breakfast_included: 1, lunch_included: 0, dinner_included: 0 }] },
    dvi_hotel_room_price_book: { findMany: async () => [{ room_type_id: 7, price_type: 0, year: '2099', month: 'January', day_1: '4500', day_2: '4500' }] },
  } as any;
  const pricing = {
    resolveEffectiveHotelMarginPercentage: async () => 0,
    marginBreakdown: (value: number) => ({ baseAmount: value, marginPercentage: 0, marginAmount: 0, sellAmount: value }),
    money: (value: number) => Number(value.toFixed(2)),
  } as any;
  const service = new OfflineHotelCatalogService(prisma, pricing);
  await assert.rejects(() => service.resolveOfflineRateOption({
    planId: 1,
    routeId: 999,
    routeDate: '2099-01-02',
    canonicalHotelId: 153,
    rateOptionId: 'offline:153:22:7:2099-01-01:2099-01-03',
    roomCount: 1,
  }), error => error instanceof ConflictException && (error.getResponse() as any).code === 'HOTEL_ROUTE_PLAN_MISMATCH');
  assert.deepEqual(calls, [{ itinerary_route_ID: 999, itinerary_plan_ID: 1, deleted: 0 }]);
});

test('approval and manual confirmation transitions are transactional and idempotent', async () => {
  const row: any = {
    itinerary_plan_hotel_details_ID: 9,
    hotel_provider: 'offline',
    hotel_booking_mode: 'MANUAL_APPROVAL',
    hotel_approval_status: 'PENDING_APPROVAL',
    manual_confirmation_status: 'NOT_STARTED',
    selected_total_price: 9000,
    selected_currency: 'INR',
    selected_price_snapshot: JSON.stringify({ numberOfNights: 2, nightlyRates: [{ baseAmount: 4000 }] }),
  };
  const history: any[] = [];
  const tx: any = {
    dvi_itinerary_plan_hotel_details: {
      findUnique: async () => row,
      update: async ({ data }: any) => Object.assign(row, data),
    },
    dvi_itinerary_plan_hotel_approval_history: { create: async ({ data }: any) => history.push(data) },
  };
  const prisma: any = { $transaction: async (callback: any) => callback(tx), dvi_hotel: { findMany: async () => [] } };
  const service = new ItineraryHotelApprovalService(prisma);
  const approved = await service.approve(9, 4, 'Approved by hotel');
  assert.deepEqual(approved, { success: true, selectionId: 9, approvalStatus: 'APPROVED', manualConfirmationStatus: 'PENDING_CONFIRMATION', requiresPriceReacceptance: false });
  const confirmed = await service.confirmManually(9, 4, 'Confirmation reference recorded');
  assert.equal(confirmed.manualConfirmationStatus, 'CONFIRMED');
  assert.equal(history.length, 2);
  row.hotel_approval_status = 'PENDING_APPROVAL';
  row.manual_confirmation_status = 'NOT_STARTED';
  prisma.dvi_itinerary_plan_hotel_details = { findMany: async () => [row] };
  await assert.rejects(() => service.assertPlanCanFinalize(1), /subject to hotel approval/);
});

test('offline selections are excluded from live supplier booking dispatch', () => {
  const confirmation = new ItineraryConfirmationService({}, {}, {});
  const selected = confirmation.getProviderBookableHotelBookings([
    { provider: 'offline', hotelCode: '153', bookingCode: 'offline:153:22:7:2099-01-01:2099-01-03', netAmount: 9000, isBookable: true },
    { provider: 'axisrooms', hotelCode: '153', bookingCode: 'axis:1', netAmount: 9000, isBookable: true },
  ]);
  assert.equal(selected.length, 1);
  assert.equal(selected[0].provider, 'axisrooms');
});

test('offline requested meal plan uses the rate-plan identity over room inclusion flags', async () => {
  const pricing = {
    resolveEffectiveHotelMarginPercentage: async () => 0,
    marginBreakdown: (value: number) => ({ baseAmount: value, marginPercentage: 0, marginAmount: 0, sellAmount: value }),
    money: (value: number) => Number(value.toFixed(2)),
  } as any;
  const service = new OfflineHotelCatalogService({} as any, pricing);
  const offers = await (service as any).buildRoomOffersFromCatalogRows(
    { hotel_id: 540 },
    ['2099-01-01'],
    1,
    2,
    0,
    {
      roomsByHotel: new Map([[540, [{
        room_ID: 1625,
        room_type_id: 1,
        room_title: 'Pool Reserve',
        // Legacy inclusion flags describe this room as MAP, while the
        // selected price row is explicitly a Continental Plan rate.
        breakfast_included: 1,
        lunch_included: 0,
        dinner_included: 1,
      }]]]),
      activeRoomTypeIds: new Set([1]),
      ratePlansByRoom: new Map([[1625, [{
        room_id: 1625,
        rateplan_id: 'CP_PLAN',
        rateplan_name: 'Continental Plan',
        meal_plan_description: 'Breakfast only',
      }]]]),
      occupancyRatesByRoomPlan: new Map([['540|1625|CP_PLAN', [{
        start_date: new Date('2099-01-01'),
        end_date: new Date('2099-01-01'),
        occupancy_rates: { DOUBLE: 4900 },
      }]]]),
    },
    0,
    'CP',
  );

  assert.equal(offers.length, 1);
  assert.equal(offers[0].mealPlan, 'CP');
});
