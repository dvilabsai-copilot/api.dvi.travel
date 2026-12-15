import assert from 'node:assert/strict';
import test from 'node:test';
import { ItineraryConfirmationService } from '../src/modules/itineraries/services/itinerary-confirmation.service';

function createService(prisma: any = {}) {
  return new ItineraryConfirmationService(prisma, null as any, null as any);
}

test('quotation confirmation preserves missing-plan validation', async () => {
  await assert.rejects(
    () => createService({ dvi_itinerary_plan_details: { findUnique: async () => null } }).confirmQuotation({ itinerary_plan_ID: 99 } as any, 651),
    /Itinerary plan not found/,
  );
});

test('confirmation preserves provider-bookable hotel filtering', () => {
  const service = createService();
  const bookings = [
    { provider: 'staah', hotelCode: 'H-1', netAmount: 100 },
    { provider: 'external', hotelCode: 'H-2', netAmount: 100 },
    { provider: 'tbo', hotelCode: 'H-3', bookingCode: '!TB!fresh', netAmount: 100 },
  ];

  assert.deepEqual(service.getProviderBookableHotelBookings(bookings), [bookings[0], bookings[2]]);
});

test('confirmation preserves booking-key normalization', () => {
  assert.equal(createService().bookingKey(' STAah ', 7), 'staah::7');
});

test('a split VSR retry checks the wallet against the approved total before reusing the provisional confirmation', async () => {
  const prisma = {
    dvi_itinerary_route_details: { count: async () => 0 },
    dvi_itinerary_plan_details: { findUnique: async () => ({ agent_id: 99, itinerary_quote_ID: 'SPLIT_FIXTURE', quotation_status: 0 }), findMany: async () => [] },
    dvi_confirmed_itinerary_plan_details: { findFirst: async () => ({ confirmed_itinerary_plan_ID: 123, agent_id: 99 }) },
  };
  const details = { getItineraryDetails: async () => ({ costBreakdown: { netPayable: 935 } }) };
  const service = new ItineraryConfirmationService(prisma as any, details as any, null as any);
  service.setCallbacks({ formatDateOnly: () => '', getAgentWalletBalance: async () => ({ balance: 900 }) });

  await assert.rejects(
    () => service.confirmQuotation({
      itinerary_plan_ID: 87, agent: 99, hotel_bookings: [{ provider: 'tbo', batchIndex: 0 }],
    } as any, 651),
    (error: any) => {
      assert.deepEqual(error.getResponse(), {
        code: 'VSR_WALLET_INSUFFICIENT',
        message: 'Insufficient wallet balance. Required: 935, Available: 900',
        required: 935,
        available: 900,
      });
      return true;
    },
  );
});

