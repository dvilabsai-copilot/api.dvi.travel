import { ConflictException, NotFoundException } from '@nestjs/common';
import PDFDocument from 'pdfkit';
import type { PrismaService } from '../../../prisma.service';
import { loadConfirmedAddonInvoiceSections, type AddonInvoiceSection } from './confirmed-addon-invoice';
import { loadConfirmedTransportInvoiceRows, TRANSPORT_INVOICE_HEADINGS } from './confirmed-transport-profit-invoice';
import { getConfirmedHotelCatalogId } from '../utils/confirmed-hotel-catalog-id.util';
import {
  confirmedHotelInvoiceAmounts, formatHotelInvoiceMeal, formatHotelInvoiceMoney,
  type HotelInvoiceAmounts,
} from './confirmed-hotel-profit-invoice-data';

type Row = HotelInvoiceAmounts & {
  date: string;
  hotel: string;
  room: string;
  adults: number;
  children: number;
  cwb: number;
  cnb: number;
  meal: string;
};

const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';
const iso = (date: Date | null | undefined) => date && Number.isFinite(date.getTime())
  ? date.toISOString().slice(0, 10) : '';
const dateLabel = (date: string) => date ? date.split('-').reverse().join('/') : 'Unavailable';

function snapshot(raw: string | null): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}

function count(value: unknown, fallback: number): number {
  // A persisted numeric zero is valid (do not use truthiness).
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value : fallback;
}

