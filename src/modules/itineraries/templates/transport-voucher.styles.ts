export const TRANSPORT_VOUCHER_STYLES = `
  @page {
    size: A4;
    margin: 0;
  }

  :root {
    --primary: #3515d6;
    --primary-dark: #08005d;
    --border: #e4ddff;
    --soft: #faf9ff;
    --muted: #5f5a91;
    --success: #20a85a;
    --danger: #e53935;
  }

  * {
    box-sizing: border-box;
  }

  html, body {
    margin: 0;
    padding: 0;
    background: #fff;
    font-family: Arial, Helvetica, sans-serif;
    color: #08005d;
  }

  .voucher-page {
    width: 210mm;
    height: 297mm;
    padding: 5mm;
    box-sizing: border-box;
    background: #fff;
    overflow: hidden;
    display: grid;
    grid-template-rows: 36mm 17mm 56mm 46mm 77mm 34mm 5mm;
    row-gap: 0.45mm;
  }

  .voucher-header {
    height: 36mm;
    min-height: 0;
    border: 1px solid var(--border);
    border-radius: 3mm;
    padding: 3mm 4mm;
    display: grid;
    grid-template-columns: minmax(0, 1fr) 62mm 24mm;
    grid-template-rows: 1fr auto;
    column-gap: 4mm;
    background: linear-gradient(180deg, #ffffff 0%, #fbfaff 100%);
    box-shadow: 0 2px 8px rgba(53, 21, 214, 0.06);
  }

  .brand-block {
    display: flex;
    align-items: center;
    gap: 5mm;
    min-width: 0;
    overflow: hidden;
  }

  .brand-text {
    min-width: 0;
    flex: 1 1 auto;
    overflow: hidden;
  }

  .logo-area {
    width: 30mm;
    height: 20mm;
    display: flex;
    align-items: center;
    justify-content: center;
    flex: 0 0 auto;
  }

  .logo-area img {
    width: 100%;
    height: 100%;
    max-width: 100%;
    max-height: 100%;
    object-fit: contain;
    object-position: center;
    display: block;
  }

  .dvi-logo-fallback {
    width: 100%;
    height: 100%;
    border-radius: 2mm;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    background: linear-gradient(135deg, #ffffff 0%, #f3efff 100%);
    border: 1px solid var(--border);
  }

  .dvi-mark {
    font-size: 13px;
    letter-spacing: 0.2em;
    font-weight: 800;
    color: var(--primary);
    line-height: 1;
  }

  .dvi-sub {
    margin-top: 2mm;
    font-size: 8px;
    text-transform: lowercase;
    font-weight: 700;
    color: var(--primary-dark);
  }

  .brand-title {
    font-size: 25px;
    line-height: 1.02;
    font-weight: 900;
    color: var(--primary-dark);

    /*
      DVI's short title remains visually the same.

      Longer Agent company names can wrap to two lines
      instead of expanding the CSS grid and pushing the
      Transport Voucher / QR block outside the A4 page.
    */
    white-space: normal;
    overflow-wrap: break-word;
    word-break: normal;

    max-width: 100%;
    max-height: 46px;
    overflow: hidden;
  }

  .brand-tagline {
    margin-top: 2mm;
    font-size: 13px;
    font-weight: 600;
    color: var(--primary-dark);
  }

  .voucher-meta {
    align-self: start;
    min-width: 0;
    width: 100%;
    overflow: hidden;
  }

  .voucher-title {
    background: var(--primary);
    color: #fff;
    font-size: 15px;
    line-height: 1;
    font-weight: 800;
    padding: 2.8mm 4mm;
    border-radius: 1.5mm;
    text-align: center;
    margin-bottom: 3mm;
    white-space: nowrap;
  }

  .meta-row {
    display: grid;
    grid-template-columns: 22mm 1fr;
    font-size: 9.5px;
    margin-bottom: 1.5mm;
    color: var(--primary-dark);
    column-gap: 2mm;
  }

  .meta-row span {
    font-weight: 700;
  }

  .meta-row b {
    font-weight: 800;
    word-break: break-word;
  }

  .qr-box {
    min-width: 0;
    width: 100%;
    overflow: hidden;
    border: 1px solid var(--border);
    border-radius: 2mm;
    height: 26mm;
    text-align: center;
    font-size: 7px;
    padding: 1mm;
    display: flex;
    flex-direction: column;
    justify-content: center;
    background: rgba(255, 255, 255, 0.96);
  }

  .qr-image {
    width: 19mm;
    height: 19mm;
    margin: 0 auto 1mm;
    object-fit: contain;
  }

  .qr-placeholder {
    width: 19mm;
    height: 19mm;
    margin: 0 auto 1mm;
    border: 1px solid var(--border);
    border-radius: 1.5mm;
    background:
      radial-gradient(circle at 25% 25%, #111 0 1.2px, transparent 1.3px),
      radial-gradient(circle at 60% 45%, #111 0 1px, transparent 1.1px),
      radial-gradient(circle at 40% 70%, #111 0 1px, transparent 1.1px),
      #fff;
    background-size: 4px 4px;
  }

  .qr-caption {
    font-size: 8px;
    font-weight: 700;
    color: var(--primary-dark);
  }

  .contact-row {
    grid-column: 1 / 4;
    margin-top: 1.5mm;
    display: flex;
    gap: 5.5mm;
    font-size: 9.5px;
    font-weight: 700;
    color: var(--primary-dark);
    flex-wrap: wrap;

    min-width: 0;
    max-width: 100%;
    overflow: hidden;
  }

  .contact-item {
    white-space: nowrap;
  }

  .trust-strip {
    margin-top: 0;
    height: 17mm;
    min-height: 0;
    border: 1px solid var(--border);
    border-radius: 2mm;
    display: grid;
    grid-template-columns: 1fr 1.4fr 1fr;
    align-items: center;
    padding: 0 4mm;
    background: #fff;
  }

  .trust-block {
    display: flex;
    align-items: center;
    gap: 3mm;
  }

  .align-right {
    justify-content: flex-end;
    text-align: right;
  }

  .trust-icon {
    width: 8mm;
    height: 8mm;
    border-radius: 50%;
    border: 1px solid var(--border);
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 7px;
    font-weight: 800;
    color: var(--primary);
    background: var(--soft);
    flex: 0 0 auto;
  }

  .trust-icon.success {
    color: var(--success);
  }

  .trust-copy {
    font-size: 8.6px;
    line-height: 1.2;
    color: var(--muted);
  }

  .trip-summary {
    text-align: center;
    padding: 0 4mm;
  }

  .trip-title {
    font-size: 15px;
    font-weight: 800;
    color: var(--primary-dark);
    line-height: 1.1;
  }

  .trip-range {
    margin-top: 1.5mm;
    font-size: 9.5px;
    font-weight: 600;
    color: var(--primary);
  }

  .info-grid {
    height: 56mm;
    min-height: 0;
    display: grid;
    grid-template-columns: 1.15fr 1fr 0.9fr;
    gap: 0;
    border: 1px solid var(--border);
    border-radius: 3mm;
    overflow: hidden;
    background: #fff;
  }

  .info-card {
    padding: 3mm 3.8mm;
    border-right: 1px solid var(--border);
  }

  .info-card:last-child {
    border-right: 0;
  }

  .section-heading {
    font-size: 13px;
    font-weight: 800;
    color: var(--primary);
    margin-bottom: 2mm;
  }

  .detail-row {
    display: grid;
    grid-template-columns: 32mm 3mm 1fr;
    gap: 1mm;
    font-size: 10px;
    line-height: 1.15;
    margin-bottom: 2mm;
  }

  .detail-label {
    color: var(--primary-dark);
    font-weight: 800;
  }

  .detail-colon {
    font-weight: 700;
    text-align: center;
  }

  .detail-value {
    color: var(--primary-dark);
    font-weight: 700;
    word-break: break-word;
  }

  .flight-card .detail-row {
    grid-template-columns: 1fr;
  }

  .flight-stack {
    display: grid;
    gap: 1.8mm;
  }

  .flight-box {
    border: 1px solid var(--border);
    border-radius: 2mm;
    padding: 2.2mm 2.8mm;
    background: var(--soft);
  }

  .flight-title {
    font-size: 9.5px;
    font-weight: 800;
    color: var(--primary-dark);
    margin-bottom: 1.2mm;
    letter-spacing: 0.03em;
  }

  .flight-line {
    font-size: 8.8px;
    line-height: 1.2;
    color: var(--primary-dark);
    margin-bottom: 0.8mm;
  }

  .flight-line:last-child {
    margin-bottom: 0;
  }

  .flight-line.muted {
    color: var(--muted);
  }

  .vehicle-section {
    height: 46mm;
    min-height: 0;
    border: 1px solid var(--border);
    border-radius: 3mm;
    padding: 3mm 4mm;
    background: #fff;
    overflow: hidden;
  }

  .vehicle-heading {
    margin-bottom: 2.1mm;
  }

  .vehicle-list {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 2.4mm;
  }

  .vehicle-row {
    border: 1px solid var(--border);
    border-radius: 2mm;
    padding: 1.8mm;
    display: grid;
    grid-template-columns: 28mm 1fr;
    gap: 1.8mm;
    min-height: 29mm;
    background: #fff;
  }

  .vehicle-row .vehicle-image-panel {
    height: 23mm;
  }

  .vehicle-image-panel {
    height: 23mm;
    border: 1px solid var(--border);
    border-radius: 2.5mm;
    overflow: hidden;
    background: linear-gradient(135deg, #ffffff 0%, #f5f2ff 100%);
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .vehicle-image-panel img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }

  .vehicle-image-fallback {
    width: 100%;
    height: 100%;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    color: var(--primary-dark);
  }

  .fallback-car-shape {
    width: 42mm;
    height: 10mm;
    border: 2px solid var(--primary);
    border-top-left-radius: 6mm;
    border-top-right-radius: 8mm;
    border-bottom-left-radius: 3mm;
    border-bottom-right-radius: 3mm;
    position: relative;
    background: rgba(53, 21, 214, 0.06);
    opacity: 0.75;
  }

  .fallback-car-shape::before,
  .fallback-car-shape::after {
    content: '';
    position: absolute;
    bottom: -4mm;
    width: 7mm;
    height: 7mm;
    border-radius: 50%;
    background: var(--primary-dark);
  }

  .fallback-car-shape::before {
    left: 5mm;
  }

  .fallback-car-shape::after {
    right: 5mm;
  }

  .vehicle-placeholder-subtitle {
    margin-top: 4mm;
    font-size: 9.5px;
    font-weight: 700;
    color: var(--muted);
  }

  .vehicle-summary-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 2mm;
    align-content: start;
  }

  .vehicle-name {
    font-size: 11px;
    font-weight: 900;
    color: var(--primary-dark);
    margin-bottom: 1.5mm;
  }

  .vehicle-mini-line {
    font-size: 8.8px;
    line-height: 1.2;
    margin-bottom: 0.7mm;
    color: var(--primary-dark);
  }

  .vehicle-extra-note {
    margin-top: 1mm;
    font-size: 8px;
    font-weight: 700;
    color: var(--muted);
  }

  .itinerary-section {
    height: 77mm;
    min-height: 0;
    overflow: hidden;
    position: relative;
    z-index: 1;
  }

  .itinerary-title {
    height: 5.5mm;
    font-size: 13.5px;
    font-weight: 800;
    color: var(--primary);
    margin: 0;
  }

  .itinerary-table-wrap {
    height: 71.5mm;
    overflow: hidden;
  }

  .itinerary-table {
    width: 100%;
    height: 74mm;
    border-collapse: collapse;
    table-layout: fixed;
    border: 1px solid var(--border);
    border-radius: 2mm;
    overflow: hidden;
  }

  .itinerary-table thead {
    height: 7.2mm;
  }

  .itinerary-table tbody tr {
    height: 12.2mm;
  }

  .itinerary-table th {
    background: var(--primary);
    color: #fff;
    font-size: 9.2px;
    font-weight: 800;
    padding: 1.2mm 1mm;
    border: 1px solid var(--border);
  }

  .itinerary-table td {
    font-size: 9px;
    line-height: 1.15;
    padding: 1mm 1mm;
    border: 1px solid var(--border);
    vertical-align: top;
    overflow: hidden;
  }

  .day-badge {
    width: 10mm;
    height: 9mm;
    background: var(--primary);
    color: #fff;
    border-radius: 1.6mm;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    font-weight: 800;
    margin: auto;
  }

  .day-label {
    font-size: 5.8px;
    line-height: 1;
  }

  .day-number {
    font-size: 7.8px;
    line-height: 1;
  }

  .date-cell strong {
    display: block;
    font-size: 9px;
    margin-bottom: 0.45mm;
  }

  .date-cell span {
    font-size: 8px;
    color: var(--muted);
  }

  .route-text {
    max-height: 10mm;
    overflow: hidden;
    word-break: break-word;
  }

  .time-cell {
    text-align: center;
    font-weight: 700;
  }

  .footer-grid {
    height: 34mm;
    min-height: 0;
    display: grid;
    grid-template-columns: 1fr 1fr 1fr;
    gap: 3mm;
    position: static !important;
    left: auto !important;
    right: auto !important;
    bottom: auto !important;
    z-index: 1;
  }

  .footer-card {
    border: 1px solid var(--border);
    border-radius: 2.5mm;
    padding: 2.5mm;
    overflow: hidden;
    background: #fff;
    box-shadow: 0 2px 6px rgba(53, 21, 214, 0.04);
  }

  .footer-title {
    font-size: 11px;
    font-weight: 800;
    margin-bottom: 1.6mm;
    color: var(--primary);
  }

  .footer-list {
    margin: 0;
    padding-left: 4mm;
  }

  .footer-list li {
    font-size: 8.4px;
    line-height: 1.18;
    margin-bottom: 1mm;
    color: var(--primary-dark);
  }

  .footer-list li:last-child {
    margin-bottom: 0;
  }

  .footer-inclusions {
    background: #f8fff9;
  }

  .footer-inclusions .footer-title {
    color: var(--success);
  }

  .footer-notes {
    background: var(--soft);
  }

  .footer-emergency {
    background: #fff7f7;
  }

  .footer-emergency .footer-title {
    color: var(--danger);
  }

  .thank-you {
    height: 5mm;
    min-height: 0;
    border: 1px solid var(--border);
    border-radius: 2mm;
    background: var(--soft);
    display: flex;
    align-items: center;
    justify-content: center;
    text-align: center;
    font-size: 8.8px;
    font-style: italic;
    color: var(--primary-dark);
    position: static !important;
    z-index: 1;
  }


  /*
    TRANSPORT_VOUCHER_READABLE_TEXT_V2

    Final readability pass.
    Keep existing A4 layout and section dimensions,
    but make printed text substantially easier to read.
  */

  .brand-title {
    font-size: 25px !important;
    line-height: 1.02 !important;
  }

  .brand-tagline {
    font-size: 13px !important;
    line-height: 1.15 !important;
  }

  .voucher-title {
    font-size: 15px !important;
  }

  .meta-row {
    font-size: 10px !important;
    line-height: 1.2 !important;
  }

  .qr-caption {
    font-size: 8px !important;
  }

  .contact-row {
    font-size: 10px !important;
    line-height: 1.2 !important;
  }

  .trust-icon {
    font-size: 7px !important;
  }

  .trust-copy {
    font-size: 8.8px !important;
    line-height: 1.25 !important;
  }

  .trip-title {
    font-size: 15px !important;
    line-height: 1.12 !important;
  }

  .trip-range {
    font-size: 9.5px !important;
  }

  .section-heading {
    font-size: 13.5px !important;
    line-height: 1.15 !important;
  }

  .detail-row {
    font-size: 10.5px !important;
    line-height: 1.18 !important;
    margin-bottom: 1.7mm !important;
  }

  .detail-label,
  .detail-value,
  .detail-colon {
    font-size: 10.5px !important;
  }

  .flight-title {
    font-size: 10px !important;
  }

  .flight-line {
    font-size: 9px !important;
    line-height: 1.25 !important;
  }

  .vehicle-name {
    font-size: 11.5px !important;
    line-height: 1.1 !important;
  }

  .vehicle-mini-line {
    font-size: 9px !important;
    line-height: 1.22 !important;
  }

  .vehicle-extra-note {
    font-size: 8.5px !important;
  }

  .itinerary-title {
    font-size: 14px !important;
    line-height: 1.1 !important;
  }

  .itinerary-table th {
    font-size: 9px !important;
    line-height: 1.15 !important;
  }

  .itinerary-table td {
    font-size: 8.8px !important;
    line-height: 1.18 !important;
  }

  .date-cell strong {
    font-size: 9px !important;
  }

  .date-cell span {
    font-size: 8px !important;
  }

  .day-label {
    font-size: 5.5px !important;
  }

  .day-number {
    font-size: 8px !important;
  }

  .footer-title {
    font-size: 11.5px !important;
    line-height: 1.1 !important;
  }

  .footer-list li {
    font-size: 8.5px !important;
    line-height: 1.25 !important;
    margin-bottom: 0.8mm !important;
  }

  .thank-you {
    font-size: 9px !important;
    line-height: 1.15 !important;
  }


  /*
   * TRANSPORT_VOUCHER_REFERENCE_UI_V3
   *
   * Final approved Transport Voucher presentation:
   * - proper logo
   * - readable bold typography
   * - full-width single vehicle card
   * - same A4 structure
   */

  html,
  body {
    font-weight: 600;
  }


  /* ========================================================
     HEADER
     ======================================================== */

  .voucher-header {
    grid-template-columns:
      minmax(0, 1fr)
      62mm
      24mm !important;

    column-gap: 3mm !important;
  }

  .brand-block {
    min-width: 0 !important;
    overflow: hidden !important;
    gap: 4mm !important;
  }

  .logo-area {
    width: 31mm !important;
    height: 23mm !important;
    min-width: 31mm !important;
    flex: 0 0 31mm !important;
  }

  .logo-area img {
    width: 100% !important;
    height: 100% !important;
    max-width: 100% !important;
    max-height: 100% !important;

    object-fit: contain !important;
    object-position: center !important;

    display: block !important;
  }

  .brand-text {
    min-width: 0 !important;
    flex: 1 1 auto !important;
    overflow: hidden !important;
  }

  .brand-title {
    font-size: 22px !important;
    line-height: 1.02 !important;
    font-weight: 900 !important;

    white-space: normal !important;
    overflow-wrap: normal !important;
    word-break: normal !important;

    max-width: 100% !important;
    max-height: 64px !important;
    overflow: hidden !important;
  }

  .brand-tagline {
    margin-top: 1.2mm !important;
    font-size: 12px !important;
    line-height: 1.1 !important;
    font-weight: 800 !important;
  }

  .voucher-title {
    font-size: 15px !important;
    font-weight: 900 !important;
  }

  .meta-row {
    font-size: 10px !important;
    line-height: 1.2 !important;
    font-weight: 700 !important;
  }

  .meta-row span,
  .meta-row b {
    font-weight: 800 !important;
  }

  .qr-caption {
    font-size: 8px !important;
    font-weight: 800 !important;
  }

  .contact-row {
    font-size: 10px !important;
    line-height: 1.15 !important;
    font-weight: 800 !important;

    max-width: 100% !important;
    overflow: hidden !important;
  }


  /* ========================================================
     CONFIRMED / TRUST BAR
     ======================================================== */

  .trust-icon {
    font-size: 7px !important;
    font-weight: 900 !important;
  }

  .trust-copy {
    font-size: 9px !important;
    line-height: 1.18 !important;
    font-weight: 700 !important;
  }

  .trust-copy strong {
    font-weight: 900 !important;
  }

  .trip-title {
    font-size: 15px !important;
    line-height: 1.05 !important;
    font-weight: 900 !important;
  }

  .trip-range {
    font-size: 9.5px !important;
    line-height: 1.1 !important;
    font-weight: 800 !important;
  }


  /* ========================================================
     GUEST / TRIP / FLIGHT
     ======================================================== */

  .section-heading {
    font-size: 14px !important;
    line-height: 1.1 !important;
    font-weight: 900 !important;
    margin-bottom: 2.2mm !important;
  }

  .info-card {
    padding:
      3mm
      3.5mm !important;
  }

  .detail-row {
    grid-template-columns:
      31mm
      3mm
      minmax(0, 1fr) !important;

    font-size: 11px !important;
    line-height: 1.12 !important;

    margin-bottom: 1.55mm !important;
  }

  .detail-label {
    font-size: 11px !important;
    font-weight: 900 !important;
  }

  .detail-colon {
    font-size: 11px !important;
    font-weight: 900 !important;
  }

  .detail-value {
    font-size: 11px !important;
    line-height: 1.12 !important;
    font-weight: 800 !important;
  }

  .flight-box {
    padding:
      2.3mm
      2.8mm !important;
  }

  .flight-title {
    font-size: 10.5px !important;
    line-height: 1.1 !important;
    font-weight: 900 !important;
  }

  .flight-line {
    font-size: 9.5px !important;
    line-height: 1.2 !important;
    font-weight: 700 !important;
  }


  /* ========================================================
     VEHICLE DETAILS
     ======================================================== */

  .vehicle-section {
    padding:
      3mm
      4mm !important;
  }

  .vehicle-heading {
    margin-bottom: 2mm !important;
  }

  /*
   * One vehicle must use the entire available width,
   * matching the approved reference.
   *
   * If there are two vehicles they can still sit side-by-side.
   */
  .vehicle-list {
    grid-template-columns:
      repeat(2, minmax(0, 1fr)) !important;

    gap: 2.5mm !important;
  }

  .vehicle-list > .vehicle-row:only-child {
    grid-column:
      1 / -1 !important;
  }

  /*
   * Template has no vehicle image cell here.
   * Remove the old 28mm phantom column which was squeezing
   * all vehicle information into the tiny marked area.
   */
  .vehicle-row {
    display: grid !important;

    grid-template-columns:
      minmax(0, 1fr) !important;

    width: 100% !important;

    padding:
      2.5mm
      3mm !important;

    min-height: 29mm !important;
  }

  .vehicle-summary-grid {
    display: grid !important;

    grid-template-columns:
      minmax(0, 1fr)
      minmax(0, 1fr) !important;

    gap:
      1.5mm
      8mm !important;

    width: 100% !important;
    max-width: 100% !important;
  }

  .vehicle-summary {
    min-width: 0 !important;
  }

  .vehicle-name {
    font-size: 12.5px !important;
    line-height: 1.05 !important;
    font-weight: 900 !important;

    margin-bottom:
      1.5mm !important;
  }

  .vehicle-mini-line {
    font-size: 10.2px !important;
    line-height: 1.15 !important;
    font-weight: 700 !important;

    margin-bottom:
      0.75mm !important;
  }

  .vehicle-extra-note {
    font-size: 9px !important;
    font-weight: 800 !important;
  }


  /* ========================================================
     DAY-WISE TRANSPORT ITINERARY
     ======================================================== */

  .itinerary-title {
    font-size: 14.5px !important;
    line-height: 1.05 !important;
    font-weight: 900 !important;
  }

  .itinerary-table th {
    font-size: 9.8px !important;
    line-height: 1.1 !important;
    font-weight: 900 !important;

    padding:
      1mm
      0.8mm !important;
  }

  .itinerary-table td {
    font-size: 9.3px !important;
    line-height: 1.12 !important;
    font-weight: 700 !important;

    padding:
      0.9mm
      0.9mm !important;
  }

  .day-label {
    font-size: 5.8px !important;
    font-weight: 900 !important;
  }

  .day-number {
    font-size: 8px !important;
    font-weight: 900 !important;
  }

  .date-cell strong {
    font-size: 9.7px !important;
    line-height: 1.05 !important;
    font-weight: 900 !important;
  }

  .date-cell span {
    font-size: 8.2px !important;
    line-height: 1.05 !important;
    font-weight: 700 !important;
  }

  .route-text {
    font-size: 9.3px !important;
    line-height: 1.12 !important;

    max-height: 10.8mm !important;
  }

  .time-cell {
    font-size: 9.5px !important;
    font-weight: 900 !important;
  }


  /* ========================================================
     FOOTER CARDS
     ======================================================== */

  .footer-card {
    padding:
      2.4mm
      2.7mm !important;
  }

  .footer-title {
    font-size: 11.5px !important;
    line-height: 1.05 !important;
    font-weight: 900 !important;
  }

  .footer-list li {
    font-size: 9px !important;
    line-height: 1.16 !important;
    font-weight: 700 !important;

    margin-bottom:
      0.65mm !important;
  }

  .thank-you {
    font-size: 9.5px !important;
    line-height: 1.1 !important;
    font-weight: 800 !important;
  }


  /* DVI_TRANSPORT_MULTIPAGE_V1 */
  @page {
    size: A4;
    margin: 5mm;
  }

  .voucher-page {
    width: 100% !important;
    height: auto !important;
    min-height: 0 !important;
    padding: 0 !important;
    display: block !important;
    overflow: visible !important;
  }

  .voucher-page > * + * {
    margin-top: 0.45mm;
  }

  .voucher-header, .trust-strip, .info-grid, .vehicle-section {
    break-inside: avoid;
    page-break-inside: avoid;
  }

  .itinerary-section, .itinerary-table-wrap, .itinerary-table {
    height: auto !important;
    max-height: none !important;
    overflow: visible !important;
    break-inside: auto;
    page-break-inside: auto;
  }

  .itinerary-title {
    height: auto !important;
    margin-bottom: 1.2mm;
    break-after: avoid;
    page-break-after: avoid;
  }

  .itinerary-table thead {
    display: table-header-group;
  }

  .itinerary-table tbody {
    break-inside: auto;
    page-break-inside: auto;
  }

  .itinerary-table tbody tr {
    height: auto !important;
    break-inside: avoid;
    page-break-inside: avoid;
  }

  .itinerary-table td, .route-text {
    height: auto !important;
    max-height: none !important;
    overflow: visible !important;
    white-space: normal !important;
    overflow-wrap: anywhere;
  }

  .footer-grid {
    height: auto !important;
    max-height: none !important;
    margin-top: 3mm;
    break-inside: avoid;
    page-break-inside: avoid;
  }

  .footer-card, .footer-list, .footer-list li {
    height: auto !important;
    max-height: none !important;
    overflow: visible !important;
    white-space: normal !important;
    overflow-wrap: anywhere;
    min-width: 0;
  }

  .thank-you {
    height: auto !important;
    min-height: 5mm;
    padding: 1mm 2mm;
    break-inside: avoid;
    page-break-inside: avoid;
  }


  /* DVI_COMPACT_VEHICLE_BOX_V1 */
  .voucher-page .vehicle-section {
    height: auto !important;
    min-height: 0 !important;
    max-height: none !important;
    padding: 2mm 3mm !important;
    overflow: visible !important;
  }

  .vehicle-section .vehicle-heading {
    margin-bottom: 1.2mm !important;
  }

  .vehicle-section .vehicle-row {
    height: auto !important;
    min-height: 0 !important;
    max-height: none !important;
    padding: 1.5mm 2mm !important;
    align-content: start !important;
    overflow: visible !important;
  }

.vehicle-section .vehicle-summary-grid {
  align-items: start !important;
}

/* DVI_TRANSPORT_COMPACT_LAYOUT_V2 */

.voucher-header {
  height: auto !important;
  min-height: 36mm !important;
  max-height: none !important;
  grid-template-rows: auto auto !important;
  align-items: center !important;
  padding: 2.5mm 3mm !important;
  overflow: visible !important;
}

.voucher-meta {
  align-self: center !important;
  overflow: visible !important;
}

.voucher-title-enhanced {
  display: flex !important;
  flex-direction: column !important;
  align-items: center !important;
  justify-content: center !important;
  gap: 1.2mm !important;
  padding: 2.5mm 2mm !important;
  margin-bottom: 1.8mm !important;
  white-space: normal !important;
  height: auto !important;
}

.voucher-main-title {
  font-size: 14px !important;
  font-weight: 900 !important;
  line-height: 1.15 !important;
  color: #ffffff !important;
}

.voucher-booking-id {
  font-size: 16px !important;
  font-weight: 900 !important;
  line-height: 1.15 !important;
  color: #ffffff !important;
  overflow-wrap: anywhere !important;
}

.voucher-travel-dates {
  font-size: 10px !important;
  font-weight: 700 !important;
  line-height: 1.2 !important;
  color: #ffffff !important;
}

.meta-row {
  margin-bottom: 0.7mm !important;
  grid-template-columns: 20mm minmax(0, 1fr) !important;
}

.contact-row {
  margin-top: 1mm !important;
}

/* GUEST, TRIP AND FLIGHT DETAILS */

.info-grid {
  height: auto !important;
  min-height: 0 !important;
  max-height: none !important;
  overflow: visible !important;
}

.info-card {
  min-width: 0 !important;
  padding: 2.5mm 3mm !important;
}

.info-card .section-heading {
  margin-bottom: 1.6mm !important;
}

.detail-row {
  grid-template-columns:
    minmax(0, 43%)
    2mm
    minmax(0, 1fr) !important;

  gap: 1mm !important;
  margin-bottom: 1.25mm !important;
}

.detail-value {
  overflow-wrap: anywhere !important;
}

.flight-box {
  padding: 1.8mm 2mm !important;
}

/* COMPACT VEHICLE DETAILS */

.voucher-page .vehicle-section {
  height: auto !important;
  min-height: 0 !important;
  max-height: none !important;
  padding: 2mm 3mm !important;
}

.vehicle-section .vehicle-list {
  display: grid !important;
  grid-template-columns: minmax(0, 1fr) !important;
  gap: 1.2mm !important;
}

.vehicle-section .vehicle-row-compact {
  display: grid !important;

  grid-template-columns:
    minmax(0, 1fr)
    minmax(0, 0.8fr)
    minmax(0, 0.9fr)
    minmax(0, 1.3fr) !important;

  align-items: center !important;
  height: auto !important;
  min-height: 0 !important;
  max-height: none !important;
  padding: 1.8mm 2mm !important;
  gap: 1.5mm !important;
  overflow: visible !important;
  break-inside: avoid;
}

.vehicle-inline-item {
  display: flex;
  flex-direction: column;
  gap: 0.8mm;
  min-width: 0;
  overflow-wrap: anywhere;
}

.vehicle-inline-label {
  font-size: 8.8px;
  font-weight: 700;
  color: var(--muted);
}

.vehicle-inline-item strong {
  font-size: 10.5px;
  line-height: 1.2;
  font-weight: 900;
  color: var(--primary-dark);
}

.vehicle-inline-extra {
  grid-column: 1 / -1;
  display: flex;
  flex-wrap: wrap;
  gap: 4mm;
  padding-top: 1mm;
  border-top: 1px solid var(--border);
  font-size: 9px;
  overflow-wrap: anywhere;
}

/* CANCELLATION POLICY */

.cancellation-section {
  border: 1px solid var(--border);
  border-radius: 2.5mm;
  background: #faf9ff;
  padding: 2mm 3mm;
  height: auto;
  min-height: 0;
  overflow: visible;
}

.cancellation-section .section-heading {
  margin-bottom: 1.2mm !important;
  break-after: avoid;
}

.cancellation-description {
  font-size: 9.5px;
  line-height: 1.3;
  color: var(--primary-dark);
}

.cancellation-list {
  margin: 0;
  padding-left: 4mm;
}

.cancellation-list li {
  font-size: 9.5px;
  line-height: 1.3;
  margin-bottom: 0.7mm;
  overflow-wrap: anywhere;
  break-inside: avoid;
}

.cancellation-list li:last-child {
  margin-bottom: 0;
}

/* REDUCE UNNECESSARY VERTICAL GAPS */

.voucher-page > * + * {
  margin-top: 1mm !important;
}

.itinerary-title {
  margin-bottom: 1mm !important;
}

.footer-grid {
  margin-top: 1.5mm !important;
}

/* DVI_TRANSPORT_PREMIUM_HEADER_V5 */

.voucher-header {
  display: grid !important;

  grid-template-columns:
    minmax(0, 1fr)
    66mm
    minmax(0, 1fr) !important;

  grid-template-rows: auto auto !important;

  align-items: center !important;

  column-gap: 2mm !important;
  row-gap: 1mm !important;

  height: auto !important;
  min-height: 0 !important;
  max-height: none !important;

  padding: 3mm !important;

  background: linear-gradient(
    135deg,
    #ffffff 0%,
    #fcfbff 100%
  ) !important;

  overflow: visible !important;
}

/* LEFT - DVI LOGO AND ADDRESS */

.voucher-header .brand-block {
  grid-column: 1 !important;
  grid-row: 1 !important;

  display: flex !important;
  flex-direction: column !important;

  align-items: flex-start !important;
  justify-content: center !important;

  width: 100% !important;
  min-width: 0 !important;

  gap: 1mm !important;
  overflow: visible !important;
}

.voucher-header .logo-area {
  width: 28mm !important;
  min-width: 0 !important;
  height: 20mm !important;

  flex: 0 0 auto !important;
}

.voucher-header .logo-area img {
  object-position: left center !important;
}

.brand-address {
  width: 100%;
  min-width: 0;

  font-size: 8px;
  line-height: 1.35;
  color: #625d78;

  overflow-wrap: anywhere;
}

.brand-address-name {
  font-weight: 700;
  font-size: 8.5px;
  color: var(--primary-dark);
}

.brand-address-line {
  font-size: 8px;
  font-weight: 500;
  margin-top: 0.6mm;
}

.brand-address-line:empty {
  display: none;
}

/* CENTRE - VOUCHER TITLE */

.voucher-header .voucher-center-block {
  grid-column: 2 !important;
  grid-row: 1 !important;

  display: flex !important;
  flex-direction: column !important;

  align-items: center !important;
  justify-content: center !important;
  justify-self: center !important;
  align-self: center !important;

  width: 100% !important;
  min-width: 0 !important;

  gap: 1.6mm !important;

  text-align: center !important;
  overflow: visible !important;
}

.voucher-header .voucher-title-pill {
  display: inline-flex !important;

  align-items: center !important;
  justify-content: center !important;

  background: var(--primary) !important;
  color: #ffffff !important;

  width: fit-content !important;
  min-width: 0 !important;
  max-width: 100% !important;

  font-size: 14px !important;
  font-weight: 900 !important;
  line-height: 1.2 !important;

  padding: 2.5mm 4mm !important;
  margin: 0 !important;

  border-radius: 1.5mm !important;
  white-space: normal !important;
}

/* BOOKING ID */

.voucher-header .voucher-booking-id {
  display: block !important;

  color: var(--primary-dark) !important;
  background: transparent !important;

  font-size: 17px !important;
  font-weight: 900 !important;
  line-height: 1.15 !important;

  overflow-wrap: anywhere !important;
}

/* TRAVEL DATES */

.voucher-header .voucher-travel-dates {
  display: block !important;

  color: var(--primary) !important;
  background: transparent !important;

  font-size: 10.5px !important;
  font-weight: 700 !important;
  line-height: 1.25 !important;
}

/* RIGHT - PREMIUM TRAVEL ILLUSTRATION */

.voucher-travel-art {
  grid-column: 3;
  grid-row: 1;

  width: 42mm;
  max-width: 100%;

  justify-self: end;
  align-self: center;

  text-align: center;
}

.voucher-travel-art svg {
  display: block;

  width: 100%;
  height: auto;
  max-height: 28mm;

  margin: 0 auto;
}

.voucher-art-caption {
  font-size: 8px;
  font-weight: 600;

  letter-spacing: 0.25px;
  color: var(--muted);

  margin-top: 0.5mm;
}

/* COMPANY CONTACT DETAILS */

.voucher-header .contact-row {
  grid-column: 1 / -1 !important;
  grid-row: 2 !important;

  margin-top: 1mm !important;
  padding-top: 1.3mm !important;

  border-top: 1px solid var(--border);

  font-size: 9px !important;
  overflow: visible !important;
}

/* PRINT QUALITY */

.voucher-header {
  -webkit-print-color-adjust: exact;
  print-color-adjust: exact;
}

`;