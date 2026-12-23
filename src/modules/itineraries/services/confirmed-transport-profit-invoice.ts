import type { Prisma } from '@prisma/client';
import { formatHotelInvoiceMoney } from './confirmed-hotel-profit-invoice-data';

type Plan = Pick<Prisma.dvi_confirmed_itinerary_plan_detailsGetPayload<{}>,
  'itinerary_plan_ID' | 'trip_start_date_and_time' | 'trip_end_date_and_time' |
  'arrival_location' | 'departure_location' | 'total_adult' | 'total_children' | 'total_infants'>;

const text = (value: string | null | undefined) => value?.trim() || '';
const date = (value: Date | null) => value && Number.isFinite(value.getTime())
  ? value.toISOString().slice(0, 10) : '';
const dateLabel = (value: string) => value ? value.split('-').reverse().join('/') : 'N/A';
const paise = (amount: number) => Number.isFinite(amount) && amount >= 0 &&
  Number.isSafeInteger(Math.round(amount * 100)) ? Math.round(amount * 100) : null;

export const TRANSPORT_INVOICE_HEADINGS = ['Date', 'Vehicle Name', 'Arrival', 'Departure', 'Total KM', 'No. of Pax', 'Purchase Price', 'Sale Price', 'Profit'] as const;

export async function loadConfirmedTransportInvoiceRows(tx: Prisma.TransactionClient, plan: Plan): Promise<string[][]> {
  const assigned = await tx.dvi_confirmed_itinerary_plan_vendor_eligible_list.findMany({
    where: { itinerary_plan_id: plan.itinerary_plan_ID, deleted: 0, status: { in: [0, 1] },
      itineary_plan_assigned_status: 1, cancellation_status: 0 },
    orderBy: { confirmed_itinerary_plan_vendor_eligible_ID: 'asc' },
  });
  if (!assigned.length) return [];
  const vouchers = await tx.dvi_confirmed_itinerary_plan_vehicle_voucher_details.findMany({
    where: { itinerary_plan_id: plan.itinerary_plan_ID, deleted: 0 },
    orderBy: [{ updatedon: 'desc' }, { cnf_itinerary_plan_vehicle_voucher_details_ID: 'desc' }],
  });
  const offers = assigned.filter(offer => {
    const voucher = vouchers.find(v => v.confirmed_itinerary_plan_vendor_eligible_ID === offer.confirmed_itinerary_plan_vendor_eligible_ID ||
      (!v.confirmed_itinerary_plan_vendor_eligible_ID && offer.itinerary_plan_vendor_eligible_ID > 0 &&
        v.itinerary_plan_vendor_eligible_ID === offer.itinerary_plan_vendor_eligible_ID));
    return voucher?.vehicle_booking_status !== 6;
  });
  if (!offers.length) return [];
  const types = await tx.dvi_vehicle_type.findMany({
    where: { vehicle_type_id: { in: [...new Set(offers.map(v => v.vehicle_type_id))] } },
    select: { vehicle_type_id: true, vehicle_type_title: true },
  });
  const details = await tx.dvi_confirmed_itinerary_plan_vendor_vehicle_details.findMany({
    where: { itinerary_plan_id: plan.itinerary_plan_ID, deleted: 0, status: { in: [0, 1] } },
    orderBy: [{ itinerary_route_date: 'asc' }, { itinerary_route_id: 'asc' }],
  });
  const pax = plan.total_adult + plan.total_children + plan.total_infants;
  const duplicateTypes = new Set<number>();
  const seen = new Set<number>();
  for (const offer of offers) {
    if (seen.has(offer.vehicle_type_id)) duplicateTypes.add(offer.vehicle_type_id);
    seen.add(offer.vehicle_type_id);
  }

  const renderedTypes = new Set<number>();
  return offers.flatMap(offer => {
    if (renderedTypes.has(offer.vehicle_type_id)) return [];
    renderedTypes.add(offer.vehicle_type_id);
    const related = details.filter(row => row.confirmed_itinerary_plan_vendor_eligible_ID === offer.confirmed_itinerary_plan_vendor_eligible_ID ||
      (!row.confirmed_itinerary_plan_vendor_eligible_ID && offer.itinerary_plan_vendor_eligible_ID > 0 &&
        row.itinerary_plan_vendor_eligible_ID === offer.itinerary_plan_vendor_eligible_ID));
    const active = related.filter(row => row.cancellation_status === 0);
    const serviceDates = active.map(row => date(row.itinerary_route_date)).filter(Boolean).sort();
    const start = date(plan.trip_start_date_and_time) || serviceDates[0];
    const end = date(plan.trip_end_date_and_time) || serviceDates[serviceDates.length - 1];
    const dateRange = start && end && start !== end
      ? dateLabel(start) + ' - ' + dateLabel(end) : dateLabel(start || end);
    const qty = offer.total_vehicle_qty;
    const name = text(types.find(t => t.vehicle_type_id === offer.vehicle_type_id)?.vehicle_type_title) ||
      'Vehicle #' + offer.vehicle_type_id;
    const arrival = text(plan.arrival_location) || text(active[0]?.itinerary_route_location_from) || 'N/A';
    const departure = text(plan.departure_location) || text(active[active.length - 1]?.itinerary_route_location_to) || 'N/A';
    const km = text(offer.total_kms);
    const kmValue = /^\d+(?:\.\d+)?$/.test(km) && Number.isFinite(Number(km))
      ? Number(km).toLocaleString('en-IN', { maximumFractionDigits: 2 }) + (qty > 1 ? ' / vehicle' : '') : 'N/A';

    const sale = paise(offer.vehicle_grand_total);
    const base = paise(offer.vehicle_total_amount);
    const gst = paise(offer.vehicle_gst_amount);
    const margin = paise(offer.vendor_margin_amount);
    const marginTax = paise(offer.vendor_margin_gst_amount);
    const validQty = Number.isSafeInteger(qty) && qty > 0;
    const amountsValid = sale !== null && base !== null && gst !== null && margin !== null && marginTax !== null;
    const expected = (base ?? 0) + (gst ?? 0) + (margin ?? 0) + (marginTax ?? 0);
    // Multiple selected offers for the same type or partial cancellation need
    // reconciliation before prices can be relied on. Never double-count them.
    const reconciles = !duplicateTypes.has(offer.vehicle_type_id) &&
      !related.some(row => row.cancellation_status !== 0) && validQty && amountsValid &&
      sale! > 0 && sale! >= expected - 2 &&
      Number.isSafeInteger(sale! * qty) && Number.isSafeInteger(margin! * qty);
    // Grand total may contain additional date-wise DVI margin incl. GST, which
    // is not separately persisted. Print only the exact saved vendor margin,
    // explicitly marked when additional margin exists; do not assume its tax.
    // Purchase is the saved vehicle subtotal before GST and margin, not
    // sale minus profit. Apply the same booked vehicle quantity as the sale.
    const purchaseText = reconciles && Number.isSafeInteger(base! * qty)
      ? formatHotelInvoiceMoney(base! * qty) : 'N/A';
    const saleText = reconciles ? formatHotelInvoiceMoney(sale! * qty) : 'N/A';
    const profitText = reconciles
      ? formatHotelInvoiceMoney(margin! * qty) + (sale! > expected + 2 ? ' (saved margin)' : '') : 'N/A';

    return [[dateRange, name + (duplicateTypes.has(offer.vehicle_type_id) ? ' (verify selection)' : qty > 1 ? ' x ' + qty : ''), arrival, departure,
      duplicateTypes.has(offer.vehicle_type_id) ? 'N/A' : kmValue,
      Number.isSafeInteger(pax) && pax >= 0 ? String(pax) + (offers.length > 1 ? ' (trip)' : '') : 'N/A',
      purchaseText, saleText, profitText]];
  });
}