export async function loadConfirmedHotelProfitInvoiceData(
  prisma: PrismaService, confirmedId: number,
) {
  return prisma.$transaction(async tx => {
    const plan = await tx.dvi_confirmed_itinerary_plan_details.findFirst({
      where: { confirmed_itinerary_plan_ID: confirmedId, deleted: 0, itinerary_cancellation_status: 0 },
    });
    if (!plan) throw new NotFoundException('Confirmed itinerary not found.');
    if (![1, 2, 3].includes(plan.itinerary_preference)) {
      throw new NotFoundException('This confirmed itinerary does not include hotels or transport.');
    }

    const passengers = { adults: plan.total_adult, children: plan.total_children };

    // Confirmed hotel children are keyed by original plan ID in the legacy schema.
    // Do not mix two non-cancelled confirmations sharing that same original plan.
    const confirmations = await tx.dvi_confirmed_itinerary_plan_details.count({
      where: { itinerary_plan_ID: plan.itinerary_plan_ID, deleted: 0, itinerary_cancellation_status: 0 },
    });
    if (confirmations !== 1) throw new ConflictException('Multiple non-cancelled confirmations share this itinerary; booking pricing must be verified.');

    const includesHotels = plan.itinerary_preference !== 2;
    const includesTransport = plan.itinerary_preference !== 1;
    const transportRows = includesTransport ? await loadConfirmedTransportInvoiceRows(tx, plan) : [];
    const addonSections = await loadConfirmedAddonInvoiceSections(tx, plan);
    // Do not query or render stale hotel records for Transport Only bookings.
    if (!includesHotels) {
      return { quote: plan.itinerary_quote_ID || String(confirmedId), rows: [] as Row[],
        includesHotels, includesTransport, transportRows, addonSections, ...passengers };
    }
    const allHotels = await tx.dvi_confirmed_itinerary_plan_hotel_details.findMany({
      where: { itinerary_plan_id: plan.itinerary_plan_ID, status: { in: [0, 1] }, deleted: 0, hotel_required: 1 },
      orderBy: [{ itinerary_route_date: 'asc' }, { itinerary_route_id: 'asc' }, { confirmed_itinerary_plan_hotel_details_ID: 'desc' }],
    });
    const vouchers = await tx.dvi_confirmed_itinerary_plan_hotel_voucher_details.findMany({
      where: { itinerary_plan_id: plan.itinerary_plan_ID, deleted: 0 },
      orderBy: { cnf_itinerary_plan_hotel_voucher_details_ID: 'desc' },
    });
    const hotels = allHotels.filter(h => {
      const v = vouchers.find(v => v.confirmed_itinerary_plan_hotel_details_ID === h.confirmed_itinerary_plan_hotel_details_ID ||
        (!v.confirmed_itinerary_plan_hotel_details_ID && v.itinerary_plan_hotel_details_ID === h.itinerary_plan_hotel_details_ID));
      return h.hotel_cancellation_status === 0 &&
        v?.hotel_voucher_cancellation_status !== 1 && v?.hotel_booking_status !== 2;
    });
    if (!hotels.length) {
      if (allHotels.length) throw new NotFoundException('No non-cancelled confirmed hotel pricing was found.');
      return { quote: plan.itinerary_quote_ID || String(confirmedId), rows: [] as Row[], includesHotels, includesTransport, transportRows, addonSections, ...passengers };
    }
    const routes = new Set<number>();
    for (const hotel of hotels) {
      if (routes.has(hotel.itinerary_route_id)) {
        throw new ConflictException('More than one confirmed hotel exists for a route; verify the selected recommendation before downloading.');
      }
      routes.add(hotel.itinerary_route_id);
    }

    const rooms = await tx.dvi_confirmed_itinerary_plan_hotel_room_details.findMany({
      where: { itinerary_plan_id: plan.itinerary_plan_ID, status: { in: [0, 1] }, deleted: 0 },
    });
    const roomTypeIds = Array.from(new Set(rooms.map(r => r.room_type_id).filter(id => id > 0)));
    // Use the very same confirmed-room linkage for identity and occupancy.
    const roomsForHotel = (hotel: typeof hotels[number]) => rooms.filter(r =>
      r.confirmed_itinerary_plan_hotel_details_id === hotel.confirmed_itinerary_plan_hotel_details_ID ||
      (!r.confirmed_itinerary_plan_hotel_details_id && hotel.itinerary_plan_hotel_details_ID > 0 &&
        r.itinerary_plan_hotel_details_id === hotel.itinerary_plan_hotel_details_ID &&
        r.itinerary_route_id === hotel.itinerary_route_id && r.group_type === hotel.group_type));
    const legacyCatalogId = (hotel: typeof hotels[number]): number => {
      // Some legacy AxisRooms selections have hotel_id=0 but store the catalogue
      // ID as hotel_code and on their linked confirmed rooms. Require both.
      if (getConfirmedHotelCatalogId(hotel) || text(hotel.hotel_provider).toLowerCase() !== 'axisrooms') return 0;
      const code = text(hotel.hotel_code);
      if (!/^\d+$/.test(code)) return 0;
      const ids = Array.from(new Set(roomsForHotel(hotel).map(r => r.hotel_id)));
      return ids.length === 1 && ids[0] !== null && ids[0] > 0 && String(ids[0]) === code ? ids[0] : 0;
    };
    const catalogIds = Array.from(new Set(hotels.flatMap(h =>
      [getConfirmedHotelCatalogId(h), legacyCatalogId(h)]).filter(id => id > 0)));
    const codes = Array.from(new Set(hotels.flatMap(h => [text(h.hotel_code), text(snapshot(h.selected_price_snapshot).providerHotelCode),
      !text(h.hotel_code) && h.hotel_id ? String(h.hotel_id) : '']).filter(Boolean)));
    const [roomTypes, masters, tboMasters] = await Promise.all([
      roomTypeIds.length ? tx.dvi_hotel_roomtype.findMany({
        where: { room_type_id: { in: roomTypeIds } },
        select: { room_type_id: true, room_type_title: true },
      }) : [],
      catalogIds.length || codes.length ? tx.dvi_hotel.findMany({
        where: { OR: [
          ...(catalogIds.length ? [{ hotel_id: { in: catalogIds } }] : []),
          ...(codes.length ? [{ hotel_code: { in: codes } }, { tbo_hotel_code: { in: codes } },
            { resavenue_hotel_code: { in: codes } }, { axisrooms_property_id: { in: codes } },
            { staah_property_id: { in: codes } }] : []),
        ] },
        select: { hotel_id: true, hotel_name: true, hotel_code: true, tbo_hotel_code: true,
          resavenue_hotel_code: true, axisrooms_property_id: true, staah_property_id: true },
      }) : [],
      codes.length ? tx.tbo_hotel_master.findMany({
        where: { tbo_hotel_code: { in: codes } },
        select: { tbo_hotel_code: true, hotel_name: true },
      }) : [],
    ]);
    const rows: Row[] = hotels.map(hotel => {
      const snap = snapshot(hotel.selected_price_snapshot);
      const date = iso(hotel.itinerary_route_date) || iso(hotel.hotel_check_in_date);
      if (!date) throw new ConflictException('A confirmed hotel is missing its booking date.');
      if (text(hotel.selected_currency) && text(hotel.selected_currency).toUpperCase() !== 'INR') {
        throw new ConflictException('The invoice supports confirmed INR hotel prices only.');
      }
      // Do not divide a legacy stay price across dates or silently double count it.
      // Current selection writes store one route-night amount, including TBO allocations.
      const scope = text(snap.pricingScope).toUpperCase();
      const nights = Number(snap.numberOfNights || 0);
      const checkIn = iso(hotel.hotel_check_in_date), checkOut = iso(hotel.hotel_check_out_date);
      const stayDays = checkIn && checkOut ? (Date.parse(checkOut) - Date.parse(checkIn)) / 86400000 : 0;
      if ((scope !== 'ROUTE_NIGHT' && (nights > 1 || stayDays > 1)) ||
          (scope === 'ROUTE_NIGHT' && Array.isArray(snap.nightlyRates) && snap.nightlyRates.length > 1)) {
        throw new ConflictException('A confirmed stay does not have an unambiguous saved daily price. Verify its nightly allocation before downloading.');
      }
      const matchedRooms = roomsForHotel(hotel);
      if (matchedRooms.some(r => r.room_cancellation_status || r.extra_bed_cancellation_status ||
          r.child_without_bed_cancellation_status || r.child_with_bed_cancellation_status ||
          r.breakfast_cancellation_status || r.lunch_cancellation_status || r.dinner_cancellation_status)) {
        throw new ConflictException('Partially cancelled hotel pricing must be reconciled before downloading an invoice.');
      }

      const provider = text(hotel.hotel_provider || snap.provider).toLowerCase();
      const code = text(snap.providerHotelCode) || text(hotel.hotel_code) || String(hotel.hotel_id || '');
      const byCode = code ? masters.filter(m => (provider === 'tbo' || provider === 'vsr') ? m.tbo_hotel_code === code :
        provider === 'resavenue' ? m.resavenue_hotel_code === code :
        provider === 'axisrooms' ? m.axisrooms_property_id === code :
        provider === 'staah' ? m.staah_property_id === code : provider === 'hobse' && m.hotel_code === code) : [];
      const canonical = masters.find(m => m.hotel_id === getConfirmedHotelCatalogId(hotel));
      const legacy = masters.find(m => m.hotel_id === legacyCatalogId(hotel) &&
        (!text(m.axisrooms_property_id) || text(m.axisrooms_property_id) === code));
      // Avoid choosing an arbitrary name when multiple catalogue records match.
      const master = byCode.length === 1 ? byCode[0] : canonical || (byCode.length === 0 ? legacy : undefined);
      const hotelName = text(snap.hotelName) || text(snap.hotel_name) || text(snap.propertyName) ||
        text(master?.hotel_name) || ((provider === 'tbo' || provider === 'vsr' || !provider)
          ? text(tboMasters.find(m => m.tbo_hotel_code === code)?.hotel_name) : '');
      const roomBreakdown = Array.isArray(snap.roomTypeBreakdown) ? snap.roomTypeBreakdown : [];
      const selections = Array.isArray(snap.roomSelections) ? snap.roomSelections : [];
      const snapshotTypes = Array.from(new Set([
        ...roomBreakdown.map(entry => text(entry?.roomType)),
        ...selections.map(entry => text(entry?.roomType)),
      ].filter(Boolean)));
      const storedTypes = Array.from(new Set(matchedRooms.map(r =>
        text(roomTypes.find(t => t.room_type_id === r.room_type_id)?.room_type_title)).filter(Boolean)));
      const roomType = snapshotTypes.join(' / ') || text(snap.roomType) ||
        storedTypes.join(' / ') || 'Room type unavailable';

      // Requested itinerary meals and legacy room flags do not prove the
      // supplier's selected meal plan. Never claim breakfast is included from them.
      const meal = text(snap.mealPlanCode) || text(snap.mealPlan) || text(snap.meal_plan) || 'UNKNOWN';

      const totalCwb = matchedRooms.reduce((sum, r) => sum + r.child_with_bed_count, 0);
      const totalCnb = matchedRooms.reduce((sum, r) => sum + r.child_without_bed_count, 0);
      let amounts: HotelInvoiceAmounts;
      try { amounts = confirmedHotelInvoiceAmounts(hotel); }
      catch { throw new ConflictException(`Saved hotel pricing on ${dateLabel(date)} does not reconcile.`); }
      return {
        ...amounts, date, hotel: hotelName || `Hotel name unavailable (${code || 'no code'})`,
        room: roomType, ...passengers,
        cwb: count(snap.childWithBedCount, matchedRooms.length ? totalCwb : plan.total_child_with_bed),
        cnb: count(snap.childWithoutBedCount, matchedRooms.length ? totalCnb : plan.total_child_without_bed), meal,
      };
    });
    rows.sort((a, b) => a.date.localeCompare(b.date));
    return { quote: plan.itinerary_quote_ID || String(confirmedId), rows, includesHotels, includesTransport, transportRows, addonSections, ...passengers };
  });
}

