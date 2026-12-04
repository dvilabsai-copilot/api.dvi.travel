import assert from 'node:assert/strict';
import test from 'node:test';
import { getFrozenRevisionHotels } from '../src/modules/itineraries/services/itinerary-revision.service';
import { ItinerariesController } from '../src/modules/itineraries/itineraries.controller';

function fixture() {
  const rows = [1000, 3700].map((base, i) => {
    const margin = base * 0.12;
    const payable = base + margin + 0.02;
    const cardQuote = { basis: 'ROUTE_NIGHT', routeId: 28751, date: '2027-01-18', currency: 'INR', roomCount: 1, baseAmount: 0, payableAmount: payable };
    return { groupType: i + 1, itineraryRouteId: 28751, date: '2027-01-18',
      itineraryPlanHotelDetailsId: 67905 + i, hotelCode: String(150 + i),
      roomType: 'STANDARD COTTAGE', mealPlan: 'CP', isSelected: true,
      roomRate: base, totalRoomCost: base, hotelMarginBaseAmount: base,
      hotelMarginPercentage: 12, hotelMarginAmount: margin, totalHotelCost: payable,
      hotelMarginGstAmount: margin * .18, cardQuote };
  });
  return { hotels: rows, hotelTabs: rows.map(row => ({ groupType: row.groupType, totalAmount: row.totalHotelCost })),
    hotelSelectionState: rows.map(row => ({ groupType: row.groupType, routes: [{ routeId: row.itineraryRouteId,
      routeDate: row.date, selectionStatus: 'SELECTED', selected: {
        itineraryPlanHotelDetailsId: row.itineraryPlanHotelDetailsId, hotelCode: row.hotelCode,
        roomType: row.roomType, mealPlan: row.mealPlan, provider: null, selectedPriceSnapshot: null,
        roomRate: 0, totalRoomCost: 0, hotelMarginBaseAmount: 0, hotelMarginPercentage: 0, hotelMarginAmount: 0,
        pricePerNight: row.totalHotelCost, totalPrice: row.totalHotelCost, cardQuote: { ...row.cardQuote },
      } }] })) };
}

test('legacy frozen hotel pricing restores saved components without repricing or mutating the quote', () => {
  const input = fixture();
  const before = JSON.stringify(input);
  const output: any = getFrozenRevisionHotels(input as any, {});
  assert.deepEqual(output.hotelSelectionState.map((g: any) => g.routes[0].selected.totalRoomCost), [1000, 3700]);
  assert.deepEqual(output.hotelSelectionState.map((g: any) => g.routes[0].selected.hotelMarginAmount), [120, 444]);
  assert.deepEqual(output.hotelSelectionState.map((g: any) => g.routes[0].selected.hotelMarginPercentage), [12, 12]);
  assert.deepEqual(output.hotelSelectionState.map((g: any) => g.routes[0].selected.cardQuote.baseAmount), [1000, 3700]);
  assert.deepEqual(output.hotels.map((r: any) => r.cardQuote.baseAmount), [1000, 3700]);
  assert.deepEqual(output.hotelTabs, input.hotelTabs);
  assert.deepEqual(output.hotels.map((r: any) => r.totalHotelCost), input.hotels.map(r => r.totalHotelCost));
  assert.deepEqual(output.hotels.map((r: any) => r.hotelMarginGstAmount), input.hotels.map(r => r.hotelMarginGstAmount));
  assert.equal(JSON.stringify(input), before);
  assert.equal(getFrozenRevisionHotels(input as any, { groupType: 2 }).hotels.length, 1);
});

test('frozen pricing does not copy another selection or override a supplier snapshot', () => {
  const input = fixture();
  input.hotelSelectionState[0].routes[0].selected.itineraryPlanHotelDetailsId = 99999;
  (input.hotelSelectionState[1].routes[0].selected as any).selectedPriceSnapshot = { provider: 'tbo' };
  const output = getFrozenRevisionHotels(input as any, {});
  assert.deepEqual(output, input);
});

test('compact hotel API preserves the normalized route-night quote over an anchor snapshot quote', () => {
  const controller = Object.create(ItinerariesController.prototype) as ItinerariesController;
  const correctQuote = { basis: 'ROUTE_NIGHT', routeId: 8187, date: '2026-12-19', roomCount: 1, currency: 'INR', baseAmount: 8932.43, payableAmount: 9825.67 };
  const staleQuote = { ...correctQuote, routeId: 8186, date: '2026-12-18', baseAmount: 19722.45, payableAmount: 21694.70 };
  const result = (controller as any).buildCompactHotelAvailabilityResponse({ response: {
    hotels: [], hotelTabs: [], hotelSelectionState: [{ groupType: 4, routes: [{ routeId: 8187, routeDate: '2026-12-19', selectionStatus: 'SELECTED', selected: {
      itineraryPlanHotelDetailsId: 9599, cardQuote: correctQuote, selectedPriceSnapshot: { cardQuote: staleQuote },
    } }] }],
  }, changeSummary: null }, null, false);
  assert.deepEqual(result.hotelDetails.hotelSelectionState[0].routes[0].selected.cardQuote, correctQuote);
});
