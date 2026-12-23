import assert from 'node:assert/strict';
import test from 'node:test';
import { PDFDocument } from 'pdf-lib';
import type { PrismaService } from '../src/prisma.service';
import { generateConfirmedHotelProfitInvoice, loadConfirmedHotelProfitInvoiceData, hotelInvoiceRowCells, HOTEL_INVOICE_HEADINGS } from '../src/modules/itineraries/services/confirmed-hotel-profit-invoice';

const hotel = (route: number, date: string, fields: Record<string, unknown> = {}) => ({
  confirmed_itinerary_plan_hotel_details_ID: route, itinerary_plan_hotel_details_ID: route,
  itinerary_route_id: route, itinerary_plan_id: 10, itinerary_route_date: new Date(date),
  hotel_check_in_date: null, hotel_check_out_date: null, group_type: 1, hotel_required: 1,
  status: 1, deleted: 0, hotel_cancellation_status: 0,
  selected_currency: 'INR', hotel_id: route, hotel_provider: 'offline',
  selected_price_snapshot: JSON.stringify({
    hotelName: 'Haritha Hotel', roomType: 'Deluxe Double', mealPlan: 'CP',
    pricingScope: 'ROUTE_NIGHT', childWithBedCount: 0, childWithoutBedCount: 0,
  }),
  total_hotel_cost: 2968, total_hotel_tax_amount: 0, total_hotel_meal_plan_cost: 0,
  total_hotel_meal_plan_cost_gst_amount: 0, hotel_margin_rate: 168,
  hotel_margin_rate_tax_amt: 0, total_room_cost: 2800, hotel_margin_percentage: 6, ...fields,
});

function fixture(hotels: ReturnType<typeof hotel>[], options: {
  preference?: number; confirmations?: number; rooms?: unknown[]; vouchers?: unknown[];
  plan?: Record<string, unknown>; masters?: { hotel_id: number; hotel_name: string; axisrooms_property_id?: string }[];
  roomTypes?: unknown[]; rejectHotelReads?: boolean;
  vehicles?: ReturnType<typeof vehicle>[]; vehicleTypes?: unknown[];
  vehicleDetails?: unknown[]; vehicleVouchers?: unknown[];
  addons?: Record<string, unknown[]>;
} = {}): PrismaService {
  const tx = {
    dvi_confirmed_itinerary_plan_details: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) => {
        assert.equal(where.status, undefined);
        return ({
        itinerary_plan_ID: 10, itinerary_quote_ID: 'VSR2026120467',
        itinerary_preference: options.preference ?? 1, total_adult: 2, total_children: 1, total_infants: 0,
        total_child_with_bed: 0, total_child_without_bed: 0, ...options.plan,
      }); },
      count: async ({ where }: { where: Record<string, unknown> }) => {
        assert.equal(where.status, undefined);
        return options.confirmations ?? 1;
      },
    },
    dvi_confirmed_itinerary_plan_hotel_details: { findMany: async ({ where }: { where: { status: { in: number[] } } }) => { assert.notEqual(options.rejectHotelReads, true, 'Transport Only must not read hotels'); return hotels.filter(h => where.status.in.includes(h.status)); } },
    dvi_confirmed_itinerary_plan_hotel_room_details: { findMany: async () => options.rooms ?? [] },
    dvi_confirmed_itinerary_plan_hotel_voucher_details: { findMany: async () => options.vouchers ?? [] },
    dvi_hotel_roomtype: { findMany: async () => options.roomTypes ?? [] },
    dvi_hotel: { findMany: async ({ where }: { where: { OR: { hotel_id?: { in: number[] }; axisrooms_property_id?: { in: string[] } }[] } }) =>
      (options.masters ?? []).filter(m => where.OR.some(q =>
        q.hotel_id?.in.includes(m.hotel_id) || (m.axisrooms_property_id && q.axisrooms_property_id?.in.includes(m.axisrooms_property_id)))) },
    tbo_hotel_master: { findMany: async () => [] },
    dvi_confirmed_itinerary_plan_vendor_eligible_list: { findMany: async ({ where }: { where: { itineary_plan_assigned_status: number; cancellation_status: number; deleted: number; status: { in: number[] } } }) => {
      assert.equal(where.itineary_plan_assigned_status, 1);
      assert.equal(where.cancellation_status, 0);
      assert.equal(where.deleted, 0);
      return (options.vehicles ?? []).filter(v => v.itineary_plan_assigned_status === 1 && v.cancellation_status === 0 && v.deleted === 0 && where.status.in.includes(v.status));
    } },
    dvi_vendor_details: { findMany: async () => [{ vendor_id: 1, vendor_name: 'DVI' }] },
    dvi_vendor_branches: { findMany: async () => [{ vendor_branch_id: 2, vendor_branch_name: 'DVI-CHENNAI' }] },
    dvi_vehicle_type: { findMany: async () => options.vehicleTypes ?? [] },
    dvi_confirmed_itinerary_plan_vendor_vehicle_details: { findMany: async () => options.vehicleDetails ?? [] },
    dvi_confirmed_itinerary_plan_vehicle_voucher_details: { findMany: async () => options.vehicleVouchers ?? [] },
    ...Object.fromEntries([
      'dvi_confirmed_itinerary_route_details', 'dvi_confirmed_itinerary_route_guide_details',
      'dvi_confirmed_itinerary_route_guide_slot_cost_details', 'dvi_confirmed_itinerary_route_activity_details',
      'dvi_confirmed_itinerary_route_hotspot_details', 'dvi_confirmed_itinerary_route_activity_entry_cost_details',
      'dvi_confirmed_itinerary_route_hotspot_entry_cost_details', 'dvi_guide_details', 'dvi_language',
      'dvi_activity', 'dvi_hotspot_place',
    ].map(name => [name, { findMany: async ({ where }: { where: Record<string, unknown> }) =>
      (options.addons?.[name] ?? []).filter(row => Object.entries(where).every(([key, value]) =>
        !(key in (row as object)) || (typeof value === 'object' && value !== null && 'in' in value
          ? (value.in as unknown[]).includes((row as Record<string, unknown>)[key])
          : value === (row as Record<string, unknown>)[key]))) }])),

  };
  return { $transaction: async (fn: (v: typeof tx) => unknown) => fn(tx) } as unknown as PrismaService;
}

