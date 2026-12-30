import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveSelectedSameCityRoad } from '../src/modules/itineraries/engines/helpers/selected-same-city-road.helper';
import { dailyViolations } from '../src/modules/itineraries/engines/helpers/strict-daily-km.helper';
import { HotelTravelBuilder } from '../src/modules/itineraries/engines/helpers/hotel-travel.builder';
import { ReturnSegmentBuilder } from '../src/modules/itineraries/engines/helpers/return-segment.builder';

const origin = { lat: 13.0827, lon: 80.2707 };
const end = { lat: 13.0900, lon: 80.2707 };
const exact = {
  location_ID: 42, status: 1, deleted: 0,
  source_location: 'Chennai', destination_location: 'Chennai',
  source_location_lattitude: String(origin.lat), source_location_longitude: String(origin.lon),
  destination_location_lattitude: String(origin.lat), destination_location_longitude: String(origin.lon),
  distance: 16.25, duration: '0 hours 30 mins',
};
const newerDuplicate = {
  ...exact, location_ID: 99, source_location_lattitude: '13.2',
};
const input = {
  locationId: 42, source: 'Chennai', destination: 'Chennai',
  origin, destinationPoint: origin, bufferTime: '01:00:00',
};
function fixture(rows: any[] = [newerDuplicate, exact]) {
  const queries: any[] = [];
  const tx = {
    dvi_stored_locations: {
      findFirst: async ({where}: any) => {
        queries.push(where);
        return rows.find(row => Object.entries(where).every(([key, val]) => row[key] === val)) ?? null;
      },
    },
  };
  return {tx, queries};
}

test('Chennai same-city journey uses the selected master, not a newer duplicate', async () => {
  const { tx, queries } = fixture();
  const road = await resolveSelectedSameCityRoad(tx,input);
  assert.deepEqual(road, { distanceKm: 16.25, travelTime: '00:30:00', bufferTime: '01:00:00' });
  assert.deepEqual(queries,[{location_ID:42,status:1,deleted:0}]);
  const built = await new HotelTravelBuilder().buildToHotel(tx as any,{
    planId:1, routeId:2, order:1, startTime:'09:00:00', travelLocationType:2,
    userId:1, sourceLocationName:'Chennai', destinationLocationName:'Chennai',
    sourceCoords:origin,destCoords:origin,scheduledRoadLeg:road!,
  });
  assert.equal(built.row.hotspot_travelling_distance,'16.25');
  assert.equal(built.nextTime,'10:30:00');
  assert.deepEqual(dailyViolations([{itinerary_route_ID:2,no_of_days:2}],[built.row],450),[]);
});

test('same-city route with distinct original anchors uses its matching stored road distance', async () => {
  const {tx}=fixture([{...exact,destination_location_lattitude:String(end.lat),distance:27}]);
  assert.equal((await resolveSelectedSameCityRoad(tx,{...input,destinationPoint:end}))?.distanceKm,27);
});

test('Lambasingi stationary route is persisted as verified zero for hotel and departure transfers', async () => {
  const city = 'Lambasingi, Andhra Pradesh, India';
  const point = { lat: 17.818596, lon: 82.4921961 };
  const { tx } = fixture([{
    ...exact,
    location_ID: 143845,
    source_location: city,
    destination_location: city,
    source_location_lattitude: String(point.lat),
    source_location_longitude: String(point.lon),
    destination_location_lattitude: String(point.lat),
    destination_location_longitude: String(point.lon),
    distance: 0,
    duration: '0 mins',
  }]);
  const road = await resolveSelectedSameCityRoad(tx, {
    ...input, locationId: 143845, source: city, destination: city,
    origin: point, destinationPoint: point,
  });
  assert.deepEqual(road, { distanceKm: 0, travelTime: '00:00:00', bufferTime: '00:00:00' });
  const transfer = {
    planId: 1, routeId: 2, order: 1, startTime: '09:00:00', travelLocationType: 2 as const,
    userId: 1, sourceCoords: point, destCoords: point, scheduledRoadLeg: road!,
  };
  const hotel = await new HotelTravelBuilder().buildToHotel(tx as any, {
    ...transfer, sourceLocationName: city, destinationLocationName: city,
  });
  const db = { ...tx, dvi_itinerary_plan_details: { findFirst: async () => ({ departure_location: city }) } };
  const departure = await new ReturnSegmentBuilder().buildReturnToDeparture(db as any, {
    ...transfer, currentLocationName: city,
  });
  for (const built of [hotel, departure]) {
    assert.equal(built.row.hotspot_travelling_distance, '0.00');
    assert.equal(built.nextTime, '09:00:00');
  }
  assert.deepEqual(dailyViolations([{ itinerary_route_ID: 2, no_of_days: 6 }], [hotel.row, departure.row], 450), []);
});

test('zero distance cannot verify a transfer between two distinct stored anchors', async () => {
  const { tx } = fixture([{
    ...exact, destination_location_lattitude: String(end.lat), distance: 0, duration: '0 mins',
  }]);
  assert.equal(await resolveSelectedSameCityRoad(tx, { ...input, destinationPoint: end }), null);
});

test('all same-city names use the same role-independent resolver', async () => {
  for (const name of ['Madurai','Tirupathi','Bengaluru','Kochi']) {
    const {tx}=fixture([{...exact, source_location:name, destination_location:name}]);
    assert.equal((await resolveSelectedSameCityRoad(tx,{...input,source:name,destination:name}))?.distanceKm,16.25);
  }
});

