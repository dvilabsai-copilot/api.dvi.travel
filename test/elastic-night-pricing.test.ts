import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildNightPriceComparison } from '../src/modules/itineraries/services/elastic-night-pricing';
import type { NightRoutePlan } from '../src/modules/itineraries/services/elastic-contract';
import type { HotelSelectionGroupView } from '../src/modules/itineraries/utils/hotel-selection-view-state.util';

const date = (day: number) => `2027-01-0${day}`;
const plan: NightRoutePlan = { departureTime: 1260, routes: [1,2,3,4].map(day => ({
  day, date: date(day), from: 'A', to: 'B', ...(day === 2 ? { added: true as const } : {}),
})) };
function group(groupType: number, rates: [number, number, string][]): HotelSelectionGroupView {
  return {
    label: 'Selected package', groupType, selectionStatus: 'SELECTED', totalAmount: rates.reduce((sum, row) => sum + row[1], 0),
    routes: rates.map(([day, pricePerNight, property]) => ({
      routeDate: date(day), routeId: day, selectionStatus: 'SELECTED',
      selected: {
        provider: 'axisrooms', providerHotelCode: property, canonicalHotelId: null, hotelCode: property,
        hotelName: property, roomType: 'Deluxe', mealPlan: 'CP', selectionKey: null,
        rateOptionId: null, supplierBookingCode: null, pricePerNight, totalPrice: pricePerNight, selectedPriceSnapshot: null,
      },
    })),
  };
}
const before = { totalVehicleAmount: 16214.5 };
const after = { totalVehicleAmount: 18767.05, totalHotelAmount: 12500 };
const revised = group(1, [[1, 4000, 'Munnar hotel'], [2, 4100, 'Munnar hotel'], [3, 4400, 'Alleppey hotel']]);

test('uses the matching priced package across shifted dates and separates vehicle from hotels', () => {
  const original = group(4, [[1, 7000, 'Different hotel'], [2, 6000, 'Alleppey hotel']]);
  const matching = group(2, [[1, 4000, 'Munnar hotel'], [2, 4399.98, 'Alleppey hotel']]);
  const result = buildNightPriceComparison(plan, before, after, [original, matching], revised, 4);

  assert.deepEqual(result, {
    hotel: { before: 8399.98, after: 12500, addedNight: { date: date(2), name: 'Munnar hotel', amount: 4100 } },
    vehicle: { before: 16214.5, after: 18767.05 },
  });
});

test('shows the verified added night without using an unpriced or mismatched baseline', () => {
  const unpriced = group(1, [[1, 0, 'Munnar hotel'], [2, 0, 'Alleppey hotel']]);
  const changed = group(2, [[1, 4000, 'Munnar hotel'], [2, 4400, 'Alleppey hotel']]);
  changed.routes[1].selected!.mealPlan = 'MAP';
  const result = buildNightPriceComparison(plan, before, after, [unpriced, changed], revised);

  assert.equal(result?.hotel?.before, undefined);
  assert.equal(result?.hotel?.addedNight.amount, 4100);
  assert.equal(result?.vehicle?.after, 18767.05);
});

test('withholds hotel costs that do not reconcile to the saved quote', () => {
  const result = buildNightPriceComparison(plan, before, { ...after, totalHotelAmount: 10000 }, [], revised);
  assert.deepEqual(result, { vehicle: { before: 16214.5, after: 18767.05 } });
});

test('uses the verified stay total when a nightly route card repeats a previous rate', () => {
  const matching = group(1, [[1, 4000, 'Munnar hotel'], [2, 4400, 'Alleppey hotel']]);
  matching.totalAmount = 8399.98;
  const displayed = group(1, [[1, 4000, 'Munnar hotel'], [2, 4100, 'Munnar hotel'], [3, 4400, 'Alleppey hotel']]);
  displayed.routes[2].selected!.pricePerNight = 4500;
  const result = buildNightPriceComparison(plan, before, after, [matching], displayed, 1);

  assert.equal(result?.hotel?.before, 8399.98);
  assert.equal(result?.hotel?.after, 12500);
  assert.equal(result?.hotel?.addedNight.amount, 4100);
});
