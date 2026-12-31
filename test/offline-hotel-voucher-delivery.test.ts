// DVI Hotel Stays policy-free V1
import 'reflect-metadata';
import assert from 'node:assert/strict';
import test, { before, after } from 'node:test';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { OfflineHotelBookingDetailsDto, RespondToOfflineVoucherDto } from '../src/modules/itineraries/dto/offline-hotel-booking.dto';
import { HotelVoucherConfirmationController, OfflineHotelBookingController } from '../src/modules/itineraries/offline-hotel-booking.controller';
import { offlineHotelVoucherConfirmationUrl } from '../src/modules/itineraries/utils/offline-hotel-voucher-link';
import { readSupplierVoucherScope } from '../src/modules/itineraries/services/supplier-voucher-links';
import { HotelBlockingService } from '../src/modules/itineraries/services/hotel-blocking.service';
import { formatOfflineVoucherOccupancy } from '../src/modules/itineraries/services/offline-hotel-voucher-context';
import { dailyVoucherRows, loadOfflineVoucherMealPlans } from '../src/modules/itineraries/utils/offline-hotel-voucher-daily.util';

// SCRUM-466: isolate normal delivery tests from local test-inbox settings.
const previousLocalVoucherRecipient = process.env.OFFLINE_HOTEL_VOUCHER_TEST_RECIPIENT;
const previousOrigin = process.env.PUBLIC_ITINERARY_BASE_URL;
const previousSupplierSecret = process.env.SUPPLIER_VOUCHER_SIGNING_SECRET;
before(() => {
  delete process.env.OFFLINE_HOTEL_VOUCHER_TEST_RECIPIENT;
  process.env.PUBLIC_ITINERARY_BASE_URL = 'https://staging.example.test';
  process.env.SUPPLIER_VOUCHER_SIGNING_SECRET = 'fixture-supplier-voucher-test-secret';
});
after(() => {
  if (previousLocalVoucherRecipient === undefined) delete process.env.OFFLINE_HOTEL_VOUCHER_TEST_RECIPIENT;
  else process.env.OFFLINE_HOTEL_VOUCHER_TEST_RECIPIENT = previousLocalVoucherRecipient;
  if (previousOrigin === undefined) delete process.env.PUBLIC_ITINERARY_BASE_URL;
  else process.env.PUBLIC_ITINERARY_BASE_URL = previousOrigin;
  if (previousSupplierSecret === undefined) delete process.env.SUPPLIER_VOUCHER_SIGNING_SECRET;
  else process.env.SUPPLIER_VOUCHER_SIGNING_SECRET = previousSupplierSecret;
});

const stay = {
  routeId: 10, hotelKey: 'offline:123', checkIn: '2027-01-10', checkOut: '2027-01-12',
  hotelName: 'Tea Castle', destination: 'Munnar', version: 3,
};

const request = { user: { role: 1, userId: 12 } } as Parameters<OfflineHotelBookingController['sendVouchers']>[3];
const body = { template: 'hotel-voucher' as const, stays: [stay] };
const secondStay = { ...stay, routeId: 11, hotelKey: 'offline:456', hotelName: 'Lake Lodge' };
const statusLabels = {
  pending: 'Awaiting', waitinglist: 'Waitinglist', blocked: 'Blocked',
  confirmed: 'Confirmed', sold_out: 'Sold Out', cancelled: 'Cancelled',
};
const bookingDetails = {
  status: 'pending' as const, emails: ['hotel@example.com'], confirmedBy: '', phone: '',
  rooms: [], cancellationPolicies: [],
};

test('voucher preview preserves exact dated room rates and rejects dates outside the stay', async () => {
  const { controller } = setup();
  const fullStay = { ...stay, checkIn: '2026-12-14', checkOut: '2026-12-18' };
  const rooms = [14, 15, 16, 17].map(day => ({
    nightDate: `2026-12-${day}`, category: 'Compact A/C Room,1 Double Bed', quantity: 1,
    rate: day === 14 ? 2063.11 : 2063.10, extraBeds: 0, extraBedRate: 0, childrenWithoutBed: 0, childWithoutBedRate: 0,
  }));
  const details = plainToInstance(OfflineHotelBookingDetailsDto, { ...bookingDetails, rooms });
  assert.deepEqual(validateSync(details, { whitelist: true, forbidNonWhitelisted: true }), []);
  const { html } = await controller.previewVoucher(42, 1, { ...body, stay: fullStay, details }, request);
  assert.match(html, /Check-in<\/td><td[^>]*>14 Dec 2026/);
  assert.match(html, /Check-out<\/td><td[^>]*>18 Dec 2026/);
  // Consolidated display, preserving the exact original nightly prices and sum.
  const roomTable = html.match(/<table aria-label="Daily room category details"[^>]*>[\s\S]*?<\/table>/)?.[0];
  assert.ok(roomTable, 'Room category table must exist');
  const roomBody = roomTable.match(/<tbody>([\s\S]*?)<\/tbody>/)?.[1];
  assert.ok(roomBody, 'Room category rows must exist');
  assert.equal((roomBody.match(/<tr\b/g) ?? []).length, 1);
  assert.match(roomBody, /<td>14 Dec 26 – 17 Dec 26<\/td>/);
  assert.match(roomBody, /<td>1<\/td><td>4<\/td><td>₹2,063\.10 – ₹2,063\.11<\/td>/);
  assert.match(roomBody, /<td>₹8,252\.41<\/td>/);
  assert.match(html, /Total payable to hotel \(Tea Castle\) = ₹8,252\.41/);
  details.rooms[0].nightDate = fullStay.checkOut;
  await assert.rejects(controller.previewVoucher(42, 1, { ...body, stay: fullStay, details }, request), /within the hotel stay dates/);
});