test('verified distance still fails the 450 km daily limit', async () => {
  const {tx}=fixture([{...exact,distance:451,duration:'8 hours'}]);
  const road=await resolveSelectedSameCityRoad(tx,input);
  assert.ok(road);
  const built=await new HotelTravelBuilder().buildToHotel(tx as any,{
    planId:1,routeId:2,order:1,startTime:'08:00:00',travelLocationType:2,userId:1,scheduledRoadLeg:road,
  });
  assert.equal(dailyViolations([{itinerary_route_ID:2,no_of_days:2}],[built.row],450)[0].km,451);
});

for(const [name,row] of Object.entries({
  missing:null, inactive:{...exact,status:0}, deleted:{...exact,deleted:1},
  wrongId:{...exact,location_ID:99}, wrongSource:{...exact,source_location:'Madurai'},
  wrongDestination:{...exact,destination_location:'Madurai'},
  mismatchedAnchor:{...exact,source_location_longitude:'81'},
  emptyCoordinate:{...exact,destination_location_longitude:''},
  missingDistance:{...exact,distance:null}, zeroDistance:{...exact,distance:0},
  zeroDistanceWithMissingDuration:{...exact,distance:0,duration:''},
  zeroDistanceWithFractionalDuration:{...exact,distance:0,duration:'0.5'},
  positiveDistanceWithZeroDuration:{...exact,duration:'0 mins'},
  invalidDistance:{...exact,distance:'not a number'}, missingDuration:{...exact,duration:''},
  invalidDuration:{...exact,duration:'garbage 1 hour'}, suspiciousMetric:{...exact,distance:0.1,duration:'3 hours'},
})) {
  test(name+' cannot supply an unverified road distance',async()=>{
    const {tx}=fixture(row?[row]:[]);
    assert.equal(await resolveSelectedSameCityRoad(tx,input),null);
  });
}
test('intercity, missing or stale inputs cannot use the same-city resolver',async()=>{
  const {tx,queries}=fixture();
  assert.equal(await resolveSelectedSameCityRoad(tx,{...input,destination:'Kochi'}),null);
  assert.equal(await resolveSelectedSameCityRoad(tx,{...input,locationId:0}),null);
  assert.equal(await resolveSelectedSameCityRoad(tx,{...input,origin:{lat:999,lon:80}}),null);
  assert.equal(queries.length,0);
});
test('a different actual endpoint cannot inherit the city master',async()=>{
  const {tx}=fixture();
  assert.equal(await resolveSelectedSameCityRoad(tx,{...input,origin:end}),null);
  assert.equal(await resolveSelectedSameCityRoad(tx,{...input,destinationPoint:end}),null);
});


for (const terminal of [
  'Chennai International Airport',
  'Chennai Central Railway Station',
  'Chennai Bus Stand',
  'Chennai Hotel',
  'Chennai City',
]) {
  test(`verified departure terminal distance: ${terminal}`, async () => {
    const { tx } = fixture([{
      ...exact,
      source_location: terminal,
      destination_location: terminal,
    }]);

    const db = {
      ...tx,
      dvi_itinerary_plan_details: {
        findFirst: async () => ({
          departure_location: terminal,
        }),
      },
    };

    const road = await resolveSelectedSameCityRoad(db, {
      ...input,
      source: terminal,
      destination: terminal,
    });

    assert.ok(road);

    const built = await new ReturnSegmentBuilder().buildReturnToDeparture(
      db as any,
      {
        planId: 1,
        routeId: 2,
        order: 1,
        startTime: '09:00:00',
        travelLocationType: 2,
        userId: 1,
        currentLocationName: terminal,
        sourceCoords: origin,
        destCoords: origin,
        scheduledRoadLeg: road,
      },
    );

    assert.equal(built.row.item_type, 7);
    assert.equal(built.row.hotspot_travelling_distance, '16.25');
    assert.deepEqual(
      dailyViolations(
        [{ itinerary_route_ID: 2, no_of_days: 2 }],
        [built.row],
        450,
      ),
      [],
    );
  });
}

test('verified departure distance above 450 km remains rejected', async () => {
  const { tx } = fixture([{
    ...exact,
    distance: 451,
    duration: '8 hours',
  }]);

  const db = {
    ...tx,
    dvi_itinerary_plan_details: {
      findFirst: async () => ({
        departure_location: 'Chennai',
      }),
    },
  };

  const road = await resolveSelectedSameCityRoad(db, input);
  assert.ok(road);

  const built = await new ReturnSegmentBuilder().buildReturnToDeparture(
    db as any,
    {
      planId: 1,
      routeId: 2,
      order: 1,
      startTime: '08:00:00',
      travelLocationType: 2,
      userId: 1,
      currentLocationName: 'Chennai',
      sourceCoords: origin,
      destCoords: origin,
      scheduledRoadLeg: road,
    },
  );

  assert.equal(
    dailyViolations(
      [{ itinerary_route_ID: 2, no_of_days: 2 }],
      [built.row],
      450,
    )[0].km,
    451,
  );
});

test('staging Chennai route accepts equivalent rounded city anchors', async () => {
  const stagingPoint = { lat: 13.084301, lon: 80.270462 };
  const originalPoint = { lat: 13.0843007, lon: 80.2704622 };

  const { tx } = fixture([{
    ...exact,
    location_ID: 238316,
    source_location_lattitude: String(stagingPoint.lat),
    source_location_longitude: String(stagingPoint.lon),
    destination_location_lattitude: String(stagingPoint.lat),
    destination_location_longitude: String(stagingPoint.lon),
    distance: 10,
    duration: '0 hours 24 mins',
  }]);

  const road = await resolveSelectedSameCityRoad(tx, {
    ...input,
    locationId: 238316,
    origin: originalPoint,
    destinationPoint: originalPoint,
  });

  assert.equal(road?.distanceKm, 10);
});