export async function generateConfirmedHotelProfitInvoice(
  prisma: PrismaService, confirmedId: number,
): Promise<Buffer> {
  const data = await loadConfirmedHotelProfitInvoiceData(prisma, confirmedId);
  return renderInvoice(data.quote, data.rows, data, data.includesHotels, data.includesTransport ? data.transportRows : undefined, data.addonSections);
}

export const HOTEL_INVOICE_HEADINGS = ['Date', 'Hotel Name', 'Room Type', 'Adults', 'Children', 'CWB', 'CNB', 'Meal Plan', 'Room Price', 'Sale Price', 'Profit'] as const;

export function hotelInvoiceRowCells(row: Row): string[] {
  return [
    dateLabel(row.date), row.hotel, row.room, String(row.adults), String(row.children),
    String(row.cwb), String(row.cnb), formatHotelInvoiceMeal(row.meal, row.mealPaise),
    formatHotelInvoiceMoney(row.roomPaise), formatHotelInvoiceMoney(row.salePaise),
    formatHotelInvoiceMoney(row.profitPaise),
  ];
}

function renderInvoice(quote: string, rows: Row[], passengers: { adults: number; children: number },
  includesHotels: boolean, transportRows: string[][] | undefined, addonSections: AddonInvoiceSection[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const includesTransport = transportRows !== undefined;
    const combined = includesHotels && includesTransport;
    const title = addonSections.length ? 'Itinerary Invoice' : combined ? 'Hotel & Transport Invoice' : includesTransport ? 'Transport Invoice' : 'Hotel Invoice';
    const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 28, bufferPages: true,
      info: { Title: title + ' - Internal',
        Subject: 'Confirmed booking cost and profit' } });
    const chunks: Buffer[] = [];
    doc.on('data', (part: Buffer) => chunks.push(part));
    doc.on('error', reject);
    doc.on('end', () => resolve(Buffer.concat(chunks)));

    const left = 28;
    const tableWidth = 785;
    const limit = doc.page.height - 50;
    let y = 0;
    const pageHeader = () => {
      doc.fillColor('#9F3281').font('Helvetica-Bold').fontSize(20).text('DVi Holidays', left, 28);
      doc.fillColor('#263149').fontSize(17).text(title.toUpperCase(),
        left, 29, { width: tableWidth, align: 'right' });
      doc.font('Helvetica').fontSize(9).fillColor('#566079')
        .text(`Booking / Quote ID: ${quote}`, left, 57, { width: tableWidth - 230 });
      doc.text('CONFIDENTIAL - ADMIN / ACCOUNTS', left, 57, { width: tableWidth, align: 'right' });
      y = 80;
    };
    const ensureSpace = (height: number) => {
      if (y + height > limit) { doc.addPage(); pageHeader(); }
    };
    const renderTable = (title: string, headings: readonly string[], widths: number[],
      cells: string[][], center: number[], right: number[]) => {
      const align = (i: number) => right.includes(i) ? 'right' as const :
        center.includes(i) ? 'center' as const : 'left' as const;
      const headerHeight = title ? 47 : 25;
      const tableHeader = () => {
        if (title) {
          doc.font('Helvetica-Bold').fontSize(12).fillColor('#263149').text(title, left, y, { width: tableWidth });
          y += 22;
        }
        doc.rect(left, y, tableWidth, 25).fill('#75419C');
        let x = left;
        headings.forEach((heading, i) => {
          doc.font('Helvetica-Bold').fontSize(9).fillColor('#FFFFFF')
            .text(heading, x + 5, y + 8, { width: widths[i] - 10, align: align(i) });
          x += widths[i];
        });
        y += 25;
      };
      cells.forEach((row, index) => {
        doc.font('Helvetica').fontSize(9);
        const height = Math.max(30, ...row.map((value, i) =>
          doc.heightOfString(value, { width: widths[i] - 10 }) + 12));
        if (height + headerHeight > limit - 80) throw new Error('An invoice row is too large to render.');
        if (index === 0) { ensureSpace(headerHeight + height); tableHeader(); }
        else if (y + height > limit) { doc.addPage(); pageHeader(); tableHeader(); }
        doc.rect(left, y, tableWidth, height).fill(index % 2 ? '#F7F5FA' : '#FFFFFF');
        let x = left;
        row.forEach((value, i) => {
          doc.font('Helvetica').fontSize(9).fillColor(i === row.length - 1 ? '#19734C' : '#263149')
            .text(value, x + 5, y + 6, { width: widths[i] - 10, align: align(i) });
          x += widths[i];
        });
        y += height;
        doc.moveTo(left, y).lineTo(left + tableWidth, y).strokeColor('#E1DDE8').lineWidth(0.5).stroke();
      });
    };
    pageHeader();
    if (includesHotels) {
      renderTable(combined || addonSections.length ? 'Hotel' : '', HOTEL_INVOICE_HEADINGS,
        [66, 124, 105, 43, 52, 35, 35, 103, 80, 80, 62],
        rows.length ? rows.map(hotelInvoiceRowCells) : [[
          'Unavailable', 'Confirmed hotel pricing unavailable', 'Unavailable', String(passengers.adults),
          String(passengers.children), '-', '-', 'UNKNOWN', 'N/A', 'N/A', 'N/A',
        ]], [3, 4, 5, 6], [8, 9, 10]);
      if (!rows.length) {
        ensureSpace(45);
        y += 12;
        const warning = 'INCOMPLETE HISTORICAL HOTEL RECORD - NOT VERIFIED FOR ACCOUNTING.';
        doc.font('Helvetica-Bold').fontSize(10).fillColor('#566079').text(warning, left, y, { width: tableWidth });
        y += 18;
      }
    }
    if (includesTransport) {
      if (combined) y += 20;
      renderTable(combined || addonSections.length ? 'Transport' : '', TRANSPORT_INVOICE_HEADINGS, [100, 88, 86, 88, 88, 56, 49, 80, 78, 72],
        transportRows.length ? transportRows : [['N/A', 'Confirmed transport pricing unavailable', 'N/A', 'N/A', 'N/A', 'N/A', 'N/A', 'N/A', 'N/A', 'N/A']],
        [6], [5, 7, 8, 9]);
    }
    for (const section of addonSections) {
      y += 20;
      renderTable(section.title, section.headings, section.widths, section.rows, section.center, section.right);
    }
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      doc.font('Helvetica').fontSize(8).fillColor('#566079')
        .text(`Page ${i + 1} of ${range.count}`, left, doc.page.height - 43, { width: tableWidth, align: 'right', lineBreak: false });
    }
    doc.end();
  });
}
