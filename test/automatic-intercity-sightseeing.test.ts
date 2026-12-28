import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyAutomaticIntercityPhase, orderAutomaticIntercityCandidates,
  fitsIntercitySourceWindow, INTERCITY_SOURCE_CUTOFF_SECONDS,
} from '../src/modules/itineraries/engines/helpers/timeline-intercity-phase.service';
import { TimelineRoutePolicyService } from '../src/modules/itineraries/engines/helpers/timeline-route-policy.service';
import { TimelineRouteHotspotSelectionService } from '../src/modules/itineraries/engines/helpers/timeline-route-hotspot-selection.service';
import { TimelineDay1CandidateGateService } from '../src/modules/itineraries/engines/helpers/timeline-day1-candidate-gate.service';
import { TimelineDay1CutoffMasterService } from '../src/modules/itineraries/engines/helpers/timeline-day1-cutoff-master.service';
import { TimelineOperatingHoursService } from '../src/modules/itineraries/engines/helpers/timeline-operating-hours.service';
import { planLunchFinalTransfer } from '../src/modules/itineraries/engines/helpers/timeline-lunch-policy';

const policy = new TimelineRoutePolicyService();
const source = 'Cochin International Airport';
const destination = 'Munnar';
const legs = policy.buildRouteLegs(source, [], destination);
const hours = new TimelineOperatingHoursService();
const minute = (h: number, m = 0) => (h * 60 + m) * 60;
const matchesCity = (locations: string, city: string) => policy.hotspotLocationMatchesCity(locations, city);
const phase = (from: string, to: string, allowSource = true, allowReverse = false) =>
  classifyAutomaticIntercityPhase({ from, to, source, destination, matchesCity, allowSource,
    matchesCorridor: policy.routeSpecificHotspotMatchesRouteChain(from, to, legs, allowReverse).matches });

const hotspot = (hotspot_ID: number, hotspot_location: string, hotspot_to_location: string,
  hotspot_priority: number, hotspot_longitude: number) => ({
  hotspot_ID, hotspot_location, hotspot_to_location, hotspot_priority,
  hotspot_latitude: 10, hotspot_longitude, hotspot_name: 'Fixture ' + hotspot_ID,
  hotspot_duration: '00:30:00',
});
const fixtures = [
  hotspot(483, 'Munnar', 'Munnar', 2, 77.1),
  hotspot(357, 'Cochin|Cochin International Airport|Ernakulam Railway Station Kerala', 'Munnar', 16, 76.9),
  hotspot(228, 'Cochin', 'Munnar', 20, 76.8),
  hotspot(10, 'Kochi', 'Cochin', 12, 76.4),
  hotspot(11, 'Cochin', 'Cochin', 0, 76.5),
  hotspot(900, 'Munnar', 'Cochin', 1, 77),
  hotspot(901, 'Cochin', 'Thekkady', 1, 77),
  hotspot(902, 'Munnar', 'Thekkady', 1, 77),
];
const noop = () => undefined;
function selector(direct = 0, excluded: number[] = []) {
  const route = { itinerary_route_ID: 1, location_id: 1,
    location_name: source, next_visiting_location: destination,
    itinerary_route_date: new Date('2026-12-28T00:00:00Z'),
    direct_to_next_visiting_place: direct, excluded_hotspot_ids: excluded };
  const tx = {
    dvi_itinerary_route_details: { findFirst: async () => route },
    dvi_itinerary_plan_details: { findFirst: async () => ({ itinerary_preference: 3 }) },
    dvi_stored_locations: { findFirst: async () => ({
      source_location: source, destination_location: destination,
      source_location_lattitude: 10, source_location_longitude: 76.3,
    }) },
    dvi_hotspot_timing: { findMany: async () => [] },
    dvi_itinerary_via_route_details: { findMany: async () => [] },
  };
  const service = new TimelineRouteHotspotSelectionService({
    fromSourceAndDestination: async (_tx: unknown, _from: string, _to: string, _type: number,
      start: {lon: number}, end: {lon: number}) => ({
        distanceKm: Math.round(Math.abs(end.lon - start.lon) * 100),
        travelTime: '00:30:00', bufferTime: '00:00:00',
      }),
  } as any);
  service.setCallbacks({
    logTimeline: noop, logBookingRule: noop, logHotspotCandidateEvaluation: noop,
    canonicalCityKey: policy.canonicalCityKey.bind(policy),
    hotspotLocationMatchesCity: matchesCity,
    hotspotNameMatchesLocation: policy.hotspotNameMatchesLocation.bind(policy),
    routeSpecificHotspotMatchesRouteChain: policy.routeSpecificHotspotMatchesRouteChain.bind(policy),
    routeMovementOrder: policy.routeMovementOrder.bind(policy), buildRouteLegs: policy.buildRouteLegs.bind(policy),
    resolvePlaceCoords: async () => ({lat: 10, lon: 76.3}),
    getTravelLocationType: () => 2,
  });
  return service.fetch(tx as any, 1, 1, fixtures);
}

