import assert from 'node:assert/strict';
import test from 'node:test';
import type { RebuildRows } from '../src/modules/itineraries/engines/helpers/approved-hotspot-rebuild';
import type { SavedDay } from '../src/modules/itineraries/services/daily-optimization.types';
import { parseNight, parseNightEdit, preferRetainedNightHotels } from '../src/modules/itineraries/services/elastic-night';
import { canMovePlanningDeparture, chooseNightRoutes, extendedRoutePlan, makeExtraHotelDay, nightPendingAdmissions, planSavedNightEndpoints, redistributeLastHotelVisits,
  revisedAirportPickupFloor, savedNightDay } from '../src/modules/itineraries/services/elastic-night-schedule';
import { HotelStayBlockValidationService, type StayBlockCandidate } from '../src/modules/itineraries/services/hotel-stay-block-validation.service';
import { savedNightVisitDecision, savedVisitAdmissionPending, withNightVisitDecision, withPendingVisitAdmission } from '../src/modules/itineraries/services/saved-visit-admission';

const time = (value: number) => new Date(Date.UTC(1970, 0, 1, 0, value));
test('a saved admission warning retains visit evidence and applies only on its saved date', () => {
  const date = new Date('2027-01-04');
  const evidence = withPendingVisitAdmission('{"basis":"Existing evidence"}', '2027-01-04');
  assert.deepEqual(JSON.parse(evidence), { basis: 'Existing evidence', pendingAdmissionDate: '2027-01-04' });
  assert.equal(savedVisitAdmissionPending(evidence, date), true);
  assert.equal(savedVisitAdmissionPending(evidence, new Date('2027-01-05')), false);
  for (const legacy of [null, '', 'invalid', '[]', 'true', '{"basis":"Existing evidence"}']) {
    assert.equal(savedVisitAdmissionPending(legacy, date), false);
  }
  const decision = withNightVisitDecision(evidence, '2027-01-04', 'Moved to the added hotel day.');
  assert.equal(savedNightVisitDecision(decision, date), 'Moved to the added hotel day.');
  assert.equal(savedNightVisitDecision(decision, new Date('2027-01-05')), undefined);
  assert.equal(savedVisitAdmissionPending(decision, date), true);
});
const day = {
  day: 1, routeId: 11, date: '2027-01-03', start: 540, deadline: 1200, sightseeingAllowed: true,
  route: { from: 'Airport', to: 'City' }, points: [
    { ref: 'start', name: 'Airport', point: { lat: 11, lon: 77 } },
    { ref: 'h17', name: 'Museum', point: { lat: 11.1, lon: 77.1 } },
    { ref: 'end', name: 'Hotel', point: { lat: 11.2, lon: 77.2 } },
  ],
  candidates: [{ id: 17 }], saved: { arrival: 900, stops: [{ ref: 'h17', name: 'Museum', kind: 'visit' }] },
} as SavedDay;

test('dated group selection first retains the most active hotels and then the most matching rates', () => {
  const hotel = (group: number, date: string, code: string, rate: number) => ({
    group_type: group, hotel_provider: 'tbo', hotel_code: code, hotel_id: null,
    itinerary_route_date: new Date(date), selected_price_per_night: rate, total_hotel_cost: rate,
  });
  const before = [hotel(1, '2027-01-03', 'Other', 800), hotel(4, '2027-01-03', 'Munnar', 900),
    hotel(4, '2027-01-04', 'Alleppey', 1200)];
  const after = [hotel(1, '2027-01-03', 'Other', 800), hotel(2, '2027-01-03', 'Munnar', 920),
    hotel(2, '2027-01-04', 'Alleppey', 1200), hotel(3, '2027-01-03', 'Munnar', 900),
    hotel(3, '2027-01-04', 'Alleppey', 1200), hotel(1, '2027-01-05', 'Munnar', 900)];
  assert.deepEqual(preferRetainedNightHotels([1, 2, 3], before, after, 4), [3, 2, 1]);
  assert.deepEqual(preferRetainedNightHotels([2, 1], [], after), [2, 1]);
});

