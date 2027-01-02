import { chromium } from 'playwright';
import { renderOfflineVoucherNativeEmail, type OfflineVoucherNativeEmail } from './offline-voucher-native-email';
import { isEmail } from 'class-validator';

// DVI SCRUM-466 cancellation notes and voucher PDF
// This opt-in affects only manual Hotel Stays voucher delivery, never hotel hold jobs.
export function offlineVoucherLocalTestRecipient(): string | undefined {
  const recipient = process.env.OFFLINE_HOTEL_VOUCHER_TEST_RECIPIENT?.trim();
  if (!recipient) return undefined;
  if (process.env.NODE_ENV !== 'development' || !isEmail(recipient)) {
    throw new Error('Offline hotel test recipient requires NODE_ENV=development and a valid single email.');
  }
  return recipient;
}

// DVI SCRUM-466 bounded voucher delivery
// Reject the waiting caller on deadline. The PDF caller closes the browser in finally.
export async function voucherDeliveryDeadline<T>(task: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([task, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + ' timed out.')), ms);
    })]);
  } finally { if (timer !== undefined) clearTimeout(timer); }
}

// DVI SCRUM-466 secure voucher PDF rendering recovery
// Playwright utility operations need a script-capable context. The voucher itself
// cannot execute script: a CSP is inserted before its content and all network
// requests except the exact trusted logo image are blocked by the route below.
export function prepareOfflineVoucherPrintHtml(html: string): string {
  const policy = '<meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; script-src &#39;none&#39;; style-src &#39;unsafe-inline&#39;; img-src data: http: https:; base-uri &#39;none&#39;; form-action &#39;none&#39;; object-src &#39;none&#39;; frame-src &#39;none&#39;; connect-src &#39;none&#39;">';
  const styles = '<style>' + "@media print { .panel {break-inside:auto!important} .room-panel tr,.info tr,.gst tr,.policy tr{break-inside:avoid} .room-panel thead{display:table-header-group} .bar,.room-heading{break-after:avoid} .room-scroll{overflow:visible!important} .room-panel table{min-width:0!important} .marketing{break-inside:avoid} .contact-art{display:block} main{width:1000px!important;max-width:1000px!important;margin:0 auto!important;box-shadow:none!important} .hero{min-height:240px!important;padding-top:12px!important;padding-bottom:8px!important} .content{padding-bottom:8px!important} .intro,.top-grid,.bottom-grid,.room-panel,.payable{margin-bottom:10px!important} .info td,.gst td,.policy td{padding-top:4px!important;padding-bottom:4px!important} .room-panel th,.room-panel td{padding-top:5px!important;padding-bottom:5px!important} .action{margin:7px 0!important;padding:8px!important} .marketing{padding-top:12px!important;padding-bottom:12px!important} .marketing p,.benefits,.cta{margin-top:7px!important;margin-bottom:7px!important} .empty{padding:20px 12px!important} }" + '</style>';
  if (/<head\b[^>]*>/i.test(html)) return html.replace(/<head\b[^>]*>/i, tag => tag + policy + styles);
  if (/<html\b[^>]*>/i.test(html)) return html.replace(/<html\b[^>]*>/i, tag => tag + '<head>' + policy + styles + '</head>');
  throw new Error('Voucher PDF requires a complete HTML document.');
}

export type OfflineVoucherPdf = { html: string; filename: string; logoUrl?: string };

// Server-owned HTML only. Never execute scripts, or fetch arbitrary resources.
export async function renderOfflineVoucherPdf(
  voucher: OfflineVoucherPdf,
  onEmailLayout?: (email: OfflineVoucherNativeEmail) => void,
): Promise<Buffer> {
  if (!voucher.html.includes('data-voucher-design="dvi-branded-preview-v1"')) {
    throw new Error('Branded hotel voucher HTML is required.');
  }
  const browser = await chromium.launch({ headless: true, timeout: 20000 });
  try {
    return await voucherDeliveryDeadline((async () => {
    const context = await browser.newContext({ viewport: { width: 1060, height: 1500 }, javaScriptEnabled: true, serviceWorkers: 'block' });
    const page = await context.newPage();
    // Allow only the configured company logo, and embedded artwork. Do not follow redirects.
    await page.route('**/*', async route => {
      const request = route.request();
      if (request.url().startsWith('data:image/')) return route.continue();
      if (voucher.logoUrl && request.url() === voucher.logoUrl && /^https?:\/\//i.test(request.url()) && request.resourceType() === 'image') {
        try {
          const response = await route.fetch({ maxRedirects: 0, timeout: 7000 });
          if (response.ok() && /^image\//i.test(response.headers()['content-type'] || '')) return route.fulfill({ response });
        } catch { /* Missing remote logo will be detected before PDF generation. */ }
      }
      return route.abort();
    });
    page.setDefaultTimeout(8000);
    // Insert styles and CSP before loading. No runtime addStyleTag operation.
    await page.setContent(prepareOfflineVoucherPrintHtml(voucher.html), { waitUntil: 'load', timeout: 15000 });
    // PDF should not be sent with a missing corporate logo or artwork.
    const imagesOk = await voucherDeliveryDeadline(page.locator('img').evaluateAll(images => images.every(image => (image as HTMLImageElement).complete && (image as HTMLImageElement).naturalWidth > 0)), 5000, 'Voucher artwork verification');
    if (!imagesOk) throw new Error('Voucher artwork or company logo could not be loaded.');
    // DVI stay-level voucher V1: size the complete print layout before rendering.
    await page.emulateMedia({ media: 'print' });
    const height = await page.locator('main').evaluate(main => Math.max(main.scrollHeight, main.getBoundingClientRect().height));
    // A4 printable height, CSS pixels at 96dpi, with a small rounding reserve.
    const available = (297 - 12) * 96 / 25.4 - 12;
    const scale = Math.min(0.72, Math.floor(available / height * 1000) / 1000);
    if (!Number.isFinite(scale) || scale < 0.55) throw new Error('Voucher PDF could not be generated. Hotel details exceed the readable single-page A4 layout.');
    const options = { format: 'A4' as const, printBackground: true, margin: { top: '6mm', right: '6mm', bottom: '6mm', left: '6mm' } };
    let pdf = await page.pdf({ ...options, scale });
    // Chromium emits an uncompressed page-tree dictionary. Fail closed rather
    // than dropping the second page or sending a partially clipped voucher.
    const pageCount = (buffer: Buffer) => [...buffer.toString('latin1').matchAll(/\/Type\s*\/Pages\b[\s\S]{0,20000}?\/Count\s+(\d+)\b/g)].map(match => Number(match[1]));
    const isOnePage = (buffer: Buffer) => { const counts = pageCount(buffer); return counts.length > 0 && Math.max(...counts) === 1; };
    if (!isOnePage(pdf) && scale - 0.025 >= 0.55) pdf = await page.pdf({ ...options, scale: scale - 0.025 });
    if (!isOnePage(pdf)) throw new Error('Voucher PDF could not be generated. Single-page output could not be verified.');
    if (pdf.subarray(0, 5).toString() !== '%PDF-') throw new Error('Voucher PDF generation failed.');
    // DVI_NATIVE_VOUCHER_EMAIL_V1: reuse the verified DOM; no full-page screenshot.
    if (onEmailLayout) onEmailLayout(await renderOfflineVoucherNativeEmail(page));
    return pdf;
    })(), 30000, "Voucher PDF rendering");
  } finally { await voucherDeliveryDeadline(browser.close(), 5000, "Voucher PDF browser cleanup"); }
}