test('airport city alias, both master endpoints, directional corridor and reverse opt-in', () => {
  assert.equal(policy.canonicalCityKey(source), policy.canonicalCityKey('Cochin'));
  assert.equal(phase('Kochi', 'Cochin'), 'source');
  assert.equal(phase(fixtures[1].hotspot_location, 'Munnar'), 'en_route');
  assert.equal(phase('Munnar', 'Munnar'), 'destination');
  assert.equal(phase('Munnar', 'Cochin'), null);
  assert.equal(phase('Munnar', 'Cochin', true, true), 'en_route');
  assert.equal(phase('Munnar', 'Thekkady'), null);
  assert.equal(phase('Cochin', 'Thekkady'), null);
  assert.equal(phase('Kochi', 'Cochin', false), null);
});

test('real candidate selection: source then two route stops then Echo Point despite global priority', async () => {
  const candidates = await selector();
  const actual = orderAutomaticIntercityCandidates(candidates);
  assert.deepEqual(actual.map(h => [h.hotspot_ID, h.matched_bucket]),
    [[10, 'source'], [11, 'source'], [228, 'en_route'], [357, 'en_route'], [483, 'destination']]);
});

test('Direct Destination continues skipping source, retains both route stops', async () => {
  const actual = orderAutomaticIntercityCandidates(await selector(1));
  assert.deepEqual(actual.map(h => h.hotspot_ID), [228, 357, 483]);
});

test('excluded destination cannot be reintroduced by direct destination fallback', async () => {
  const actual = await selector(1, [483]);
  assert.equal(actual.some(h => h.hotspot_ID === 483), false);
});

test('1 PM cutoff applies to completed source visits, not departure or destination visits', () => {
  assert.equal(INTERCITY_SOURCE_CUTOFF_SECONDS, minute(13));
  assert.equal(fitsIntercitySourceWindow('source', minute(12, 59)), true);
  assert.equal(fitsIntercitySourceWindow('source', minute(13)), true);
  assert.equal(fitsIntercitySourceWindow('source_fallback', minute(13, 1)), false);
  assert.equal(fitsIntercitySourceWindow('en_route', minute(15)), true);
  assert.equal(fitsIntercitySourceWindow('destination', minute(17)), true);
});

test('Day 1 real candidate gate admits feasible low-priority phases but preserves duplicate checks', () => {
  const gate = new TimelineDay1CandidateGateService();
  const candidate = { hotspot_ID: 10, hotspot_priority: 16, matched_bucket: 'source' };
  const input = {
    route: { itinerary_route_ID: 1 }, hotspot: candidate, currentTime: '12:15:00',
    isRouteSourceTerminal: true, hasLaterOvernightInSourceCity: false,
    orderedIntercitySightseeing: true, isHotspotAlreadyPlanned: () => false,
    resolveTimelineBucket: (h: any) => h.matched_bucket,
    isRouteMovementBucket: (b: string) => b === 'en_route', isSourceBucket: (b: string) => b === 'source',
    logHotspotCandidateEvaluation: noop,
  };
  assert.equal(gate.shouldSkip(input), false);
  assert.equal(gate.shouldSkip({ ...input, orderedIntercitySightseeing: false }), true);
  assert.equal(gate.shouldSkip({ ...input, isHotspotAlreadyPlanned: () => true }), true);
  const cutoff = new TimelineDay1CutoffMasterService();
  const cutoffInput = { ...input, hotspotMap: new Map([[10, candidate]]), bucket: 'source',
    shouldApplySourceHotspotCutoff: true };
  assert.equal(cutoff.resolve(cutoffInput), candidate);
  assert.equal(cutoff.resolve({ ...cutoffInput, currentTime: '13:00:00' }), null);
  assert.equal(cutoff.resolve({ ...cutoffInput, orderedIntercitySightseeing: false }), null);
});

test('master visit window, closed weekday and final transfer constraints remain enforced', () => {
  const timing = new Map([
    [228, new Map([[0, [{ hotspot_start_time: '08:00:00', hotspot_end_time: '16:00:00' }]]])],
    [357, new Map([[0, [{ hotspot_closed: 1 }]]])],
    [483, new Map([[0, [{ hotspot_start_time: '09:00:00', hotspot_end_time: '18:00:00' }]]])],
  ]);
  const open = (id: number, start: number, end: number) =>
    hours.checkHotspotOperatingHoursFromMap(timing, id, 0, start, end).canVisitNow;
  assert.equal(open(228, minute(15), minute(15, 30)), true);
  assert.equal(open(228, minute(15, 45), minute(16, 15)), false);
  assert.equal(open(357, minute(15), minute(15, 30)), false);
  assert.equal(open(483, minute(17), minute(17, 45)), true);
  assert.equal(open(483, minute(17, 45), minute(18, 30)), false);
  assert.equal(planLunchFinalTransfer(minute(17, 30), minute(19), 3600, 1800, 45, false)?.end, minute(19));
  assert.equal(planLunchFinalTransfer(minute(18), minute(19), 3600, 1800, 45, false), null);
});