test('renders confirmed offline and supplier hotel pricing in a landscape PDF', async () => {
  const pdf = await generateConfirmedHotelProfitInvoice(fixture([
    hotel(1, '2027-02-20'),
    hotel(2, '2027-02-21', {
      hotel_provider: 'tbo', selected_price_snapshot: JSON.stringify({
        hotelName: 'Aditya Hometel Hyderabad', roomType: 'Superior Room - 1 Double Bed',
        pricingScope: 'ROUTE_NIGHT', mealPlan: 'MAP',
      }), total_hotel_cost: 7904.90, total_hotel_meal_plan_cost: 1800,
      total_room_cost: 5549.91, hotel_margin_percentage: 10, hotel_margin_rate: 554.99,
    }),
  ]), 42);
  assert.equal(pdf.subarray(0, 4).toString(), '%PDF');
  const doc = await PDFDocument.load(pdf);
  assert.equal(doc.getPageCount(), 1);
  const page = doc.getPage(0);
  assert.ok(page.getWidth() > page.getHeight());
});

test('long itineraries paginate without truncating the PDF', async () => {
  const rows = Array.from({ length: 40 }, (_, i) => hotel(i + 1, new Date(Date.UTC(2027, 1, i + 1)).toISOString()));
  const pdf = await generateConfirmedHotelProfitInvoice(fixture(rows), 42);
  assert.ok((await PDFDocument.load(pdf)).getPageCount() > 1);
});

test('unsupported preferences and cancelled hotel bookings do not generate an invoice', async () => {
  await assert.rejects(generateConfirmedHotelProfitInvoice(fixture([hotel(1, '2027-02-20')], { preference: 99 }), 42), /does not include hotels or transport/);
  await assert.rejects(generateConfirmedHotelProfitInvoice(fixture([hotel(1, '2027-02-20')], {
    vouchers: [{ confirmed_itinerary_plan_hotel_details_ID: 1, hotel_voucher_cancellation_status: 1 }],
  }), 42), /No non-cancelled confirmed hotel pricing/);
});

