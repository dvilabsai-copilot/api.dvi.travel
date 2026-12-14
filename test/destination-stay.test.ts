import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dailyRoadEligibility } from '../src/modules/itineraries/services/daily-optimization-scheduler';
import type { DraftRoads, SavedDay, Candidate } from '../src/modules/itineraries/services/daily-optimization.types';
import { planDestinationStay, type StayRating } from '../src/modules/itineraries/services/destination-stay.optimizer';
import { approvedOpening, readReviewedHours, readStayRatings } from '../src/modules/itineraries/services/destination-intelligence.service';
import { destinationStayIndexes } from '../src/modules/itineraries/services/destination-stay.service';
import { withVenueRestrictions } from '../src/modules/itineraries/services/daily-optimization-context';
import { resolveTemplateOrder } from '../src/modules/itineraries/services/sightseeing-templates.service';

function candidate(id: number, patch: Partial<Candidate> = {}): Candidate {
  return { id, name: `Venue ${id}`, type: 'temple', membership: ['destination'], priority: id, rating: 4,
    duration: 60, windows: [{ start: 0, end: 1200 }], weeklyClosures: [], hours: 'official', sources: [], preference: null, ...patch };
}
function day(i: number, candidates: Candidate[], patch: Partial<SavedDay> = {}) {
  const refs = ['start', ...candidates.map(c => `h${c.id}`), 'end'];
  const source: SavedDay = { quoteId: 'DVI-MULTI-TEST', routeId: 70 + i, day: i, savedDate: `2026-12-1${i}`, date: `2026-12-1${i}`,
    route: { from: 'Madurai', to: 'Madurai' }, start: 660, deadline: 1200, arrival: null,
    departureKind: null, departure: null, lunch: true, vehicle: 'active', sightseeingAllowed: true, vias: [], fixed: [],
    points: refs.map((ref, j) => ({ ref, name: ref, point: { lat: 9.9 + j * 0.01, lon: 78.1 } })),
    candidates, saved: { stops: [], arrival: null, scheduledDriveMinutes: null, recordedDriveMinutes: null, recordedKm: null, discrepancies: [] },
    approved: [], blockers: [], warnings: [], ...patch };
  const roads: DraftRoads = { refs, matrix: refs.map((a, row) => refs.map((b, col) => a === b ? [0, 0] : [8 + Math.abs(row - col), 1 + Math.abs(row - col)])) };
  return dailyRoadEligibility(source, roads);
}
const rated: StayRating = { id: 1, rank: 1, importance: 95, classification: 'essential', preference: 'morning',
  family: 75, pilgrimage: 95, heritage: 90, adventure: 15, categories: ['heritage'], cluster: 'centre',
  suggestedMinutes: 90, admission: 'unknown', confidence: 95, reason: 'Iconic visit', warnings: [] };

test('protects a required split-window visit, fills its wait, and uses the later stay day after a closure', () => {
  const split = candidate(1, { duration: 90, windows: [{ start: 300, end: 750 }, { start: 960, end: 1320 }] });
  const result = planDestinationStay({ days: [day(1, [split, candidate(2), candidate(3)])], ratings: [rated], required: [1], preference: 'general' });
  assert.equal(result.windowReservations[0].id, 1);
  assert.ok(result.windowReservations[0].start >= 960);
  assert.ok(result.days[0].validation.placed[0].id !== 1);
  assert.ok(result.days[0].validation.proposed!.arrival <= result.days[0].validation.policy.target);
  const two = planDestinationStay({ days: [day(1, [{ ...split, hours: 'closed', windows: [] }, candidate(2)]), day(2, [split, candidate(2)], { start: 480 })],
    ratings: [rated], required: [1], preference: 'general' });
  assert.equal(two.windowReservations[0].day, 2);
  assert.deepEqual(two.duplicates, []);
  assert.ok(two.windowReservations[0].end <= 750);
});

test('rejects invented provider data and accepts a scoped government correction without modifying master hours', () => {
  assert.throws(() => readStayRatings([{ ...rated, id: 99 }], new Set([1])), /known hotspot/);
  assert.throws(() => readReviewedHours(1, [{ source: 'https://example.com', weekdays: [1], date: null, checkedOn: '2026-12-01', windows: [] }]), /source/);
  const checkedOn = new Date().toISOString().slice(0, 10);
  const windows = [{ start: 300, end: 750 }, { start: 960, end: 1320 }];
  const entry = { ...rated, masterFingerprint: 'prior', evidence: readReviewedHours(1, [{ source: 'https://maduraimeenakshi.hrce.tn.gov.in/',
    weekdays: [1], date: null, checkedOn, windows }]) };
  assert.equal(approvedOpening(entry, '2026-12-07')?.windows.length, 2);
  assert.equal(approvedOpening(entry, '2026-12-08'), null);
});

