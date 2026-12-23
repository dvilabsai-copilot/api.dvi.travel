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

export const TRANSPORT_INVOICE_HEADINGS = ['Date', 'Vehicle Name', 'Vendor Name', 'Arrival', 'Departure', 'Total KM', 'No. of Pax', 'Purchase Price', 'Sale Price', 'Profit'] as const;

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
  const vendors = await tx.dvi_vendor_details.findMany({
    where: { vendor_id: { in: [...new Set(offers.map(v => v.vendor_id))] } },
    select: { vendor_id: true, vendor_name: true },
  });
  const branches = await tx.dvi_vendor_branches.findMany({
    where: { vendor_branch_id: { in: [...new Set(offers.map(v => v.vendor_branch_id))] } },
    select: { vendor_branch_id: true, vendor_branch_name: true },
  });
  const rendered = new Set<number>();
  return offers.flatMap(offer => {
    if (rendered.has(offer.confirmed_itinerary_plan_vendor_eligible_ID)) return [];
    rendered.add(offer.confirmed_itinerary_plan_vendor_eligible_ID);
    const ambiguous = offer.itinerary_plan_vendor_eligible_ID > 0 && offers.some(other =>
      other.confirmed_itinerary_plan_vendor_eligible_ID !== offer.confirmed_itinerary_plan_vendor_eligible_ID &&
      other.itinerary_plan_vendor_eligible_ID === offer.itinerary_plan_vendor_eligible_ID);
    const vendor = text(branches.find(v => v.vendor_branch_id === offer.vendor_branch_id)?.vendor_branch_name) ||
      text(vendors.find(v => v.vendor_id === offer.vendor_id)?.vendor_name) || 'N/A';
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
    const safe = !ambiguous && validQty && !related.some(row => row.cancellation_status !== 0);
    const saved = (amount: number | null) => safe && amount !== null && Number.isSafeInteger(amount * qty)
      ? formatHotelInvoiceMoney(amount * qty) : 'N/A';
    const purchaseText = saved(base);
    const saleText = sale !== null && sale > 0 ? saved(sale) : 'N/A';
    const expected = base !== null && gst !== null && margin !== null && marginTax !== null
      ? base + gst + margin + marginTax : null;
    const profit = saved(margin);
    const profitText = profit === 'N/A' ? profit : profit +
      (expected === null || sale === null || Math.abs(sale - expected) > 2 ? ' (saved margin)' : '');

    return [[dateRange, name + (ambiguous ? ' (verify selection)' : qty > 1 ? ' x ' + qty : ''), vendor, arrival, departure,
      ambiguous ? 'N/A' : kmValue,
      Number.isSafeInteger(pax) && pax >= 0 ? String(pax) + (offers.length > 1 ? ' (trip)' : '') : 'N/A',
      purchaseText, saleText, profitText]];
  });
}
