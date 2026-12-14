import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveDirectAirportHotelPickup, shouldOmitSyntheticDepartureStart } from '../src/modules/itineraries/utils/departure-timeline-display.util';

test('transfer-only final day has no invented breakfast regardless of terminal name', () => {
  assert.equal(shouldOmitSyntheticDepartureStart({ routeIndex: 2, routeCount: 3,
    rows: [{ item_type: 7 }] }), true);
});

test('real refreshment, sightseeing, empty and non-final days retain existing start display', () => {
  for (const rows of [[], [{ item_type: 1 }, { item_type: 7 }],
    [{ item_type: 4 }, { item_type: 7 }]]) {
    assert.equal(shouldOmitSyntheticDepartureStart({ routeIndex: 2, routeCount: 3, rows }), false);
  }
  assert.equal(shouldOmitSyntheticDepartureStart({ routeIndex: 0, routeCount: 3,
    rows: [{ item_type: 7 }] }), false);
});

test('single-day transfer-only itinerary also avoids a synthetic breakfast', () => {
  assert.equal(shouldOmitSyntheticDepartureStart({ routeIndex: 0, routeCount: 1,
    rows: [{ item_type: '7' }] }), true);
});

test('generated hotel leisure followed by airport transfer displays the selected hotel pickup', () => {
  const leisure = { item_type: 3, allow_break_hours: 1, via_location_name: 'Leisure / Shopping Time' };
  const transfer = { item_type: 7 };
  const rows = [leisure, transfer];
  assert.equal(resolveDirectAirportHotelPickup(rows, 'Devis Grand Hotel', false), 'Devis Grand Hotel');
  assert.equal(resolveDirectAirportHotelPickup(rows, 'Devis Grand Hotel', true), null);
  assert.equal(resolveDirectAirportHotelPickup(rows, null, false), null);

  for (const otherRows of [[], [transfer], [leisure, { item_type: 4 }, transfer],
    [{ ...leisure, allow_via_route: 1 }, transfer]]) {
    assert.equal(resolveDirectAirportHotelPickup(otherRows, 'Devis Grand Hotel', false), null);
  }
});

test('a single direct airport transfer displays the selected hotel when the saved airport buffer matches', () => {
  const transfer = {
    item_type: 7,
    hotspot_traveling_time: '02:24:00',
    itinerary_travel_type_buffer_time: '01:06:00',
  };
  assert.equal(resolveDirectAirportHotelPickup([transfer], 'THE PATIO', false), 'THE PATIO');
  assert.equal(resolveDirectAirportHotelPickup([transfer], 'THE PATIO', true), null);
  assert.equal(resolveDirectAirportHotelPickup([transfer], null, false), null);
  assert.equal(resolveDirectAirportHotelPickup([
    { ...transfer, itinerary_travel_type_buffer_time: '00:00:00' },
  ], 'THE PATIO', false), null);
  assert.equal(resolveDirectAirportHotelPickup([
    { item_type: 4 }, transfer,
  ], 'THE PATIO', false), null);
});