test('ambiguous confirmations, duplicate routes, and unallocated stays are rejected', async () => {
  await assert.rejects(generateConfirmedHotelProfitInvoice(fixture([hotel(1, '2027-02-20')], { confirmations: 2 }), 42), /Multiple non-cancelled confirmations/);
  await assert.rejects(generateConfirmedHotelProfitInvoice(fixture([hotel(1, '2027-02-20'), hotel(1, '2027-02-20')]), 42), /More than one confirmed hotel/);
  await assert.rejects(generateConfirmedHotelProfitInvoice(fixture([hotel(1, '2027-02-20', {
    selected_price_snapshot: JSON.stringify({ numberOfNights: 2 }),
  })]), 42), /unambiguous saved daily price/);
});
test('expired legacy status-zero confirmed hotel generates PDF', async () => {
  const pdf = await generateConfirmedHotelProfitInvoice(fixture([hotel(1, '2026-07-15', {
    status: 0, total_room_cost: 2500, total_hotel_cost: 2750, hotel_margin_rate: 250,
    hotel_margin_percentage: 12,
  })]), 42);
  assert.equal(pdf.subarray(0, 4).toString(), '%PDF');
});

test('missing historical snapshot generates an incomplete PDF instead of a fabricated invoice', async () => {
  const pdf = await generateConfirmedHotelProfitInvoice(fixture([]), 42);
  assert.equal(pdf.subarray(0, 4).toString(), '%PDF');
  assert.equal((await PDFDocument.load(pdf)).getPageCount(), 1);
});

const historicalHotel = (fields: Record<string, unknown> = {}) => hotel(6796, '2026-07-15', {
  confirmed_itinerary_plan_hotel_details_ID: 1171, itinerary_plan_hotel_details_ID: 6647,
  hotel_id: 0, hotel_provider: 'axisrooms', hotel_code: '231', selected_price_snapshot: null,
  status: 0, total_room_cost: 2500, total_hotel_cost: 2750, hotel_margin_rate: 250,
  hotel_margin_percentage: 12, ...fields,
});
const historicalRoom = (fields: Record<string, unknown> = {}) => ({
  confirmed_itinerary_plan_hotel_details_id: 1171, itinerary_plan_hotel_details_id: 6647,
  itinerary_route_id: 6796, group_type: 1, hotel_id: 231, room_type_id: 3,
  child_with_bed_count: 0, child_without_bed_count: 0, breakfast_required: 1,
  total_room_cost: 4450, ...fields,
});

test('one travelling child is displayed independently of zero CWB/CNB, with saved parent pricing', async () => {
  const data = await loadConfirmedHotelProfitInvoiceData(fixture([historicalHotel()], {
    rooms: [historicalRoom()],
    masters: [{ hotel_id: 231, hotel_name: 'Legacy booked property' }],
    roomTypes: [{ room_type_id: 3, room_type_title: 'DELUXE' }],
    plan: { total_adult: 2, total_children: 1, total_child_with_bed: 1, total_child_without_bed: 1, meal_plan_code: 'CP' },
  }), 42);
  assert.deepEqual(HOTEL_INVOICE_HEADINGS, ['Date', 'Hotel Name', 'Room Type', 'Adults', 'Children', 'CWB', 'CNB', 'Meal Plan', 'Room Price', 'Sale Price', 'Profit']);
  assert.equal(data.rows.length, 1);
  assert.deepEqual(hotelInvoiceRowCells(data.rows[0]), [
    '15/07/2026', 'Legacy booked property', 'DELUXE', '2', '1', '0', '0', 'UNKNOWN',
    '2,500.00', '2,750.00', '250.00',
  ]);
});