test('includes destination arrival, local days and outgoing route exactly once', () => {
  const routes = [{ from: 'Cochin Airport', to: 'Munnar' }, { from: 'Munnar', to: 'Munnar' },
    { from: 'Munnar', to: 'Thekkady' }, { from: 'Thekkady', to: 'Alleppey' }];
  assert.deepEqual(destinationStayIndexes(routes, 1), [0, 1, 2]);
  assert.deepEqual(destinationStayIndexes(routes, 2), [2, 3]);
});

test('master rank wins over AI essential, popularity and a high profile score when only one visit fits', () => {
  const context = day(1, [candidate(1, { rating: 1 }), candidate(2, { rating: 5 })], { deadline: 795, lunch: false });
  const suggestions = [{ ...rated, id: 2, pilgrimage: 100 }];
  const run = (mustVisit: number[] = []) => planDestinationStay({ days: [context], ratings: suggestions, required: [], mustVisit,
    preference: 'pilgrimage', templateSeeds: [[[{ id: 2, preference: null }]]] });
  assert.deepEqual(run().days[0].validation.placed.map(stop => stop.id), [1]);
  assert.deepEqual(run().essential.covered, []);
  assert.deepEqual(run([2]).days[0].validation.placed.map(stop => stop.id), [2]);
  assert.deepEqual(run([2]).essential.covered, [2]);
});

test('a recovery preference does not force omission of a higher-priority fit within the hard arrival margin', () => {
  const pool = [candidate(1), candidate(2), candidate(3), candidate(4)];
  const run = (deadline: number) => planDestinationStay({ days: [day(1, pool, { deadline, lunch: false })], ratings: [], required: [],
    preference: 'general' }).days[0].validation;
  const fullyRouted = run(1022);
  assert.deepEqual(fullyRouted.placed.map(item => item.id).sort(), [1, 2, 3, 4]);
  assert.ok(fullyRouted.proposed!.arrival <= fullyRouted.policy.target);
  assert.deepEqual(run(1019).placed.map(item => item.id).sort(), [1, 2, 3]);
});

test('review holds and unconfirmed reservations prevent both optimized and template selection', () => {
  const source = day(1, [candidate(1), candidate(2), candidate(3)]);
  const restrictions = new Map([[1, { routingHold: true, reservation: false }], [2, { routingHold: false, reservation: true }]]);
  const restricted = dailyRoadEligibility(withVenueRestrictions(source.day, restrictions), source.roads);
  assert.equal(resolveTemplateOrder(restricted, [{ id: 1 }]), null);
  assert.equal(resolveTemplateOrder(restricted, [{ id: 2 }]), null);
  assert.deepEqual(resolveTemplateOrder(restricted, [{ id: 1, alternateId: 3 }])?.placed.map(stop => stop.id), [3]);
  assert.match(restricted.ineligible.find(stop => stop.id === 1)!.reason, /coordinates/);
  assert.equal(restricted.ineligible.find(stop => stop.id === 2)?.admissionUnconfirmed, true);
  const blocked = withVenueRestrictions({ ...source.day, fixed: [{ ref: 'h1', id: 1, name: 'Venue 1', start: 800, end: 860 }] }, restrictions);
  assert.match(blocked.blockers[0], /Coordinates for saved commitment Venue 1/);
});

test('uses one reviewed physical attraction across days and rejects a duplicate template seed', () => {
  const main = candidate(26, { physicalVenueId: 26, priority: 1 });
  const entrance = candidate(934, { physicalVenueId: 26, priority: 1 });
  const museum = candidate(54, { priority: 2 });
  const plan = planDestinationStay({ days: [day(1, [entrance, museum]), day(2, [main, museum])],
    ratings: [], required: [], preference: 'general',
    templateSeeds: [[[{ id: 934, preference: null }], [{ id: 26, preference: null }]]] });
  const visits = plan.days.flatMap(item => item.validation.placed.map(stop => stop.id));
  assert.equal(visits.filter(id => [26, 934].includes(id)).length, 1);
  assert.ok(visits.includes(54));
  assert.match(plan.omissions.find(omission => [26, 934].includes(omission.id))!.reason, /physical attraction/);
});

test('allows a deliberate repeat and protects a fixed time at a reviewed venue', () => {
  const main = candidate(26, { physicalVenueId: 26, priority: 1 });
  const entrance = candidate(934, { physicalVenueId: 26, priority: 1, explicitVenueRepeat: true });
  const locked = day(1, [main], { fixed: [{ id: 26, ref: 'h26', name: 'Fixed', start: 780, end: 840 }], lunch: false });
  const second = day(2, [{ ...entrance, venueScheduledElsewhere: true }]);
  const repeat = planDestinationStay({ days: [locked, second], ratings: [], required: [934], preference: 'general' });
  assert.deepEqual(repeat.required.covered, [934]);
  assert.deepEqual(repeat.days[0].validation.proposed!.stops.filter(stop => stop.kind === 'fixed').map(stop => stop.start), [780]);
  const other = day(2, [{ ...entrance, explicitVenueRepeat: false, venueScheduledElsewhere: true }]);
  assert.equal(other.eligible.length, 0);
  assert.match(other.ineligible[0].reason, /already on the itinerary/);
});
