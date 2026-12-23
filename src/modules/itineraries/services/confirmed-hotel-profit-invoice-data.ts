import { getRoleId, SystemRole } from '../../auth/constants/system-role.constants';

export function canDownloadHotelProfitInvoice(user: unknown): boolean {
  if (!user || typeof user !== 'object') return false;
  const viewer = user as { isImpersonating?: boolean };
  const role = getRoleId(viewer);
  return !viewer.isImpersonating && (role === SystemRole.ADMIN || role === SystemRole.ACCOUNTS);
}

// All monetary values are derived from the confirmed booking, never hotel master rates.
export type ConfirmedHotelAmounts = {
  total_hotel_cost: number;
  total_hotel_tax_amount: number;
  total_hotel_meal_plan_cost: number;
  total_hotel_meal_plan_cost_gst_amount: number;
  hotel_margin_rate: number;
  hotel_margin_rate_tax_amt: number;
  total_room_cost: number;
  hotel_margin_percentage: number;
};

export type HotelInvoiceAmounts = {
  roomPaise: number;
  mealPaise: number;
  salePaise: number;
  profitPaise: number;
  marginTaxPaise: number;
};

function paise(amount: number): number {
  if (!Number.isFinite(amount) || amount < 0) throw new Error('Invalid confirmed hotel amount.');
  const value = Math.round(amount * 100);
  if (!Number.isSafeInteger(value)) throw new Error('Confirmed hotel amount is too large.');
  return value;
}

export function confirmedHotelInvoiceAmounts(hotel: ConfirmedHotelAmounts): HotelInvoiceAmounts {
  const salePaise = paise(hotel.total_hotel_cost + hotel.total_hotel_tax_amount);
  const mealPaise = paise(hotel.total_hotel_meal_plan_cost + hotel.total_hotel_meal_plan_cost_gst_amount);
  const profitPaise = paise(hotel.hotel_margin_rate);
  const marginTaxPaise = paise(hotel.hotel_margin_rate_tax_amt);
  const storedRoomPaise = paise(hotel.total_room_cost);
  // Paid meals and margin tax are not room cost or profit. Subtract the exact
  // saved components from the booked inclusive sale total. This also handles
  // legacy room columns that stored the payable rather than the base amount.
  const roomPaise = salePaise - mealPaise - profitPaise - marginTaxPaise;
  if (roomPaise < 0 || (salePaise === 0 && storedRoomPaise > 0) ||
      (salePaise > 100 && hotel.hotel_margin_percentage > 0 && profitPaise + marginTaxPaise === 0)) {
    throw new Error('Confirmed hotel pricing is incomplete or does not reconcile.');
  }
  return { roomPaise, mealPaise, salePaise, profitPaise, marginTaxPaise };
}

export function formatHotelInvoiceMoney(paise: number): string {
  return (paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function formatHotelInvoiceMeal(plan: string, mealPaise: number): string {
  const code = plan.trim().toUpperCase() || 'Meal plan unavailable';
  if (mealPaise > 0) return `${code} - INR ${formatHotelInvoiceMoney(mealPaise)}`;
  if (code === 'EP') return 'EP - Room only';
  if (['CP', 'MAP', 'AP', 'BP', 'LP', 'DP'].includes(code)) return `${code} - Included`;
  return code;
}

export function sumHotelInvoiceAmounts(rows: HotelInvoiceAmounts[]): HotelInvoiceAmounts {
  return rows.reduce((total, row) => ({
    roomPaise: total.roomPaise + row.roomPaise,
    mealPaise: total.mealPaise + row.mealPaise,
    salePaise: total.salePaise + row.salePaise,
    profitPaise: total.profitPaise + row.profitPaise,
    marginTaxPaise: total.marginTaxPaise + row.marginTaxPaise,
  }), { roomPaise: 0, mealPaise: 0, salePaise: 0, profitPaise: 0, marginTaxPaise: 0 });
}
