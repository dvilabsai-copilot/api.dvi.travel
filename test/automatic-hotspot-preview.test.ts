import assert from 'node:assert/strict';
import { test } from 'node:test';
import { verifiedPreviewWindows } from '../src/modules/itineraries/services/automatic-hotspot-luna';
import { optimizeAutomaticHotspotPreview, type PreviewCandidate } from '../src/modules/itineraries/services/automatic-hotspot-preview.optimizer';
import { previewRoadMatrix } from '../src/modules/itineraries/services/automatic-hotspot-preview.service';

const roads = new Map([
  [0, new Map([[1, 25], [2, 190], [-1, 180]])],
  [1, new Map([[2, 160], [-1, 175]])],
  [2, new Map([[1, 165], [-1, 25]])],
]);
const tea: PreviewCandidate = { id: 1, name: 'Tea Museum', priority: 7, rating: 4, phase: 0, duration: 60,
  preference: 'morning', windows: [{ start: 600, end: 1020 }] };
const show: PreviewCandidate = { id: 2, name: 'Kathakali', priority: 5, rating: 4, phase: 2, duration: 120,
  windows: [{ start: 1020, end: 1080, lastEntry: 1005, fixed: true }] };

test('orders feasible stops, uses the fixed session duration and reserves the hotel leg', () => {
  const outcome = optimizeAutomaticHotspotPreview({ candidates: [show, tea], roads, start: 540, deadline: 1200, origin: 0, hotel: -1 });
  assert.deepEqual(outcome?.stops.map(stop => [stop.id, stop.start, stop.end, stop.fallback]), [
    [1, 600, 660, false], [2, 1020, 1080, false],
  ]);
  assert.equal(outcome?.hotelArrival, 1105);
});

test('uses a feasible time after the morning preference and rejects a show missing the hotel cutoff', () => {
  const lateShow = { ...show, windows: [{ start: 1140, end: 1200, fixed: true }] };
  const outcome = optimizeAutomaticHotspotPreview({ candidates: [lateShow, tea], roads, start: 720, deadline: 1200, origin: 0, hotel: -1 });
  assert.deepEqual(outcome?.stops.map(stop => [stop.id, stop.start, stop.end, stop.fallback]), [[1, 745, 805, true]]);
  assert.equal(outcome?.hotelArrival, 980);
});

test('rejects an early show when arrival misses its earlier reporting time', () => {
  const outcome = optimizeAutomaticHotspotPreview({ candidates: [show], roads, start: 820, deadline: 1200, origin: 0, hotel: -1 });
  assert.deepEqual(outcome?.stops, []);
});

test('checks source, exact date and number of remaining seats before using a fixed session', () => {
  const session = { start: '17:00', end: '18:00', lastEntry: '16:45', scope: 'session' as const,
    date: '2026-12-08', availableSeats: 2, source: 'https://example.org/show' };
  const row = { id: 2, venueMatched: true, summary: '', windows: [
    { ...session, start: '09:00', availableSeats: null },
    { ...session, start: '10:00', availableSeats: 1 },
    { ...session, start: '11:00', date: '2026-12-09' },
    { ...session, start: '12:00', source: 'javascript:alert(1)' },
    session,
  ] };
  assert.deepEqual(verifiedPreviewWindows(row, '2026-12-08', 2).windows,
    [{ start: 1020, end: 1080, lastEntry: 1005, fixed: true }]);
});

test('uses a reachable road provider when the configured table fails', async () => {
  let requests = 0;
  const request: typeof fetch = async () => ++requests === 1 ? new Response(null, { status: 404 }) :
    Response.json({ code: 'Ok', durations: [[0, 3600], [3600, 0]], distances: [[0, 40000], [40000, 0]] });
  const result = await previewRoadMatrix([{ id: 0, point: { lat: 10, lon: 77 } }, { id: -1, point: { lat: 9.6, lon: 77.2 } }], request);
  assert.equal(requests, 2);
  assert.equal(result.roads.get(0)?.get(-1), 96);
});