test('a longer hotel pickup leg can use the gap before lunch without changing the visit duration', () => {
  const row = (id: number, kind: number, start: number, end: number, hotspot = 0) => ({
    route_hotspot_ID: id, item_type: kind, status: 1, deleted: 0, hotspot_ID: hotspot,
    hotspot_start_time: time(start), hotspot_end_time: time(end), allow_break_hours: 0,
  });
  const rows = [row(1, 3, 540, 579, 17), row(2, 4, 579, 759, 17),
    { ...row(3, 3, 780, 825), allow_break_hours: 1 }, row(4, 5, 825, 930), row(5, 6, 930, 930)] as RebuildRows['timeline'];
  const candidate = { ...day.candidates[0], name: 'Museum', hours: 'admission-unverified' as const,
    windows: [{ start: 540, end: 960 }] };
  const source = { ...day, candidates: [candidate], fixed: [] };
  const retimed = planSavedNightEndpoints(source, rows, { start: [40, 20] });
  assert.deepEqual(retimed.updates?.map(x => x.id), [1, 2]);
  assert.deepEqual(retimed.updates?.[1].data, { hotspot_start_time: time(599), hotspot_end_time: time(779) });
  assert.match(planSavedNightEndpoints(source, rows, { start: [42, 20] }).reason ?? '', /saved drive slot/);
  assert.equal(nightPendingAdmissions(source, [17])[0]?.date, source.date);
  assert.deepEqual(nightPendingAdmissions({ ...source, candidates: [{ ...candidate, bookedAdmission: true }] }, [17]), []);
  assert.deepEqual(nightPendingAdmissions({ ...source, candidates: [{ ...candidate, hours: 'closed' }] }, [17]), []);
});

test('saved legacy travel rows are ordered by time and an added day starts and ends at the selected hotel', () => {
  const row = (item_type: number, from: number, until: number, order: number, km = 0) => ({
    itinerary_route_ID: 11, item_type, status: 1, deleted: 0, hotspot_ID: item_type === 4 ? 17 : 0,
    hotspot_order: order, hotspot_start_time: time(from), hotspot_end_time: time(until),
    hotspot_traveling_time: time(until - from), hotspot_travelling_distance: String(km),
  });
  // Legacy storage assigns the attraction its order before the incoming drive.
  const saved = savedNightDay(day, { timeline: [
    row(4, 560, 600, 1), row(3, 540, 560, 2, 8), row(5, 600, 900, 3, 62), row(6, 900, 900, 4),
  ], parking: [], entries: [] } as RebuildRows);
  assert.deepEqual(saved?.stops.map(stop => [stop.name, stop.start, stop.km]), [['Museum', 560, 8], ['Hotel', 900, 62]]);
  const extra = makeExtraHotelDay(day, 12, '2027-01-04', 'City', [17]);
  assert.equal(extra?.date, '2027-01-04');
  assert.deepEqual(extra?.points.map(point => point.name), ['Hotel', 'Museum', 'Hotel']);
  assert.deepEqual(extra?.saved.stops, []);
  assert.equal(makeExtraHotelDay(day, 12, '2027-01-04', 'City', [99]), null);
});

test('a new hotel remeasures the outer drives without moving fixed visits, lunch or vias', () => {
  const row = (id: number, kind: number, start: number, end: number, hotspot = 0) => ({
    route_hotspot_ID: id, item_type: kind, status: 1, deleted: 0, hotspot_ID: hotspot,
    hotspot_start_time: time(start), hotspot_end_time: time(end), allow_break_hours: 0,
  });
  const timeline = [
    row(2, 4, 560, 600, 17), row(1, 3, 540, 560, 17),
    { ...row(3, 3, 780, 825), allow_break_hours: 1 },
    { ...row(4, 3, 825, 840), allow_via_route: 1 },
    row(5, 5, 840, 900), row(6, 6, 900, 900),
  ] as RebuildRows['timeline'];
  const saved = { ...day, saved: { ...day.saved, stops: [
    { ref: 'h17', name: 'Museum', kind: 'fixed' as const, start: 560, end: 600 },
    { ref: 'via1', name: 'Town', kind: 'via' as const, start: 840, end: 840 },
  ] } };
  const planned = planSavedNightEndpoints(saved, timeline, { start: [7, 3], end: [15, 8] });
  assert.deepEqual(planned.updates?.map(edit => edit.id), [1, 5, 6]);
  assert.equal(planned.updates?.[0].data.hotspot_end_time, undefined);
  assert.deepEqual(planned.updates?.[1].data.hotspot_end_time, time(876));
  assert.deepEqual(timeline[0].hotspot_start_time, time(560));
  assert.match(planSavedNightEndpoints(saved, timeline, { start: [20, 8] }).reason ?? '', /Museum.*32 minutes.*20 minutes/);
  assert.match(planSavedNightEndpoints(saved, timeline, { end: [270, 130] }).reason ?? '', /Town → Hotel arrives.*latest allowed arrival/);
});

