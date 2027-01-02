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
  // DVI_NATIVE_VOUCHER_EMAIL_V1
  const html = "<!doctype html><html><body><main data-voucher-design=\"dvi-branded-preview-v1\"><header class=\"hero\"><div class=\"brand\"><img alt=\"DVI logo\" src=\"data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7\"><strong>DVI Holidays</strong></div><h1>Hotel <b>Voucher</b></h1><div class=\"status-pill\" data-status=\"confirmed\">Confirmed</div></header><div class=\"content\"><div class=\"top-grid\"><section class=\"panel\"><h2>Booking Details</h2><table aria-label=\"Booking details\"><tr><td>Guest Name</td><td>Sample Guest</td></tr></table></section></div><p class=\"action\"><a href=\"https://example.test/confirm\">Confirm Book</a></p><section class=\"panel room-panel\"><h2>Room Category Details</h2><table aria-label=\"Daily room category details\"><tr><th>Room category</th><th>Total cost</th></tr><tr><td>Classic Room</td><td>₹3,417.12</td></tr></table></section><p class=\"payable\">Total payable to hotel = ₹3,417.12</p><section class=\"panel\"><h2>Cancellation Policy</h2><p>Cancellation terms</p></section></div></main></body></html>";
  assert.equal(mail.isDispatchEnabled(), false);
  assert.deepEqual(await mail.dispatchOfflineVoucher(['hotel@example.com'], { subject: 'Voucher', text: 'Voucher', html, voucherPdf: { html, filename: 'Hotel-Voucher-TEST.pdf' } }, 'expert@example.com', true, 'expert@example.com', 'intended-recipients'), { demo: true, partial: false });
  assert.deepEqual(sent?.to, ['test@example.com']);
  assert.equal(sent?.cc, undefined);
  assert.equal(sent?.replyTo, undefined);
  assert.match(sent?.subject ?? '', /LOCAL TEST/);
  assert.equal(sent?.attachments?.length, 2);
  const artwork = sent!.attachments!.find(item => item.cid === 'dvi-voucher-art-1@dvi.co.in');
  assert.ok(artwork);
  assert.equal(artwork.contentType, 'image/gif');
  assert.equal((artwork.content as Buffer).subarray(0,6).toString(), 'GIF89a');
  const emailHtml = String(sent?.html ?? '');
  assert.match(emailHtml, /data-voucher-design="dvi-email-v1"/);
  assert.match(emailHtml, /src="cid:dvi-voucher-art-1@dvi\.co\.in"/);
  assert.match(emailHtml, /<td[^>]*>Sample Guest<\/td>/);
  assert.match(emailHtml, /<td[^>]*>Classic Room<\/td>/);
  assert.match(emailHtml, /href="https:\/\/example\.test\/confirm"/);
  assert.match(emailHtml, /Cancellation terms/);
  assert.match(emailHtml, /Hotel Voucher PDF Attached/);
  assert.equal((emailHtml.match(/Total payable to hotel/g) || []).length, 1);
  assert.doesNotMatch(emailHtml, /dvi-premium-hotel-voucher|#f3e9fc/);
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
