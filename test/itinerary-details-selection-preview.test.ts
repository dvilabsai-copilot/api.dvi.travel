import assert from 'node:assert/strict';
import test from 'node:test';
import { BadRequestException } from '@nestjs/common';
import { displayMarginGst, ItineraryDetailsService } from '../src/modules/itineraries/itinerary-details.service';

test('vehicle breakdown respects saved margin GST at a half-paise tie without masking pricing errors', () => {
  const beforeGst = 21675 + 1083.75 + 1820.70;
  const saved = { vendor_margin_gst_amount: 91.03, vehicle_grand_total: 24670.48 };
  assert.equal(displayMarginGst(91.04, beforeGst, saved), 91.03);
  assert.equal(displayMarginGst(91.03, beforeGst, saved), 91.03);
  assert.equal(displayMarginGst(91.04, beforeGst, {}), 91.04);
  assert.equal(displayMarginGst(91.04, beforeGst, { ...saved, vendor_margin_gst_amount: NaN }), 91.04);
  assert.equal(displayMarginGst(91.04, beforeGst, { ...saved, vehicle_grand_total: 0 }), 91.04);
  assert.equal(displayMarginGst(91.04, beforeGst + 1, saved), 91.04);
  assert.equal(displayMarginGst(90, beforeGst, saved), 90);
});

test('saved hotel pricing uses the persisted recommendation when availability still shows Own Stay', async (t) => {
  const quoteId = 'DVI202607282';
  const planId = 10062;
  const groupType = 2;
  const selections = [{ routeId: 10208, groupType, provider: 'tbo', hotelCode: '1130400' }];
  const service = new ItineraryDetailsService(
    {
      dvi_itinerary_plan_details: {
        findFirst: async () => ({ itinerary_quote_ID: quoteId }),
      },
    } as any,
    {} as any,
    {
      getActiveRows: async () => [
        { itineraryRouteId: 10208, groupType, selectionOrigin: 'USER_REMOVED' },
        { itineraryRouteId: 10209, groupType, provider: 'tbo', hotelCode: '1130400' },
      ],
      optionKey: () => '',
    } as any,
  );
  const persistedDetails = { overallCost: 15310, costBreakdown: { totalHotelAmount: 15310.02 } };
  const readDetails = t.mock.method(service, 'getItineraryDetails', async () => persistedDetails);

  const result = await service.getItineraryDetailsForSelectedHotelRates(planId, quoteId, groupType, selections);

  assert.equal(result, persistedDetails);
  assert.equal(readDetails.mock.callCount(), 1);
  assert.deepEqual(readDetails.mock.calls[0].arguments, [quoteId, groupType]);

  await assert.rejects(
    service.previewHotelSelectionCost({ planId, groupType, selections }),
    (error) => error instanceof BadRequestException && error.message === 'No current hotel availability for this stay',
  );
  assert.equal(readDetails.mock.callCount(), 1);
});

test('saved hotel pricing propagates unexpected availability errors', async (t) => {
  const failure = new Error('Availability storage unavailable');
  const service = new ItineraryDetailsService(
    {} as any,
    {} as any,
    { getActiveRows: async () => { throw failure; } } as any,
  );
  const readDetails = t.mock.method(service, 'getItineraryDetails');

  await assert.rejects(service.getItineraryDetailsForSelectedHotelRates(10062, 'DVI202607282', 2, []), failure);
  assert.equal(readDetails.mock.callCount(), 0);
});

test('selection preview matches TBO rates when hotelId is zero and provider hotel code is supplied', async () => {
  const service = new ItineraryDetailsService(
    {
      dvi_itinerary_plan_details: {
        findFirst: async () => ({ itinerary_quote_ID: 'DVI202607282' }),
      },
    } as any,
    {} as any,
    {
      getActiveRows: async () => [{
        itineraryRouteId: 10208,
        groupType: 2,
        provider: 'tbo',
        hotelCode: '1130400',
        hotelId: 0,
        bookingCode: 'BOOKING-1130400',
        searchReference: 'SEARCH-1130400',
        roomType: 'Valley View Room',
        mealPlan: 'CP',
        totalHotelCost: 1000,
        totalHotelTaxAmount: 0,
        baseHotelCost: 1000,
        hotelMarginAmount: 0,
      }],
      optionKey: (row: any) => `tbo|${row.hotelCode}|${row.bookingCode}`,
    } as any,
  );

  const override = await (service as any).buildSelectedHotelCostOverride({
    planId: 10062,
    quoteId: 'DVI202607282',
    selections: {
      10208: {
        routeId: 10208,
        groupType: 2,
        provider: 'tbo',
        hotelId: 0,
        providerHotelCode: '1130400',
        bookingCode: 'BOOKING-1130400',
        searchReference: 'SEARCH-1130400',
        roomType: 'Valley View Room',
        mealPlan: 'CP',
      },
    },
    groupType: 2,
  });

  assert.equal(override.rows.length, 1);
  assert.equal(override.breakdown[0].hotelCode, '1130400');
  assert.equal(override.breakdown[0].totalAmount, 1000);
});

