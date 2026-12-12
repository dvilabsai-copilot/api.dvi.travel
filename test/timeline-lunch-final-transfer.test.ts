import assert from 'node:assert/strict';
import test from 'node:test';
import { lunchSafeFinalTransfer, overlapsLunch, requiresLunch, planLunchFinalTransfer } from '../src/modules/itineraries/engines/helpers/timeline-lunch-policy';
import { ItineraryLunchConflict } from '../src/modules/itineraries/engines/helpers/itinerary-lunch-conflict';
const at = (h: number, m = 0) => h * 3600 + m * 60;

test('lunch conflicts report a bad request and only describe a saved quote when one is available', () => {
  const message = 'The lunch break overlaps with scheduled travel.';
  assert.deepEqual(new ItineraryLunchConflict(message).getResponse(), { code: 'ITINERARY_LUNCH_CONFLICT', message });
  const savedItinerary = { planId: 15, quoteId: 'QA-15' };
  const conflict = new ItineraryLunchConflict(message, savedItinerary);
  assert.equal(conflict.getStatus(), 400);
  assert.deepEqual(conflict.getResponse(), { code: 'ITINERARY_LUNCH_CONFLICT', message, savedItinerary });
});
test('final transfer crossing lunch moves after lunch, preserving its entire duration', () => {
  const result = lunchSafeFinalTransfer(at(10,30), at(13,30), at(18));
  assert.deepEqual(result, { start: at(13,45), end: at(16,45) });
  assert.equal(overlapsLunch(result!.start, result!.end), false);
  assert.equal(result!.end - result!.start, 3 * 3600);
});
test('transfer ending exactly at lunch is unchanged', () => {
  assert.deepEqual(lunchSafeFinalTransfer(at(10), at(13), at(18)), { start: at(10), end: at(13) });
});
test('transfer starting exactly after lunch is unchanged', () => {
  assert.deepEqual(lunchSafeFinalTransfer(at(13,45), at(16), at(18)), { start: at(13,45), end: at(16) });
});
test('transfer that begins during lunch waits until lunch ends', () => {
  assert.deepEqual(lunchSafeFinalTransfer(at(13,20), at(14,20), at(18)), { start: at(13,45), end: at(14,45) });
});
test('reject instead of shortening a drive past the deadline', () => {
  assert.equal(lunchSafeFinalTransfer(at(9), at(14), at(18)), null);
});
test('exact deadline accepted; one second beyond rejected', () => {
  assert.deepEqual(lunchSafeFinalTransfer(at(10), at(14,15), at(18)), { start: at(13,45), end: at(18) });
  assert.equal(lunchSafeFinalTransfer(at(10), at(14,15)+1, at(18)), null);
});
test('absolute overnight transfer and zero-duration marker are unchanged', () => {
  assert.deepEqual(lunchSafeFinalTransfer(at(23), at(26), at(27)), { start: at(23), end: at(26) });
  assert.deepEqual(lunchSafeFinalTransfer(at(13), at(13), at(18)), { start: at(13), end: at(13) });
});
test('invalid times rejected', () => {
  assert.equal(lunchSafeFinalTransfer(NaN, at(15), at(18)), null);
  assert.equal(lunchSafeFinalTransfer(at(15), at(14), at(18)), null);
});
test('existing arrival and departure lunch policy preserved', () => {
  const base = {isArrivalDay: true, isDepartureDay: false, arrivalSeconds: at(12), routeStartSeconds: at(9), routeEndSeconds: at(18)};
  assert.equal(requiresLunch(base), false);
  assert.equal(requiresLunch({...base, arrivalSeconds: at(11,59)}), true);
  assert.equal(requiresLunch({...base, isArrivalDay: false, isDepartureDay: true}), false);
  assert.equal(requiresLunch({...base, isArrivalDay: false}), true);
});

// Synthetic Day 12 reproduction: the direct projection fits but omits lunch.
// These durations are test fixtures, not measurements from the user's route.
test('Day 12 reservation rejects sightseeing that leaves insufficient travel and lunch time', () => {
  const travel = 7 * 3600;
  const buffer = 15 * 60;
  assert.ok(at(12,15) + travel + buffer <= at(20));
  assert.equal(planLunchFinalTransfer(at(12,15), at(20), travel, buffer, 320, true), null);
  const earlier = planLunchFinalTransfer(at(11,45), at(20), travel, buffer, 320, true)!;
  assert.equal(earlier.end, at(19,45));
  assert.equal(earlier.parts!.length, 2);
  assert.equal(earlier.parts!.reduce((sum, p) => sum + p.travelSeconds, 0), travel);
  assert.equal(earlier.parts!.reduce((sum, p) => sum + p.bufferSeconds, 0), buffer);
  assert.equal(earlier.parts!.reduce((sum, p) => sum + Math.round(Number(p.distanceKm) * 100), 0), 32000);
});
test('reservation accepts exact deadline, rejects one extra second, and respects split scope', () => {
  assert.equal(planLunchFinalTransfer(at(12), at(20), 7*3600, 15*60, 320, true)!.end, at(20));
  assert.equal(planLunchFinalTransfer(at(12), at(20), 7*3600+1, 15*60, 320, true), null);
  assert.equal(planLunchFinalTransfer(at(12), at(20), 7*3600, 15*60, 320, false), null);
  assert.equal(planLunchFinalTransfer(at(14), at(20), 6*3600+1, 0, 320, true), null);
});
test('reservation preserves uninterrupted-first policy and fails closed on invalid durations', () => {
  assert.deepEqual(planLunchFinalTransfer(at(12), at(20), 5*3600, 15*60, 200, true), { start: at(13,45), end: at(19), parts: null });
  assert.equal(planLunchFinalTransfer(at(12), at(20), NaN, 0, 200, true), null);
  assert.equal(planLunchFinalTransfer(at(12), at(20), 7*3600, 15*60, 0, true), null);
});
