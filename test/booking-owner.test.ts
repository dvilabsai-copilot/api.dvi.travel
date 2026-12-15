import { ItineraryHotelConfirmationSupportService } from '../src/modules/itineraries/services/itinerary-hotel-confirmation-support.service';
import { ActivitiesService } from '../src/modules/activities/activities.service';
import assert from 'node:assert/strict';
import test from 'node:test';
import { ForbiddenException } from '@nestjs/common';
import { ItineraryAccessService } from '../src/modules/itineraries/services/itinerary-access.service';
import { ItinerariesController } from '../src/modules/itineraries/itineraries.controller';
import { lockBookingOwner } from '../src/modules/itineraries/policies/booking-owner';
import { authorizeWalletActor } from '../src/modules/auth/booking-wallet.policy';

const plan = { itinerary_plan_ID: 41, agent_id: 8, staff_id: 11, quotation_status: 0, itinerary_preference: 1 };
const access = new ItineraryAccessService({
  dvi_itinerary_plan_details: { findUnique: async () => plan },
  dvi_agent: { findMany: async () => [] },
} as any);
const agent = { userId: 201, role: 4, agentId: 8 };
const admin = { userId: 303, role: 1 };
const expert = { userId: 202, role: 8, staffId: 81, agentId: 17 };
const legacy = { ...expert, role: 3, permissionRoleId: 3 };

for (const user of [agent, admin, expert, legacy, { ...agent, role: 3, staffId: 11 }]) {
  test('owner access and unchanged staff scope for role ' + user.role, async () => {
    const result = await access.authorizeBooking(41, user, 'confirm', 8);
    assert.deepEqual(result, { owner: 8, userId: user.userId });
    await assert.rejects(access.authorizeBooking(41, user, 'confirm', 23), ForbiddenException);
  });
}

test('both confirmation routes deny owner substitution before holds, supplier or wallet calls', async () => {
  const controller = Object.assign(Object.create(ItinerariesController.prototype), { itineraryAccessService: access });
  for (const method of ['manualConfirmQuotation', 'confirmQuotation']) {
    for (const [user, selected] of [[agent, 23], [{ ...agent, agentId: 23 }, 8], [admin, 0], [expert, undefined]]) {
      await assert.rejects(controller[method]({ itinerary_plan_ID: 41, agent: selected }, { user }), ForbiddenException);
    }
  }
  await assert.rejects(controller.cancelItinerary({ itinerary_plan_ID: 41 }, { user: { ...agent, agentId: 23 } }), ForbiddenException);
});

test('payment lock rejects an owner or quote change and a deleted plan', async () => {
  for (const rows of [[], [{ agent_id: 23, itinerary_quote_ID: 'Q' }], [{ agent_id: 8, itinerary_quote_ID: 'X' }]]) {
    await assert.rejects(lockBookingOwner({ $queryRaw: async () => rows } as any, 41, 8, 'Q', 201), ForbiddenException);
  }
});

test('activity wallet is bound to an agent, delegated staff keep their own actor id', () => {
  assert.throws(() => authorizeWalletActor(agent, 23, 0), ForbiddenException);
  assert.throws(() => authorizeWalletActor(undefined, 8, 0), ForbiddenException);
  for (const user of [agent, admin, expert, legacy]) assert.equal(authorizeWalletActor(user, 8, 0), user.userId);
});

test('deferred payment uses the approved owner and actor exactly once and rejects a foreign prior payment', async () => {
  const debits: any[] = [];
  const charges: number[] = [];
  const accounts: any[] = [];
  const row = { ...plan, itinerary_quote_ID: 'Q41' };
  const tx = {
    $queryRaw: async () => [row],
    dvi_confirmed_itinerary_plan_details: { findFirst: async () => row },
    dvi_cash_wallet: {
      findFirst: async () => debits[0],
      create: async ({ data }: any) => debits.push(data),
    },
    dvi_agent: {
      findUnique: async () => ({ total_cash_wallet: 100 }),
      updateMany: async ({ where }: any) => { charges.push(where.agent_ID); return { count: 1 }; },
    },
    dvi_accounts_itinerary_details: {
      findFirst: async () => accounts[0], create: async ({ data }: any) => accounts.push(data),
    },
  };
  const service = new ItineraryHotelConfirmationSupportService({
    dvi_itinerary_plan_details: { findUnique: async () => row },
    $transaction: async (callback: any) => callback(tx),
  } as any, { getItineraryDetails: async () => ({ costBreakdown: { netPayable: 50 } }) } as any);
  service.setCallbacks({ getAgentWalletBalance: async (id: number) => { assert.equal(id, 8); return { balance: 100 }; } });
  const pay = (owner: number) => service.finalizeConfirmationFinancials(
    { itinerary_plan_ID: 41, confirmed_itinerary_plan_ID: 70 }, { itinerary_plan_ID: 41, agent: owner } as any, expert.userId);
  await assert.rejects(pay(23), ForbiddenException);
  await pay(8);
  await pay(8);
  assert.deepEqual(charges, [8]);
  assert.equal(debits.length, 1);
  assert.equal(accounts.length, 1);
  for (const entry of [debits[0], accounts[0]]) {
    assert.equal(entry.agent_id, 8);
    assert.equal(entry.createdby, expert.userId);
  }
  debits[0].agent_id = 23;
  await assert.rejects(pay(8), ForbiddenException);
  assert.deepEqual(charges, [8]);
});

test('a standalone activity cannot debit a different agent or trust a posted creator', async () => {
  const activities = Object.create(ActivitiesService.prototype);
  await assert.rejects(activities.createStorefrontBooking({ agentId: 23, createdby: 1 }, agent), ForbiddenException);
});

test('ordinary agency staff stay scoped even on an assigned plan, legacy experts keep delegation', async () => {
  const staff = { ...agent, role: 3, agentId: 23, staffId: plan.staff_id };
  await assert.rejects(access.authorizeBooking(41, staff, 'confirm', 8), ForbiddenException);
  assert.throws(() => authorizeWalletActor(staff, 8, 0), ForbiddenException);
  assert.equal(authorizeWalletActor(staff, 23, 0), staff.userId);
  assert.equal(authorizeWalletActor(legacy, 8, 0), legacy.userId);
});
