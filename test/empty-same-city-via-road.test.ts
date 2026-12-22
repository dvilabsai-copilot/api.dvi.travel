import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveEmptySameCityViaRoad } from '../src/modules/itineraries/engines/helpers/empty-same-city-via-road.helper';
import { HotelTravelBuilder } from '../src/modules/itineraries/engines/helpers/hotel-travel.builder';
import { dailyViolations } from '../src/modules/itineraries/engines/helpers/strict-daily-km.helper';
const city = {lat:13.6287557,lon:79.4191795};
const base = {location_ID:148870,source_location:'Tirupathi',destination_location:'Tirupathi',source_location_lattitude:String(city.lat),source_location_longitude:String(city.lon),destination_location_lattitude:String(city.lat),destination_location_longitude:String(city.lon),status:1,deleted:0};
const viaMaster = {via_route_location_ID:31n,location_id:148870n,via_route_location:'Tirumala',via_route_location_lattitude:'13.6807357',via_route_location_longitude:'79.3508975',distance_from_source_to_via_route:'21.16',duration_from_source_to_via_route:'22 mins',distance_from_via_route_to_destination:'21.088',duration_from_via_route_to_destination:'41 mins',status:1,deleted:0};
const input = {locationId:148870,city:'Tirupathi',origin:city,destination:city,vias:[{itinerary_via_location_ID:31,itinerary_via_location_name:'Tirumala'}],bufferTime:'01:00:00'};
function fixture(v:any=viaMaster,b:any=base) {
  const matching = (row:any) => async ({where}:any) => row && Object.entries(where).every(([k,x])=>row[k]===x) ? row : null;
  return {dvi_stored_locations:{findFirst:matching(b)},dvi_stored_location_via_routes:{findFirst:matching(v)}} as any;
}
test('explicit empty via loop uses both master legs and existing buffer; daily validation passes', async()=>{
  const tx=fixture(); const leg=await resolveEmptySameCityViaRoad(tx,input);
  assert.ok(leg); assert.equal(leg.distanceKm.toFixed(3),'42.248'); assert.equal(leg.travelTime,'01:03:00');
  const built=await new HotelTravelBuilder().buildToHotel(tx,{planId:1,routeId:2,order:1,startTime:'08:00:00',travelLocationType:2,userId:1,sourceLocationName:'Tirupathi',destinationLocationName:'Tirupathi',scheduledRoadLeg:leg});
  assert.equal(built.row.hotspot_travelling_distance,'42.25'); assert.equal(built.nextTime,'10:03:00');
  assert.deepEqual(dailyViolations([{itinerary_route_ID:2,no_of_days:2}],[built.row],450),[]);
  assert.equal(dailyViolations([{itinerary_route_ID:2,no_of_days:2}],[built.row],40)[0].km,42.25);
});
for(const [name,record] of Object.entries({missing:null,inactive:{...viaMaster,status:0},deleted:{...viaMaster,deleted:1},wrongParent:{...viaMaster,location_id:2n},wrongName:{...viaMaster,via_route_location:'Other'},missingDistance:{...viaMaster,distance_from_via_route_to_destination:''},invalidDuration:{...viaMaster,duration_from_via_route_to_destination:'unknown'},invalidCoords:{...viaMaster,via_route_location_lattitude:''}})) {
  test(`${name} via cannot be replaced by direct route distance`,async()=>assert.equal(await resolveEmptySameCityViaRoad(fixture(record),input),null));
}
test('moved endpoint, missing route master and multi-via are not eligible',async()=>{
  assert.equal(await resolveEmptySameCityViaRoad(fixture(),{...input,destination:{...city,lat:city.lat+0.1}}),null);
  assert.equal(await resolveEmptySameCityViaRoad(fixture(viaMaster,null),input),null);
  assert.equal(await resolveEmptySameCityViaRoad(fixture(),{...input,vias:[...input.vias,...input.vias]}),null);
});


test('OSRM recovers incomplete Via Route', async () => {
  const originalFetch = globalThis.fetch;
  const originalUrl = process.env.OSRM_BASE_URL;
  let calls = 0;

  try {
    process.env.OSRM_BASE_URL =
      'https://routing.example.test/route/v1/driving';

    globalThis.fetch = (async (url: any) => {
      calls++;
      assert.ok(String(url).includes(
        `${city.lon.toFixed(6)},${city.lat.toFixed(6)}`
      ));

      return {
        ok: true,
        json: async () => ({
          code: 'Ok',
          routes: [{
            legs: [
              { distance: 209326, duration: 9900 },
              { distance: 209359, duration: 9900 },
            ],
          }],
        }),
      };
    }) as typeof fetch;

    const tx = fixture({
      ...viaMaster,
      distance_from_via_route_to_destination: null,
      duration_from_via_route_to_destination: null,
    });

    const result = await resolveEmptySameCityViaRoad(tx, input);

    assert.ok(result);
    assert.equal(result.distanceKm.toFixed(3), '418.685');
    assert.equal(result.travelTime, '05:30:00');
    assert.equal(result.bufferTime, input.bufferTime);
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalUrl === undefined) {
      delete process.env.OSRM_BASE_URL;
    } else {
      process.env.OSRM_BASE_URL = originalUrl;
    }
  }
});

test('OSRM unavailable does not invent a return journey', async () => {
  const originalFetch = globalThis.fetch;
  const originalUrl = process.env.OSRM_BASE_URL;

  try {
    process.env.OSRM_BASE_URL =
      'https://routing.example.test/route/v1/driving';

    globalThis.fetch = (async () => {
      throw new Error('Routing unavailable');
    }) as typeof fetch;

    const result = await resolveEmptySameCityViaRoad(
      fixture({
        ...viaMaster,
        distance_from_via_route_to_destination: null,
        duration_from_via_route_to_destination: null,
      }),
      input,
    );

    assert.equal(result, null);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalUrl === undefined) {
      delete process.env.OSRM_BASE_URL;
    } else {
      process.env.OSRM_BASE_URL = originalUrl;
    }
  }
});

test('OSRM recovered journey still obeys daily KM limit', async () => {
  const originalFetch = globalThis.fetch;
  const originalUrl = process.env.OSRM_BASE_URL;

  try {
    process.env.OSRM_BASE_URL =
      'https://routing.example.test/route/v1/driving';

    globalThis.fetch = (async () => ({
      ok: true,
      json: async () => ({
        code: 'Ok',
        routes: [{
          legs: [
            { distance: 240000, duration: 10800 },
            { distance: 230000, duration: 10800 },
          ],
        }],
      }),
    })) as typeof fetch;

    const tx = fixture({
      ...viaMaster,
      distance_from_via_route_to_destination: null,
      duration_from_via_route_to_destination: null,
    });

    const leg = await resolveEmptySameCityViaRoad(tx, input);
    assert.ok(leg);

    const built = await new HotelTravelBuilder().buildToHotel(tx, {
      planId: 1,
      routeId: 2,
      order: 1,
      startTime: '08:00:00',
      travelLocationType: 2,
      userId: 1,
      sourceLocationName: 'Tirupathi',
      destinationLocationName: 'Tirupathi',
      scheduledRoadLeg: leg,
    });

    const violations = dailyViolations(
      [{ itinerary_route_ID: 2, no_of_days: 2 }],
      [built.row],
      450,
    );

    assert.equal(violations.length, 1);
    assert.equal(violations[0].km, 470);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalUrl === undefined) {
      delete process.env.OSRM_BASE_URL;
    } else {
      process.env.OSRM_BASE_URL = originalUrl;
    }
  }
});