test('legacy hotel identity does not borrow IDs from unrelated or conflicting room rows', async () => {
  const masters = [{ hotel_id: 231, hotel_name: 'Unverified property' }];
  for (const rooms of [
    [historicalRoom({ confirmed_itinerary_plan_hotel_details_id: 999 })],
    [historicalRoom(), historicalRoom({ hotel_id: 232 })],
  ]) {
    const data = await loadConfirmedHotelProfitInvoiceData(fixture([historicalHotel()], { rooms, masters }), 42);
    assert.equal(data.rows[0].hotel, 'Hotel name unavailable (231)');
  }
});

test('snapshot bed counts take priority (including zero) and booked meal is shown with its price', async () => {
  const data = await loadConfirmedHotelProfitInvoiceData(fixture([hotel(1, '2027-02-20', {
    selected_price_snapshot: JSON.stringify({ hotelName: 'Booked', roomType: 'Deluxe',
      mealPlanCode: 'MAP', childWithBedCount: 0, childWithoutBedCount: 1 }),
    total_hotel_meal_plan_cost: 300,
  })], { rooms: [historicalRoom({ confirmed_itinerary_plan_hotel_details_id: 1, child_with_bed_count: 1 })] }), 42);
  assert.deepEqual(hotelInvoiceRowCells(data.rows[0]).slice(3, 8), ['2', '1', '0', '1', 'MAP - INR 300.00']);
});

test('unknown meal with a saved charge is not represented as an included meal', async () => {
  const data = await loadConfirmedHotelProfitInvoiceData(fixture([historicalHotel({
    total_hotel_meal_plan_cost: 200,
  })]), 42);
  assert.equal(hotelInvoiceRowCells(data.rows[0])[7], 'UNKNOWN - INR 200.00');
});

test('missing historical pricing retains passenger counts without inventing hotel rows', async () => {
  const data = await loadConfirmedHotelProfitInvoiceData(fixture([], { plan: { total_adult: 2, total_children: 1 } }), 42);
  assert.equal(data.adults, 2);
  assert.equal(data.children, 1);
  assert.deepEqual(data.rows, []);
});

const vehicle = (fields: Record<string, unknown> = {}) => ({
  confirmed_itinerary_plan_vendor_eligible_ID: 81, itinerary_plan_vendor_eligible_ID: 91,
  vendor_id: 1, vendor_branch_id: 2, vehicle_type_id: 8, total_vehicle_qty: 2, total_kms: '450',
  vehicle_total_amount: 10000, vehicle_gst_amount: 500, vendor_margin_amount: 1000,
  vendor_margin_gst_amount: 50, vehicle_grand_total: 11550,
  status: 0, deleted: 0, cancellation_status: 0, itineary_plan_assigned_status: 1,
  ...fields,
});
const transportPlan = {
  trip_start_date_and_time: new Date('2026-07-15'), trip_end_date_and_time: new Date('2026-07-17'),
  arrival_location: 'Cochin Airport', departure_location: 'Madurai Airport',
  total_adult: 2, total_children: 1, total_infants: 1,
};
const vehicleTypes = [{ vehicle_type_id: 8, vehicle_type_title: 'Innova' }];

test('combined booking shows one full-trip transport row with confirmed quantities and exact saved margin', async () => {
  const prisma = fixture([hotel(1, '2026-07-15')], { preference: 3, plan: transportPlan, vehicleTypes,
    vehicles: [vehicle(), vehicle({ itineary_plan_assigned_status: 0, vehicle_grand_total: 100 }),
      vehicle({ cancellation_status: 1 }), vehicle({ deleted: 1 })] });
  const data = await loadConfirmedHotelProfitInvoiceData(prisma, 42);
  assert.equal(data.rows.length, 1);
  assert.deepEqual(data.transportRows, [['15/07/2026 - 17/07/2026', 'Innova x 2', 'DVI-CHENNAI',
    'Cochin Airport', 'Madurai Airport', '450 / vehicle', '4', '20,000.00', '23,100.00', '2,000.00']]);
  const pdf = await generateConfirmedHotelProfitInvoice(prisma, 42);
  assert.equal((await PDFDocument.load(pdf)).getPageCount(), 1);
});