async function assertManualPayment(itineraryPreference: 1 | 2 | 3) {
  const isVehicleOnly = itineraryPreference === 2;
  const selectedHotelId = 101;
  const holdId = 201;
  const walletUpdates: any[] = [];
  const cashWalletEntries: any[] = [];
  const accountEntries: any[] = [];
  const confirmedPlans: any[] = [];
  const quotationUpdates: any[] = [];
  const paidHoldClaims: any[] = [];
  const transaction = {
    $queryRaw: async () => [plan],
    dvi_itinerary_plan_hotel_details: {
      findMany: async () => {
        assert.equal(isVehicleOnly, false, 'vehicle-only confirmation must not look up hotel selections');
        return [{ itinerary_plan_hotel_details_ID: selectedHotelId }];
      },
    },
    dvi_hotel_block_request: {
      findMany: async () => [{
        id: holdId,
        status: 'BLOCKED',
        cutoff_at: new Date('2030-11-10T12:00:00.000Z'),
        paid_confirmed_at: null,
        selection_ids: JSON.stringify([selectedHotelId]),
      }],
      updateMany: async (args: any) => {
        paidHoldClaims.push(args);
        return { count: 1 };
      },
    },
    dvi_agent: {
      findUnique: async () => ({ total_cash_wallet: 1000 }),
      updateMany: async (args: any) => {
        walletUpdates.push(args);
        return { count: 1 };
      },
    },
    dvi_cash_wallet: {
      create: async (args: any) => cashWalletEntries.push(args.data),
    },
    dvi_confirmed_itinerary_plan_details: {
      findFirst: async () => null,
      create: async (args: any) => {
        confirmedPlans.push(args.data);
        return { confirmed_itinerary_plan_ID: 555 };
      },
    },
    dvi_confirmed_itinerary_customer_details: {
      create: async () => ({ id: 1 }),
    },
    dvi_accounts_itinerary_details: {
      create: async (args: any) => accountEntries.push(args.data),
    },
    dvi_itinerary_plan_details: {
      update: async (args: any) => quotationUpdates.push(args),
    },
  };
  const plan = {
    itinerary_plan_ID: 800,
    agent_id: 70,
    staff_id: 0,
    location_id: 0n,
    itinerary_quote_ID: 'MOCK_HOLD_PAYMENT_800',
    trip_start_date_and_time: new Date('2030-11-08T03:30:00.000Z'),
    trip_end_date_and_time: new Date('2030-11-09T12:30:00.000Z'),
    itinerary_preference: itineraryPreference,
    quotation_status: 0,
  };
  const prisma = {
    dvi_itinerary_route_details: { count: async () => 0 },
    dvi_itinerary_plan_details: { findUnique: async () => plan, findMany: async () => [] },
    dvi_confirmed_itinerary_plan_details: { findFirst: async () => null },
    $transaction: async (callback: (tx: any) => Promise<any>) => callback(transaction),
  };
  const itineraryDetails = {
    getItineraryDetails: async () => ({
      vehicles: itineraryPreference === 1 ? [] : [{ isAssigned: true }],
      vehicleRateAvailability: [],
      costBreakdown: {
        totalHotspotCost: 0,
        totalActivityCost: 0,
        totalHotelAmount: isVehicleOnly ? 0 : 1000,
        totalVehicleAmount: isVehicleOnly ? 1000 : 0,
        totalGuideCost: 0,
        totalAmount: 1000,
        agentMargin: 0,
        additionalMargin: 0,
        netPayable: 1000,
      },
    }),
  };
  const service = new ItineraryConfirmationService(prisma as any, itineraryDetails as any, null as any);
  service.setCallbacks({
    formatDateOnly: (value: unknown) => value instanceof Date ? value.toISOString().slice(0, 10) : String(value || '').slice(0, 10),
    syncSelectedHotelDraftRowsForConfirmation: async () => ({
      providerHotelBookings: [],
      selectedRouteIds: [3],
      externalRouteIds: [],
      groupType: 1,
      skippedExternalStayCount: 0,
    }),
    getAgentWalletBalance: async () => ({ balance: 1000 }),
    copyDraftToConfirmed: async (_tx: any, _planId: number, _confirmedPlanId: number, _userId: number, options: any) => {
      assert.equal(options.copyHotels, !isVehicleOnly);
    },
  });

  const result = await service.confirmQuotation({
    itinerary_plan_ID: 800,
    agent: 70,
    manualHotelHoldWorkflow: true,
    selectedGroupType: 1,
    primary_guest_name: 'Mock Guest',
    primary_guest_age: '35',
    primary_guest_contact_no: '9000000000',
    arrival_date_and_time: '08-11-2030 9:00 AM',
    departure_date_and_time: '09-11-2030 6:00 PM',
    arrival_date_time: '08-11-2030 9:00 AM',
    departure_date_time: '09-11-2030 6:00 PM',
    arrival_place: 'Test Airport',
    departure_place: 'Test Airport',
  } as any, 651);

  assert.equal(result.success, true);
  assert.equal(result.confirmed_itinerary_plan_ID, 555);
  assert.equal(result.bookingResults, null);
  assert.equal(paidHoldClaims.length, isVehicleOnly ? 0 : 1);
  if (!isVehicleOnly) {
    assert.deepEqual(paidHoldClaims[0].where, {
      id: { in: [holdId] },
      status: { in: ['BLOCKED', 'CONFIRMED'] },
      paid_confirmed_at: null,
      cutoff_at: { gt: paidHoldClaims[0].data.paid_confirmed_at },
    });
  }
  assert.equal(walletUpdates.length, 1);
  assert.equal(Number(walletUpdates[0].data.total_cash_wallet.toString()), 0);
  assert.equal(cashWalletEntries.length, 1);
  for (const entry of [cashWalletEntries[0], confirmedPlans[0], accountEntries[0]]) {
    assert.equal(entry.agent_id, 70);
    assert.equal(entry.createdby, 651);
  }
  assert.equal(cashWalletEntries[0].transaction_type, 2);
  assert.equal(cashWalletEntries[0].transaction_amount, 1000);
  assert.equal(confirmedPlans.length, 1);
  assert.equal(confirmedPlans[0].status, 1);
  assert.equal(accountEntries.length, 1);
  assert.equal(accountEntries[0].total_received_amount, 1000);
  assert.equal(quotationUpdates[0].data.quotation_status, 1);
}

