import assert from 'node:assert/strict';
import test from 'node:test';
import { loadSightseeingLegs, shouldSwapForClosingTime } from '../src/modules/itineraries/engines/helpers/automatic-sightseeing-roads';

test('the selector uses the directional buffered road time once and skips missing legs', async () => {
  const airport = { lat: 8.49, lon: 76.91 }, temple = { lat: 8.48, lon: 76.94 };
  const lookup = await loadSightseeingLegs([undefined, airport, temple, airport], async (points, _, snap) => {
    assert.equal(points.length, 2);
    assert.equal(snap, 2000);
    return [[[0, 0], [8, 5.1]], [null, [0, 0]]];
  });
  assert.deepEqual(lookup(airport, temple), { distanceKm: 5.1, travelTime: '00:16:00', bufferTime: '00:00:00' });
  assert.equal(lookup(temple, airport), undefined);
  assert.equal(lookup(undefined, temple), undefined);
  assert.equal(lookup(temple, temple)?.travelTime, '00:00:00');
});

test('change priority order only when reversing the pair saves both full visits', async () => {
  const project = async (closes: number, from: { time: number }) => {
    const end = from.time + 60;
    return end <= closes ? { time: end } : undefined;
  };
  const missesPalaceClosing = (from: { time: number }) => from.time + 60 > 750;
  assert.equal(await shouldSwapForClosingTime(990, 750, { time: 676 }, project, missesPalaceClosing), true);
  assert.equal(await shouldSwapForClosingTime(990, 750, { time: 600 }, project, missesPalaceClosing), false);
  assert.equal(await shouldSwapForClosingTime(780, 750, { time: 676 }, project, missesPalaceClosing), false);
});
