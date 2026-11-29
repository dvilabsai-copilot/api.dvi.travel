import assert from 'node:assert/strict';
import test from 'node:test';
import ExcelJS from 'exceljs';
import { TboMasterHotelController } from '../src/modules/hotels/controllers/tbo-master-hotel.controller';
import { TBOHotelProvider } from '../src/modules/hotels/providers/tbo-hotel.provider';
import { SupplementNormalizerService } from '../src/modules/hotels/services/supplement-normalizer.service';
import {
  normalizeTboMasterImportHeader,
  parseTboMasterListCell,
  TboMasterHotelService,
} from '../src/modules/hotels/services/tbo-master-hotel.service';

test('normalizes bulk import headers and list cells', () => {
  assert.equal(normalizeTboMasterImportHeader('Hotel category'), 'hotelcategory');
  assert.deepEqual(parseTboMasterListCell('Pool, Wi-Fi\nParking'), ['Pool', 'Wi-Fi', 'Parking']);
  assert.deepEqual(parseTboMasterListCell('["Pool","Wi-Fi"]'), ['Pool', 'Wi-Fi']);
});
test('exports editable fields first and identifies rows by hotel_id', async () => {
  let exportArgs: any;
  const prisma = {
    tbo_hotel_master: {
      findMany: async (args: any) => { exportArgs = args; return [{
        id: 42,
        hotel_name: 'Example Hotel',
        hotel_category_id: 7,
        hotel_email: 'hotel@example.test',
        hotel_mobile: '+911234567890',
        facilities: ['Pool'],
        tbo_hotel_code: '5000258',
        tbo_city_code: 'COK',
        hotel_address: 'Address',
        city_name: 'Cochin',
        star_rating: 4,
        hotel_image_url: null,
        description: null,
        check_in_time: null,
        check_out_time: null,
        created_at: null,
        updated_at: null,
        status: 1,
        hotel_latitude: '',
        hotel_longitude: '',
        is_priority: 0,
        amenities: ['Wi-Fi'],
        reviews: [],
      }]; },
    },
    dvi_hotel_category: {
      findMany: async () => [{ hotel_category_id: 7, hotel_category_title: 'Premium', hotel_category_code: 'PREMIUM' }],
    },
  };
  const service = new TboMasterHotelService(prisma as any, null as any, null as any);
  const result = await service.exportBulk({ search: 'Example', priority: '1' });
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(result.buffer as any);
  const row = workbook.worksheets[0].getRow(1).values as unknown[];
  assert.deepEqual(row.slice(1, 7), ['Hotel name', 'Hotel category', 'Hotel email', 'Hotel phone', 'Facilities', 'Amenities']);
  assert.equal(row.includes('Description'), false);
  assert.equal(row.includes('Created at'), false);
  assert.equal(row.includes('Updated at'), false);
  assert.deepEqual(exportArgs.where, {
    status: 1,
    is_priority: 1,
    AND: [{
      OR: [
        { hotel_name: { contains: 'Example' } },
        { tbo_hotel_code: { contains: 'Example' } },
        { city_name: { contains: 'Example' } },
      ],
    }],
  });
  assert.equal(workbook.worksheets[0].getRow(2).getCell(7).value, 42);
  assert.equal(workbook.worksheets[0].getRow(2).getCell(2).value, 'Premium');
  assert.match(result.fileName, /^vsr-master-hotels-priority-only-search-example-\d{4}-\d{2}-\d{2}\.xlsx$/);
});

test('applies the South India region to the bulk export', async () => {
  let exportArgs: any;
  let stateArgs: any;
  const prisma = {
    tbo_hotel_master: { findMany: async (args: any) => { exportArgs = args; return []; } },
    dvi_hotel_category: { findMany: async () => [] },
    dvi_states: { findMany: async (args: any) => { stateArgs = args; return [{ id: 10 }] } },
    dvi_cities: { findMany: async () => [{ name: 'Munnar', tbo_city_code: 'MUN' }] },
  };
  const service = new TboMasterHotelService(prisma as any, null as any, null as any);
  await service.exportBulk({ region: 'south-india' });
  assert.deepEqual(exportArgs.where, {
    status: 1,
    AND: [{ OR: [{ tbo_city_code: { in: ['MUN'] } }, { city_name: { in: ['Munnar'] } }] }],
  });
  await service.exportBulk({ region: 'kerala' });
  assert.deepEqual(stateArgs.where.name, { in: ['Kerala'] });
});

