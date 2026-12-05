import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { resolveTimelineDistance } from '../src/modules/itineraries/utils/itinerary-timeline-distance.util';

const travel = (distance: unknown) => ({ type: 'travel', distance });

test('includes airport pickup and hotel transfer', () => {
  assert.equal(resolveTimelineDistance([travel('61.63 KM'), travel('2.03 KM')], true), '63.66 KM');
});

test('includes onward, local and return legs without adding a separate subtotal', () => {
  // Only the five leg distances readable in the supplied V1 screenshots.
  assert.equal(resolveTimelineDistance([
    travel('128.25 KM'), travel('0.64 KM'), travel('2.65 KM'),
    travel('3.33 KM'), travel('126.23 KM'),
  ], true), '261.10 KM');
});

test('includes every intermediate travel leg and ignores non-travel rows', () => {
  assert.equal(resolveTimelineDistance([
    travel('128.25 KM'), { type: 'attraction', distance: '500.00 KM' },
    travel('0.50 KM'), { type: 'hotspot' }, travel('0.64 KM'),
    { type: 'break' }, travel('2.65 KM'), travel('3.33 KM'),
    travel('126.23 KM'), { type: 'checkin' }, { type: 'return' },
  ], true), '261.60 KM');
});

test('counts repeated and reverse travel legs independently', () => {
  assert.equal(resolveTimelineDistance([travel('10.00 KM'), travel('10.00 KM'), travel('10.00 KM')], true), '30.00 KM');
});

test('keeps direct airport transfer unchanged', () => {
  assert.equal(resolveTimelineDistance([travel('56.22 KM')], true), '56.22 KM');
});

test('recomputes independently when sightseeing travel is removed', () => {
  assert.equal(resolveTimelineDistance([travel('10.00 KM'), travel('20.00 KM')], true), '30.00 KM');
  assert.equal(resolveTimelineDistance([travel('10.00 KM')], true), '10.00 KM');
});

test('does not publish a partial total for missing, invalid or synthetic zero travel', () => {
  for (const distance of ['--', '', null, undefined, '0.00 KM', '-4.00 KM', '2.0 miles', '1.2.3 KM', 'Infinity KM']) {
    assert.equal(resolveTimelineDistance([travel('10.00 KM'), travel(distance)], true), '--');
  }
});

test('distinguishes no-travel legacy days from a missing expected journey', () => {
  assert.equal(resolveTimelineDistance([{ type: 'return' }], false), undefined);
  assert.equal(resolveTimelineDistance([], true), '--');
});

test('adds decimal distances without cumulative floating-point display drift', () => {
  assert.equal(resolveTimelineDistance([travel('0.10 KM'), travel('0.20 KM')], true), '0.30 KM');
});
