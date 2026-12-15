import assert from 'node:assert/strict';
import test from 'node:test';
import { HotspotOsmService } from '../src/modules/hotspots/hotspot-osm.service';

const venue = {
  id: 'map', name: 'Museum of Art & Photography (MAP)', city: 'Bengaluru',
  address: '22 Kasturba Road, Bengaluru 560001', source: { title: 'MAP', url: 'https://map-india.org/', retrievedAt: 'now' },
};
const museum = {
  name: 'Museum of Art and Photography', category: 'tourism', type: 'museum', osm_type: 'way', osm_id: 1124083558,
  address: { city: 'Bangalore', postcode: '560001' }, lat: '12.9744743', lon: '77.5968712',
};

test('coalesces lookups, caches results and attributes the exact venue rather than the same-name shop', async t => {
  const request = t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    assert.equal(url.searchParams.get('q'), 'Museum of Art and Photography, Bengaluru');
    assert.match(new Headers(init.headers).get('user-agent')!, /dvi.travel/);
    return Response.json([{ ...museum, category: 'shop', osm_id: 99 }, museum]);
  });
  const osm = new HotspotOsmService();
  const [a, b] = await Promise.all([osm.lookup(venue), osm.lookup(venue)]);
  assert.equal(a?.latitude, museum.lat);
  assert.equal(a?.longitude, museum.lon);
  assert.equal(a?.sources[0].url, 'https://www.openstreetmap.org/way/1124083558');
  assert.equal(a?.sources[1].title, '© OpenStreetMap contributors');
  assert.deepEqual(b, a);
  assert.deepEqual(await osm.lookup(venue), a);
  assert.equal(await osm.lookup({ ...venue, address: 'A different postcode 560042' }), undefined);
  assert.equal(await osm.lookup({ ...venue, name: 'Another venue' }), undefined);
  assert.equal(request.mock.callCount(), 1);
});

test('rejects ambiguous, wrong-city, wrong-name, non-venue and invalid mapping results', async t => {
  let rows: unknown;
  t.mock.method(globalThis, 'fetch', async () => Response.json(rows));
  for (rows of [
    [], null, [null], [museum, { ...museum, osm_id: 2 }],
    [{ ...museum, name: 'Museum of Art' }], [{ ...museum, address: { city: 'Mysore' } }],
    [{ ...museum, category: 'place' }], [{ ...museum, lat: '91' }], [{ ...museum, lon: null }],
    [{ ...museum, lat: '0', lon: '0' }], [{ ...museum, osm_type: 'unknown' }],
  ]) assert.equal(await new HotspotOsmService().lookup(venue), undefined);
});

test('pairs an attraction with its nearby building despite conflicting PINs, without relaxing single matches', async t => {
  const palace = { ...venue, name: 'Aga Khan Palace', city: 'Pune', address: 'Pune–Nagar Road, Pune 411006' };
  const site = {
    name: palace.name, category: 'tourism', osm_type: 'way', osm_id: 215998826, lat: '18.5523978', lon: '73.9016289',
    address: { city: 'Pune', postcode: '411001', road: 'Nagar Road', country_code: 'in' },
  };
  const building = { ...site, category: 'building', osm_id: 215998839, lat: '18.5523293', lon: '73.9014785',
    address: { ...site.address, city: 'Kalyani Nagar', postcode: '411011' } };
  let rows = [building, site];
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json(rows));
  const point = await new HotspotOsmService().lookup(palace);
  assert.equal(point?.latitude, site.lat);
  assert.equal(point?.longitude, site.lon);
  assert.equal(point?.sources[0].url, 'https://www.openstreetmap.org/way/215998826');
  for (rows of [
    [site], [site, { ...building, lat: '18.56' }], [site, { ...building, category: 'tourism' }],
    [site, { ...building, address: { ...building.address, road: 'Another Road' } }],
    [site, { ...building, name: 'Aga Khan School' }], [site, building, { ...site, osm_id: 90 }],
  ]) assert.equal(await new HotspotOsmService().lookup(palace), undefined);
  assert.equal(request.mock.callCount(), 7);
});

const sudha = { ...venue, name: 'Sudha Cars Museum', city: 'Hyderabad', address: 'Bahadurpura, Hyderabad 500064' };
const location = { latitude: 17.3569907, longitude: 78.4544072, globe: 'http://www.wikidata.org/entity/Q2', precision: 0.001 };
const claim = (value: object) => ({ rank: 'normal', mainsnak: { datavalue: { value } } });
const claims = { P131: [claim({ id: 'Q1361' })], P625: [claim(location)] };
const item = { id: 'Q26700417', labels: { en: { value: sudha.name } }, claims };
const city = { id: 'Q1361', labels: { en: { value: 'Hyderabad' } } };

test('an empty OSM search can use a city-verified Wikidata point with its own attribution and shared cache', async t => {
  const request = t.mock.method(globalThis, 'fetch', async (url: URL) => {
    if (url.hostname === 'nominatim.openstreetmap.org') return Response.json([]);
    assert.equal(url.hostname, 'www.wikidata.org');
    if (url.searchParams.get('titles') === sudha.name) return Response.json({ entities: { Q26700417: item } });
    assert.equal(url.searchParams.get('ids'), 'Q1361');
    return Response.json({ entities: { Q1361: city } });
  });
  const osm = new HotspotOsmService();
  const [point, repeat] = await Promise.all([osm.lookup(sudha), osm.lookup(sudha)]);
  assert.equal(point?.latitude, String(location.latitude));
  assert.equal(point?.longitude, String(location.longitude));
  assert.equal(point?.sources[0].url, 'https://www.wikidata.org/wiki/Q26700417');
  assert.deepEqual(repeat, point);
  assert.deepEqual(await osm.lookup(sudha), point);
  assert.equal(request.mock.callCount(), 3);
});

test('rejects an unrelated city, mismatched article, multiple, deprecated or imprecise coordinates and failed requests', async t => {
  let article: object = item;
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    if (url.hostname === 'nominatim.openstreetmap.org') return Response.json([]);
    if (url.searchParams.has('ids')) return Response.json({ entities: { Q1361: city } });
    if (!article) throw new Error('Network failure');
    return Response.json({ entities: { Q26700417: article } });
  });
  assert.equal(await new HotspotOsmService().lookup({ ...sudha, city: 'Pune' }), undefined);
  for (article of [
    { ...item, labels: { en: { value: 'Another Museum' } } },
    ...[[claim(location), claim(location)], [{ ...claim(location), rank: 'deprecated' }],
      [claim({ ...location, precision: 1 })], [claim({ ...location, latitude: 91 })],
      [claim({ ...location, globe: 'http://www.wikidata.org/entity/Q405' })],
    ].map(P625 => ({ ...item, claims: { ...claims, P625 } })),
    null,
  ]) assert.equal(await new HotspotOsmService().lookup(sudha), undefined);
});

test('respects a rate-limit response and treats timeouts as missing coordinates', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let first = true;
  const request = t.mock.method(globalThis, 'fetch', async () => {
    if (first) {
      first = false;
      return new Response(null, { status: 429, headers: { 'Retry-After': '90' } });
    }
    throw new DOMException('Timed out', 'TimeoutError');
  });
  const osm = new HotspotOsmService();
  assert.equal(await osm.lookup(venue), undefined);
  now += 65_000;
  assert.equal(await osm.lookup(venue), undefined);
  assert.equal(request.mock.callCount(), 1);
  now += 26_000;
  assert.equal(await osm.lookup(venue), undefined);
  assert.equal(request.mock.callCount(), 2);
});