test('extra-night inventory checks the full room quantity on every date', async () => {
  let capacity = 1;
  const queried: string[] = [];
  const service = new HotelStayBlockValidationService({
    dvi_hotel: { findFirst: async () => ({ hotel_id: 95, axisrooms_property_id: 'property' }) },
    dvi_itinerary_plan_details: { findUnique: async () => ({ total_adult: 4, preferred_room_count: 2 }) },
    dvi_hotel_rooms: { findMany: async () => [{ room_ID: 231, room_ref_code: '231', room_title: 'Deluxe' }] },
    dvi_hotel_room_rate_plan: { findMany: async () => [{ rateplan_id: 'CP_PLAN', rateplan_name: 'Continental Plan' }] },
    axisrooms_restriction: { findMany: async () => [] },
    dvi_hotel_room_availability: { findFirst: async ({ where }) => {
      const date = where.start_date.lte.toISOString().slice(0, 10);
      queried.push(date);
      return { free: date === '2027-01-04' ? capacity : 4 };
    } },
    dvi_hotel_occupancy_rate: { findFirst: async () => ({ occupancy_rates: { DOUBLE: 2400 } }) },
  } as never, undefined as never);
  const candidate: StayBlockCandidate = { planId: 10, provider: 'axisrooms', hotelCode: '95',
    roomId: '231', roomType: 'Deluxe', rateId: 'CP_PLAN', mealPlan: 'CP', requiredRooms: 2,
    checkInDate: '2027-01-03', checkOutDate: '2027-01-05', nights: 2,
    stayDates: ['2027-01-03', '2027-01-04'], routeIds: [11, 12], stayKey: 'revision' };
  const full = await service.validateAxisRoomsStayBlock(candidate);
  assert.deepEqual(queried, candidate.stayDates);
  assert.equal(full.blocked, true);
  assert.equal(full.restrictionConflicts[0].date, '2027-01-04');
  assert.deepEqual(full.nightlyRates, []);
  capacity = 2;
  const available = await service.validateAxisRoomsStayBlock(candidate);
  assert.equal(available.canBookMultiNight, true);
  assert.deepEqual(available.nightlyRates.map(rate => rate.date), candidate.stayDates);
});

test('the route preview inserts a local hotel day before the shifted departure', () => {
  const rows = [
    { itinerary_route_ID: 11, no_of_days: 1, itinerary_route_date: new Date('2026-12-20'), location_name: 'Airport', next_visiting_location: 'Hill Town' },
    { itinerary_route_ID: 12, no_of_days: 2, itinerary_route_date: new Date('2026-12-21'), location_name: 'Hill Town', next_visiting_location: 'Hill Town' },
    { itinerary_route_ID: 13, no_of_days: 3, itinerary_route_date: new Date('2026-12-22'), location_name: 'Hill Town', next_visiting_location: 'Airport' },
  ];
  const plan = { no_of_nights: 2, no_of_days: 3, trip_start_date_and_time: new Date('2026-12-20T08:00:00Z'),
    trip_end_date_and_time: new Date('2026-12-22T21:00:00Z') };
  const preview = extendedRoutePlan(plan, rows, 12);
  assert.deepEqual(preview?.routes.slice(2), [
    { day: 3, date: '2026-12-22', from: 'Hill Town', to: 'Hill Town', added: true },
    { day: 4, date: '2026-12-23', from: 'Hill Town', to: 'Airport' },
  ]);
  assert.equal(preview?.departureTime, 1260);
  assert.equal(extendedRoutePlan(plan, rows, 13), undefined);
  assert.equal(rows[2].next_visiting_location, 'Airport');
});

test('a planned airport endpoint can shift while a rail terminal stays protected', () => {
  assert.equal(canMovePlanningDeparture(1, 'Cochin International Airport', 'Cochin International Airport'), true);
  assert.equal(canMovePlanningDeparture(3, 'Cochin Air Port', 'Cochin Air Port'), true);
  assert.equal(canMovePlanningDeparture(2, 'Cochin Railway Station'), false);
  assert.equal(canMovePlanningDeparture(3, 'Railway Station'), false);
  assert.equal(canMovePlanningDeparture(3, 'City'), true);
});

test('shifted airport pickup can start earlier with rest while protected departures stay fixed', t => {
  const key = 'ELASTIC_HOTEL_EARLIEST_MINUTE';
  const prior = process.env[key];
  process.env[key] = '420';
  t.after(() => {
    if (prior === undefined) delete process.env[key];
    else process.env[key] = prior;
  });
  const departure = { ...day, departureKind: 'flight' as const, vehicle: 'active' as const, fixed: [], vias: [] };
  assert.equal(revisedAirportPickupFloor(departure, 600, 540), 420);
  assert.equal(revisedAirportPickupFloor(departure, 1340, 540), 440);
  assert.equal(revisedAirportPickupFloor(departure, 1400, 600), undefined);
  assert.equal(revisedAirportPickupFloor({ ...departure, departureKind: 'train' }, 600, 540), undefined);
  assert.equal(revisedAirportPickupFloor({ ...departure, vias: [day.points[1]] }, 600, 540), undefined);
});

