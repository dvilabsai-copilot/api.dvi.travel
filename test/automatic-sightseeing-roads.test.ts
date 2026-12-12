import assert from 'node:assert/strict';
import test from 'node:test';
import { loadSightseeingLegs, shouldSwapForClosingTime, visitDuringOpeningWait } from '../src/modules/itineraries/engines/helpers/automatic-sightseeing-roads';
import { TravelSegmentBuilder } from '../src/modules/itineraries/engines/helpers/travel-segment.builder';
import { dailyViolations } from '../src/modules/itineraries/engines/helpers/strict-daily-km.helper';


test('the selector uses the directional buffered road time once and skips missing legs', async () => {
  const airport = { lat: 8.49, lon: 76.91 }, temple = { lat: 8.48, lon: 76.94 };
  const lookup = await loadSightseeingLegs([undefined, airport, temple, airport], async (points, _, snap) => {
    assert.equal(points.length, 2);
    assert.equal(snap, 2000);
    return [[[0, 0], [8, 5.1]], [null, [0, 0]]];
  });
  assert.deepEqual(lookup(airport, temple), { distanceKm: 5.1, travelTime: '00:16:00', bufferTime: '00:00:00' });
  assert.deepEqual(lookup(airport, temple, '01:00:00'), { distanceKm: 5.1, travelTime: '00:08:00', bufferTime: '01:00:00' });
  assert.equal(lookup(temple, temple, '01:00:00'), undefined);
  assert.equal(lookup(temple, airport), undefined);
  assert.equal(lookup(undefined, temple), undefined);
  assert.equal(lookup(temple, temple)?.travelTime, '00:00:00');
});

test('a verified zero-kilometre sightseeing leg retains its timed slot and passes the distance check', async () => {
  const from = { lat: 9.604986, lon: 77.166842 };
  const to = { lat: 9.604987, lon: 77.166860 };
  const lookup = await loadSightseeingLegs([from, to], async () => [
    [[0, 0], [1, 0]], [[1, 0], [0, 0]],
  ]);
  const scheduledRoadLeg = lookup(from, to);
  assert.ok(scheduledRoadLeg);
  const { row, nextTime } = await new TravelSegmentBuilder().buildTravelSegment({} as any, {
    planId: 1, routeId: 4, order: 2, item_type: 3, hotspotId: 670, startTime: '17:26:00',
    travelLocationType: 1, userId: 1, scheduledRoadLeg,
  });
  assert.equal(row.hotspot_travelling_distance, '0.00');
  assert.equal(nextTime, '17:33:00');
  assert.deepEqual(dailyViolations([{ itinerary_route_ID: 4, no_of_days: 3 }], [row], 450), []);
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

test('fill an opening wait only when the onward leg preserves the full anchor visit', async () => {
  const beach = { hotspot_priority: 4 }, museum = { hotspot_priority: 5 }, temple = { hotspot_priority: 232 };
  const start = { time: '14:45:00' };
  const project = async (stop: typeof temple, from: typeof start) => {
    if (stop === beach) return { time: '16:09:00' };
    if (stop === museum) return { time: '16:55:00' };
    return { time: from.time === '16:09:00' ? '18:30:00' : '18:31:00' };
  };
  const end = '18:30:00';
  assert.equal(await visitDuringOpeningWait([museum, beach], temple, start, end, project), beach);
  assert.equal(await visitDuringOpeningWait([museum], temple, start, end, project), undefined);
  assert.equal(await visitDuringOpeningWait([beach], temple, start, end, async () => undefined), undefined);
  assert.equal(await visitDuringOpeningWait([], temple, start, end, project), undefined);
});
