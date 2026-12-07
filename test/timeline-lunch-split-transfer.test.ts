import assert from 'node:assert/strict';
import test from 'node:test';
import { splitLunchFinalTransfer } from '../src/modules/itineraries/engines/helpers/timeline-lunch-policy';
import { findTerminalTravelAndOvernightRows } from '../src/modules/itineraries/engines/helpers/terminal-route-pair.helper';

const at = (h: number, m = 0) => h * 3600 + m * 60;

const fixture = () =>
  splitLunchFinalTransfer(
    at(12, 2),
    at(18, 56),
    at(20),
    6 * 3600 + 34 * 60,
    20 * 60,
    300.01,
  )!;

test('Day 4 split preserves driving, buffer, distance and arrival', () => {
  const [a, b] = fixture();

  assert.deepEqual(
    [a.start, a.end, b.start, b.end],
    [at(12, 2), at(13), at(13, 45), at(19, 41)],
  );

  assert.equal(
    a.travelSeconds + b.travelSeconds,
    6 * 3600 + 34 * 60,
  );

  assert.equal(
    a.bufferSeconds + b.bufferSeconds,
    20 * 60,
  );

  assert.equal(
    Math.round(
      (Number(a.distanceKm) + Number(b.distanceKm)) * 100,
    ),
    30001,
  );

  for (const p of [a, b]) {
    assert.equal(
      p.end - p.start,
      p.travelSeconds + p.bufferSeconds,
    );
  }
});

test('reject over-deadline or inconsistent duration or missing distance', () => {
  assert.equal(
    splitLunchFinalTransfer(
      at(12, 2), at(18, 56), at(19, 40),
      23640, 1200, 300,
    ),
    null,
  );

  assert.equal(
    splitLunchFinalTransfer(
      at(12, 2), at(18, 56), at(20),
      23639, 1200, 300,
    ),
    null,
  );

  assert.equal(
    splitLunchFinalTransfer(
      at(12, 2), at(18, 56), at(20),
      23640, 1200, 0,
    ),
    null,
  );
});

test('terminal pair accepts only two travel parts with exact intervening lunch and anchored check-in', () => {
  const stamp = (s: number) =>
    new Date(Date.UTC(1970, 0, 1) + s * 1000);

  const row = (
    item_type: number,
    start: number,
    end: number,
    extra = {},
  ) => ({
    item_type,
    hotspot_start_time: stamp(start),
    hotspot_end_time: stamp(end),
    ...extra,
  });

  const [a, b] = fixture();

  const before = row(5, a.start, a.end, {
    hotspot_travelling_distance: a.distanceKm,
  });

  const after = row(5, b.start, b.end, {
    hotspot_travelling_distance: b.distanceKm,
  });

  const lunch = row(3, a.end, b.start, {
    allow_break_hours: 1,
    via_location_name: 'Lunch Break',
  });

  const overnight = row(6, b.end, b.end);

  const rows = [before, lunch, after, overnight];

  assert.deepEqual(
    findTerminalTravelAndOvernightRows(
      rows,
      stamp(at(12)).getTime(),
    ),
    { finalTravel: after, overnight },
  );

  assert.equal(
    findTerminalTravelAndOvernightRows(
      [before, after, overnight],
      stamp(at(12)).getTime(),
    ),
    null,
  );

  assert.equal(
    findTerminalTravelAndOvernightRows(
      [before, lunch, after, row(6, at(20), at(20))],
      stamp(at(12)).getTime(),
    ),
    null,
  );

  assert.deepEqual(
    findTerminalTravelAndOvernightRows(
      [after, overnight],
      stamp(at(12)).getTime(),
    ),
    { finalTravel: after, overnight },
  );
});