function setup({
  status = 'pending', delivery = 'sent', withSecondStay = false, expertEmail, savedGuest, noConfirmedGuest = false,
  logo, confirmedBy = '', hotelResponse, cancellationPolicies = [], selectedRecipient,
}: {
  status?: keyof typeof statusLabels;
  selectedRecipient?: string;
  delivery?: 'sent' | 'demo' | 'partial' | 'failed';
  withSecondStay?: boolean;
  expertEmail?: string;
  savedGuest?: { name: string; salutation: string };
  noConfirmedGuest?: boolean;
  logo?: string;
  confirmedBy?: string;
  hotelResponse?: OfflineHotelBookingDetailsDto['hotelResponse'];
  cancellationPolicies?: OfflineHotelBookingDetailsDto['cancellationPolicies'];
} = {}) {
  const row = {
    route_id: stay.routeId, hotel_key: stay.hotelKey, check_in: new Date(stay.checkIn), check_out: new Date(stay.checkOut),
    details: { ...bookingDetails, status, confirmedBy, cancellationPolicies, ...(hotelResponse ? { hotelResponse } : {}) }, version: stay.version,
  };
  const secondRow = {
    ...row,
    route_id: secondStay.routeId,
    hotel_key: secondStay.hotelKey,
    details: { ...row.details, status: 'blocked' as const, emails: ['lake@example.com'] },
  };
  const rows = withSecondStay ? [row, secondRow] : [row];
  const calls: string[] = [];
  const messages: string[] = [];
  const messageTexts: string[] = [];
  const copies: Array<string | undefined> = [];
  const prisma = {
    $queryRawUnsafe: async (_sql: string, planId: number) => {
      assert.equal(planId, 42);
      return savedGuest ? [{ guest_payload: JSON.stringify(savedGuest) }] : [];
    },
    tbo_hotel_booking_confirmation: {
      findFirst: async () => ({ tbo_hotel_booking_confirmation_ID: 12 }),
    },
    dvi_hotel: {
      findMany: async () => [
        { hotel_id: 123, hotel_address: '12 Tea Hill Road, Munnar, Kerala 685612' },
        { hotel_id: 456, hotel_address: '7 Lake Road, Thekkady, Kerala 685509' },
      ],
    },
    tbo_hotel_master: {
      findMany: async () => [
        { tbo_hotel_code: '100999', hotel_address: 'Supplier Hotel Road, Munnar, Kerala 685612' },
      ],
    },
    dvi_itinerary_plan_hotel_details: { findMany: async () => [] },
    dvi_itinerary_plan_details: { findUnique: async () => ({ itinerary_quote_ID: 'QUOTE-001', agent_id: expertEmail ? 27 : 0, total_adult: 2, total_children: 1, total_infants: 0, total_child_with_bed: 1, total_child_without_bed: 0 }) },
    dvi_agent: { findUnique: async ({ where }: { where: object }) => {
      assert.deepEqual(where, { agent_ID: 27, deleted: 0 });
      return { travel_expert_id: 63 };
    } },
    dvi_staff_details: { findFirst: async ({ where }: { where: object }) => {
      assert.deepEqual(where, { staff_id: 63, deleted: 0 });
      return { staff_name: 'Assigned Expert', staff_email: expertEmail, staff_mobile: '9000000000' };
    } },
    dvi_global_settings: { findFirst: async () => ({ site_title: 'DVi Holidays', company_logo: logo }) },
    dvi_confirmed_itinerary_plan_details: { findFirst: async () => ({ confirmed_itinerary_plan_ID: 5, total_adult: 3, total_children: 2, total_infants: 1, total_child_with_bed: 1, total_child_without_bed: 1 }) },
    dvi_confirmed_itinerary_customer_details: {
      findFirst: async () => noConfirmedGuest ? null : { customer_name: 'Sample Customer', customer_salutation: 'Ms.' },
    },
    dvi_itinerary_route_details: {
      findMany: async () => rows.map((entry) => ({ itinerary_route_ID: entry.route_id, itinerary_route_date: entry.check_in })),
      findFirst: async () => ({ itinerary_route_ID: stay.routeId }),
    },
    dvi_itinerary_offline_hotel_booking: {
      findMany: async ({ where, select }: { where: object; select?: object }) => {
        if (select) assert.deepEqual(where, { itinerary_plan_id: 42, group_type: 1, details: { path: '$.status', equals: 'confirmed' } });
        return rows;
      },
      findUnique: async () => row,
      updateMany: async ({ where, data }: { where: { version: number }; data: { details: typeof row.details } }) => {
        if (where.version !== row.version) return { count: 0 };
        calls.push('public response');
        row.details = data.details;
        row.version++;
        return { count: 1 };
      },
      update: async ({ where, data }: {
        where: { version: number };
        data: { details: typeof row.details; version: number };
      }) => {
        calls.push('save');
        assert.equal(where.version, row.version);
        row.details = data.details;
        row.version = data.version;
        return row;
      },
    },
  };
  const access = { assertCanEditPlan: async () => {}, assertCanViewPlan: async () => {} };
  const mail = {
    isDispatchEnabled: () => true,
    logFailure: () => {},
    dispatchOfflineVoucher: async (
      recipients: string[], message: { subject: string; html: string; text: string }, replyTo: unknown, scoped: boolean,
      cc?: string, routing?: string,
    ) => {
      calls.push('send');
      messages.push(message.html);
      messageTexts.push(message.text);
      copies.push(cc);
      assert.equal(replyTo, selectedRecipient ? expertEmail : cc);
      if (selectedRecipient) assert.equal(cc, undefined);
      assert.equal(routing, 'intended-recipients');
      const booked = rows.find((entry) => entry.details.emails[0] === recipients[0]);
      assert.ok(booked);
      assert.deepEqual(recipients, selectedRecipient ? [selectedRecipient] : booked.details.emails);
      const guestName = savedGuest?.name ?? (noConfirmedGuest ? '' : 'Sample Customer');
      assert.equal(message.subject, `DVi Holidays - Hotel Voucher of Itinerary #QUOTE-001${guestName ? ` (${guestName})` : ''}`);
      assert.ok(message.html.includes(`Hotel Voucher - ${statusLabels[booked.details.status]}`));
      assert.equal(scoped, Boolean(selectedRecipient) || booked.details.status !== 'cancelled');
      if (delivery === 'failed') throw new Error('SMTP rejected delivery');
      return { demo: delivery === 'demo', partial: delivery === 'partial' };
    },
  };
  const controller = new OfflineHotelBookingController(
    prisma as unknown as ConstructorParameters<typeof OfflineHotelBookingController>[0],
    access as unknown as ConstructorParameters<typeof OfflineHotelBookingController>[1],
    mail as unknown as ConstructorParameters<typeof OfflineHotelBookingController>[2],
    new HotelBlockingService(prisma as never, mail as never, {} as ConstructorParameters<typeof HotelBlockingService>[2]),
  );
  const confirmation = new HotelVoucherConfirmationController(
    prisma as unknown as ConstructorParameters<typeof HotelVoucherConfirmationController>[0],
  );
  return { controller, confirmation, calls, row, messages, messageTexts, copies };
}

