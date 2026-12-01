import type { OfflineHotelBookingDetailsDto, OfflineVoucherStayDto } from '../dto/offline-hotel-booking.dto';
import { offlineHotelVoucherPresentation, type OfflineHotelVoucherContext } from '../services/offline-hotel-voucher-context';
import { offlineHotelBookingStatusLabels } from '../utils/offline-hotel-booking-status';
import { dailyVoucherRows, type VoucherMealPlans } from '../utils/offline-hotel-voucher-daily.util';

const escapeHtml = (value: string | number) => String(value).replace(/[&<>"']/g, (character) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character],
);
const dateFormat = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const moneyFormat = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });
const date = (value: string) => dateFormat.format(new Date(value));
const shortDateFormat = new Intl.DateTimeFormat('en-GB', { day: '2-digit', month: 'short', year: '2-digit', timeZone: 'UTC' });
const shortDate = (value: string) => shortDateFormat.format(new Date(value));
const money = (paise: number) => moneyFormat.format(paise / 100);

export function renderOfflineHotelVoucher(
  context: OfflineHotelVoucherContext,
  stay: OfflineVoucherStayDto,
  details: OfflineHotelBookingDetailsDto,
  { confirmationUrl, hotelAddress, mealPlans }: { confirmationUrl?: string; hotelAddress?: string; mealPlans?: VoucherMealPlans },
) {
  const { quote, customerName } = context;
  const { siteTitle, logoUrl, travelExpert, guestName, greeting, welcome, introduction } =
    offlineHotelVoucherPresentation(context, details, hotelAddress);
  const status = offlineHotelBookingStatusLabels[details.status];
  const title = `Hotel Voucher - ${status}`;
  const linkLabel = details.status === 'pending' ? 'Confirm Book' : 'View Voucher';
  // DVI SCRUM-466 daily offline hotel voucher
  const roomHeaders = ['Date', 'Room category', 'Meal plan', 'Room qty', 'No. of nights', 'Rate per night', 'Extra bed qty', 'Extra bed price', 'Child no bed qty', 'Child no bed price', 'Total cost'];
  const daily = dailyVoucherRows(stay, details.rooms);
  const rooms = daily.rows.map(({ night, room, paise }) => [
    shortDate(night), room.category, mealPlans?.get(night) || 'Not recorded', room.quantity, 1,
    moneyFormat.format(room.rate), room.extraBeds, moneyFormat.format(room.extraBedRate),
    room.childrenWithoutBed, moneyFormat.format(room.childWithoutBedRate), money(paise),
  ]);
  const payableLabel = daily.complete ? 'Total payable (recorded rates)' : 'Recorded subtotal (incomplete nights)';
  const payable = rooms.length ? money(daily.totalPaise) : 'Not recorded';
  const dailyBreakdown = daily.dailyTotals.map(({ night, paise }) => shortDate(night) + ': ' + money(paise)).join(' + ');
  const payableRows = [
    [daily.complete ? 'Total payable to hotel (' + stay.hotelName + ')' : 'Recorded charges for hotel (' + stay.hotelName + ')', (dailyBreakdown ? dailyBreakdown + ' = ' : '') + payable],
    [payableLabel, payable],
  ];
  // DVI SCRUM-466 compact room table and GST billing details
  const gstRows = [
    ["Name of the Legal Entity","DOVIEW HOLIDAYS INDIA PRIVATE LIMITED"],
    ["Bill To Address","NO.51, FIRST FLOOR VIJAYA NAGAR,  DHEERAN NAGAR EXTENSION, Trichy-620009"],
    ["PAN No. of the Legal Entity","AAECD6965A"],
    ["GSTN No of Bill to Address","33AAECD6965A1ZW"],
  ];
  const policies = details.cancellationPolicies.map((policy) => [date(policy.beforeDate), `${policy.percentage}%`]);
  const fields = [
    // DVI SCRUM-466 hotel contact and voucher occupancy
    ['Booking ID', quote], ['Guest Name', guestName], ['Occupancy', context.occupancy],
    ['Hotel', stay.hotelName], ['Hotel Address', hotelAddress],
    ['Check-in', date(stay.checkIn)], ['Check-out', date(stay.checkOut)], ['Status', status],
    ['Confirmed by', details.confirmedBy], ['Hotel phone', details.phone],
  ].filter((entry): entry is [string, string] => Boolean(entry[1]));
  const expertFields: Array<[string, string]> = [
    ['Travel Expert contact', [travelExpert.name, travelExpert.phone].filter(Boolean).join(' - ')],
    ['Travel Expert Email', travelExpert.email ?? ''],
  ];
  const expertContact = expertFields.filter(([, value]) => value);
  const table = (headings: string[], rows: Array<Array<string | number>>, centerHeading = false) => rows.length
    ? `<table style="width:100%;border-collapse:collapse;font-size:13px"><thead><tr>${centerHeading
        ? `<th scope="colgroup" colspan="${headings.length}" style="text-align:center;background:#f3e9fc;padding:8px;border:1px solid #e6dfee">${escapeHtml(headings[0])}</th>`
        : headings.map((value) =>
          `<th scope="col" style="text-align:left;background:#f3e9fc;padding:8px;border:1px solid #e6dfee">${escapeHtml(value)}</th>`,
        ).join('')}</tr></thead><tbody>${rows.map((row) => `<tr>${row.map((value) =>
        `<td style="padding:8px;border:1px solid #e6dfee;white-space:pre-line">${escapeHtml(value)}</td>`,
      ).join('')}</tr>`).join('')}</tbody></table>`
    : '<p style="color:#5c5569">No details recorded.</p>';
  const roomTable = (headings: string[], rows: Array<Array<string | number>>) => {
    if (!rows.length) return table(headings, rows);
    const widths = [70, 0, 40, 32, 42, 72, 38, 64, 42, 64, 80];
    const colStyle = (index: number) => widths[index] ? 'width:' + widths[index] + 'px;' : '';
    const alignment = (index: number) => index === 1 ? 'left' : [5, 7, 9, 10].includes(index) ? 'right' : 'center';
    const wrap = (index: number) => index === 1 || index === 2 ? 'overflow-wrap:break-word;' : 'white-space:nowrap;';
    const border = 'border:1px solid #e6dfee;';
    const columns = widths.map((width) => '<col' + (width ? ' style="width:' + width + 'px"' : '') + '>').join('');
    const headingCells = headings.map((value, index) =>
      '<th scope="col" style="' + colStyle(index) + border + 'padding:6px 4px;background:#f3e9fc;text-align:' + alignment(index) + ';vertical-align:middle;font-size:11px;line-height:1.25;overflow-wrap:normal">' + escapeHtml(value) + '</th>',
    ).join('');
    const bodyRows = rows.map((row) => '<tr>' + row.map((value, index) =>
      '<td style="' + colStyle(index) + border + 'padding:7px 4px;text-align:' + alignment(index) + ';vertical-align:middle;font-size:12px;line-height:1.3;' + wrap(index) + (index === 10 ? 'font-weight:700;color:#166534;' : '') + '">' + escapeHtml(value) + '</td>',
    ).join('') + '</tr>').join('');
    return '<div style="width:100%;overflow-x:auto"><table aria-label="Daily room category details" style="width:100%;min-width:780px;table-layout:auto;border-collapse:collapse;font-size:12px"><colgroup>' + columns + '</colgroup><thead><tr>' + headingCells + '</tr></thead><tbody>' + bodyRows + '</tbody></table></div>';
  };
  const policyHeaders = ['Before date', 'Cancellation charge'];
  const subject = `${siteTitle} - Hotel Voucher of Itinerary #${quote}${customerName ? ` (${customerName})` : ''}`
    .replace(/[\r\n]+/g, ' ');
  return {
    subject,
    text: [
      title, '', greeting, welcome, introduction, '',
      ...fields.map(([label, value]) => `${label}: ${value}`),
      ...(confirmationUrl ? ['', linkLabel + ': ' + confirmationUrl,
        travelExpert.email ? 'For payment or billing questions, please contact the Travel Expert listed below.'
          : 'For payment or billing questions, please reply to this email.'] : []),
      ...expertContact.map(([label, value]) => `${label}: ${value}`),
      '', 'Room category details', ...rooms.map((row) => roomHeaders.map((label, i) => `${label}: ${row[i]}`).join(' · ')),
      ...payableRows.map(([label, value]) => label + ': ' + value),
      '', 'GST Details (Bill to be raised as per below details)', ...gstRows.map(([label, value]) => label + ': ' + value),
      '', 'Cancellation policy', ...policies.map((row) => row.join(' · ')), '', 'DVi Travel',
    ].join('\n'),
    html: `<!doctype html><html lang="en"><meta charset="utf-8"><body style="margin:0;background:#f8f2fd;color:#1e1632;font:14px Arial,sans-serif">
      <main style="box-sizing:border-box;max-width:1220px;margin:16px auto;background:white;border:1px solid #e6dfee;padding:24px">
      ${logoUrl ? `<img src="${escapeHtml(logoUrl)}" alt="${escapeHtml(siteTitle)} logo" width="64" style="display:block;width:64px;max-width:100%;height:auto;border:0">`
        : `<p style="margin:0;color:#5f129e;font-weight:bold">${escapeHtml(siteTitle)}</p>`}
      <h1 style="margin:12px 0 16px;font-size:24px;color:#d61818">${title}</h1>
      <p style="margin:0 0 10px;color:#001255">${escapeHtml(greeting)}</p>
      <p style="margin:0 0 10px;color:#001255">${welcome}</p>
      <p style="margin:0 0 16px;color:#001255">${introduction}</p>
      ${table(['Booking details', ''], fields, true)}
      ${confirmationUrl ? `<p><a href="${escapeHtml(confirmationUrl)}">${linkLabel}</a>.
        ${travelExpert.email ? 'For payment or billing questions, please contact the Travel Expert listed below.'
          : 'For payment or billing questions, please reply to this email.'}</p>` : ''}
      ${expertContact.length ? `<h2 style="color:#5f129e;font-size:16px">Travel Expert</h2>${table(['Contact details', ''], expertContact)}` : ''}
      <h2 style="color:#5f129e;font-size:16px">Room Category Details</h2>${roomTable(roomHeaders, rooms)}
      <h2 style="color:#5f129e;font-size:16px">Hotel Payable Summary</h2>${table(['Description', 'Amount (INR)'], payableRows)}
      <h2 style="color:#5f129e;font-size:16px">GST Details (Bill to be raised as per below details)</h2>${table(['Billing details', 'Information'], gstRows)}
      <h2 style="color:#5f129e;font-size:16px">Cancellation Policy</h2>${table(policyHeaders, policies)}
      </main></body></html>`,
  };
}