test('hotel-only PDF does not include transport even if stale offers exist', async () => {
  const data = await loadConfirmedHotelProfitInvoiceData(fixture([hotel(1, '2026-07-15')], {
    preference: 1, plan: transportPlan, vehicles: [vehicle()], vehicleTypes,
  }), 42);
  assert.equal(data.includesTransport, false);
  assert.deepEqual(data.transportRows, []);
});

test('additional unsplit DVI margin is not represented as exact net profit', async () => {
  const data = await loadConfirmedHotelProfitInvoiceData(fixture([hotel(1, '2026-07-15')], {
    preference: 3, plan: transportPlan, vehicleTypes, vehicles: [vehicle({ vehicle_grand_total: 12550 })],
  }), 42);
  assert.deepEqual(data.transportRows[0].slice(-3), ['20,000.00', '25,100.00', '2,000.00 (saved margin)']);
});

test('duplicate selected offers or partly cancelled service cannot double-count transport prices', async () => {
  for (const options of [
    { vehicles: [vehicle(), vehicle({ confirmed_itinerary_plan_vendor_eligible_ID: 82 })] },
    { vehicles: [vehicle()], vehicleDetails: [{ confirmed_itinerary_plan_vendor_eligible_ID: 81, cancellation_status: 1 }] },
  ]) {
    const data = await loadConfirmedHotelProfitInvoiceData(fixture([hotel(1, '2026-07-15')], {
      preference: 3, plan: transportPlan, vehicleTypes, ...options,
    }), 42);
    assert.equal(data.transportRows.length, options.vehicles.length);
    assert.deepEqual(data.transportRows[0].slice(-3), ['N/A', 'N/A', 'N/A']);
  }
});

test('cancelled vehicle voucher and missing historical transport do not fabricate prices', async () => {
  const data = await loadConfirmedHotelProfitInvoiceData(fixture([hotel(1, '2026-07-15')], {
    preference: 3, plan: transportPlan, vehicleTypes, vehicles: [vehicle()],
    vehicleVouchers: [{ confirmed_itinerary_plan_vendor_eligible_ID: 81, vehicle_booking_status: 6 }],
  }), 42);
  assert.deepEqual(data.transportRows, []);
  const incomplete = await generateConfirmedHotelProfitInvoice(fixture([], {
    preference: 3, plan: transportPlan, vehicleTypes, vehicles: [vehicle()],
  }), 42);
  assert.equal((await PDFDocument.load(incomplete)).getPageCount(), 1);
});

test('transport-only invoice uses the booked fleet and never loads or displays stale hotel data', async () => {
  const prisma = fixture([hotel(1, '2026-07-15')], {
    preference: 2, rejectHotelReads: true, plan: transportPlan, vehicleTypes, vehicles: [vehicle()],
  });
  const data = await loadConfirmedHotelProfitInvoiceData(prisma, 42);
  assert.equal(data.includesHotels, false);
  assert.equal(data.includesTransport, true);
  assert.deepEqual(data.rows, []);
  assert.deepEqual(data.transportRows, [['15/07/2026 - 17/07/2026', 'Innova x 2', 'DVI-CHENNAI',
    'Cochin Airport', 'Madurai Airport', '450 / vehicle', '4', '20,000.00', '23,100.00', '2,000.00']]);
  const pdf = await PDFDocument.load(await generateConfirmedHotelProfitInvoice(prisma, 42));
  assert.equal(pdf.getTitle(), 'Transport Invoice - Internal');
  assert.equal(pdf.getPageCount(), 1);
});

test('expired transport-only booking without saved transport amounts has an incomplete PDF', async () => {
  const prisma = fixture([], { preference: 2, rejectHotelReads: true, plan: transportPlan });
  const data = await loadConfirmedHotelProfitInvoiceData(prisma, 42);
  assert.equal(data.includesHotels, false);
  assert.deepEqual(data.transportRows, []);
  const pdf = await PDFDocument.load(await generateConfirmedHotelProfitInvoice(prisma, 42));
  assert.equal(pdf.getTitle(), 'Transport Invoice - Internal');
  assert.equal(pdf.getPageCount(), 1);
});

