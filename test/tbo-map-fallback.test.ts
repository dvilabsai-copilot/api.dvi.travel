import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyMapDinnerFallbackToRows,
  filterEpRows,
  isEpFallbackSourceForMealPlan,
  shouldKeepSupplierRateForMealPlan,
} from '../src/modules/itineraries/utils/tbo-map-fallback.util';

const config = {
  enabled: true,
  dinnerRate3Star: 900,
  dinnerRate4Star: 1500,
  dinnerRate5Star: 2500,
  lunchRate3Star: 900,
  lunchRate4Star: 1500,
  lunchRate5Star: 2500,
};

test('adds a synthetic MAP option from TBO CP with the configured dinner supplement', () => {
  const rows = applyMapDinnerFallbackToRows([
    {
      provider: 'tbo',
      hotelCode: 'TBO-3STAR',
      providerHotelCode: 'TBO-3STAR',
      hotelName: 'Three Star Hotel',
      rating: 3,
      mealPlan: 'CP',
      price: 10000,
      totalFare: 10000,
      bookingCode: 'TBO-CP-BOOKING',
      searchReference: 'TBO-CP-BOOKING',
      roomType: 'Deluxe Room',
    },
  ], { preferredMealPlanCode: 'MAP', adultCount: 2, childCount: 0, roomCount: 1, numberOfNights: 1 }, config);

  assert.equal(rows.length, 1);
  const fallback = rows[0];
  assert.ok(fallback);
  assert.equal(fallback.mealPlan, 'MAP');
  assert.equal(fallback.supplierMealPlan, 'CP');
  assert.equal(fallback.tboMapFallbackDinnerTotal, 1800);
  assert.equal(fallback.totalPrice, 11800);
  assert.equal(fallback.bookingCode, 'TBO-CP-BOOKING');
  assert.match(String(fallback.rateOptionId), /MAP_FALLBACK$/);
});

test('keeps a real MAP unchanged when CP and MAP both exist for the property', () => {
  const rows = applyMapDinnerFallbackToRows([
    { provider: 'tbo', hotelCode: 'TBO-4STAR', hotelName: 'Hotel', rating: 4, mealPlan: 'CP', price: 10000, bookingCode: 'CP-BOOKING' },
    { provider: 'tbo', hotelCode: 'TBO-4STAR', hotelName: 'Hotel', rating: 4, mealPlan: 'MAP', price: 12000, bookingCode: 'MAP-BOOKING' },
  ], { preferredMealPlanCode: 'MAP', adultCount: 2, childCount: 0, roomCount: 1 }, config);

  assert.equal(rows.length, 1);
  assert.equal(rows.some((row) => row.tboMapFallbackApplied === true), false);
  assert.equal(rows.some((row) => row.mealPlan === 'CP'), false);
  assert.equal(rows.find((row) => row.bookingCode === 'MAP-BOOKING')?.price, 12000);
});

test('keeps a MAP-only TBO rate unchanged without a dinner supplement', () => {
  const rows = applyMapDinnerFallbackToRows([
    { provider: 'tbo', hotelCode: 'TBO-MAP-ONLY', hotelName: 'MAP Hotel', rating: 4, mealPlan: 'MAP', price: 12000 },
  ], { preferredMealPlanCode: 'MAP', adultCount: 2, childCount: 0, roomCount: 1 }, config);

  assert.equal(rows.length, 1);
  assert.equal(rows[0].mealPlan, 'MAP');
  assert.equal(rows[0].price, 12000);
  assert.equal(rows[0].tboMapFallbackApplied, undefined);
});