test('the extra day can take saved local visits so a requested destination stop fits before the airport cutoff', async () => {
  const museum = { ...day.candidates[0], id: 17, membership: ['same-city'] };
  const synagogue = { ...museum, id: 18, membership: ['destination'] };
  const local = { ...day, date: '2027-01-04', vehicle: 'active', candidates: [museum] } as SavedDay;
  const transfer = { ...day, day: 2, routeId: 12, date: '2027-01-05', deadline: 990,
    departureKind: 'flight', departure: 1260, candidates: [museum, synagogue] } as SavedDay;
  const attempts: { date: string; ids: number[] }[] = [];
  const result = await chooseNightRoutes(local, transfer, [17], [18], 'City', Date.now() + 5000,
    async (candidate, ids) => {
      attempts.push({ date: candidate.date, ids });
      if (candidate.departureKind) {
        assert.equal(candidate.departure, 1260);
        assert.equal(candidate.deadline, 990);
        if (ids.length > 1) return { reason: 'The route would miss the airport cutoff.' };
      }
      return { actual: ids } as never;
    });
  assert.deepEqual(attempts, [
    { date: '2027-01-04', ids: [] }, { date: '2027-01-05', ids: [17, 18] },
    { date: '2027-01-04', ids: [17] }, { date: '2027-01-05', ids: [18] },
  ]);
  assert.ok('local' in result);
  assert.deepEqual(result.local.actual, [17]);
  assert.deepEqual(result.final.actual, [18]);
});

test('the preview is read-only and the existing Edit endpoint requires the approved revised routes', () => {
  const proof = { draftId: 'e86a5c88-3665-4f7e-b80d-d5c5c7068164', version: 0, stateHash: 'a'.repeat(64) };
  const input = { ...proof, planId: 10, routeId: 20, confirmed: true as const, fingerprint: 'b'.repeat(64),
    operationId: '56db78a2-a02b-4fe7-a27c-fe4cf48c6352',
    routePlan: { departureTime: 1260, routes: [{ day: 1, date: '2026-12-22', from: 'Munnar', to: 'Munnar', added: true }] } };
  assert.deepEqual(parseNight(proof), proof);
  assert.throws(() => parseNight(input), /additional night request/);
  assert.deepEqual(parseNightEdit(input), input);
  assert.throws(() => parseNightEdit({ ...input, price: 100 }), /extra-night edit/);
  assert.throws(() => parseNightEdit({ ...input, routePlan: undefined }), /extra-night edit/);
});

test('a tight hotel day moves the fewest saved visits, keeping every visit and marking pending admission', async () => {
  const candidates = [17, 18, 19, 20].map(id => ({
    id, name: 'Visit ' + id, membership: ['destination'], hours: id === 17 ? 'admission-unverified' : 'master',
  })) as SavedDay['candidates'];
  const source = { ...day, candidates, points: [day.points[0], ...candidates.map(visit => ({
    ref: 'h' + visit.id, name: visit.name, point: day.points[1].point,
  })), day.points[2]] };
  const extra = { ...source, date: '2027-01-04' };
  const base = { context: { day: { ...extra, routeId: 12 } }, actual: [20] } as never;
  const attempts: number[][] = [];
  const result = await redistributeLastHotelVisits(source, extra, base, [17, 18, 19], [17, 18],
    Date.now() + 5000, async (scheduled, ids, _deadline, pending) => {
      if (scheduled.date === source.date && ids.length > 1) return { reason: 'The saved day is too full.' };
      if (scheduled.date === extra.date) {
        attempts.push(ids);
        assert.deepEqual([...(pending ?? [])], ids.includes(17) ? [17] : []);
      }
      return { actual: ids } as never;
    });
  assert.deepEqual(attempts, [[17, 20], [18, 20], [17, 18, 20]]);
  assert.deepEqual(result?.prior.actual, [19]);
  assert.deepEqual(result?.local.actual, [17, 18, 20]);
  assert.deepEqual(result?.moved, [17, 18]);
  assert.deepEqual(result?.pending.map(visit => visit.id), [17]);
  assert.equal(source.candidates[0].hours, 'admission-unverified');
});

