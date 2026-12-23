import type { Prisma } from '@prisma/client';
import { formatHotelInvoiceMoney } from './confirmed-hotel-profit-invoice-data';

type Plan = Pick<Prisma.dvi_confirmed_itinerary_plan_detailsGetPayload<{}>,
  'itinerary_plan_ID' | 'trip_start_date_and_time' | 'trip_end_date_and_time' |
  'total_adult' | 'total_children' | 'total_infants' | 'nationality' | 'entry_ticket_required' |
  'total_guide_charges' | 'total_activity_charges' | 'total_hotspot_charges'>;
export type AddonInvoiceSection = { title: string; headings: string[]; widths: number[]; rows: string[][]; center: number[]; right: number[] };

const text = (v: string | null | undefined) => v?.trim() || '';
const iso = (v: Date | null | undefined) => v && Number.isFinite(v.getTime()) ? v.toISOString().slice(0, 10) : '';
const dateLabel = (v: string) => v ? v.split('-').reverse().join('/') : 'N/A';
const dateRange = (first: string, last: string) => first && last && first !== last ? dateLabel(first) + ' - ' + dateLabel(last) : dateLabel(first || last);
const time = (v: Date | null) => v && Number.isFinite(v.getTime()) ? v.toISOString().slice(11, 16) : '';
const timeRange = (a: Date | null, b: Date | null) => [time(a), time(b)].filter(Boolean).join(' - ') || 'N/A';
const cents = (v: number) => Number.isFinite(v) && v >= 0 && Number.isSafeInteger(Math.round(v * 100)) ? Math.round(v * 100) : null;
const money = (v: number | null) => v === null ? 'N/A' : formatHotelInvoiceMoney(v);
const positive = (v: number) => (cents(v) ?? 0) > 0;
const csv = (v: string | null) => text(v).split(',').map(Number).filter(n => Number.isSafeInteger(n) && n > 0);
const slotNames: Record<number, string> = { 1: '8 AM - 1 PM', 2: '1 PM - 6 PM', 3: '8 AM - 6 PM', 4: '6 PM - 9 PM' };
const slotLabel = (id: number) => slotNames[id] || 'Slot ' + id;
const uniqueIds = (ids: number[]) => [...new Set(ids.filter(n => n > 0))];
const NOT_RECORDED = 'Not recorded';

