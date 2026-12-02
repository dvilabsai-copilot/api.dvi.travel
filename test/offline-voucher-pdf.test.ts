import assert from 'node:assert/strict';
import test from 'node:test';
import type { SendMailOptions } from 'nodemailer';
import { HotelBlockEmailService } from '../src/modules/itineraries/services/hotel-block-email.service';
import { offlineVoucherLocalTestRecipient, renderOfflineVoucherPdf, prepareOfflineVoucherPrintHtml } from '../src/modules/itineraries/services/offline-voucher-pdf';

// DVI SCRUM-466 cancellation notes and voucher PDF
test('manual local voucher delivers a real PDF only to the opted-in test inbox', async (t) => {
  const settings = { NODE_ENV: 'development', HOTEL_BLOCK_EMAIL_ENABLED: 'false', OFFLINE_HOTEL_VOUCHER_TEST_RECIPIENT: 'test@example.com', SMTP_FROM: 'sender@example.com' };
  for (const [key,value] of Object.entries(settings)) {
    const previous = process.env[key];
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
    process.env[key] = value;
  }
  const mail = new HotelBlockEmailService({} as any);
  let sent: SendMailOptions | undefined;
  (mail as any).getTransporter = () => ({ sendMail: async (options: SendMailOptions) => { sent = options; return { rejected: [] }; } });
  const html = '<!doctype html><html><body><main data-voucher-design="dvi-branded-preview-v1"><h1>Hotel voucher</h1><p>Cancellation terms</p></main></body></html>';
  assert.equal(mail.isDispatchEnabled(), false);
  assert.deepEqual(await mail.dispatchOfflineVoucher(['hotel@example.com'], { subject: 'Voucher', text: 'Voucher', html, voucherPdf: { html, filename: 'Hotel-Voucher-TEST.pdf' } }, 'expert@example.com', true, 'expert@example.com', 'intended-recipients'), { demo: true, partial: false });
  assert.deepEqual(sent?.to, ['test@example.com']);
  assert.equal(sent?.cc, undefined);
  assert.equal(sent?.replyTo, undefined);
  assert.match(sent?.subject ?? '', /LOCAL TEST/);
  assert.equal(sent?.attachments?.length, 1);
  const attachment = sent!.attachments![0];
  assert.equal(attachment.filename, 'Hotel-Voucher-TEST.pdf');
  assert.equal(attachment.contentType, 'application/pdf');
  assert.ok(Buffer.isBuffer(attachment.content));
  assert.equal((attachment.content as Buffer).subarray(0,5).toString(), '%PDF-');
  process.env.NODE_ENV = 'production';
  assert.throws(() => offlineVoucherLocalTestRecipient(), /development/);
});

// DVI SCRUM-466 secure voucher PDF rendering recovery
test('branded PDF renders with print CSS and blocks voucher scripts', async () => {
  const html = '<!doctype html><html><head></head><body><main data-voucher-design="dvi-branded-preview-v1"><h1>Voucher</h1><img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"><script>document.querySelector("img").src="https://invalid.example/blocked.png";</script></main></body></html>';
  const prepared = prepareOfflineVoucherPrintHtml(html);
  assert.ok(prepared.includes('Content-Security-Policy'));
  assert.ok(prepared.includes('script-src &#39;none&#39;'));
  assert.ok(prepared.includes('@media print'));
  const pdf = await renderOfflineVoucherPdf({ html, filename: 'Hotel-Voucher-TEST.pdf' });
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
  assert.ok(pdf.length > 1000);
});
