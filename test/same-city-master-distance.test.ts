import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DistanceHelper } from '../src/modules/itineraries/engines/helpers/distance.helper';

const city = { lat: 13.6287557, lon: 79.4191795 };
const master = {
  source_location: 'Tirupathi',
  destination_location: 'Tirupathi',
  source_location_lattitude: String(city.lat),
  source_location_longitude: String(city.lon),
  destination_location_lattitude: String(city.lat),
  destination_location_longitude: String(city.lon),
  distance: 10,
  duration: '0 hours 24 mins',
  status: 1,
  deleted: 0,
};

function fixture(record: typeof master | null = master) {
  const queries: any[] = [];
  const tx = {
    dvi_global_settings: {
      findFirst: async () => ({
        itinerary_local_speed_limit: 10,
        itinerary_outstation_speed_limit: 50,
        itinerary_travel_by_road_buffer_time: new Date(3600000),
        itinerary_common_buffer_time: new Date(3600000),
      }),
    },
    dvi_stored_locations: {
      findFirst: async ({ where }: any) => {
        queries.push(where);
        if (!record || Object.entries(where).some(([key, value]) =>
          record[key as keyof typeof master] !== value)) return null;
        return record;
      },
    },
  } as any;
  return { tx, queries };
}

test('direct same-city master journey uses 10 km, 24 minutes and existing buffer', async () => {
  const { tx, queries } = fixture();
  const result = await new DistanceHelper().fromSourceAndDestination(
    tx, 'Tirupathi', 'Tirupathi', 2, city, { ...city }, true,
  );
  assert.deepEqual(result, { distanceKm: 10, travelTime: '00:24:00', bufferTime: '01:00:00' });
  assert.deepEqual(queries, [{ deleted: 0, status: 1, source_location: 'Tirupathi', destination_location: 'Tirupathi' }]);
});

test('same-city lookup without explicit preference does not substitute the master distance', async () => {
  const { tx, queries } = fixture();
  const result = await new DistanceHelper().fromSourceAndDestination(
    tx, 'Tirupathi', 'Tirupathi', 1, city, city,
  );
  assert.equal(result.distanceKm, 0);
  assert.equal(result.travelTime, '00:05:00');
  assert.equal(queries.length, 0);
});

test('different physical points in the same city retain coordinate-based distance', async () => {
  const { tx, queries } = fixture();
  const other = { lat: city.lat + 0.005, lon: city.lon };
  const result = await new DistanceHelper().fromSourceAndDestination(
    tx, 'Tirupathi', 'Tirupathi', 1, city, other, true,
  );
  assert.ok(result.distanceKm > 0 && result.distanceKm < 2);
  assert.equal(queries.length, 0);
});

test('matching names and identical points are insufficient when master coordinates differ', async () => {
  const { tx } = fixture();
  const other = { lat: city.lat + 0.005, lon: city.lon };
  const result = await new DistanceHelper().fromSourceAndDestination(
    tx, 'Tirupathi', 'Tirupathi', 1, other, other, true,
  );
  assert.equal(result.distanceKm, 0);
});

for (const [label, record] of [
  ['inactive master', { ...master, status: 0 }],
  ['deleted master', { ...master, deleted: 1 }],
  ['zero-distance master', { ...master, distance: 0 }],
  ['invalid duration', { ...master, duration: '' }],
  ['missing master', null],
] as const) {
  test(`${label} must not supply a positive master distance`, async () => {
    const { tx } = fixture(record);
    const result = await new DistanceHelper().fromSourceAndDestination(
      tx, 'Tirupathi', 'Tirupathi', 1, city, city, true,
    );
    assert.equal(result.distanceKm, 0);
    assert.equal(result.travelTime, '00:05:00');
  });
}

test('existing explicit intercity master lookup is unchanged', async () => {
  const { tx, queries } = fixture({ ...master, destination_location: 'Tirumala', distance: 21.16, duration: '22 mins' });
  const result = await new DistanceHelper().fromSourceAndDestination(
    tx, 'Tirupathi', 'Tirumala', 2, city, { lat: 13.6807357, lon: 79.3508975 }, true,
  );
  assert.deepEqual(result, { distanceKm: 21.16, travelTime: '00:22:00', bufferTime: '01:00:00' });
  assert.equal(queries.length, 1);
  assert.equal(queries[0].status, undefined);
});


test('empty same-city hotel journey retains verified master distance', async () => {
  const { HotelTravelBuilder } = await import('../src/modules/itineraries/engines/helpers/hotel-travel.builder');
  const { dailyViolations } = await import('../src/modules/itineraries/engines/helpers/strict-daily-km.helper');

  const { tx } = fixture();

  const result = await new HotelTravelBuilder().buildToHotel(tx, {
    planId: 1,
    routeId: 1,
    order: 1,
    startTime: '09:00:00',
    travelLocationType: 2,
    userId: 1,
    sourceLocationName: 'Tirupathi',
    destinationLocationName: 'Tirupathi',
    sourceCoords: city,
    destCoords: { ...city },
    preferStoredRouteDistance: true,
  });

  assert.equal(result.row.item_type, 5);
  assert.equal(result.row.hotspot_travelling_distance, '10.00');
  assert.equal(result.nextTime, '10:24:00');

  assert.deepEqual(
    dailyViolations(
      [{ itinerary_route_ID: 1, no_of_days: 2 }],
      [result.row],
      450,
    ),
    [],
  );
});

test('unverified hotel distance remains rejected', async () => {
  const { HotelTravelBuilder } = await import('../src/modules/itineraries/engines/helpers/hotel-travel.builder');
  const { dailyViolations } = await import('../src/modules/itineraries/engines/helpers/strict-daily-km.helper');

  const { tx } = fixture(null);

  const result = await new HotelTravelBuilder().buildToHotel(tx, {
    planId: 1,
    routeId: 1,
    order: 1,
    startTime: '09:00:00',
    travelLocationType: 2,
    userId: 1,
    sourceLocationName: 'Tirupathi',
    destinationLocationName: 'Tirupathi',
    sourceCoords: city,
    destCoords: { ...city },
    preferStoredRouteDistance: true,
  });

  assert.equal(result.row.hotspot_travelling_distance, null);

  assert.throws(
    () => dailyViolations(
      [{ itinerary_route_ID: 1, no_of_days: 2 }],
      [result.row],
      450,
    ),
    /Cannot verify daily travel kilometres/,
  );
});