test('hotel-only manual payment atomically claims holds, debits the wallet, and confirms', () => assertManualPayment(1));
test('vehicle-only manual payment debits the wallet and confirms without hotel holds', () => assertManualPayment(2));
test('hotel and vehicle manual payment still claims holds before confirming', () => assertManualPayment(3));


test('No Vehicle draft is rejected before payment or confirmation', async () => {
  let countCalls = 0;
  const prisma = {
    dvi_itinerary_plan_details: { findUnique: async () => ({ quotation_status: 0 }) },
    dvi_itinerary_route_details: { count: async (query: any) => {
      countCalls++;
      assert.deepEqual(query.where, { itinerary_plan_ID: 99, deleted: 0, vehicle_usage: 'STANDBY' });
      return 1;
    } },
    $transaction: async () => { assert.fail('Must not start a payment transaction'); },
    dvi_confirmed_itinerary_plan_details: { findFirst: async () => { assert.fail('Must not look up a confirmation'); } },
  };
  const details = { getItineraryDetails: async () => { assert.fail('Must not calculate payment'); } };
  const service = new ItineraryConfirmationService(prisma as any, details as any, null as any);
  await assert.rejects(() => service.confirmQuotation({ itinerary_plan_ID: 99 } as any, 651), /No Vehicle local test drafts cannot be confirmed/);
  assert.equal(countCalls, 1);
});

test('Active leg is rejected before payment when a linked draft has No Vehicle', async () => {
  const root = { itinerary_plan_ID: 11, itinerary_quote_ID: 'Q11', continued_from_plan_ID: 0, continuation_root_quote_ID: null, quotation_status: 0 };
  const child = { ...root, itinerary_plan_ID: 12, itinerary_quote_ID: 'Q12', continued_from_plan_ID: 11, continuation_root_quote_ID: 'Q11' };
  const prisma = {
    dvi_itinerary_plan_details: { findUnique: async () => root, findMany: async () => [root, child] },
    dvi_itinerary_route_details: { count: async ({ where }: any) => typeof where.itinerary_plan_ID === 'number' ? 0 : Number(where.itinerary_plan_ID.in.includes(12)) },
  };
  const details = { getItineraryDetails: async () => { assert.fail('Must not calculate payment for a linked No Vehicle draft'); } };
  const service = new ItineraryConfirmationService(prisma as any, details as any, null as any);
  await assert.rejects(() => service.confirmQuotation({ itinerary_plan_ID: 11 } as any, 651), /No Vehicle local test drafts cannot be confirmed/);
});
