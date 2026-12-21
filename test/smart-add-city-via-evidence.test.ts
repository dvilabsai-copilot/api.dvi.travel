import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { RoutePoint, SavedStop } from '../src/modules/itineraries/services/daily-optimization.types';
import { isSavedCityVia, recoverSavedViaStops } from '../src/modules/itineraries/services/saved-via-evidence';

const states = new Set(['kerala', 'tamil nadu']);
const countries = new Set(['india', 'united kingdom']);
const cityVia = (name: string, city: string | null, state: string | null) =>
  isSavedCityVia(name, city, state, states, countries);

test('recognizes a city alias and a catalog state when the saved waypoint lacks its state', () => {
  assert.ok(cityVia('Trivandrum', 'Thiruvananthapuram', 'Kerala'));
  assert.ok(cityVia('Poovar, Kerala, India', 'Poovar', null));
  assert.ok(cityVia('Kanchipuram, Tamil Nadu, India', 'Kanchipuram', 'Tamil Nadu'));
  assert.ok(cityVia('London, England, United Kingdom', 'London', 'England'));
  assert.equal(cityVia('Vellore Fort', 'Vellore', null), false);
  assert.equal(cityVia('Vellore Fort', 'Vellore Fort', null), false);
  assert.equal(cityVia('Trivandrum Domestic Airport', 'Thiruvananthapuram', 'Kerala'), false);
  assert.equal(cityVia('Trivandrum, Railway Station', 'Thiruvananthapuram', null), false);
  assert.equal(cityVia('Trivandrum, Kerala, Railway Station', 'Thiruvananthapuram', 'Kerala'), false);
  assert.equal(cityVia('Trivandrum, Tamil Nadu, India', 'Thiruvananthapuram', 'Kerala'), false);
  assert.equal(cityVia('Trivandrum, Kerala, India', 'Chennai', 'Kerala'), false);
  assert.equal(cityVia('Poovar, Kerala, India', null, null), false);
});

function fixture(visitTag: string, waypoint: string, city: string, state: string | null, visitLat = 12.92) {
  const via: RoutePoint = { ref: 'via1', name: waypoint, point: { lat: 12.9165, lon: 79.13 } };
  const point: RoutePoint = { ref: 'h105', name: 'Saved visit', point: { lat: visitLat, lon: 79.13 } };
  const visit: SavedStop = { ref: point.ref, name: point.name, kind: 'visit', start: 825, end: 945 };
  const stops = [visit];
  const locations = new Map([[105, { hotspot_location: null, hotspot_to_location: visitTag }]]);
  const recover = (vias = [via], visits = new Set(stops)) => recoverSavedViaStops(stops, vias, {
    visits, points: [point], locations, cityViaRefs: new Set(vias.filter(v => cityVia(v.name, city, state)).map(v => v.ref)),
  });
  return { via, stops, recover };
}

test('uses genuine saved visits with a city tag, an alias or a station-city tag near the via pin', () => {
  for (const [tag, name, city, state] of [
    ['Poovar, Kerala, India', 'Poovar, Kerala, India', 'Poovar', null],
    ['Thiruvananthapuram', 'Trivandrum', 'Thiruvananthapuram', 'Kerala'],
    ['Katpadi, Railway Station, Vellore', 'Vellore', 'Vellore', null],
  ] as const) {
    const { recover, stops } = fixture(tag, name, city, state);
    const result = recover();
    assert.deepEqual(result.stops.map(s => s.ref), ['via1', 'h105']);
    assert.equal(result.stops[0].start, null);
    assert.equal(result.stops[1], stops[0]);
    assert.match(result.warnings[0], /confirms the route reaches/);
    assert.deepEqual(recover(), result);
    assert.deepEqual(stops.map(s => s.ref), ['h105']);
  }
});

test('a nearby venue needs an unambiguous exact city tag and never substitutes for a named facility', () => {
  for (const [tag, name, city, state, lat] of [
    ['Vellore Fort', 'Vellore Fort', 'Vellore', null, 12.92],
    ['Katpadi, Railway Station, Vellore City Hotel', 'Vellore', 'Vellore', null, 12.92],
    ['Tirupati, Railway Station, Tirupati', 'Vellore', 'Vellore', null, 12.92],
    ['Chennai, Random Landmark, Vellore', 'Vellore', 'Vellore', null, 12.92],
    ['Trivandrum, Domestic Airport', 'Trivandrum', 'Thiruvananthapuram', 'Kerala', 12.92],
    ['Poovar, Kerala, India', 'Poovar, Kerala, India', 'Poovar', null, 13],
  ] as const) {
    const { recover, stops } = fixture(tag, name, city, state, lat);
    assert.equal(recover().stops, stops);
    assert.equal(recover().warnings.length, 0);
  }
  const { via, recover, stops } = fixture('Trivandrum', 'Trivandrum', 'Thiruvananthapuram', 'Kerala');
  assert.equal(recover([via, { ...via, ref: 'via2', name: 'Thiruvananthapuram' }]).stops, stops);
  assert.equal(recover([via], new Set()).stops, stops);
  assert.equal(recover([]).stops, stops);
});
