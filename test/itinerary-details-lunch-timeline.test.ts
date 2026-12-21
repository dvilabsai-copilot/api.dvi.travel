import assert from 'node:assert/strict';
import test from 'node:test';
import { ItineraryDetailsService } from '../src/modules/itineraries/itinerary-details.service';

const details = new ItineraryDetailsService({} as any, {} as any, {} as any);
const row = (id: number, from: string, to: string, fields: Record<string, unknown> = {}) => ({
  route_hotspot_ID: id, item_type: 3, hotspot_ID: 0, allow_break_hours: 0, allow_via_route: 0,
  hotspot_start_time: new Date(`1970-01-01T${from}:00Z`), hotspot_end_time: new Date(`1970-01-01T${to}:00Z`), ...fields,
});
const stop = 'Nala International, Kothamangalam';
const inbound = row(4, '11:12', '12:36', {
  allow_via_route: 1, via_location_name: 'Lunch at ' + stop, hotspot_travelling_distance: '56.60',
});
const wait = row(5, '12:36', '13:00', { allow_break_hours: 1 });
const lunch = row(6, '13:00', '13:45', { allow_break_hours: 1, via_location_name: 'Lunch Break' });
const outbound = row(7, '13:45', '14:34', { hotspot_ID: 228, hotspot_travelling_distance: '27.10' });
const visit = row(8, '14:34', '14:54', { item_type: 4, hotspot_ID: 228 });
const parts = (rows: ReturnType<typeof row>[]) => [...(details as any).resolveSightseeingLunchParts(rows)];

test('recognizes the named lunch drive pair with or without a saved pre-lunch wait', () => {
  const expected = [
    [4, { side: 'before-lunch', venue: stop }],
    [7, { side: 'after-lunch', venue: stop }],
  ];
  assert.deepEqual(parts([inbound, wait, lunch, outbound, visit]), expected);
  assert.deepEqual(parts([{ ...inbound, hotspot_end_time: lunch.hotspot_start_time }, lunch, outbound, visit]), expected);
});

test('leaves ordinary breaks and incomplete named routes to existing timeline handling', () => {
  assert.deepEqual(parts([lunch, outbound, visit]), []);
  assert.deepEqual(parts([inbound, wait, lunch, visit]), []);
  assert.deepEqual(parts([inbound, { ...wait, hotspot_start_time: inbound.hotspot_start_time }, lunch, outbound, visit]), []);
  assert.deepEqual(parts([{ ...inbound, via_location_name: 'Another waypoint' }, wait, lunch, outbound, visit]), []);
});

test('keeps legacy split drives around lunch without assigning a restaurant', () => {
  const legacy = row(4, '11:12', '13:00', { hotspot_ID: 228, hotspot_travelling_distance: '56.60' });
  assert.deepEqual(parts([legacy, lunch, outbound, visit]), [
    [4, { side: 'before-lunch', venue: undefined }],
    [7, { side: 'after-lunch', venue: undefined }],
  ]);
});