test('uses age 10 for each child in master price preview occupancy', async () => {
  let searchCriteria: any;
  const prisma = {
    tbo_hotel_master: {
      findUnique: async () => ({ tbo_hotel_code: '1073922', tbo_city_code: '128698' }),
    },
  };
  const tboProvider = {
    search: async (criteria: any) => {
      searchCriteria = criteria;
      return [{
        providerHotelCode: '1073922',
        hotelName: 'Test Hotel',
        roomType: 'Standard Room',
        mealPlan: 'MAP',
        price: 8894.26,
        totalStayPrice: 8894.26,
        currency: 'INR',
      }];
    },
  };
  const service = new TboMasterHotelService(prisma as any, tboProvider as any, null as any);

  await service.pricePreview('1073922', {
    checkIn: '2027-04-22',
    checkOut: '2027-04-23',
    rooms: 2,
    adults: 2,
    children: 2,
    childAges: [10, 10],
    mealPlanCode: '',
  });

  assert.deepEqual(searchCriteria.occupancies, [
    { adults: 2, children: 2, childrenAges: [10, 10] },
    { adults: 2, children: 2, childrenAges: [10, 10] },
  ]);
  assert.equal(searchCriteria.guestCount, 8);
});

test('returns the matching supplier exchange only to Super Admins', async () => {
  const hotel = { tbo_hotel_code: '1739775', tbo_city_code: '128573', hotel_name: 'Snow Line Resort' };
  const prisma = { tbo_hotel_master: { findUnique: async () => hotel, findMany: async () => [hotel] } } as any;
  const gallery = { getHotelImagesForCodes: async () => new Map(), enqueueMissingFromSearchResults() {} } as any;
  const provider = new TBOHotelProvider(prisma, new SupplementNormalizerService(), gallery);
  const requests: Record<string, unknown>[] = [];
  const room = { Name: ['Executive Valley View'], BookingCode: 'supplier-booking-code', NetAmount: 9000, TotalFare: 9143.91 };
  Object.assign(provider, {
    logger: { log() {}, debug() {}, warn() {}, error() {} },
    resolveTboCityCode: async () => ({ tboCityCode: hotel.tbo_city_code }),
    ensureCityAndHotelsInDb: async () => {},
    getPriorityHotelCodesForCity: async () => new Set(),
    getLegacyHotelMasterData: async () => null,
    persistRawSearchResponse: async () => {},
    http: {
      post: async (_url: string, body: Record<string, unknown>) => {
        requests.push(body);
        if (body.CheckIn === '2026-12-07') return { status: 200, data: { Status: { Code: 200 }, HotelResult: [] } };
        if (body.CheckIn === '2026-12-08') throw { response: { status: 503, data: { Status: { Code: 503, Description: 'Supplier unavailable' } } } };
        if (body.CheckIn === '2026-12-09') throw new Error('Supplier timed out');
        return { status: 200, data: { Status: { Code: 200 }, HotelResult: [{ HotelCode: hotel.tbo_hotel_code, Rooms: [room] }] } };
      },
    },
  });
  const controller = new TboMasterHotelController(new TboMasterHotelService(prisma, provider, gallery), gallery);
  const dto = { checkIn: '2026-12-06', checkOut: '2026-12-11', rooms: 1, adults: 3, children: 1 };
  const admin = { user: { roleID: 1 } };

  const [available, empty] = await Promise.all([
    controller.pricePreview(hotel.tbo_hotel_code, dto, admin),
    controller.pricePreview(hotel.tbo_hotel_code, { ...dto, checkIn: '2026-12-07', rooms: 2 }, admin),
  ]);
  assert.equal(available.status, 'AVAILABLE');
  assert.equal(available.options[0]?.price, 9000);
  assert.deepEqual(available.providerExchanges, [{
    request: requests.find((body) => body.CheckIn === dto.checkIn),
    response: { httpStatus: 200, body: { Status: { Code: 200 }, HotelResult: [{ HotelCode: hotel.tbo_hotel_code, Rooms: [{ ...room, BookingCode: '[redacted]' }] }] } },
  }]);
  assert.equal(available.providerExchanges?.[0]?.request.HotelCodes, hotel.tbo_hotel_code);
  assert.deepEqual(available.providerExchanges?.[0]?.request.PaxRooms, [{ Adults: 3, Children: 1, ChildrenAges: [10] }]);
  assert.equal(empty.status, 'NO_AVAILABILITY');
  assert.equal((empty.providerExchanges?.[0]?.request.PaxRooms as unknown[]).length, 2);
  assert.equal(empty.providerExchanges?.[0]?.request.CheckIn, '2026-12-07');
  assert.equal(room.BookingCode, 'supplier-booking-code');

  const unavailable = await controller.pricePreview(hotel.tbo_hotel_code, { ...dto, checkIn: '2026-12-08' }, admin);
  assert.equal(unavailable.status, 'NO_AVAILABILITY');
  assert.deepEqual(unavailable.providerExchanges?.[0]?.response, { httpStatus: 503, body: { Status: { Code: 503, Description: 'Supplier unavailable' } } });
  const timeout = await controller.pricePreview(hotel.tbo_hotel_code, { ...dto, checkIn: '2026-12-09' }, admin);
  assert.equal(timeout.providerExchanges?.[0]?.response, null);

  const { providerExchanges: _diagnostics, ...rates } = available;
  for (const user of [{ roleID: 3 }, { roleID: 1, isImpersonating: true }]) {
    const result = await controller.pricePreview(hotel.tbo_hotel_code, dto, { user });
    assert.equal('providerExchanges' in result, false);
    assert.equal(result.status, rates.status);
    assert.equal(result.options[0]?.price, rates.options[0]?.price);
  }
  await assert.rejects(controller.pricePreview(hotel.tbo_hotel_code, { ...dto, checkOut: dto.checkIn }, admin), /Check-out must be after check-in/);
  assert.equal(requests.length, 6);
});

