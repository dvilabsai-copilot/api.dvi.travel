import test from 'node:test';
import assert from 'node:assert/strict';
import { refreshFinalHotelArrival } from '../src/modules/itineraries/services/hotel-arrival-reconciliation';
import { TimeConverter } from '../src/modules/itineraries/engines/helpers/time-converter';

const clock = (time: string) => TimeConverter.toDate(time);
function fixture() {
  const state = {
    via: 0, limit: 500, missing: false,
    hotel: { code: '1225239', lat: 9.904636, lon: 78.096664 },
    night: { itinerary_route_ID: 11, no_of_days: 11, vehicle_usage: 'ACTIVE' as const, next_visiting_location: 'Madurai',
      route_end_time: clock('20:00:00'), via_selected_hotspot_ids: [] },
    writes: [] as number[],
  };
  const rows: any[] = [
    { item_type: 3, hotspot_travelling_distance: '4.70' },
    { item_type: 4, hotspot_ID: 41 },
    { item_type: 3, hotspot_travelling_distance: '25.10' },
    { item_type: 4, hotspot_ID: 636 },
    { item_type: 3, allow_break_hours: 1, hotspot_travelling_distance: '0.10' },
    { item_type: 5, hotspot_travelling_distance: '188.31', hotspot_start_time: clock('13:45:00'), hotspot_end_time: clock('18:31:00') },
    { item_type: 6, hotspot_start_time: clock('18:31:00'), hotspot_end_time: clock('18:31:00'), hotspot_traveling_time: clock('00:00:00') },
  ].map((r, index) => ({ ...r, itinerary_route_ID: 11, route_hotspot_ID: index }));
  const tx: any = {
    dvi_itinerary_route_hotspot_details: { findMany: async () => rows, update: async ({ where, data }: any) => {
      state.writes.push(where.route_hotspot_ID);
      Object.assign(rows[where.route_hotspot_ID], data);
    }},
    dvi_itinerary_via_route_details: { count: async () => state.via },
    dvi_hotspot_place: { findUnique: async ({ where }: any) => {
      assert.equal(where.hotspot_ID, 636);
      return { hotspot_latitude: '9.297193485', hotspot_longitude: '79.0713404' };
    }},
    dvi_itinerary_plan_details: { findUnique: async () => ({ selected_hotel_group_type: null }) },
    dvi_itinerary_plan_hotel_details: {
      findFirst: async () => ({ hotel_id: null }),
      findMany: async () => [{ hotel_code: state.hotel.code, hotel_provider: 'tbo' }],
    },
    tbo_hotel_master: { findUnique: async () => ({ tbo_hotel_code: state.hotel.code, status: 1,
      hotel_latitude: state.hotel.lat, hotel_longitude: state.hotel.lon }) },
    dvi_global_settings: { findFirst: async () => ({ itinerary_distance_limit: state.limit,
      itinerary_travel_by_road_buffer_time: clock('01:00:00') }) },
  };
  const run = () => refreshFinalHotelArrival(tx, 10, state.night, async (from, to) => {
    assert.deepEqual(from, { lat: 9.297193, lon: 79.07134 });
    assert.deepEqual(to, { lat: state.hotel.lat, lon: state.hotel.lon });
    if (state.missing) return null;
    return state.hotel.code === '1225239' ? { distanceKm: 150.7657, durationMinutes: 140.58 }
      : { distanceKm: 146.7836, durationMinutes: 135.29 };
  });
  return { state, rows, run };
}

test('Regency then Poppys updates only the final drive and check-in, with buffer counted once', async () => {
  const { state, rows, run } = fixture();
  await run();
  assert.equal(rows[5].hotspot_travelling_distance, '150.77');
  assert.deepEqual(rows[5].hotspot_end_time, clock('17:06:00'));
  state.hotel = { code: '1367084', lat: 9.94503, lon: 78.16507 };
  await run();
  await run();
  assert.equal(rows[5].hotspot_travelling_distance, '146.78');
  assert.deepEqual(rows[5].hotspot_start_time, clock('13:45:00'));
  assert.deepEqual(rows[5].hotspot_end_time, clock('17:01:00'));
  assert.deepEqual(rows[6].hotspot_start_time, rows[5].hotspot_end_time);
  assert.deepEqual(rows[6].hotspot_end_time, rows[6].hotspot_start_time);
  assert.deepEqual(state.writes, [5, 6, 5, 6, 5, 6]);
});

test('missing road, late check-in and excessive day distance fail before any updates', async () => {
  const { state, rows, run } = fixture();
  state.missing = true;
  await assert.rejects(run(), /Cannot verify/);
  state.missing = false;
  state.night.route_end_time = clock('17:05:00');
  await assert.rejects(run(), /scheduled end/);
  state.night.route_end_time = clock('20:00:00');
  rows[0].hotspot_travelling_distance = '275.00';
  await assert.rejects(run(), /450.87 km exceeds the 450 km/);
  assert.deepEqual(state.writes, []);
});

test('leave via, manual, split, single-marker and empty timelines unchanged', async () => {
  const { state, rows, run } = fixture();
  state.via = 1;
  await run();
  state.via = 0;
  rows[5].hotspot_plan_own_way = 1;
  await run();
  rows[5].hotspot_plan_own_way = 0;
  rows[4].allow_break_hours = 0;
  await run();
  rows.splice(0, 6);
  await run();
  rows.length = 0;
  await run();
  assert.deepEqual(state.writes, []);
});