test('adds lunch and dinner when AP is requested but TBO exposes CP only', () => {
  const rows = applyMapDinnerFallbackToRows([
    {
      provider: 'tbo',
      hotelCode: 'TBO-4STAR-CP',
      hotelName: 'Four Star CP Hotel',
      rating: 4,
      mealPlan: 'CP',
      price: 10000,
      totalFare: 10000,
    },
  ], { preferredMealPlanCode: 'AP', adultCount: 2, childCount: 1, roomCount: 1, numberOfNights: 2 }, config);

  assert.equal(rows.length, 1);
  const fallback = rows[0];
  assert.equal(fallback.mealPlan, 'AP');
  assert.equal(fallback.tboMapFallbackTargetMealPlan, 'AP');
  assert.equal(fallback.tboMapFallbackLunchRate, 1500);
  assert.equal(fallback.tboMapFallbackDinnerRate, 1500);
  assert.equal(fallback.tboMapFallbackLunchTotal, 9000);
  assert.equal(fallback.tboMapFallbackDinnerComponentTotal, 9000);
  assert.equal(fallback.tboMapFallbackMealPlanTotal, 18000);
  assert.equal(fallback.totalPrice, 28000);
});

test('uses the separate configured lunch rate for AP', () => {
  const rows = applyMapDinnerFallbackToRows([
    {
      provider: 'tbo',
      hotelCode: 'TBO-4STAR-CUSTOM-LUNCH',
      hotelName: 'Four Star CP Hotel',
      rating: 4,
      mealPlan: 'CP',
      price: 10000,
    },
  ], { preferredMealPlanCode: 'AP', adultCount: 2, childCount: 0, roomCount: 1, numberOfNights: 2 }, {
    ...config,
    lunchRate4Star: 1200,
  });

  const fallback = rows[0];
  assert.equal(fallback.tboMapFallbackLunchRate, 1200);
  assert.equal(fallback.tboMapFallbackLunchTotal, 4800);
  assert.equal(fallback.tboMapFallbackDinnerComponentTotal, 6000);
  assert.equal(fallback.tboMapFallbackMealPlanTotal, 10800);
  assert.equal(fallback.totalPrice, 20800);
});

test('does not synthesize AP from an Offline CP rate', () => {
  const rows = applyMapDinnerFallbackToRows([
    { provider: 'offline', hotelCode: 'OFFLINE-AP', hotelName: 'Offline', rating: 4, mealPlan: 'CP', price: 10000 },
  ], { preferredMealPlanCode: 'AP', adultCount: 2, childCount: 0, roomCount: 1 }, config);

  assert.equal(rows.length, 0);
});

test('applies the same CP-only fallback to Offline providers', () => {
  const rows = applyMapDinnerFallbackToRows([
    { provider: 'offline', hotelCode: 'OFFLINE', hotelName: 'Offline', rating: 3, mealPlan: 'CP', price: 10000 },
  ], { preferredMealPlanCode: 'MAP', adultCount: 2, childCount: 0, roomCount: 1 }, config);

  assert.equal(rows.length, 1);
  assert.equal(rows[0].tboMapFallbackApplied, true);
  assert.equal(rows[0].tboMapFallbackDinnerTotal, 1800);
});

test('replaces nested CP options with MAP fallback options', () => {
  const rows = applyMapDinnerFallbackToRows([
    {
      provider: 'tbo',
      hotelCode: 'TBO-NESTED',
      hotelName: 'Nested Hotel',
      rating: 3,
      rateOptions: [
        { mealPlan: 'CP', price: 10000, bookingCode: 'CP-1' },
        { mealPlan: 'CP', price: 11000, bookingCode: 'CP-2' },
      ],
    },
  ], { preferredMealPlanCode: 'MAP', adultCount: 2, childCount: 0, roomCount: 1 }, config);

  assert.equal(rows.length, 1);
  assert.equal(rows[0].rateOptions.length, 2);
  assert.equal(rows[0].rateOptions.every((option: any) => option.mealPlan === 'MAP'), true);
  assert.equal(rows[0].rateOptions.every((option: any) => option.tboMapFallbackApplied === true), true);
});

