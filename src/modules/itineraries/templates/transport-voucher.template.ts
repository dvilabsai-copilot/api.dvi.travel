import { TransportVoucherDetails } from '../dto/transport-voucher-details.dto';
import { TRANSPORT_VOUCHER_STYLES } from './transport-voucher.styles';

type TransportVoucherRenderAssets = {
  agentBranded?: boolean;
  agentAddress?: string;
  logoDataUri?: string | null;
  vehicleImageDataUri?: string | null;
  qrDataUri?: string | null;
};

function decodeHtmlEntities(value: unknown): string {
  return String(value ?? '')
    .replace(/&amp;/g, '&')
    .replace(/&nbsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#039;|&apos;/g, "'")
    .replace(/&ndash;/g, '-')
    .replace(/&mdash;/g, '-');
}

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function safeText(value: unknown): string {
  return escapeHtml(decodeHtmlEntities(value));
}

function truncateWithEllipsis(value: unknown, maxLength: number): string {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '--';
  return text.length > maxLength ? `${text.slice(0, Math.max(0, maxLength - 3)).trim()}...` : text;
}

function renderDetailRow(label: string, value: unknown): string {
  return `
    <div class="detail-row">
      <span class="detail-label">${safeText(label)}</span>
      <span class="detail-colon">:</span>
      <span class="detail-value">${safeText(value || '--')}</span>
    </div>
  `;
}

function renderFlightSection(
  label: string,
  flight: TransportVoucherDetails['flight']['arrival'],
): string {
  const mode = flight.mode || 'flight';

  const isProvided = (value: unknown): boolean => {
    const text = String(value ?? '').trim();

    return Boolean(
      text &&
      !['not provided', '--', 'n/a'].includes(
        text.toLowerCase(),
      ),
    );
  };

  const modeLabel =
    mode === 'train'
      ? 'Train'
      : mode === 'other'
        ? 'Travel'
        : 'Flight';

  const heading = `${label} ${modeLabel}`;

const notProvided = ![
  flight.airline,
  flight.flightNo,
  flight.from,
  flight.to,
  flight.rawText,
  ...(flight.mode && (
    flight.date !== '--' ||
    flight.time !== 'Not Provided'
  ) ? [
    flight.date,
    flight.time,
  ] : []),
].some(isProvided);

  const serviceLine = [
    flight.airline,
    flight.flightNo,
  ]
    .filter(isProvided)
    .join(' | ');

  const routeLine = [
    flight.from,
    flight.to,
  ]
    .filter(isProvided)
    .join(' → ');

  const dateTimeLine = [
    flight.date,
    flight.time,
  ]
    .filter(isProvided)
    .join(' | ');

  const notesLine =
    isProvided(flight.rawText)
      ? String(flight.rawText)
      : '';

  const lines = [
    serviceLine,
    routeLine,
    dateTimeLine,
    notesLine,
  ].filter(Boolean);

  const content = notProvided
    ? `
      <div class="flight-line muted">
        ${safeText(modeLabel)} details not provided
      </div>
    `
    : lines
        .map(
          (line) => `
            <div
              class="flight-line"
              style="
                white-space: normal;
                overflow-wrap: anywhere;
                max-height: none;
                overflow: visible;
              "
            >
              ${safeText(line)}
            </div>
          `,
        )
        .join('');

  return `
    <div class="flight-box">
      <div class="flight-title">
        ${safeText(heading)}
      </div>

      ${content}
    </div>
  `;
}

export function renderTransportVoucherHtml(
  data: TransportVoucherDetails,
  assets: TransportVoucherRenderAssets = {},
): string {
  const brandTitle =
    String(
      data.company.name ||
        'DVI Holidays',
    ).trim() ||
    'DVI Holidays';

  const brandTagline =
    String(
      data.company.tagline ||
        '',
    ).trim();

  const companyPhone =
    String(
      data.company.phone ||
        '',
    ).trim();

  const companyEmail =
    String(
      data.company.email ||
        '',
    ).trim();

  const companyWebsite =
    String(
      data.company.website ||
        '',
    ).trim();
  const vehicleType = truncateWithEllipsis(data.vehicle.type || 'Vehicle', 44);
  const vehicles = Array.isArray(data.vehicles) && data.vehicles.length
    ? data.vehicles
    : [data.vehicle].filter(Boolean);
  const visibleVehicles = vehicles.slice(0, 2);
const extraVehicleCount = Math.max(0, vehicles.length - visibleVehicles.length);

const tableRows = data.days
    .map((day) => `
      <tr>
        <td>
          <div class="day-badge">
            <span class="day-label">DAY</span>
            <span class="day-number">${safeText(day.dayNo)}</span>
          </div>
        </td>
        <td class="date-cell">
          <strong>${safeText(day.date)}</strong>
          <span>(${safeText(day.weekday)})</span>
        </td>
        <td><div class="route-text">${safeText(day.routeAndPlaces || '--')}</div></td>
        <td><div class="route-text">${safeText(day.travelRoute || '--')}</div></td>
        <td class="time-cell">${safeText(day.startTime || '--')}</td>
        <td class="time-cell">${safeText(day.endTime || '--')}</td>
      </tr>
    `)
    .join('');

  const renderFooterList = (items: string[]) =>
    items
      .map((item) => `<li>${safeText(item)}</li>`)
      .join('');

const renderVehicleCard = (
  vehicle: TransportVoucherDetails['vehicles'][number],
) => {
  const baseType = String(
    vehicle.type || 'Vehicle',
  ).trim();

  const acValue = String(
    vehicle.ac || '',
  ).trim().toLowerCase();

  const hasAc = [
    'yes',
    'ac',
    'true',
    '1',
    'a/c',
  ].includes(acValue);

  const alreadyHasAc =
    /\b(?:ac|a\/c)\b/i.test(baseType);

  const displayType =
    hasAc && !alreadyHasAc
      ? `${baseType} AC`
      : baseType;

  return `
    <div class="vehicle-row vehicle-row-compact">

      <div class="vehicle-inline-item">
        <span class="vehicle-inline-label">Vehicle</span>
        <strong>${safeText(displayType)}</strong>
      </div>

      <div class="vehicle-inline-item">
        <span class="vehicle-inline-label">Seating</span>
        <strong>${safeText(vehicle.seatingCapacity || '--')}</strong>
      </div>

      <div class="vehicle-inline-item">
        <span class="vehicle-inline-label">Luggage</span>
        <strong>${safeText(vehicle.luggageSpace || '--')}</strong>
      </div>

      <div class="vehicle-inline-item">
        <span class="vehicle-inline-label">Insurance</span>
        <strong>${safeText(vehicle.insurance || '--')}</strong>
      </div>

      ${
        vehicle.vendorName ||
        (vehicle.qty && vehicle.qty > 1)
          ? `
            <div class="vehicle-inline-extra">
              ${
                vehicle.vendorName
                  ? `<span>Vendor: ${safeText(vehicle.vendorName)}</span>`
                  : ''
              }
              ${
                vehicle.qty && vehicle.qty > 1
                  ? `<span>Qty: ${safeText(vehicle.qty)}</span>`
                  : ''
              }
            </div>
          `
          : ''
      }

    </div>
  `;
};

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Transport Voucher - ${safeText(brandTitle)}</title>
 <style>
  ${TRANSPORT_VOUCHER_STYLES}

  .voucher-page .info-grid {
    height: auto !important;
    max-height: none !important;
    overflow: visible !important;
  }

  .route-details-card {
    height: auto !important;
    max-height: none !important;
    overflow: visible !important;
    min-width: 0;
  }

/* PREMIUM COMPACT ROUTE DESIGN */

.route-details-card .section-heading {
  margin-bottom: 2mm !important;
}

.route-premium {
  display: flex;
  flex-direction: column;
  gap: 1.5mm;
  min-width: 0;
}

/* ARRIVAL AND DEPARTURE */

.route-endpoint {
  display: flex;
  align-items: flex-start;
  gap: 1.5mm;
  min-width: 0;
  break-inside: avoid;
}

.route-endpoint-icon {
  width: 5mm;
  height: 5mm;
  flex: 0 0 5mm;

  display: flex;
  align-items: center;
  justify-content: center;

  border-radius: 50%;
}

.route-endpoint-icon svg {
  width: 3mm;
  height: 3mm;
}

.route-endpoint-copy {
  flex: 1;
  min-width: 0;
}

.route-endpoint-label {
  font-size: 8.5px;
  font-weight: 800;
  line-height: 1.2;
  margin-bottom: 0.5mm;
}

.route-endpoint-location {
  font-size: 10px;
  font-weight: 800;
  line-height: 1.3;
  color: #10094f;

  white-space: normal;
  overflow-wrap: anywhere;
}

.route-arrival .route-endpoint-icon {
  background: #eaf7ee;
  color: #15803d;
}

.route-arrival .route-endpoint-label {
  color: #15803d;
}

.route-departure .route-endpoint-icon {
  background: #fff0f0;
  color: #dc2626;
}

.route-departure .route-endpoint-label {
  color: #dc2626;
}

/* COMPACT OVERNIGHT LOCATION CARDS */

.route-stay-flow {
  display: flex;
  flex-wrap: wrap;
  align-items: center;

  gap: 1mm;
  padding: 1.4mm;

  border: 1px solid #e8e1fa;
  border-radius: 1.8mm;

  background: #f7f5ff;

  min-width: 0;
  overflow: visible;
}

.route-stay-item {
  display: inline-flex;
  align-items: center;
  gap: 1mm;
  max-width: 100%;
  min-width: 0;
  break-inside: avoid;
}

.route-stay-chip {
  display: flex;
  flex-direction: column;

  gap: 0.6mm;
  padding: 1mm 1.5mm;

  background: #ffffff;
  border: 1px solid #e0d9fa;
  border-radius: 1.2mm;

  min-width: 0;
  max-width: 100%;
}

.route-stay-name {
  font-size: 9px;
  font-weight: 800;
  line-height: 1.2;
  color: #10094f;

  white-space: normal;
  overflow-wrap: anywhere;
}

.route-stay-date {
  font-size: 7.8px;
  font-weight: 600;
  line-height: 1.2;
  color: #6955a3;

  white-space: normal;
}

.route-stay-arrow {
  flex-shrink: 0;
  color: #8975c7;
  font-size: 10px;
  font-weight: 700;
}

.route-premium-empty {
  font-size: 8.5px;
  color: #625d78;
  padding: 0.5mm;
}
.route-endpoint-time {
  font-size: 9px;
  font-weight: 600;
  color: #625d78;
  line-height: 1.3;
  margin-top: 0.6mm;
}

.route-endpoint-divider {
  height: 1px;
  background: #e5dff7;
  margin: 0.8mm 0;
}

</style>
</head>
<body>
  <div class="voucher-page">
<header class="voucher-header">
  <div class="brand-block">
    <div class="logo-area">
      ${
        assets.logoDataUri
          ? `<img src="${assets.logoDataUri}" alt="${assets.agentBranded ? safeText(brandTitle) : 'DVI Holidays'} Logo">`
          : assets.agentBranded
            ? `<div class="dvi-logo-fallback">${safeText(brandTitle)}</div>`
            : `
            <div class="dvi-logo-fallback">
              <div class="dvi-mark">DVI</div>
              <div class="dvi-sub">holidays</div>
            </div>
          `
      }
    </div>
   <div class="brand-address">
  <div class="brand-address-name">
    ${assets.agentBranded ? safeText(brandTitle) : 'DoView Holidays India Pvt. Ltd.'}
  </div>

  <div class="brand-address-line">
    ${safeText(assets.agentBranded ? assets.agentAddress || '' : process.env.DVI_VOUCHER_ADDRESS || '')}
  </div>
</div>
      </div>

<div class="voucher-meta voucher-center-block">

  <div class="voucher-title voucher-title-pill">
    TRANSPORT VOUCHER
  </div>

  <div class="voucher-booking-id">
    ${safeText(data.voucher.title || '--')}
  </div>

  <div class="voucher-travel-dates">
    ${safeText(data.voucher.dateRange || '--')}
  </div>

</div>

 <div class="voucher-travel-art">

  <svg
    viewBox="0 0 180 120"
    xmlns="http://www.w3.org/2000/svg"
    aria-hidden="true"
  >

    <circle cx="105" cy="43" r="39" fill="#f0ecff"/>

    <circle cx="135" cy="24" r="10" fill="#d5c8ff"/>

    <path
      d="M5 77 L45 28 L82 69 L116 31 L175 80 Z"
      fill="#e1dbfa"
    />

    <path
      d="M0 85 L43 54 L83 82 L134 50 L180 85 Z"
      fill="#c5b9ef"
    />

    <path
      d="M12 106 Q90 78 172 108"
      fill="none"
      stroke="#c1b5e8"
      stroke-width="2"
      stroke-dasharray="5 5"
    />

    <g
      transform="translate(32 51)"
      stroke="#30206e"
      stroke-width="1.8"
      stroke-linejoin="round"
    >

      <path
        d="M4 26 L17 20 L28 6 Q30 3 37 3
           L61 3 Q66 3 70 9 L82 22
           L96 25 L100 32 L100 44
           L2 44 L2 32 Z"
        fill="#4930c8"
      />

      <path
        d="M21 20 L32 7 L46 7 L46 20 Z"
        fill="#eeebff"
      />

      <path
        d="M50 7 L61 7 L74 20 L50 20 Z"
        fill="#eeebff"
      />

      <path
        d="M4 31 L15 31 M88 30 L98 30"
        stroke="#ffffff"
        stroke-width="3"
      />

      <circle cx="22" cy="44" r="9" fill="#211b40"/>
      <circle cx="22" cy="44" r="4" fill="#c6c2d9"/>

      <circle cx="80" cy="44" r="9" fill="#211b40"/>
      <circle cx="80" cy="44" r="4" fill="#c6c2d9"/>

    </g>

  </svg>

  <div class="voucher-art-caption">
    Your journey, our care.
  </div>

</div>
      <div class="contact-row">
        ${
          companyPhone
            ? `<span class="contact-item">&#9742; ${safeText(companyPhone)}</span>`
            : ''
        }
        ${
          companyEmail
            ? `<span class="contact-item">&#9993; ${safeText(companyEmail)}</span>`
            : ''
        }
        ${
          companyWebsite
            ? `<span class="contact-item">&#127760; ${safeText(companyWebsite)}</span>`
            : ''
        }
      </div>
    </header>

<section class="info-grid">

  <div class="info-card">
    <div class="section-heading">Guest Details</div>

    ${renderDetailRow('Guest Name', truncateWithEllipsis(data.guest.name, 72))}
    ${renderDetailRow('No. of Pax', truncateWithEllipsis(data.guest.pax, 40))}
    ${renderDetailRow('Contact Number', truncateWithEllipsis(data.guest.contactNo, 50))}
    ${renderDetailRow('Email ID', truncateWithEllipsis(data.guest.email, 50))}
  </div>

<div class="info-card route-details-card">

  <div class="section-heading">
    Route Details
  </div>

  <div class="route-premium">

    <!-- ARRIVAL -->

    <div class="route-endpoint route-arrival">

      <div class="route-endpoint-icon">
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="M20 10c0 5-8 11-8 11S4 15 4 10a8 8 0 1 1 16 0Z"/>
          <circle cx="12" cy="10" r="2.5"/>
        </svg>
      </div>

      <div class="route-endpoint-copy">

        <div class="route-endpoint-label">
          Arrival
        </div>

      <div class="route-endpoint-location">
  ${safeText(data.guest.pickupLocation || 'To be advised')}
</div>

<div class="route-endpoint-time">
  ${safeText(data.trip.checkInDate)}
  |
  ${safeText(data.trip.arrivalTime || 'Not Provided')}
</div>

      </div>

    </div>

    <div class="route-endpoint-divider"></div>

    <!-- DEPARTURE -->

    <div class="route-endpoint route-departure">

      <div class="route-endpoint-icon">
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="M5 21V4"/>
          <path d="M5 4c5-4 9 4 15 0v11c-6 4-10-4-15 0"/>
        </svg>
      </div>

      <div class="route-endpoint-copy">

        <div class="route-endpoint-label">
          Departure
        </div>

      <div class="route-endpoint-location">
  ${safeText(data.guest.dropLocation || 'To be advised')}
</div>

<div class="route-endpoint-time">
  ${safeText(data.trip.checkOutDate)}
  |
  ${safeText(data.trip.departureTime || 'Not Provided')}
</div>

      </div>

    </div>

  </div>

</div>

 <div class="info-card flight-card">

  <div class="section-heading">
    ${
      (data.flight.arrival.mode || 'flight') === 'train' &&
      (data.flight.departure.mode || 'flight') === 'train'
        ? 'Train Details'
        : (data.flight.arrival.mode || 'flight') === 'flight' &&
          (data.flight.departure.mode || 'flight') === 'flight'
          ? 'Flight Details'
          : 'Travel Details'
    }
  </div>

  <div class="flight-stack">
    ${
      renderFlightSection(
        'Arrival',
        data.flight.arrival,
      )
    }

    ${
      renderFlightSection(
        'Departure',
        data.flight.departure,
      )
    }
  </div>

</div>
    </section>

    <section class="vehicle-section">
      <div class="section-heading vehicle-heading">Vehicle Details</div>
      <div class="vehicle-list">
        ${visibleVehicles.map(renderVehicleCard).join('')}
      </div>
      ${extraVehicleCount > 0 ? `<div class="vehicle-extra-note">+${safeText(extraVehicleCount)} more vehicle confirmed</div>` : ''}
   </section>



<section class="itinerary-section">
  <div class="itinerary-title">Day-wise Transport Itinerary</div>
      <div class="itinerary-table-wrap">
        <table class="itinerary-table">
          <colgroup>
            <col style="width: 9%">
            <col style="width: 13%">
            <col style="width: 35%">
            <col style="width: 25%">
            <col style="width: 10%">
            <col style="width: 8%">
          </colgroup>
          <thead>
            <tr>
              <th>Day</th>
              <th>Date</th>
              <th>Route &amp; Places to Visit</th>
              <th>Travel Route</th>
              <th>Start Time</th>
              <th>End Time</th>
            </tr>
          </thead>
          <tbody>
            ${tableRows}
          </tbody>
        </table>
      </div>
    </section>

    <section class="footer-grid">
      <div class="footer-card footer-inclusions">
        <div class="footer-title">&#10003; Inclusions</div>
        <ul class="footer-list">${renderFooterList(data.footer.inclusions || [])}</ul>
      </div>
      <div class="footer-card footer-notes">
        <div class="footer-title">&#9432; Important Notes</div>
        <ul class="footer-list">${renderFooterList(data.footer.notes || [])}</ul>
      </div>
      <div class="footer-card footer-emergency">
        <div class="footer-title">&#9742; Emergency Contact</div>
        <ul class="footer-list">
          <li>${safeText(`Customer Support: ${data.footer.emergencyPhone || '--'}`)}</li>
          <li>${safeText(`Email: ${data.footer.emergencyEmail || '--'}`)}</li>
          ${(data.footer.stateContacts || []).map(contact => `
            <li><strong>${safeText(contact.stateName)}</strong></li>
            <li>${safeText(`On Ground Support: ${contact.onGroundSupportNumber || 'Not configured'}`)}</li>
            <li>${safeText(`Escalation Call Number: ${contact.escalationCallNumber || 'Not configured'}`)}</li>
          `).join('')}
          ${!data.footer.stateContacts?.length ? '<li>State support contacts unavailable</li>' : ''}
        </ul>
      </div>
    </section>

    <section class="cancellation-section">
      <div class="section-heading">
        Cancellation Policy
      </div>

      ${
        data.footer.cancellationPolicy?.length
          ? `
            <ul class="cancellation-list">
              ${renderFooterList(data.footer.cancellationPolicy)}
            </ul>
          `
          : `
            <div class="cancellation-description">
              Please contact customer support for the applicable
              cancellation terms for this booking.
            </div>
          `
      }
    </section>

    <div class="thank-you">Thank you for choosing ${safeText(brandTitle)}. We wish you a safe &amp; memorable journey!</div>
  </div>
</body>
</html>`;
}