test('Hotel Stays rejects a manual Cancelled status for an active VSR booking', async () => {
  const { controller, calls, row } = setup({ status: 'confirmed' });
  await assert.rejects(controller.save(42, 1, {
    ...stay, hotelKey: 'tbo:1001234',
    details: { ...bookingDetails, status: 'cancelled' },
  }, request), /This VSR booking is still active/);
  assert.deepEqual(calls, []);
  assert.equal(row.details.status, 'confirmed');
  assert.equal(row.version, 3);
});

test('voucher delivery uses the saved status, while Save Booking changes it and advances the version', async () => {
  const { controller, calls, row } = setup();
  const preview = await controller.previewVoucher(42, 1, { template: body.template, stay, details: bookingDetails }, request);
  assert.equal(preview.subject, 'DVi Holidays - Hotel Voucher of Itinerary #QUOTE-001 (Sample Customer)');
  assert.match(preview.html, /Hotel Voucher - Awaiting/);
  assert.match(preview.html, /Guest Name<\/td><td[^>]*>Ms\. Sample Customer/);
  assert.deepEqual(calls, []);
  const { results: [result] } = await controller.sendVouchers(42, 1, body, request);
  assert.deepEqual(calls, ['send']);
  assert.equal(result.status, 'sent');
  assert.equal(row.details.status, 'pending');
  assert.equal(row.version, 3);
  const details = { ...bookingDetails, status: 'confirmed' as const, confirmedBy: 'Hotel Desk', phone: '9876543210' };
  const saved = await controller.save(42, 1, { ...stay, details }, request);
  assert.deepEqual(saved.details, details);
  assert.equal(saved.version, 4);
  await controller.sendVouchers(42, 1, { ...body, stays: [{ ...stay, version: saved.version }] }, request);
  assert.deepEqual(calls, ['send', 'save', 'send']);
  assert.equal(row.details.status, 'confirmed');
  assert.equal(row.version, 4);
});

