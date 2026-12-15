import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HotelTravelBuilder, isDirectCityTransfer } from '../src/modules/itineraries/engines/helpers/hotel-travel.builder';
import { dailyViolations } from '../src/modules/itineraries/engines/helpers/strict-daily-km.helper';

const chennai = { lat: 13.0843007, lon: 80.2704622 };
const trichy = { lat: 10.7904833, lon: 78.7046725 };
const direct = {
  routeSource: 'Chennai', source: 'Chennai', destination: 'Trichy',
  routeStart: chennai, origin: { ...chennai },
  hasHotelPoint: false, hasSightseeing: false, hasVia: false,
};

test('Day 7 city fallback uses the Chennai–Trichy stored journey and retains the road buffer', async () => {
  const tx = {
    dvi_stored_locations: {
      findFirst: async ({ where }: any) => {
        assert.equal(where.source_location, 'Chennai');
        assert.equal(where.destination_location, 'Trichy');
        return { distance: 331.355, duration: '4 hours 26 mins' };
      },
    },
    dvi_global_settings: {
      findFirst: async () => ({ itinerary_travel_by_road_buffer_time: new Date('1970-01-01T01:00:00Z') }),
    },
  };
  const opts = {
    planId: 1, routeId: 7, order: 1, userId: 1, startTime: '09:00:00', travelLocationType: 2 as const,
    sourceLocationName: direct.source, destinationLocationName: direct.destination,
    sourceCoords: chennai, destCoords: trichy, preferStoredRouteDistance: isDirectCityTransfer(direct),
  };
  const builder = new HotelTravelBuilder();
  const { row, nextTime } = await builder.buildToHotel(tx as any, opts);
  assert.equal(row.hotspot_travelling_distance, '331.36');
  assert.equal(nextTime, '14:26:00');
  const routes = [{ itinerary_route_ID: 7, no_of_days: 7 }];
  assert.deepEqual(dailyViolations(routes, [row], 450), []);

  const verified = await builder.buildToHotel(tx as any, {
    ...opts, scheduledRoadLeg: { distanceKm: 451, travelTime: '08:10:00', bufferTime: '01:00:00' },
  });
  assert.equal(dailyViolations(routes, [verified.row], 450)[0].km, 451);
});

test('city distance cannot replace a hotel, sightseeing, via, changed pickup or local journey', () => {
  for (const change of [
    { hasHotelPoint: true }, { hasSightseeing: true }, { hasVia: true },
    { origin: { lat: 13.02, lon: 80.23 } }, { source: 'Chennai Airport' },
    { destination: 'Chennai' }, { routeStart: null }, { origin: undefined },
  ]) {
    assert.equal(isDirectCityTransfer({ ...direct, ...change }), false, JSON.stringify(change));
  }
});

test('hotel travel arrival is calculated from the actual start plus route duration', async () => {
  const builder = new HotelTravelBuilder();
  const travelBuilder = (builder as any).travelBuilder;

  travelBuilder.distanceHelper = {
    fromSourceAndDestination: async () => ({
      distanceKm: 226.49,
      travelTime: '05:32:00',
      bufferTime: '00:00:00',
    }),
  };

  const result = await builder.buildToHotel({} as any, {
    planId: 12032,
    routeId: 1,
    order: 1,
    startTime: '13:00:00',
    travelLocationType: 2,
    userId: 1,
    sourceLocationName: 'Bangalore, International Airport',
    destinationLocationName: 'Rio Meridian Hotel',
  });

  assert.equal(result.row.hotspot_start_time instanceof Date, true);
  assert.equal(result.row.hotspot_end_time instanceof Date, true);
  assert.equal(result.nextTime, '18:32:00');
});