test('selection preview matches per-night supplier references for a multi-night stay', async () => {
  const service = new ItineraryDetailsService(
    {
      dvi_itinerary_plan_details: {
        findFirst: async () => ({ itinerary_quote_ID: 'DVI202607282' }),
      },
    } as any,
    {} as any,
    {
      getActiveRows: async () => [
        {
          itineraryRouteId: 10208,
          groupType: 1,
          provider: 'axisrooms',
          hotelCode: '95',
          hotelName: 'CLOUDS VALLEY',
          bookingCode: 'AX-95-20260812',
          searchReference: 'AX-95-20260812',
          roomType: 'Valley View Double',
          mealPlan: 'Breakfast only',
          totalHotelCost: 3410,
          totalHotelTaxAmount: 0,
          baseHotelCost: 3410,
        },
        {
          itineraryRouteId: 10209,
          groupType: 1,
          provider: 'axisrooms',
          hotelCode: '95',
          hotelName: 'CLOUDS VALLEY',
          bookingCode: 'AX-95-20260813',
          searchReference: 'AX-95-20260813',
          roomType: 'Valley View Double',
          mealPlan: '-',
          totalHotelCost: 3410,
          totalHotelTaxAmount: 0,
          baseHotelCost: 3410,
        },
      ],
      optionKey: (row: any) => `axisrooms|${row.hotelCode}|${row.bookingCode}`,
    } as any,
  );

  const override = await (service as any).buildSelectedHotelCostOverride({
    planId: 10062,
    quoteId: 'DVI202607282',
    selections: {
      10208: {
        routeId: 10208,
        routeIds: [10208, 10209],
        multiNightBooking: true,
        groupType: 1,
        provider: 'axisrooms',
        hotelId: 0,
        hotelCode: '95',
        bookingCode: 'AX-95-20260812',
        searchReference: 'AX-95-20260812',
        roomType: 'Valley View Double',
        hotelName: 'CLOUDS VALLEY',
      },
    },
    groupType: 1,
  });

  assert.equal(override.rows.length, 2);
  assert.deepEqual(override.breakdown.map((row: any) => row.routeId), [10208, 10209]);
});

test('selection preview prefers the selected route date when a rebuilt route has mixed snapshot rows', async () => {
  const service = new ItineraryDetailsService(
    {
      dvi_itinerary_plan_details: {
        findFirst: async () => ({ itinerary_quote_ID: 'DVI202607282' }),
      },
    } as any,
    {} as any,
    {
      getActiveRows: async () => [
        {
          itineraryRouteId: 10215,
          date: '2026-08-12',
          provider: 'tbo',
          hotelCode: '1568925',
          bookingCode: 'OLD-20260812',
          searchReference: 'OLD-20260812',
          roomType: 'Sugar Pine',
          mealPlan: 'EP',
          totalHotelCost: 10000,
          baseHotelCost: 10000,
        },
        {
          itineraryRouteId: 10215,
          date: '2026-08-13',
          provider: 'tbo',
          hotelCode: '1568925',
          bookingCode: 'CURRENT-20260813',
          searchReference: 'CURRENT-20260813',
          roomType: 'Sugar Pine',
          mealPlan: 'EP',
          totalHotelCost: 11000,
          baseHotelCost: 11000,
        },
      ],
      optionKey: (row: any) => `tbo|${row.hotelCode}|${row.bookingCode}`,
    } as any,
  );

  const override = await (service as any).buildSelectedHotelCostOverride({
    planId: 10062,
    quoteId: 'DVI202607282',
    selections: {
      10215: {
        routeId: 10215,
        provider: 'tbo',
        hotelCode: '1568925',
        bookingCode: 'CURRENT-20260813',
        searchReference: 'CURRENT-20260813',
        roomType: 'Sugar Pine',
        mealPlan: 'EP',
        checkInDate: '2026-08-13',
      },
    },
  });

  assert.equal(override.breakdown[0].routeId, 10215);
  assert.equal(override.breakdown[0].date, '2026-08-13');
  assert.equal(override.breakdown[0].totalAmount, 11000);
});