test('branded voucher uses the approved logo and email uses the configured logo; greeting and expert contacts are retained', async () => {
  const details = {
    ...bookingDetails,
    status: 'confirmed' as const,
    confirmedBy: ' Nandini & Team ',
    hotelResponse: {
      status: 'confirmed' as const, reservationNumber: 'TEST-1', verifiedBy: 'Reservations & Sales',
      email: 'hotel@example.com', phone: '9876543210', remarks: '', submittedAt: '2026-11-28T12:00:00.000Z',
    },
  };
  const { controller, messages, messageTexts, copies } = setup({
    status: 'confirmed', expertEmail: ' expert@example.com ', logo: 'DVi Hotel Logo.png',
    confirmedBy: details.confirmedBy, hotelResponse: details.hotelResponse,
  });
  const preview = await controller.previewVoucher(42, 1, { template: body.template, stay, details }, request);
  const { results } = await controller.sendVouchers(42, 1, body, request);
  assert.equal(results[0].status, 'sent');
  for (const html of [preview.html, messages[0]]) {
    if (html === preview.html) {
      assert.match(html, /<img src="data:image\/webp;base64,UklGR/);
    } else {
      assert.match(html, /<img src="https:\/\/staging\.example\.test\/uploads\/logo\/DVi%20Hotel%20Logo\.png"/);
    }
    assert.match(html, /Dear Mr\/Ms Nandini &amp; Team<\/p>/);
    assert.doesNotMatch(html, /Dear (?:Mr\/Ms )?Reservations &amp; Sales/);
    assert.match(html, /Hotel Address<\/td><td[^>]*>12 Tea Hill Road, Munnar, Kerala 685612/);
    assert.match(html, /Assigned Expert - 9000000000/);
    assert.match(html, /Travel Expert Email<\/td><td[^>]*>expert@example\.com/);
  }
  assert.match(messageTexts[0], /^Dear Mr\/Ms Nandini & Team$/m);
  assert.match(messageTexts[0], /Travel Expert Email: expert@example\.com/);
  assert.deepEqual(copies, ['expert@example.com']);
});

test('VSR vouchers resolve the supplier address and greet the saved Confirmed by name without a hotel response', async () => {
  const { controller } = setup({ expertEmail: 'invalid-address' });
  const response = await controller.previewVoucher(42, 1, {
    template: body.template,
    stay: { ...stay, hotelKey: 'tbo:100999' },
    details: { ...bookingDetails, confirmedBy: 'Assigned Expert' },
  }, request);
  assert.match(response.html, /Dear Mr\/Ms Assigned Expert<\/p>/);
  assert.match(response.html, /Supplier Hotel Road, Munnar, Kerala 685612/);
  assert.match(response.html, /<img src="data:image\/webp;base64,UklGR/);
  assert.doesNotMatch(response.html, /invalid-address|12 Tea Hill Road/);
});

test('one saved lead guest is used in the preview and in every voucher before confirmation', async () => {
  const savedGuest = { name: 'Taylor & Lane', salutation: 'Dr' };
  const { controller, calls, messages, messageTexts } = setup({ savedGuest, noConfirmedGuest: true, withSecondStay: true });
  const preview = await controller.previewVoucher(42, 1, { template: body.template, stay, details: bookingDetails }, request);
  assert.match(preview.subject, /\(Taylor & Lane\)$/);
  assert.match(preview.html, /Guest Name<\/td><td[^>]*>Dr\. Taylor &amp; Lane/);
  const { results } = await controller.sendVouchers(42, 1, { ...body, stays: [stay, secondStay] }, request);
  assert.deepEqual(results.map(({ status }) => status), ['sent', 'sent']);
  assert.deepEqual(calls, ['send', 'send']);
  for (const message of messages) assert.match(message, /Guest Name<\/td><td[^>]*>Dr\. Taylor &amp; Lane/);
  for (const message of messageTexts) assert.match(message, /Guest Name: Dr\. Taylor & Lane/);
  assert.match(messages[0], /12 Tea Hill Road, Munnar, Kerala 685612/);
  assert.doesNotMatch(messages[0], /7 Lake Road/);
  assert.match(messages[1], /7 Lake Road, Thekkady, Kerala 685509/);
  assert.doesNotMatch(messages[1], /12 Tea Hill Road/);
});

test('a voucher can still be previewed and sent without a lead guest or confirmation name', async () => {
  const { controller, messages, messageTexts } = setup({ noConfirmedGuest: true });
  const preview = await controller.previewVoucher(42, 1, { template: body.template, stay, details: bookingDetails }, request);
  assert.equal(preview.subject, 'DVi Holidays - Hotel Voucher of Itinerary #QUOTE-001');
  assert.doesNotMatch(preview.html, /Guest Name/);
  assert.match(preview.html, /Dear Reservations Team,<\/p>/);
  const { results } = await controller.sendVouchers(42, 1, body, request);
  assert.equal(results[0].status, 'sent');
  assert.doesNotMatch(messages[0], /Guest Name/);
  assert.match(messages[0], /Dear Reservations Team,<\/p>/);
  assert.match(messageTexts[0], /^Dear Reservations Team,$/m);
});

test('the six legacy statuses are valid for booking edits and hotel responses', () => {
  const response = { reservationNumber: '', verifiedBy: 'Hotel Desk', phone: '9876543210', email: 'desk@example.com', remarks: '' };
  for (const status of Object.keys(statusLabels)) {
    assert.deepEqual(validateSync(plainToInstance(OfflineHotelBookingDetailsDto, { ...bookingDetails, status })), []);
    assert.deepEqual(validateSync(plainToInstance(RespondToOfflineVoucherDto, { ...response, status })), []);
  }
  assert.equal(validateSync(plainToInstance(OfflineHotelBookingDetailsDto, { ...bookingDetails, status: 'unknown' }))[0]?.property, 'status');
});

test('sending two vouchers uses each saved hotel status and copies the agent’s assigned expert on both', async () => {
  const { controller, calls, messages, copies } = setup({
    status: 'confirmed', withSecondStay: true, expertEmail: '  expert@example.com  ',
  });
  const { results } = await controller.sendVouchers(42, 1, { ...body, stays: [stay, secondStay] }, request);
  assert.deepEqual(results.map(({ status }) => status), ['sent', 'sent']);
  assert.deepEqual(calls, ['send', 'send']);
  assert.deepEqual(copies, ['expert@example.com', 'expert@example.com']);
  assert.match(messages[0], /Hotel Voucher - Confirmed/);
  assert.match(messages[1], /Hotel Voucher - Blocked/);
  for (const message of messages) assert.match(message, />View Voucher</);
});

test('an invalid Travel Expert email does not block delivery or become a recipient', async () => {
  const { controller, copies } = setup({ expertEmail: 'invalid' });
  const { results } = await controller.sendVouchers(42, 1, body, request);
  assert.equal(results[0].status, 'sent');
  assert.deepEqual(copies, [undefined]);
});

test('the confirmation popup receives only confirmed stay identities for its quotation group', async () => {
  const { controller, calls } = setup({ status: 'confirmed' });
  const agentRequest = { user: { role: 4, agentId: 8 } } as typeof request;
  const confirmed = await controller.confirmedStays(42, 1, agentRequest);
  assert.deepEqual(confirmed, [{
    routeId: stay.routeId, hotelKey: stay.hotelKey, checkIn: stay.checkIn, checkOut: stay.checkOut,
  }]);
  assert.deepEqual(calls, []);
});

test('demo, partial and failed delivery preserve pending status, and cancelled stays stay cancelled', async () => {
  for (const delivery of ['demo', 'partial', 'failed'] as const) {
    const pending = setup({ delivery });
    const { results: [result] } = await pending.controller.sendVouchers(42, 1, body, request);
    assert.equal(result.status, delivery);
    assert.deepEqual(pending.calls, ['send']);
    assert.equal(pending.row.details.status, 'pending');
  }
  const cancelled = setup({ status: 'cancelled', cancellationPolicies: [{ beforeDate: '2027-01-09', percentage: 0 }] });
  const { results: [result] } = await cancelled.controller.sendVouchers(42, 1, body, request);
  assert.equal(result.status, 'sent');
  assert.deepEqual(cancelled.calls, ['send']);
  assert.equal(cancelled.row.details.status, 'cancelled');
});

test('a stale voucher version is skipped without sending or saving', async () => {
  const { controller, calls } = setup();
  const { results: [result] } = await controller.sendVouchers(42, 1, { ...body, stays: [{ ...stay, version: 2 }] }, request);
  assert.equal(result.status, 'skipped');
  assert.match(result.message ?? '', /booking details changed/i);
  assert.deepEqual(calls, []);
});

test('a stay confirmed by voucher can be edited with its existing blank contact fields', async () => {
  const { controller } = setup({ status: 'confirmed' });
  const details = { ...bookingDetails, status: 'confirmed' as const };
  const saved = await controller.save(42, 1, { ...stay, details }, request);
  assert.equal(saved.version, 4);
  await assert.rejects(setup().controller.save(42, 1, { ...stay, details }, request), /Enter the confirmer/);
});

test('a new email uses the scoped supplier link and earlier confirmation links still work', async (t) => {
  t.mock.method(Date, 'now', () => new Date('2026-11-23T10:00:00Z').getTime());
  const previousOrigin = process.env.PUBLIC_ITINERARY_BASE_URL;
  const previousSecret = process.env.JWT_SECRET;
  process.env.PUBLIC_ITINERARY_BASE_URL = 'https://staging.example.test';
  process.env.JWT_SECRET = 'voucher-test-signing-secret';
  t.after(() => {
    if (previousOrigin === undefined) delete process.env.PUBLIC_ITINERARY_BASE_URL;
    else process.env.PUBLIC_ITINERARY_BASE_URL = previousOrigin;
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
  });
  const { controller, confirmation, row, calls, messages } = setup();
  await controller.sendVouchers(42, 1, body, request);
  assert.match(messages[0], />Confirm Book</);
  const match = messages[0].match(/https:\/\/staging\.example\.test\/supplier-voucher#token=([\w.-]+)/);
  assert.ok(match);
  assert.deepEqual(readSupplierVoucherScope(match[1]), {
    kind: 'offline-hotel', planId: 42, groupType: 1, routeId: stay.routeId, hotelKey: stay.hotelKey,
    checkIn: stay.checkIn, checkOut: stay.checkOut, version: stay.version, hotelName: stay.hotelName,
  });
  const token = offlineHotelVoucherConfirmationUrl(42, 1, stay, stay.version)?.split('/').at(-1);
  assert.ok(token);
  assert.deepEqual(await confirmation.get(token), {
    quote: 'QUOTE-001', hotelName: stay.hotelName, checkIn: stay.checkIn, checkOut: stay.checkOut, status: 'pending',
  });
  assert.deepEqual(calls, ['send']);
  await assert.rejects(confirmation.get(`x${token}`), /unavailable/);
  const response = {
    status: 'confirmed' as const, reservationNumber: '', verifiedBy: 'Hotel Desk',
    phone: '9876543210', email: 'desk@example.com', remarks: 'Room ready',
  };
  await assert.rejects(confirmation.respond(token, response), /reservation number/);
  assert.equal(row.details.status, 'pending');
  assert.equal(row.version, 3);
  assert.deepEqual(await confirmation.respond(token, { ...response, reservationNumber: 'QA-123' }), { status: 'confirmed' });
  assert.equal(row.details.status, 'confirmed');
  assert.deepEqual(row.details.emails, bookingDetails.emails);
  assert.equal(row.version, 4);
  await assert.rejects(confirmation.get(token), /unavailable/);
  assert.deepEqual(calls, ['send', 'public response']);
});

// DVI SCRUM-466 daily offline hotel voucher
test('daily voucher expands undated rooms once per night and preserves dated prices and supplements', () => {
  const room = { category: 'Deluxe', quantity: 2, rate: 1978.26, extraBeds: 1, extraBedRate: 500, childrenWithoutBed: 1, childWithoutBedRate: 300 };
  const full = dailyVoucherRows(stay, [room]);
  assert.deepEqual(full.rows.map(row => row.night), ['2027-01-10', '2027-01-11']);
  assert.equal(full.rows[0].paise, 475652);
  assert.equal(full.totalPaise, 951304);
  assert.equal(full.complete, true);
  const dated = dailyVoucherRows(stay, [{ ...room, nightDate: stay.checkIn }, { ...room, nightDate: '2027-01-11', rate: 2000 }]);
  assert.equal(dated.rows.length, 2);
  assert.equal(dated.totalPaise, 955652);
  assert.equal(dailyVoucherRows(stay, [{ ...room, nightDate: stay.checkIn }]).complete, false);
  assert.throws(() => dailyVoucherRows(stay, [{ ...room, nightDate: stay.checkOut }]), /within the hotel stay/);
});

test('voucher meal plans are scoped to selected hotel, itinerary group, and night', async () => {
  const base = { itinerary_route_id: 10, hotel_provider: 'offline', hotel_id: 123, hotel_code: null,
    hotel_check_in_date: new Date(stay.checkIn), hotel_check_out_date: new Date(stay.checkOut) };
  const prisma = { dvi_itinerary_plan_hotel_details: { findMany: async (args: any) => {
    assert.equal(args.where.itinerary_plan_id, 42); assert.equal(args.where.group_type, 1);
    return [
      { ...base, itinerary_route_date: new Date(stay.checkIn), selected_price_snapshot: JSON.stringify({ mealPlan: 'CP' }) },
      { ...base, itinerary_route_id: 11, itinerary_route_date: new Date('2027-01-11'), selected_price_snapshot: JSON.stringify({ mealPlan: 'MAP' }) },
      { ...base, hotel_id: 456, itinerary_route_date: new Date(stay.checkIn), selected_price_snapshot: JSON.stringify({ mealPlan: 'AP' }) },
    ];
  } } };
  const plans = await loadOfflineVoucherMealPlans(prisma as never, 42, 1, stay);
  assert.deepEqual([...plans], [['2027-01-10','CP'], ['2027-01-11','MAP']]);
});

test('daily pricing and unverified GST disclosure are included in voucher preview', async () => {
  const { controller, messages, messageTexts } = setup();
  const details = { ...bookingDetails, rooms: [{ category: 'Deluxe', quantity: 2, rate: 1978.26, extraBeds: 0, extraBedRate: 0, childrenWithoutBed: 0, childWithoutBedRate: 0 }] };
  const { html } = await controller.previewVoucher(42, 1, { ...body, stay, details }, request);
  assert.match(html, /10 Jan 27 – 11 Jan 27<\/td>.*?7,913\.04/);
  assert.match(html, /Total payable to hotel \(Tea Castle\)/);
  // DVI SCRUM-466 single payable line regression
  assert.match(html, /Total payable to hotel \(Tea Castle\) = ₹7,913\.04/);
  assert.match(html, /<p class="payable" data-complete="true">\s*Total payable to hotel \(Tea Castle\)/);
  assert.doesNotMatch(html, /Hotel Payable Summary|Total payable \(recorded rates\)|>Travel Expert<\/h2>/);
  assert.match(html, /7,913\.04/);
  assert.match(html, /GST Details/);
  // DVI SCRUM-466 compact room table and GST billing details
  assert.match(html, /Bill to be raised as per below details/);
  assert.match(html, /DOVIEW HOLIDAYS INDIA PRIVATE LIMITED/);
  assert.match(html, /DHEERAN NAGAR EXTENSION, Trichy-620009/);
  assert.match(html, /AAECD6965A/);
  assert.match(html, /33AAECD6965A1ZW/);
  assert.match(html, /<td>10 Jan 27 – 11 Jan 27<\/td>/);
  assert.match(html, /<table aria-label="Daily room category details"/);
  assert.doesNotMatch(html, /GST rate|GST amount|Tax inclusion/);
  assert.match(html, /<table class="info" aria-label="Booking details">/);
  assert.match(html, /Booking ID<\/td><td[^>]*>QUOTE-001/);
  assert.doesNotMatch(html, />Quotation<\/td>|>Location<\/td>/);
  assert.match(html, /Occupancy<\/td><td[^>]*>3 Adults · 2 Children · 1 Infant · 1 Child with bed · 1 Child without bed/);
  const saved = await controller.save(42, 1, { ...stay, details }, request);
  const delivery = await controller.sendVouchers(42, 1, { ...body, stays: [{ ...stay, version: saved.version }] }, request);
  assert.equal(delivery.results[0].status, 'sent');
  assert.match(messages[0], /7,913\.04/);
  assert.match(messages[0], /Total payable to hotel \(Tea Castle\) = ₹7,913\.04/);
  assert.match(messages[0], /<p style="[^"]*background:#f3e9fc;border:1px solid #e6dfee;[^"]*font-weight:700;[^"]*">\s*Total payable to hotel \(Tea Castle\)/);
  assert.match(messageTexts[0], /^Total payable to hotel \(Tea Castle\) = ₹7,913\.04$/m);
  assert.doesNotMatch(messageTexts[0], /Hotel Payable Summary|Total payable \(recorded rates\)/);
  assert.doesNotMatch(messages[0], /Hotel Payable Summary|>Travel Expert<\/h2>/);
  assert.doesNotMatch(messages[0], /GST rate|GST amount|Tax inclusion/);
  assert.doesNotMatch(messageTexts[0], /GST rate|GST amount|Tax inclusion|^Location:|^Quotation:/m);
  assert.match(messageTexts[0], /^Booking ID: QUOTE-001$/m);
  assert.match(messageTexts[0], /^Occupancy: 3 Adults · 2 Children · 1 Infant · 1 Child with bed · 1 Child without bed$/m);
  assert.match(messages[0], /33AAECD6965A1ZW/);
  assert.match(messageTexts[0], /Name of the Legal Entity: DOVIEW HOLIDAYS INDIA PRIVATE LIMITED/);
  assert.match(messageTexts[0], /GSTN No of Bill to Address: 33AAECD6965A1ZW/);
});

test('voucher booking summary orders occupancy and unique room categories after checkout and identifies the contact company', async () => {
  const { controller, messages, messageTexts } = setup({ expertEmail: 'expert@example.com' });
  const room = { category: 'Deluxe', quantity: 1, rate: 1000, extraBeds: 0, extraBedRate: 0, childrenWithoutBed: 0, childWithoutBedRate: 0 };
  const details = { ...bookingDetails, rooms: [{ ...room, nightDate: '2027-01-10' }, { ...room, nightDate: '2027-01-11' }, { ...room, category: 'Suite & Garden', nightDate: '2027-01-11' }] };
  const assertSummary = (html: string) => {
    assert.match(html, /Check-out<\/td><td[^>]*>[^<]+<\/td><\/tr><tr><td[^>]*>Occupancy<\/td><td[^>]*>[^<]+<\/td><\/tr><tr><td[^>]*>Room Category<\/td><td[^>]*>Deluxe · Suite &amp; Garden<\/td>/);
    if (html.includes('data-voucher-design="dvi-branded-preview-v1"')) {
      assert.match(html, /Company<\/td><td>DOVIEW HOLIDAY INDIA PVT LTD<\/td>/);
    } else {
      assert.match(html, /Contact details<\/th><th[^>]*>DOVIEW HOLIDAY INDIA PVT LTD<\/th>/);
    }
    assert.doesNotMatch(html, />Travel Expert<\/h2>/);
    assert.match(html, /DOVIEW HOLIDAYS INDIA PRIVATE LIMITED/);
  };
  const { html } = await controller.previewVoucher(42, 1, { ...body, stay, details }, request);
  assertSummary(html);
  const saved = await controller.save(42, 1, { ...stay, details }, request);
  const delivery = await controller.sendVouchers(42, 1, { ...body, stays: [{ ...stay, version: saved.version }] }, request);
  assert.equal(delivery.results[0].status, 'sent');
  assertSummary(messages[0]);
  assert.match(messageTexts[0], /Check-out: [^\n]+\nOccupancy: [^\n]+\nRoom Category: Deluxe · Suite & Garden\nStatus:/);
  assert.match(messageTexts[0], /^Contact details - DOVIEW HOLIDAY INDIA PVT LTD$/m);
});

test('voucher shows a single payable calculation for three nights, retaining the incomplete-data warning', async () => {
  const { controller } = setup();
  const fullStay = { ...stay, checkIn: '2026-12-16', checkOut: '2026-12-19' };
  const room = { category: 'Deluxe', quantity: 1, rate: 1972.61, extraBeds: 0, extraBedRate: 0, childrenWithoutBed: 0, childWithoutBedRate: 0 };
  const details = { ...bookingDetails, rooms: [room] };
  const { html } = await controller.previewVoucher(42, 1, { ...body, stay: fullStay, details }, request);
  assert.match(html, /Total payable to hotel \(Tea Castle\) = ₹5,917\.83/);
  assert.doesNotMatch(html, /Hotel Payable Summary|Total payable \(recorded rates\)/);
  const partial = await controller.previewVoucher(42, 1, { ...body, stay: fullStay, details: { ...details, rooms: [{ ...room, nightDate: '2026-12-16' }] } }, request);
  assert.match(partial.html, /Recorded subtotal for hotel \(incomplete nights\) \(Tea Castle\) = ₹1,972\.61/);
  assert.doesNotMatch(partial.html, /Total payable to hotel/);
});

test('voucher consolidates a one-paisa nightly rounding variation with exact total', async () => {
  const { controller } = setup();
  const fullStay = { ...stay, checkIn: '2026-12-15', checkOut: '2026-12-18' };
  const room = { category: 'Compact A/C', quantity: 1, rate: 2081.50, extraBeds: 1, extraBedRate: 500, childrenWithoutBed: 1, childWithoutBedRate: 250 };
  const details = { ...bookingDetails, rooms: [
    { ...room, nightDate: '2026-12-15' }, { ...room, nightDate: '2026-12-16' },
    { ...room, nightDate: '2026-12-17', rate: 2081.49 },
  ] };
  const { html } = await controller.previewVoucher(42, 1, { ...body, stay: fullStay, details }, request);
  assert.match(html, /15 Dec 26 – 17 Dec 26<\/td>.*?8,494\.49/);
  assert.match(html, /₹2,081\.49 – ₹2,081\.50/);
  assert.match(html, /Total payable to hotel \(Tea Castle\) = ₹8,494\.49/);
  const different = await controller.previewVoucher(42, 1, { ...body, stay: fullStay, details: { ...details, rooms: [details.rooms[0], { ...details.rooms[1], rate: 2500 }, details.rooms[2]] } }, request);
  assert.doesNotMatch(different.html, /15 Dec 26 – 17 Dec 26<\/td>/);
  assert.match(different.html, /16 Dec 26<\/td>.*?3,250\.00/);
});

// DVI SCRUM-466 hotel contact and voucher occupancy
test('voucher occupancy includes positive passenger counts only and does not sum children twice', () => {
  assert.equal(formatOfflineVoucherOccupancy({ total_adult: 2, total_children: 0, total_infants: 0, total_child_with_bed: 0, total_child_without_bed: 0 }), '2 Adults');
  assert.equal(formatOfflineVoucherOccupancy({ total_adult: 1, total_children: 2, total_infants: 1, total_child_without_bed: 2 }), '1 Adult · 2 Children · 1 Infant · 2 Children without bed');
  assert.equal(formatOfflineVoucherOccupancy(undefined), undefined);
  assert.equal(formatOfflineVoucherOccupancy({ total_adult: -1, total_children: 0 }), undefined);
});

// DVI SCRUM-466 mandatory cancellation policy
test('manual cancellation permits empty policy but rejects invalid supplied terms', async () => {
  const { controller, calls, row } = setup();
  for (const cancellationPolicies of [[{ beforeDate: '', percentage: 0 }], [{ beforeDate: '2027-02-30', percentage: 20 }], [{ beforeDate: '2027-01-09', percentage: 101 }]]) {
    await assert.rejects(controller.save(42, 1, { ...stay, details: { ...bookingDetails, status: 'cancelled', cancellationPolicies } }, request), /Invalid cancellation policy data/);
  }
  assert.deepEqual(calls, []);
  assert.equal(row.version, 3);
  const saved = await controller.save(42, 1, { ...stay, details: { ...bookingDetails, status: 'cancelled', cancellationPolicies: [] } }, request);
  assert.equal(saved.version, 4);
  assert.equal(row.details.status, 'cancelled');
  assert.deepEqual(row.details.cancellationPolicies, []);
});

test('Cancelled vouchers without a cancellation policy can be sent', async () => {
  const { controller, calls } = setup({ status: 'cancelled' });
  const { results: [result] } = await controller.sendVouchers(42, 1, body, request);
  assert.equal(result.status, 'sent');
  assert.deepEqual(calls, ['send']);
});

// DVI SCRUM-466 branded preview regression (the original email layout stays intact).
test('branded preview retains saved bed prices and dynamic status', async () => {
  const { controller, messages } = setup();
  const details = { ...bookingDetails, rooms: [{ category: 'Deluxe & Garden', quantity: 1, rate: 3500, extraBeds: 1, extraBedRate: 750, childrenWithoutBed: 0, childWithoutBedRate: 0 }] };
  const saved = await controller.save(42, 1, { ...stay, details }, request);
  const { html } = await controller.previewVoucher(42, 1, { ...body, stay, details }, request);
  assert.match(html, /data-voucher-design="dvi-branded-preview-v1"/);
  assert.match(html, /Awaiting confirmation/);
  assert.match(html, /Deluxe &amp; Garden/);
  assert.match(html, /10 Jan 27 – 11 Jan 27<\/td>.*?750\.00.*?8,500\.00/);
  assert.match(html, /Total payable to hotel \(Tea Castle\) = ₹8,500\.00/);
  assert.match(html, /Connect Your Hotel Today/);
  assert.match(html, /class="hero-image" src="data:image\/jpeg;base64,/);
  const result = await controller.sendVouchers(42, 1, { ...body, stays: [{ ...stay, version: saved.version }] }, request);
  assert.equal(result.results[0].status, 'sent');
  assert.doesNotMatch(messages[0], /data-voucher-design="dvi-branded-preview-v1"/);
  assert.match(messages[0], /₹8,500\.00/);
});


// DVI SCRUM-466 cancellation notes and voucher PDF
test('saved cancellation notes remain in booking JSON but not voucher preview or email', async () => {
  const { controller, messages, messageTexts } = setup();
  const cancellationNotes = 'Contact hotel before cancelling.\n<test> & conditions';
  const details = plainToInstance(OfflineHotelBookingDetailsDto, { ...bookingDetails, cancellationNotes });
  assert.deepEqual(validateSync(details, { whitelist: true, forbidNonWhitelisted: true }), []);
  const saved = await controller.save(42, 1, { ...stay, details }, request);
  assert.equal((saved.details as any).cancellationNotes, cancellationNotes);
  const preview = await controller.previewVoucher(42, 1, { ...body, stay, details }, request);
  assert.ok(!preview.html.includes('&lt;test&gt; &amp; conditions'));
  assert.ok(!preview.html.includes('Cancellation Policy'));
  assert.ok(preview.html.includes('GST Details'));
  assert.ok(!preview.html.includes('<test>'));
  const result = await controller.sendVouchers(42, 1, { ...body, stays: [{ ...stay, version: saved.version }] }, request);
  assert.equal(result.results[0].status, 'sent');
  assert.ok(!messages[0].includes('&lt;test&gt; &amp; conditions'));
  assert.ok(!messages[0].includes('Cancellation Policy'));
  assert.ok(!messageTexts[0].includes(cancellationNotes));
});

// DVI SCRUM-466 selected primary recipient and preview notes
test('explicit selected recipient is scoped to a saved hotel email and has no expert CC', async () => {
  const { controller, calls } = setup({ expertEmail: 'expert@example.com', selectedRecipient: 'primary@example.com' });
  const details = { ...bookingDetails, emails: ['primary@example.com', 'other@example.com'], cancellationNotes: 'Saved notes' };
  const saved = await controller.save(42, 1, { ...stay, details }, request);
  const wrong = await controller.sendVouchers(42, 1, { ...body, stays: [{ ...stay, version: saved.version, recipientEmail: 'outside@example.com' }] }, request);
  assert.equal(wrong.results[0].status, 'skipped');
  assert.ok(!calls.includes('send'));
  const result = await controller.sendVouchers(42, 1, { ...body, stays: [{ ...stay, version: saved.version, recipientEmail: 'primary@example.com' }] }, request);
  assert.equal(result.results[0].status, 'sent');
  assert.equal(calls.filter(call => call === 'send').length, 1);
});


test('a confirmed stay can be saved without a mobile number', async () => {
  const { controller } = setup();
  const saved = await controller.save(42, 1, {
    ...stay,
    details: {
      ...bookingDetails,
      status: 'confirmed',
      confirmedBy: 'Reservations Team',
      phone: '',
    },
  }, request);
  assert.equal(saved.version, 4);
});
