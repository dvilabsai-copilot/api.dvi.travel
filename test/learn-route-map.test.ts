import test from 'node:test';
import assert from 'node:assert/strict';
import { matchSavedRoadLegs, savedRouteStops } from '../src/modules/itineraries/services/learn-route-map';

test('matches drives by scheduled time even with repeated order numbers and lunch before a manual visit', () => {
  const day = { routeId: 1, route: { from: 'Airport', to: 'Hotel' }, points: [{ ref: 'h3', name: 'Beach', point: null }], vias: [] } as any;
  const row = (item_type: number, start: string, end: string, extra = {}) => ({
    item_type, hotspot_start_time: '1970-01-01T' + start + ':00Z', hotspot_end_time: '1970-01-01T' + end + ':00Z',
    itinerary_route_ID: 1, status: 1, deleted: 0, hotspot_ID: 3, ...extra,
  });
  const rows = [row(4, '13:45', '14:45', { hotspot_plan_own_way: 1 }), row(1, '08:00', '09:00'),
    row(3, '13:00', '13:45', { allow_break_hours: 1 }), row(3, '12:20', '12:40', { hotspot_travelling_distance: '0.90' }),
    row(5, '14:45', '15:00'), row(6, '15:00', '15:00')];
  const stops = savedRouteStops(day, rows as any);
  assert.deepEqual(stops.map(s => s.name), ['Airport', 'Beach', 'Hotel']);
  assert.equal(stops[1].manual, true);
  assert.deepEqual(stops[1].incoming, { start: 740, end: 760, km: 0.9 });
  assert.equal(stops[1].point, null);
  const verified = { km: 0.9, minutes: 3, coordinates: [] };
  const wrongGraph = { ...verified, km: 0 };
  assert.deepEqual(matchSavedRoadLegs(stops, [verified, verified]), [verified, null]);
  assert.deepEqual(matchSavedRoadLegs(stops, [wrongGraph, verified]), [null, null]);
  assert.deepEqual(savedRouteStops(day, []), []);
});
