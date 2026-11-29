import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_TBO_CHILD_AGE,
  distributeTboSearchOccupancies,
  loadSavedTboRooming,
  resolveSavedTboChildAges,
} from '../src/modules/hotels/utils/tbo-occupancy.util';
import { TBOHotelProvider } from '../src/modules/hotels/providers/tbo-hotel.provider';
import { TboHotelBookingService } from '../src/modules/itineraries/services/tbo-hotel-booking.service';

test('saved TBO child ages preserve entered ages and default only missing or invalid values to age 5', () => {
  assert.deepEqual(resolveSavedTboChildAges([
    { traveller_age: '8' },
    { traveller_age: null },
    { traveller_age: '12' },
  ], 3), [8, DEFAULT_TBO_CHILD_AGE, DEFAULT_TBO_CHILD_AGE]);
});

test('TBO search occupancy distribution preserves child age order across rooms', () => {
  assert.deepEqual(distributeTboSearchOccupancies(2, 4, 3, [6, 8, 10]), [
    { adults: 2, children: 2, childrenAges: [6, 8] },
    { adults: 2, children: 1, childrenAges: [10] },
  ]);
});

test('VSR Search, Book and Hold match child-with-bed occupancy without changing named DVI guests', async () => {
  const savedTravellers = [
    { room_id: 1, traveller_type: 1 },
    { room_id: 1, traveller_type: 1 },
    { room_id: 1, traveller_type: 2, traveller_age: '8', child_bed_type: 2 },
    { room_id: 2, traveller_type: 1 },
    { room_id: 2, traveller_type: 2, traveller_age: '9', child_bed_type: 2 },
    { room_id: 2, traveller_type: 2, traveller_age: '6', child_bed_type: 1 },
  ];
  const { occupancies } = await loadSavedTboRooming({
    dvi_itinerary_traveller_details: { findMany: async () => savedTravellers },
  } as any, 1, 2, 3, 3);
  const search = Object.create(TBOHotelProvider.prototype);
  const paxRooms = search.buildSearchPaxRooms({ occupancies });
  assert.deepEqual(paxRooms, [
    { Adults: 3, Children: 0, ChildrenAges: [] },
    { Adults: 2, Children: 1, ChildrenAges: [6] },
  ]);
  assert.deepEqual(occupancies, [
    { adults: 2, children: 1, childrenAges: [8], childWithBedIndices: [0] },
    { adults: 1, children: 2, childrenAges: [9, 6], childWithBedIndices: [0] },
  ]);

  const passengers = [
    { firstName: 'Raj', lastName: 'Shah', title: 'Mr', paxType: 1, age: 38, pan: 'ABCDE1234F' },
    { firstName: 'Anita', lastName: 'Shah', title: 'Ms', paxType: 1, age: 37 },
    { firstName: 'Kiran', lastName: 'Shah', title: 'Miss', paxType: 2, age: 8 },
    { firstName: 'Dev', lastName: 'Mehta', title: 'Mr', paxType: 1, age: 39 },
    { firstName: 'Asha', lastName: 'Mehta', title: 'Miss', paxType: 2, age: 9 },
    { firstName: 'Mira', lastName: 'Mehta', title: 'Miss', paxType: 2, age: 6 },
  ];
  const originalPassengers = structuredClone(passengers);
  const service = Object.create(TboHotelBookingService.prototype);
  service.USE_MOCK_TBO = false;
  service.logger = { log() {}, warn() {}, error() {} };
  service.authenticate = async () => 'test-token';
  const sent: any[] = [];
  service.client = { post: async (_url: string, payload: unknown) => {
    sent.push(payload);
    return { data: { BookResult: { Status: 1, ResponseStatus: 1, BookingRefNo: 'supplier-reference' } } };
  } };
  const prebook = { Status: 200, BookingCode: 'fresh!TB!rate' };
  const selection = {
    hotelCode: 'test', bookingCode: 'search!TB!rate', guestNationality: 'IN', numberOfRooms: 2,
    netAmount: 1000, passengers, occupancies, prebookContext: { tboChildWithBedRooming: occupancies },
  };
  await service.bookHotel(prebook, selection, '127.0.0.1');
  await service.holdHotel(prebook, selection, '127.0.0.1');
  await service.bookHotel(prebook, { ...selection, batchIndex: 0, roomPassengerIndices: [[0, 1, 2], [3, 4, 5]] }, '127.0.0.1');
  for (const payload of sent) {
    const rooms = payload.HotelRoomsDetails.map(({ HotelPassenger }: any) => ({
      Adults: HotelPassenger.filter((guest: any) => guest.PaxType === 1).length,
      Children: HotelPassenger.filter((guest: any) => guest.PaxType === 2).length,
      ChildrenAges: HotelPassenger.filter((guest: any) => guest.PaxType === 2).map((guest: any) => guest.Age),
    }));
    assert.deepEqual(rooms, paxRooms);
    const junior = payload.HotelRoomsDetails[0].HotelPassenger[2];
    assert.equal(junior.FirstName, 'Raj');
    assert.equal(junior.LastName, 'Shah Junior');
    assert.equal(junior.LeadPassenger, false);
    assert.equal(junior.PAN, null);
    assert.equal(payload.HotelRoomsDetails[1].HotelPassenger[1].LastName, 'Mehta Junior');
    assert.equal(payload.HotelRoomsDetails[1].HotelPassenger[2].FirstName, 'Mira');
  }
  assert.equal(sent.length, 3);
  assert.deepEqual(passengers, originalPassengers);
});
