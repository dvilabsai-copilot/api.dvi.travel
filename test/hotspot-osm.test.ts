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