test('keeps only nested real MAP options when CP and MAP share a property', () => {
  const rows = applyMapDinnerFallbackToRows([
    {
      provider: 'tbo',
      hotelCode: 'TBO-NESTED-MIXED',
      hotelName: 'Nested Mixed Hotel',
      rating: 4,
      rateOptions: [
        { mealPlan: 'CP', price: 10000, bookingCode: 'CP-1' },
        { mealPlan: 'MAP', price: 12000, bookingCode: 'MAP-1' },
      ],
    },
  ], { preferredMealPlanCode: 'MAP', adultCount: 2, childCount: 0, roomCount: 1 }, config);

  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].rateOptions, [
    { mealPlan: 'MAP', price: 12000, bookingCode: 'MAP-1' },
  ]);
});

test('does not change non-MAP requests', () => {
  const rows = [
    { provider: 'tbo', hotelCode: 'CP-ONLY', hotelName: 'TBO', rating: 5, mealPlan: 'CP', price: 10000 },
    { provider: 'offline', hotelCode: 'OFFLINE', hotelName: 'Offline', rating: 5, mealPlan: 'CP', price: 10000 },
  ];

  assert.deepEqual(
    applyMapDinnerFallbackToRows(rows, { preferredMealPlanCode: 'CP', adultCount: 2, childCount: 0, roomCount: 1 }, config),
    rows,
  );
});

test('keeps a real VSR CP rate when CP is requested', () => {
  const rows = applyMapDinnerFallbackToRows([
    { provider: 'tbo', hotelCode: 'TBO-REAL-CP', hotelName: 'Hotel', rating: 3, mealPlan: 'CP', price: 10000 },
  ], { preferredMealPlanCode: 'CP', adultCount: 2, childCount: 0, roomCount: 1 }, {
    ...config,
    breakfastRate: 400,
  });

  assert.equal(rows.length, 1);
  assert.equal(rows[0].price, 10000);
  assert.equal(rows[0].tboMapFallbackApplied, undefined);
});

test('converts VSR EP to CP with breakfast once and allocates it by room occupancy', () => {
  const input = [{
    provider: 'tbo', hotelCode: 'TBO-EP-CP', hotelName: 'Hotel', rating: 3,
    mealPlan: 'EP', price: 10000, totalFare: 10000, numberOfNights: 2,
    tboRoomNightBreakdown: [
      { roomNumber: 1, date: '2026-11-01', adults: 2, children: 1, allInAmount: 2500 },
      { roomNumber: 2, date: '2026-11-01', adults: 2, children: 0, allInAmount: 2500 },
      { roomNumber: 1, date: '2026-11-02', adults: 2, children: 1, allInAmount: 2500 },
      { roomNumber: 2, date: '2026-11-02', adults: 2, children: 0, allInAmount: 2500 },
    ],
  }];
  const context = { preferredMealPlanCode: 'CP', adultCount: 4, childCount: 1, roomCount: 2, numberOfNights: 2 };
  const rows = applyMapDinnerFallbackToRows(input, context, { ...config, breakfastRate: 400 });

  assert.equal(rows.length, 1);
  const fallback = rows[0];
  assert.equal(fallback.mealPlan, 'CP');
  assert.equal(fallback.supplierMealPlan, 'EP');
  assert.equal(fallback.tboMapFallbackBreakfastTotal, 4000);
  assert.equal(fallback.totalPrice, 14000);
  assert.equal(fallback.pricePerNight, 7000);
  assert.deepEqual(fallback.tboRoomNightBreakdown.map((roomNight: any) => roomNight.payableAmount), [3700, 3300, 3700, 3300]);
  assert.deepEqual(fallback.tboRoomNightBreakdown.map((roomNight: any) => roomNight.fallbackBreakfastAmount), [1200, 800, 1200, 800]);

  const repeated = applyMapDinnerFallbackToRows(rows, context, { ...config, breakfastRate: 400 });
  assert.equal(repeated[0].totalPrice, 14000);
  assert.equal(repeated[0].tboMapFallbackBreakfastTotal, 4000);
});

