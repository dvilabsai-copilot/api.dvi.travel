import test from 'node:test';
import assert from 'node:assert/strict';
import { canOfferAirportLeisureFitHere, resolveAirportLeisureWindow } from '../src/modules/itineraries/utils/departure-fit-here-policy.util';
const ctx = { source: 'Kovalam', destination: 'Trivandrum Airport', start: 480, deadline: 780 };
const rows = (arrival = '13:00:00') => [
  { item_type: 3, allow_break_hours: 1, allow_via_route: 0, via_location_name: 'Leisure / Shopping Time', hotspot_start_time: '08:00:00', hotspot_end_time: '11:00:00' },
  { item_type: 7, hotspot_start_time: '11:00:00', hotspot_end_time: arrival },
];
function db(destination = ctx.destination, type = 1, last = 2, end = '13:00:00') {
  return { dvi_itinerary_route_details: { findFirst: async (q: any) => q.orderBy ? { itinerary_route_ID: last } : { location_name: ctx.source, next_visiting_location: destination, route_start_time: '08:00:00', route_end_time: end } }, dvi_itinerary_plan_details: { findFirst: async () => ({ departure_type: type, departure_location: destination, trip_end_date_and_time: '17:00:00' }) } };
}
test('morning reporting time including exactly 1 PM is eligible in the API and preview policy', async () => {
  assert.deepEqual(resolveAirportLeisureWindow(rows(), ctx), { start: 480, deadline: 780 });
  assert.equal(await canOfferAirportLeisureFitHere(db(), 1, 2, rows()), true);
});
test('2:30 PM and 1:01 PM airport arrivals are ineligible, even with an earlier route deadline', async () => {
  for (const time of ['14:30:00', '13:01:00']) {
    assert.equal(resolveAirportLeisureWindow(rows(time), ctx), null);
    assert.equal(await canOfferAirportLeisureFitHere(db(), 1, 2, rows(time)), false);
  }
});
test('Air Port, railway and non-final routes do not offer the special anchor', async () => {
  assert.equal(await canOfferAirportLeisureFitHere(db('Trivandrum Air Port'), 1, 2, rows()), false);
  assert.equal(await canOfferAirportLeisureFitHere(db('Trivandrum Railway Station', 2), 1, 2, rows()), false);
  assert.equal(await canOfferAirportLeisureFitHere(db(ctx.destination, 1, 3), 1, 2, rows()), false);
});
test('normal sightseeing days and invalid timing do not offer a leisure anchor', async () => {
  const existing = [{ item_type: 4, hotspot_ID: 41 }, ...rows()];
  assert.equal(await canOfferAirportLeisureFitHere({}, 1, 2, existing), false);
  assert.equal(await canOfferAirportLeisureFitHere(db(ctx.destination, 1, 2, '07:00:00'), 1, 2, rows()), false);
  assert.equal(await canOfferAirportLeisureFitHere(db(), 1, 2, rows('not a time')), false);
});