test('transport-only booking still rejects ambiguous confirmed plans', async () => {
  await assert.rejects(generateConfirmedHotelProfitInvoice(fixture([], {
    preference: 2, confirmations: 2, rejectHotelReads: true, plan: transportPlan,
  }), 42), /Multiple non-cancelled confirmations/);
});

test('transport purchase uses the saved pre-tax subtotal rather than subtracting profit from sale', async () => {
  const data = await loadConfirmedHotelProfitInvoiceData(fixture([], {
    preference: 2, plan: transportPlan, vehicleTypes,
    vehicles: [vehicle({ total_vehicle_qty: 1, vehicle_total_amount: 25000,
      vehicle_gst_amount: 1250, vendor_margin_amount: 2625,
      vendor_margin_gst_amount: 131.25, vehicle_grand_total: 29006.25 })],
  }), 42);
  assert.equal(data.transportRows[0].length, 10);
  assert.deepEqual(data.transportRows[0].slice(-3), ['25,000.00', '29,006.25', '2,625.00']);
});

const serviceDate = new Date('2026-07-15');
const serviceTime = (h: number, m = 0) => new Date(Date.UTC(1970, 0, 1, h, m));
const addons = {
  dvi_confirmed_itinerary_route_details: [{ itinerary_route_ID: 1, itinerary_route_date: serviceDate,
    location_name: 'Chennai', next_visiting_location: 'Mahabalipuram' }],
  dvi_confirmed_itinerary_route_guide_details: [{ route_guide_ID: 10, itinerary_route_ID: 1,
    guide_id: 3, guide_type: 2, guide_language: '1', guide_slot: '2', guide_cost: 2800, cancellation_status: 0 }],
  dvi_confirmed_itinerary_route_guide_slot_cost_details: [{ route_guide_id: 10, guide_id: 3, itinerary_route_id: 1,
    itinerary_route_date: serviceDate, guide_slot: 2, guide_slot_cost: 2800, cancellation_status: 0 }],
  dvi_confirmed_itinerary_route_activity_details: [{ route_activity_ID: 12, itinerary_route_ID: 1, activity_ID: 5,
    hotspot_ID: 4, activity_start_time: serviceTime(15), activity_end_time: serviceTime(16), activity_amout: 500, cancellation_status: 0 }],
  dvi_confirmed_itinerary_route_hotspot_details: [{ route_hotspot_ID: 14, itinerary_route_ID: 1, hotspot_ID: 4, item_type: 4,
    hotspot_start_time: serviceTime(14, 14), hotspot_end_time: serviceTime(14, 44), hotspot_amout: 120,
    hotspot_adult_entry_cost: 60, hotspot_child_entry_cost: 0, hotspot_infant_entry_cost: 0, cancellation_status: 0 }],
  dvi_guide_details: [{ guide_id: 3, guide_name: 'Booked Guide' }],
  dvi_language: [{ language_id: 1, language: 'English' }],
  dvi_activity: [{ activity_id: 5, activity_title: 'Boat Ride' }],
  dvi_hotspot_place: [{ hotspot_ID: 4, hotspot_name: 'Mahabalipuram Beach' }],
};
const addonPlan = { ...transportPlan, total_adult: 2, total_children: 0, total_infants: 0,
  total_hotspot_charges: 120, total_guide_charges: 2800, total_activity_charges: 500, entry_ticket_required: 1, nationality: 101 };