test('converts VSR EP to MAP with breakfast and configured dinner supplements', () => {
  const rows = applyMapDinnerFallbackToRows([
    { provider: 'tbo', hotelCode: 'TBO-EP-MAP', hotelName: 'Hotel', rating: 3, mealPlan: 'EP', price: 10000 },
  ], { preferredMealPlanCode: 'MAP', adultCount: 2, childCount: 1, roomCount: 1, numberOfNights: 2 }, {
    ...config,
    breakfastRate: 400,
  });

  assert.equal(rows.length, 1);
  assert.equal(rows[0].mealPlan, 'MAP');
  assert.equal(rows[0].supplierMealPlan, 'EP');
  assert.equal(rows[0].tboMapFallbackBreakfastTotal, 2400);
  assert.equal(rows[0].tboMapFallbackDinnerTotal, 7800);
  assert.equal(rows[0].totalPrice, 17800);
  assert.equal(rows[0].pricePerNight, 8900);
});

test('does not label VSR room only as MAP when dinner is unpriced', () => {
  const roomOnly = { provider: 'tbo', hotelCode: 'BUDGET', rating: 2, mealPlan: 'EP', price: 4000 };
  const context = { preferredMealPlanCode: 'MAP', adultCount: 2, childCount: 0, roomCount: 1, numberOfNights: 2 };
  assert.deepEqual(applyMapDinnerFallbackToRows([roomOnly], context, config), []);
  assert.deepEqual(applyMapDinnerFallbackToRows([roomOnly], context, config, true), [roomOnly]);

  const breakfast = applyMapDinnerFallbackToRows([roomOnly], { ...context, preferredMealPlanCode: 'CP' }, config);
  assert.equal(breakfast[0].mealPlan, 'CP');
  assert.equal(breakfast[0].tboMapFallbackBreakfastTotal, 1600);
});

test('retains EP only as a source for requested VSR CP/MAP fallbacks', () => {
  assert.equal(isEpFallbackSourceForMealPlan('CP', 'EP'), true);
  assert.equal(isEpFallbackSourceForMealPlan('MAP', 'Room Only'), true);
  assert.equal(isEpFallbackSourceForMealPlan('EP', 'EP'), false);
  assert.equal(isEpFallbackSourceForMealPlan('AP', 'EP'), false);
  assert.equal(isEpFallbackSourceForMealPlan('CP', 'CP'), false);
});

test('supplier meal-plan filtering keeps EP only when CP/MAP fallback is enabled', () => {
  assert.equal(shouldKeepSupplierRateForMealPlan('CP', 'Room Only', true), true);
  assert.equal(shouldKeepSupplierRateForMealPlan('MAP', 'EP', true), true);
  assert.equal(shouldKeepSupplierRateForMealPlan('MAP', 'Breakfast Only', true), true);
  assert.equal(shouldKeepSupplierRateForMealPlan('MAP', 'CP', false), false);
  assert.equal(shouldKeepSupplierRateForMealPlan('CP', 'MAP', true), false);
  assert.equal(shouldKeepSupplierRateForMealPlan('CP', 'EP', false), false);
  assert.equal(shouldKeepSupplierRateForMealPlan('MAP', 'EP', false), false);
  assert.equal(shouldKeepSupplierRateForMealPlan('CP', 'CP', false), true);
  assert.equal(shouldKeepSupplierRateForMealPlan('EP', 'CP', true), false);
  assert.equal(shouldKeepSupplierRateForMealPlan('', 'EP', false), true);
});

test('hides EP rows and nested EP options by default', () => {
  const rows = filterEpRows([
    { provider: 'offline', hotelCode: 'EP-ONLY', mealPlan: 'EP' },
    {
      provider: 'offline',
      hotelCode: 'MIXED',
      rateOptions: [
        { mealPlan: 'EP', price: 1000 },
        { mealPlan: 'CP', price: 1200 },
      ],
    },
  ] as any[], false);

  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].rateOptions, [{ mealPlan: 'CP', price: 1200 }]);
});