test('Option 3 tests a requested departure-area stop as a hotel round trip', async () => {
  const marina = { ...day.candidates[0], id: 18, name: 'Marina Beach', hours: 'master' as const, membership: ['destination'] };
  const beachPin = { ref: 'h18', name: 'Marina Beach', point: { lat: 13.05, lon: 80.27 } };
  const local = { ...day, date: '2026-12-24', vehicle: 'active', candidates: [{ ...marina, membership: [] }],
    points: [...day.points, beachPin] } as SavedDay;
  const transfer = { ...day, routeId: 12, date: '2026-12-25', deadline: 720, departure: 840,
    departureKind: 'flight', candidates: [marina] } as SavedDay;
  const inputs: { ids: number[]; points: string[] }[] = [];
  const result = await chooseNightRoutes(local, transfer, [17], [18], 'Mahabalipuram', Date.now() + 3000,
    async (candidate, ids) => {
      inputs.push({ ids, points: candidate.points.map(point => point.ref) });
      if (!candidate.departureKind) {
        assert.deepEqual(candidate.points[0].point, candidate.points.at(-1)!.point);
        assert.equal(candidate.date, '2026-12-24');
      }
      return { actual: ids } as never;
    }, { dayTripIds: new Set([18]) });

  assert.ok('local' in result);
  assert.deepEqual(inputs, [
    { ids: [18], points: ['start', 'h18', 'end'] },
    { ids: [17], points: ['start', 'h17', 'end'] },
  ]);
});

test('falls back to the departure route when a requested day trip fails the road check', async () => {
  const beach = { ...day.candidates[0], id: 18, hours: 'master' as const, membership: ['destination'] };
  const local = { ...day, date: '2026-12-24', vehicle: 'active', candidates: [{ ...beach, membership: [] }],
    points: [...day.points, { ref: 'h18', name: 'Beach', point: { lat: 13, lon: 80 } }] } as SavedDay;
  const transfer = { ...day, routeId: 12, date: '2026-12-25', departureKind: 'flight', candidates: [beach] } as SavedDay;
  const result = await chooseNightRoutes(local, transfer, [17], [18], 'City', Date.now() + 3000,
    async (candidate, ids) => !candidate.departureKind && ids.length
      ? { reason: 'The return drive does not fit.' } : { actual: ids } as never,
    { dayTripIds: new Set([18]) });

  assert.ok('local' in result);
  assert.deepEqual(result.local.actual, []);
  assert.deepEqual(result.final.actual, [17, 18]);
});

test('uses the added date opening status and keeps a closed venue on the departure date', async () => {
  const beach = { ...day.candidates[0], id: 18, hours: 'master' as const, membership: ['destination'] };
  const local = { ...day, date: '2026-12-24', vehicle: 'active',
    candidates: [{ ...beach, hours: 'closed', membership: [] }] } as SavedDay;
  const transfer = { ...day, routeId: 12, date: '2026-12-25', departureKind: 'flight', candidates: [beach] } as SavedDay;
  const seen: number[][] = [];
  const result = await chooseNightRoutes(local, transfer, [17], [18], 'City', Date.now() + 3000,
    async (_candidate, ids) => {
      seen.push(ids);
      return { actual: ids } as never;
    }, { dayTripIds: new Set([18]) });

  assert.ok('local' in result);
  assert.deepEqual(seen, [[], [17, 18]]);
});

test('checks split assignments for multiple requested day trips without dropping saved stops', async () => {
  const venues = [18, 19].map(id => ({ ...day.candidates[0], id, hours: 'master' as const, membership: ['destination'] }));
  const local = { ...day, date: '2026-12-24', vehicle: 'active',
    candidates: venues.map(venue => ({ ...venue, membership: [] })),
    points: [...day.points, ...venues.map(venue => ({ ref: `h${venue.id}`, name: 'Visit', point: { lat: 13, lon: 80 } }))] } as SavedDay;
  const transfer = { ...day, routeId: 12, date: '2026-12-25', departureKind: 'flight', candidates: venues } as SavedDay;
  const result = await chooseNightRoutes(local, transfer, [17], [18, 19], 'City', Date.now() + 3000,
    async (candidate, ids) => {
      const fits = candidate.departureKind ? !ids.includes(18) : !ids.includes(19);
      return fits ? { actual: ids } as never : { reason: 'The requested order does not fit.' };
    }, { dayTripIds: new Set([18, 19]) });

  assert.ok('local' in result);
  assert.deepEqual(result.local.actual, [18]);
  assert.deepEqual(result.final.actual, [17, 19]);
});
