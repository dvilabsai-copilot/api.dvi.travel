import assert from 'node:assert/strict';
import test from 'node:test';
import { ItineraryQuoteContextService } from '../src/modules/itineraries/services/itinerary-quote-context.service';

function createService(prisma: any = {}) {
  return new ItineraryQuoteContextService(prisma);
}

test('quote edit preserves missing-plan validation', async () => {
  await assert.rejects(
    () => createService({ dvi_itinerary_plan_details: { findUnique: async () => null } }).getPlanForEdit(99),
    /Plan 99 not found/,
  );
});

test('customer form preserves missing-plan validation', async () => {
  await assert.rejects(
    () => createService({ dvi_itinerary_plan_details: { findUnique: async () => null } }).getCustomerInfoForm(99),
    /Itinerary plan not found/,
  );
});

test('wallet resolution preserves the zero balance for an unknown agent', async () => {
  const service = createService({
    dvi_agent: { findUnique: async () => null },
  });

  assert.deepEqual(await service.getAgentWalletBalance(99), { balance: 0 });
});

test('checkout treats rounding residue in the cash wallet history as zero', async () => {
  const service = createService({
    dvi_agent: { findUnique: async () => ({ agent_ID: 8, total_cash_wallet: 0 }) },
    dvi_cash_wallet: {
      findMany: async () => [
        { transaction_amount: 0.1, transaction_type: 1 },
        { transaction_amount: 0.2, transaction_type: 1 },
        { transaction_amount: 0.3, transaction_type: 2 },
      ],
    },
  });

  assert.deepEqual(await service.checkWalletBalance(8), {
    balance: 0,
    formatted_balance: '₹ 0.00',
    is_sufficient: false,
  });
});

test('checkout preserves a one-paisa cash balance from wallet history', async () => {
  const service = createService({
    dvi_agent: { findUnique: async () => ({ agent_ID: 8, total_cash_wallet: 0 }) },
    dvi_cash_wallet: {
      findMany: async () => [
        { transaction_amount: 1, transaction_type: 1 },
        { transaction_amount: 0.99, transaction_type: 2 },
      ],
    },
  });

  assert.deepEqual(await service.checkWalletBalance(8), {
    balance: 0.01,
    formatted_balance: '₹ 0.01',
    is_sufficient: true,
  });
});
