import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TimelineTravelDataService } from '../src/modules/itineraries/engines/helpers/timeline-travel-data.service';

const distanceHelper = {
  fromSourceAndDestination: async () => ({
    travelTime: '00:30:00',
    bufferTime: '00:10:00',
  }),
} as any;

const service = new TimelineTravelDataService(distanceHelper);

test('resolves hotspot and hotel location data with the original fallback fields', async () => {
  const tx = {
    dvi_hotspot_place: {
      findFirst: async () => ({ hotspot_city: 'Mysuru' }),
    },
    dvi_itinerary_plan_hotel_details: {
      findFirst: async () => ({ hotel_city: 'Coorg' }),
    },
  };
  assert.equal(await service.getHotspotLocationName(tx as any, 12), 'Mysuru');
  assert.equal(await service.getHotelLocationNameForRoute(tx as any, 1, 2), 'Coorg');
});

test('resolves numeric hotel city IDs from the city master and retains named legacy cities', async () => {
  let cityValue = '42';
  let cityRecord: { name: string } | null = { name: 'Thekkady' };
  let lookups = 0;
  const hotel = { hotel_name: 'Fixture Hotel', hotel_category: 0, hotel_latitude: '9.6', hotel_longitude: '77.1' };
  const tx = {
    dvi_itinerary_plan_hotel_details: { findFirst: async () => ({ hotel_id: 55 }) },
    dvi_hotel: { findFirst: async () => ({ ...hotel, hotel_city: cityValue }) },
    dvi_cities: {
      findUnique: async (query: unknown) => {
        assert.deepEqual(query, { where: { id: 42 }, select: { name: true } });
        lookups += 1;
        return cityRecord;
      },
    },
  } as any;
  assert.deepEqual(await service.getHotelDetailsForRoute(tx, 1, 2, 1), {
    hotelId: 55, hotelName: 'Fixture Hotel', hotelCity: 'Thekkady',
    coords: { lat: 9.6, lon: 77.1 }, isHouseboat: false,
  });
  cityRecord = null;
  assert.equal((await service.getHotelDetailsForRoute(tx, 1, 2, 1))?.hotelCity, null);
  cityValue = 'Munnar';
  assert.equal((await service.getHotelDetailsForRoute(tx, 1, 2, 1))?.hotelCity, 'Munnar');
  assert.equal(lookups, 2);
});

test('resolves preferred stored-location coordinates and preserves destination fallback order', async () => {
  const tx = {
    $queryRaw: async () => [{
      source_location_lattitude: 11.1,
      source_location_longitude: 75.2,
      destination_location_lattitude: 12.3,
      destination_location_longitude: 76.4,
    }],
  };
  assert.deepEqual(await service.resolvePlaceCoords(tx as any, 'Mysuru', 'destination'), { lat: 12.3, lon: 76.4 });
  assert.equal(await service.resolvePlaceCoords({ $queryRaw: async () => [] } as any, 'Hotel'), undefined);
});

test('uses the coordinates from the stored-location side that matches the requested city', async () => {
  const tx = {
    $queryRaw: async () => [{
      source_location: 'Mysore',
      source_location_city: 'Mysuru',
      destination_location: 'PBEL City',
      destination_location_city: 'Hyderabad',
      source_location_lattitude: 12.2958,
      source_location_longitude: 76.6394,
      destination_location_lattitude: 17.3597,
      destination_location_longitude: 78.3719,
    }],
  };

  assert.deepEqual(await service.resolvePlaceCoords(tx as any, 'Mysore', 'destination'), {
    lat: 12.2958,
    lon: 76.6394,
  });
});

test('calculates pure travel time and projected arrival using the shared distance helper', async () => {
  assert.equal(await service.calculateTravelTime(tx as any, 'Mysuru', 'Coorg'), '00:30:00');
  const projected = await service.calculateProjectedArrivalToRouteDestination(
    tx as any,
    { next_visiting_location: 'Coorg' },
    'Mysuru',
    3600,
  );
  assert.deepEqual(projected, { projectedArrivalSeconds: 6000, travelToDestSeconds: 2400 });
});

const tx = { $queryRaw: async () => [] };