test('guide, activities and entry tickets appear separately with saved cost, date, location and time', async () => {
  const prisma = fixture([hotel(1, '2026-07-15')], { preference: 3, plan: addonPlan, addons,
    vehicles: [vehicle()], vehicleTypes });
  const data = await loadConfirmedHotelProfitInvoiceData(prisma, 42);
  assert.deepEqual(data.addonSections.map(s => s.title), ['Guide', 'Activity', 'Entry Ticket']);
  assert.deepEqual(data.addonSections[0].rows[0], ['15/07/2026', 'Booked Guide', 'Mahabalipuram', 'English', '1 PM - 6 PM', '2', '2,800.00', 'Not recorded']);
  assert.deepEqual(data.addonSections[1].rows[0], ['15/07/2026', 'Boat Ride', 'Mahabalipuram Beach', '15:00 - 16:00', '2', '500.00', 'Not recorded']);
  assert.deepEqual(data.addonSections[2].rows[0], ['15/07/2026', 'Mahabalipuram Beach', 'Mahabalipuram', '14:14 - 14:44', '2', '120.00', 'Not recorded']);
  const pdf = await PDFDocument.load(await generateConfirmedHotelProfitInvoice(prisma, 42));
  assert.equal(pdf.getTitle(), 'Itinerary Invoice - Internal');
  assert.ok(pdf.getPageCount() >= 1);
});

test('non-reconciling guide slots use saved parent cost once, not estimated daily charges', async () => {
  const data = await loadConfirmedHotelProfitInvoiceData(fixture([], { preference: 2, plan: addonPlan, addons: {
    ...addons, dvi_confirmed_itinerary_route_guide_slot_cost_details: [
      { ...addons.dvi_confirmed_itinerary_route_guide_slot_cost_details[0], guide_slot_cost: 2500 },
    ],
  } }), 42);
  assert.equal(data.addonSections[0].rows.length, 1);
  assert.equal(data.addonSections[0].rows[0][6], '2,800.00');
});

test('legacy entry rate fallback only displays a value when confirmed aggregate reconciles', async () => {
  for (const total of [120, 150]) {
    const data = await loadConfirmedHotelProfitInvoiceData(fixture([], { preference: 2, plan: { ...addonPlan, total_hotspot_charges: total }, addons: {
      ...addons, dvi_confirmed_itinerary_route_hotspot_details: [{ ...addons.dvi_confirmed_itinerary_route_hotspot_details[0], hotspot_amout: 0,
        hotspot_foreign_adult_entry_cost: 0, hotspot_foreign_child_entry_cost: 0, hotspot_foreign_infant_entry_cost: 0 }],
    } }), 42);
    assert.equal(data.addonSections.find(s => s.title === 'Entry Ticket')?.rows[0][5], total === 120 ? '120.00' : 'N/A');
  }
});

test('partial cancellation never invents a service amount and absent add-ons stay omitted', async () => {
  const data = await loadConfirmedHotelProfitInvoiceData(fixture([], { preference: 2, plan: addonPlan, addons: {
    ...addons, dvi_confirmed_itinerary_route_activity_entry_cost_details: [{ route_activity_id: 12, itinerary_route_id: 1, cancellation_status: 1 }],
    dvi_confirmed_itinerary_route_hotspot_entry_cost_details: [{ route_hotspot_id: 14, itinerary_route_id: 1, cancellation_status: 1, entry_ticket_cost: 60 }],
  } }), 42);
  assert.equal(data.addonSections.find(s => s.title === 'Activity')?.rows[0][5], 'N/A');
  assert.equal(data.addonSections.find(s => s.title === 'Entry Ticket')?.rows[0][5], 'N/A');
  const empty = await loadConfirmedHotelProfitInvoiceData(fixture([], { preference: 2 }), 42);
  assert.deepEqual(empty.addonSections, []);
});


test('independent selected offers retain saved prices even when components do not reconcile', async () => {
  const data = await loadConfirmedHotelProfitInvoiceData(fixture([], {
    preference: 2, plan: transportPlan, vehicleTypes,
    vehicles: [vehicle(), vehicle({ confirmed_itinerary_plan_vendor_eligible_ID: 82,
      itinerary_plan_vendor_eligible_ID: 92, total_vehicle_qty: 1, vehicle_grand_total: 11000 })],
  }), 42);
  assert.equal(data.transportRows.length, 2);
  assert.equal(data.transportRows[1][2], 'DVI-CHENNAI');
  assert.deepEqual(data.transportRows[1].slice(-3), ['10,000.00', '11,000.00', '1,000.00 (saved margin)']);
});
