import assert from 'node:assert/strict';
import test from 'node:test';
import type { RebuildRows } from '../src/modules/itineraries/engines/helpers/approved-hotspot-rebuild';
import type { SavedDay } from '../src/modules/itineraries/services/daily-optimization.types';
import type { HotelSearchResult } from '../src/modules/hotels/interfaces/hotel-provider.interface';
import { verifyTboNight } from '../src/modules/itineraries/services/elastic-night-hotel';
import { canMovePlanningDeparture, chooseNightRoutes, extendedRoutePlan, makeExtraHotelDay, savedNightDay } from '../src/modules/itineraries/services/elastic-night-schedule';
import { HotelStayBlockValidationService, type StayBlockCandidate } from '../src/modules/itineraries/services/hotel-stay-block-validation.service';

const time = (value: number) => new Date(Date.UTC(1970, 0, 1, 0, value));
const day = {
  day: 1, routeId: 11, date: '2027-01-03', start: 540, deadline: 1200, sightseeingAllowed: true,
  route: { from: 'Airport', to: 'City' }, points: [
    { ref: 'start', name: 'Airport', point: { lat: 11, lon: 77 } },
    { ref: 'h17', name: 'Museum', point: { lat: 11.1, lon: 77.1 } },
    { ref: 'end', name: 'Hotel', point: { lat: 11.2, lon: 77.2 } },
  ],
  candidates: [{ id: 17 }], saved: { arrival: 900, stops: [{ ref: 'h17', name: 'Museum', kind: 'visit' }] },
} as SavedDay;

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

test('extra-night TBO pricing uses the same room and meal for all dates and binds only stable pricing evidence', async () => {
  const stayDates = ['2027-01-03', '2027-01-04', '2027-01-05'];
  const routeIds = [11, 12, 13];
  const selected = { hotel_provider: 'tbo', hotel_code: '51', hotel_margin_percentage: 10,
    selected_price_snapshot: JSON.stringify({ roomType: 'Deluxe', mealPlan: 'CP', isRefundable: false }) };
  const offer = { hotelCode: '51', hotelName: 'Hotel', currency: 'INR', roomType: 'Deluxe',
    mealPlan: 'CP', isRefundable: false, isLiveBookable: true, roomCount: 1, totalFare: 300,
    tboRoomNightBreakdown: stayDates.map(date => ({ date, roomNumber: 1, allInAmount: 100, nightTotal: 100 })),
  } as HotelSearchResult;
  const plan = { itinerary_plan_ID: 20, preferred_room_count: 1 };
  const check = (code: string, override = {}) => verifyTboNight({
    async searchSelectedHotelForContinuousStay(query) {
      assert.deepEqual(query, { planId: 20, routeIds, hotelCode: '51', provider: 'tbo',
        checkInDate: '2027-01-03', checkOutDate: '2027-01-06', requestedMealPlanCode: 'CP' });
      return [{ ...offer, bookingCode: code, ...override }];
    },
  }, plan as never, [selected, selected] as never, routeIds, stayDates, '2027-01-06', 1);
  const first = await check('rate!TB!1');
  const second = await check('rate!TB!2');
  assert.ok('rows' in first && first.rows && 'rows' in second && second.rows);
  assert.deepEqual(first.rates, second.rates);
  assert.deepEqual(first.rows.map(row => [row.itinerary_route_id, row.selected_total_price]), [[11, 110], [12, 110], [13, 110]]);
  assert.equal(JSON.parse(second.rows[2].selected_price_snapshot).bookingCode, 'rate!TB!2');
  for (const override of [{ mealPlan: 'EP' }, { roomType: 'Suite' }, { totalFare: 200 }, { roomCount: 2 }]) {
    assert.ok('reason' in await check('rate!TB!3', override));
  }
});