test('selection preview accepts STAAH rate-plan identity from confirmation payload', async () => {
  const service = new ItineraryDetailsService(
    {
      dvi_itinerary_plan_details: {
        findFirst: async () => ({ itinerary_quote_ID: 'DVI2026091' }),
      },
    } as any,
    {} as any,
    {
      getActiveRows: async () => [{
        itineraryRouteId: 11372,
        groupType: 1,
        provider: 'staah',
        hotelCode: '44596',
        providerHotelCode: 'STAAHTESTHOTELPROD',
        bookingCode: undefined,
        searchReference: 'STAAH-STAAHTESTHOTELPROD-DELUXEROOM-CP_PLAN-20260903',
        rateOptionId: 'CP_PLAN',
        rateId: 'CP_PLAN',
        roomId: 'DELUXEROOM',
        roomType: 'Deluxe Room',
        mealPlan: 'Continental Plan',
        totalHotelCost: 3960,
        totalHotelTaxAmount: 0,
        baseHotelCost: 3600,
      }],
      optionKey: (row: any) => `staah|${row.hotelCode}|${row.rateOptionId}`,
    } as any,
  );

  const override = await (service as any).buildSelectedHotelCostOverride({
    planId: 10234,
    quoteId: 'DVI2026091',
    selections: {
      11372: {
        routeId: 11372,
        provider: 'staah',
        hotelCode: 'STAAHTESTHOTELPROD',
        bookingCode: 'CP_PLAN',
        searchReference: 'CP_PLAN',
        roomType: 'Deluxe Room',
        mealPlan: 'Continental Plan',
      },
    },
    groupType: 1,
  });

  assert.equal(override.rows.length, 1);
  assert.equal(override.breakdown[0].hotelCode, '44596');
  assert.equal(override.breakdown[0].totalAmount, 3960);
});

test('selection preview matches AxisRooms prefixed property code to numeric snapshot code', async () => {
  const service = new ItineraryDetailsService(
    {
      dvi_itinerary_plan_details: {
        findFirst: async () => ({ itinerary_quote_ID: 'DVI2026091' }),
      },
    } as any,
    {} as any,
    {
      getActiveRows: async () => [{
        itineraryRouteId: 11372,
        groupType: 1,
        provider: 'axisrooms',
        hotelCode: '95',
        providerHotelCode: undefined,
        bookingCode: 'axisrooms:95:616:616|CP_PLAN:2026-09-03',
        searchReference: 'axisrooms:95:616:616|CP_PLAN:2026-09-03',
        rateOptionId: 'axisrooms:95:616:616|CP_PLAN:2026-09-03',
        roomId: '616',
        rateId: '616',
        roomType: 'Deluxe AC',
        mealPlan: 'CP',
        totalHotelCost: 9328,
        totalHotelTaxAmount: 0,
        baseHotelCost: 9328,
      }],
      optionKey: (row: any) => row.rateOptionId,
    } as any,
  );

  const override = await (service as any).buildSelectedHotelCostOverride({
    planId: 10234,
    quoteId: 'DVI2026091',
    selections: {
      11372: {
        routeId: 11372,
        provider: 'axisrooms',
        hotelCode: 'AX_DVI_HOTEL_95',
        bookingCode: 'axisrooms:95:616:616|CP_PLAN:2026-09-03',
        searchReference: 'axisrooms:95:616:616|CP_PLAN:2026-09-03',
        rateOptionId: 'axisrooms:95:616:616|CP_PLAN:2026-09-03',
        roomId: '616',
        rateId: '616',
        roomType: 'Deluxe AC',
        mealPlan: 'CP',
        checkInDate: '2026-09-03',
      },
    },
    groupType: 1,
  });

  assert.equal(override.rows.length, 1);
  assert.equal(override.breakdown[0].hotelCode, '95');
  assert.equal(override.breakdown[0].totalAmount, 9328);
});