test('imports only the six editable fields by hotel_id', async () => {
  const updates: Array<{ id: number; data: Record<string, unknown> }> = [];
  const prisma = {
    tbo_hotel_master: {
      findMany: async (args: any) => args?.where?.id ? [{ id: 42 }] : [],
      update: async ({ where, data }: any) => { updates.push({ id: where.id, data }); return { id: where.id }; },
    },
    dvi_hotel_category: {
      findMany: async () => [{ hotel_category_id: 7, hotel_category_title: 'Premium', hotel_category_code: 'PREMIUM' }],
    },
    $transaction: async (queries: Promise<unknown>[]) => Promise.all(queries),
  };
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Hotels');
  sheet.addRow(['hotel_id', 'Hotel name', 'Hotel category', 'Hotel email', 'Hotel phone', 'Facilities', 'Amenities', 'Hotel address']);
  sheet.addRow([42, 'Updated Hotel', 'Premium', 'updated@example.test', '+919999999999', 'Pool, Parking', 'Wi-Fi', 'This must be ignored']);
  const service = new TboMasterHotelService(prisma as any, null as any, null as any);
  const result = await service.importBulk(Buffer.from(await workbook.xlsx.writeBuffer() as any));
  assert.deepEqual(result, { success: true, updated: 1 });
  assert.deepEqual(updates, [{
    id: 42,
    data: {
      hotel_name: 'Updated Hotel',
      hotel_category_id: 7,
      hotel_email: 'updated@example.test',
      hotel_mobile: '+919999999999',
      facilities: ['Pool', 'Parking'],
      amenities: ['Wi-Fi'],
    },
  }]);
});
