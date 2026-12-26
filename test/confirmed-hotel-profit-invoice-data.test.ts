import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canDownloadHotelProfitInvoice, confirmedHotelInvoiceAmounts, formatHotelInvoiceMeal, sumHotelInvoiceAmounts,
} from '../src/modules/itineraries/services/confirmed-hotel-profit-invoice-data';

const hotel = {
  total_hotel_cost: 2968, total_hotel_tax_amount: 0,
  total_hotel_meal_plan_cost: 0, total_hotel_meal_plan_cost_gst_amount: 0,
  hotel_margin_rate: 168, hotel_margin_rate_tax_amt: 0,
  total_room_cost: 2800, hotel_margin_percentage: 6,
};

test('included CP and separately charged MAP match the requested example', () => {
  const cp = confirmedHotelInvoiceAmounts(hotel);
  assert.deepEqual(cp, { roomPaise: 280000, mealPaise: 0, salePaise: 296800, profitPaise: 16800, marginTaxPaise: 0 });
  assert.equal(formatHotelInvoiceMeal('CP', cp.mealPaise), 'CP - Included');
  const map = confirmedHotelInvoiceAmounts({
    ...hotel, total_hotel_cost: 7904.90, total_hotel_meal_plan_cost: 1800,
    total_room_cost: 5549.91, hotel_margin_percentage: 10, hotel_margin_rate: 554.99,
  });
  assert.equal(formatHotelInvoiceMeal('MAP', map.mealPaise), 'MAP - INR 1,800.00');
  assert.deepEqual(sumHotelInvoiceAmounts([cp, map]), {
    roomPaise: 834991, mealPaise: 180000, salePaise: 1087290, profitPaise: 72299, marginTaxPaise: 0,
  });
});

test('margin GST is included in selling price but not profit', () => {
  const row = confirmedHotelInvoiceAmounts({ ...hotel, total_hotel_tax_amount: 8.4, hotel_margin_rate_tax_amt: 8.4 });
  assert.equal(row.profitPaise, 16800);
  assert.equal(row.salePaise, 297640);
  assert.equal(row.roomPaise, 280000);
  assert.equal(row.marginTaxPaise, 840);
});

test('legacy room total containing margin is not printed as purchase cost', () => {
  assert.equal(confirmedHotelInvoiceAmounts({ ...hotel, total_room_cost: 2968 }).roomPaise, 280000);
});

test('EP and missing meal are not falsely shown as included', () => {
  assert.equal(formatHotelInvoiceMeal('EP', 0), 'EP - Room only');
  assert.equal(formatHotelInvoiceMeal('', 0), 'Meal plan unavailable');
});

test('unreconciled, invalid or missing pricing is rejected', () => {
  assert.throws(() => confirmedHotelInvoiceAmounts({ ...hotel, total_hotel_cost: 100 }));
  assert.throws(() => confirmedHotelInvoiceAmounts({ ...hotel, hotel_margin_rate: 0 }));
  assert.throws(() => confirmedHotelInvoiceAmounts({ ...hotel, total_hotel_cost: NaN }));
  assert.throws(() => confirmedHotelInvoiceAmounts({ ...hotel, total_hotel_cost: 0 }));
});

test('a legitimate zero-margin booking still reconciles', () => {
  const row = confirmedHotelInvoiceAmounts({ ...hotel, total_hotel_cost: 2800, hotel_margin_rate: 0, hotel_margin_percentage: 0 });
  assert.equal(row.profitPaise, 0);
  assert.equal(row.roomPaise, 280000);
});

test('only real Admin and Accounts sessions are allowed', () => {
  for (const role of [1, 6]) assert.equal(canDownloadHotelProfitInvoice({ role }), true);
  for (const role of [2, 3, 4, 5, 7, 8, 9, 10, -11, 0]) {
    assert.equal(canDownloadHotelProfitInvoice({ role }), false);
  }
  assert.equal(canDownloadHotelProfitInvoice({ roleID: 4, role: 1 }), false);
  assert.equal(canDownloadHotelProfitInvoice({ role: 1, isImpersonating: true }), false);
  assert.equal(canDownloadHotelProfitInvoice({ role: 6, isImpersonating: true }), false);
  assert.equal(canDownloadHotelProfitInvoice(undefined), false);
});
