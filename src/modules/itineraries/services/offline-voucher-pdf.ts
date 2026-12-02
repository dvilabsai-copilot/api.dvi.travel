import { chromium } from 'playwright';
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
  const styles = '<style>' + "@media print { .panel {break-inside:auto!important} .room-panel tr,.info tr,.gst tr,.policy tr{break-inside:avoid} .room-panel thead{display:table-header-group} .bar,.room-heading{break-after:avoid} .room-scroll{overflow:visible!important} .room-panel table{min-width:0!important} .marketing{break-inside:avoid} .contact-art{display:block} }" + '</style>';
  if (/<head\b[^>]*>/i.test(html)) return html.replace(/<head\b[^>]*>/i, tag => tag + policy + styles);
  if (/<html\b[^>]*>/i.test(html)) return html.replace(/<html\b[^>]*>/i, tag => tag + '<head>' + policy + styles + '</head>');
  throw new Error('Voucher PDF requires a complete HTML document.');
}

export type OfflineVoucherPdf = { html: string; filename: string; logoUrl?: string };

// Server-owned HTML only. Never execute scripts, or fetch arbitrary resources.
export async function renderOfflineVoucherPdf(voucher: OfflineVoucherPdf): Promise<Buffer> {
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
    const pdf = await page.pdf({ format: 'A4', scale: 0.72, printBackground: true, margin: { top: '6mm', right: '6mm', bottom: '6mm', left: '6mm' } });
    if (pdf.subarray(0, 5).toString() !== '%PDF-') throw new Error('Voucher PDF generation failed.');
    return pdf;
    })(), 30000, "Voucher PDF rendering");
  } finally { await voucherDeliveryDeadline(browser.close(), 5000, "Voucher PDF browser cleanup"); }
}