export async function loadConfirmedAddonInvoiceSections(tx: Prisma.TransactionClient, plan: Plan): Promise<AddonInvoiceSection[]> {
  const upper = { itinerary_plan_ID: plan.itinerary_plan_ID, deleted: 0, status: { in: [0, 1] } };
  const lower = { itinerary_plan_id: plan.itinerary_plan_ID, deleted: 0, status: { in: [0, 1] } };
  const [routes, guides, slots, activities, visits, activityTickets, entryTickets] = await Promise.all([
    tx.dvi_confirmed_itinerary_route_details.findMany({ where: upper, orderBy: [{ itinerary_route_date: 'asc' }, { itinerary_route_ID: 'asc' }] }),
    tx.dvi_confirmed_itinerary_route_guide_details.findMany({ where: { ...upper, cancellation_status: 0 }, orderBy: [{ itinerary_route_ID: 'asc' }, { route_guide_ID: 'asc' }] }),
    tx.dvi_confirmed_itinerary_route_guide_slot_cost_details.findMany({ where: lower, orderBy: [{ itinerary_route_date: 'asc' }, { guide_slot: 'asc' }] }),
    tx.dvi_confirmed_itinerary_route_activity_details.findMany({ where: { ...upper, cancellation_status: 0 }, orderBy: [{ itinerary_route_ID: 'asc' }, { activity_order: 'asc' }] }),
    tx.dvi_confirmed_itinerary_route_hotspot_details.findMany({ where: { ...upper, item_type: 4, cancellation_status: 0 }, orderBy: [{ itinerary_route_ID: 'asc' }, { hotspot_order: 'asc' }] }),
    tx.dvi_confirmed_itinerary_route_activity_entry_cost_details.findMany({ where: lower }),
    tx.dvi_confirmed_itinerary_route_hotspot_entry_cost_details.findMany({ where: lower }),
  ]);
  const [guideMasters, langs, activityMasters, hotspotMasters] = await Promise.all([
    tx.dvi_guide_details.findMany({ where: { guide_id: { in: uniqueIds([...guides.map(g => g.guide_id), ...slots.map(s => s.guide_id)]) } }, select: { guide_id: true, guide_name: true } }),
    tx.dvi_language.findMany({ where: { language_id: { in: uniqueIds(guides.flatMap(g => csv(g.guide_language))) } }, select: { language_id: true, language: true } }),
    tx.dvi_activity.findMany({ where: { activity_id: { in: uniqueIds(activities.map(a => a.activity_ID)) } }, select: { activity_id: true, activity_title: true } }),
    tx.dvi_hotspot_place.findMany({ where: { hotspot_ID: { in: uniqueIds([...visits.map(h => h.hotspot_ID), ...activities.map(a => a.hotspot_ID)]) } }, select: { hotspot_ID: true, hotspot_name: true } }),
  ]);
  const route = (id: number) => routes.find(r => r.itinerary_route_ID === id);
  const routeDay = (id: number) => iso(route(id)?.itinerary_route_date);
  const location = (id: number) => text(route(id)?.next_visiting_location) || text(route(id)?.location_name) || 'N/A';
  const guideName = (id: number) => text(guideMasters.find(g => g.guide_id === id)?.guide_name) || (id > 0 ? 'Guide #' + id : 'Unassigned');
  const hotspotName = (id: number) => text(hotspotMasters.find(h => h.hotspot_ID === id)?.hotspot_name) || (id > 0 ? 'Hotspot #' + id : 'N/A');
  const pax = String(plan.total_adult + plan.total_children + plan.total_infants);
  const sortedRows = (rows: string[][]) => rows.sort((a, b) => a[0].slice(0, 10).split('/').reverse().join('-').localeCompare(b[0].slice(0, 10).split('/').reverse().join('-')));
  const guideRows: string[][] = [];
  for (const guide of guides) {
    const values = csv(guide.guide_language);
    const language = values.length ? values.map(id => text(langs.find(l => l.language_id === id)?.language) || 'Language ' + id).join(', ') : text(guide.guide_language) || 'N/A';
    const linked = slots.filter(s => guide.route_guide_ID > 0 && s.route_guide_id === guide.route_guide_ID);
    const active = linked.filter(s => s.cancellation_status === 0);
    const parent = cents(guide.guide_cost);
    const slotAmounts = linked.map(s => cents(s.guide_slot_cost));
    const uniqueSlots = new Set(linked.map(s => iso(s.itinerary_route_date) + ':' + s.guide_slot)).size === linked.length;
    const canSplit = linked.length > 0 && uniqueSlots && linked.every(s => !!iso(s.itinerary_route_date)) &&
      parent !== null && slotAmounts.every(v => v !== null) && Math.abs(slotAmounts.reduce<number>((sum, v) => sum + (v ?? 0), 0) - parent) <= 1;
    if (canSplit) {
      for (const s of active) {
        const day = iso(s.itinerary_route_date);
        const dayRoute = s.itinerary_route_id || routes.find(r => iso(r.itinerary_route_date) === day)?.itinerary_route_ID || 0;
        guideRows.push([dateLabel(day), guideName(s.guide_id || guide.guide_id), location(dayRoute), language,
          slotLabel(s.guide_slot), pax, money(cents(s.guide_slot_cost)), NOT_RECORDED]);
      }
    } else if (!linked.length || active.length) {
      // Whole-trip slot costs may exclude GST even when the parent includes it.
      // Show the saved parent once rather than guessing a daily allocation.
      const days = active.map(s => iso(s.itinerary_route_date)).filter(Boolean).sort();
      const fullTrip = guide.guide_type === 1;
      const first = fullTrip ? days[0] || iso(plan.trip_start_date_and_time) : routeDay(guide.itinerary_route_ID) || days[0];
      const last = fullTrip ? days[days.length - 1] || iso(plan.trip_end_date_and_time) : first;
      guideRows.push([dateRange(first, last), guideName(guide.guide_id), fullTrip ? 'Whole itinerary' : location(guide.itinerary_route_ID),
        language, csv(guide.guide_slot).map(slotLabel).join(', ') || text(guide.guide_slot) || 'N/A', pax,
        money(linked.some(s => s.cancellation_status !== 0) ? null : parent), NOT_RECORDED]);
    }
  }

  const activityRows = activities.map(a => {
    const children = activityTickets.filter(t => a.route_activity_ID > 0 && t.route_activity_id === a.route_activity_ID && t.itinerary_route_id === a.itinerary_route_ID);
    const booked = children.some(t => t.cancellation_status !== 0) ? null : cents(a.activity_amout);
    return [dateLabel(routeDay(a.itinerary_route_ID)), text(activityMasters.find(m => m.activity_id === a.activity_ID)?.activity_title) || 'Activity #' + a.activity_ID,
      hotspotName(a.hotspot_ID), timeRange(a.activity_start_time, a.activity_end_time),
      pax, money(booked), NOT_RECORDED];
  });

  // Prefer the saved visit amount. For legacy zero visit amounts, derive from
  // saved traveller tickets/rates only if all candidate amounts reconcile to
  // the saved booking-level ticket total. Never consult today's master rates.
  const ticketCandidates = visits.map(h => {
    const linked = entryTickets.filter(t => h.route_hotspot_ID > 0 && t.route_hotspot_id === h.route_hotspot_ID && t.itinerary_route_id === h.itinerary_route_ID);
    const partial = linked.some(t => t.cancellation_status !== 0);
    const original = cents(h.hotspot_amout);
    const domestic = plan.nationality === 101;
    const unitRates = domestic
      ? [h.hotspot_adult_entry_cost, h.hotspot_child_entry_cost, h.hotspot_infant_entry_cost]
      : [h.hotspot_foreign_adult_entry_cost, h.hotspot_foreign_child_entry_cost, h.hotspot_foreign_infant_entry_cost];
    const counts = [plan.total_adult, plan.total_children, plan.total_infants];
    const childAmounts = linked.map(t => cents(t.entry_ticket_cost));
    const savedUnits = unitRates.map(cents);
    const derived = linked.length && childAmounts.every(v => v !== null)
      ? childAmounts.reduce<number>((sum, v) => sum + (v ?? 0), 0)
      : plan.entry_ticket_required === 1 && plan.nationality > 0 && savedUnits.every(v => v !== null)
        ? savedUnits.reduce<number>((sum, v, i) => sum + (v ?? 0) * counts[i], 0) : 0;
    const candidate = original !== null && original > 0 ? original : derived;
    return { h, original, candidate, partial };
  });
  const ticketTotal = cents(plan.total_hotspot_charges);
  const fallbackReconciles = ticketTotal !== null && Math.abs(ticketCandidates.reduce((sum, h) => sum + h.candidate, 0) - ticketTotal) <= 1;
  const ticketRows = ticketCandidates.filter(h => h.candidate > 0 || h.partial).map(({ h, original, candidate, partial }) => [
    dateLabel(routeDay(h.itinerary_route_ID)), hotspotName(h.hotspot_ID), location(h.itinerary_route_ID),
    timeRange(h.hotspot_start_time, h.hotspot_end_time), pax,
    money(partial ? null : original !== null && original > 0 ? original : fallbackReconciles ? candidate : null), NOT_RECORDED,
  ]);

  const sections: AddonInvoiceSection[] = [];
  const add = (title: string, headings: string[], widths: number[], rows: string[][], aggregate: number) => {
    if (!rows.length && positive(aggregate)) {
      const row = headings.map(() => 'N/A');
      row[1] = 'Confirmed detail unavailable';
      // Aggregate may include cancelled services; do not present it as an active line.
      row[row.length - 2] = 'N/A';
      row[row.length - 1] = NOT_RECORDED;
      rows.push(row);
    }
    if (rows.length) sections.push({ title, headings, widths, rows: sortedRows(rows),
      center: [headings.length - 3], right: [headings.length - 2, headings.length - 1] });
  };
  // No guide/activity/ticket-specific margin is stored in the current pricing schema.
  add('Guide', ['Date', 'Guide Name', 'Location', 'Language', 'Slot Timing', 'Trip Pax', 'Booked Cost', 'Profit'],
    [115, 130, 125, 85, 130, 50, 80, 70], guideRows, plan.total_guide_charges);
  add('Activity', ['Date', 'Activity Name', 'Location', 'Service Time', 'Trip Pax', 'Booked Cost', 'Profit'],
    [85, 175, 170, 125, 60, 90, 80], activityRows, plan.total_activity_charges);
  add('Entry Ticket', ['Date', 'Attraction', 'Location', 'Visit Time', 'Trip Pax', 'Booked Cost', 'Profit'],
    [85, 175, 170, 125, 60, 90, 80], ticketRows, plan.total_hotspot_charges);
  return sections;
}
