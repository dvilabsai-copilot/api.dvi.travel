import assert from 'node:assert/strict';
import test from 'node:test';
import nodemailer from 'nodemailer';
import { createSmtpTransport } from '../src/common/utils/smtp-transport';
import { prepareVoucherEmail } from '../src/modules/itineraries/services/voucher-email-delivery';

test('staging SMTP limits To, CC, BCC and an explicit envelope to the test inbox', async (t) => {
  const initial = process.env.SMTP_RECIPIENT_OVERRIDE;
  t.after(() => {
    if (initial === undefined) delete process.env.SMTP_RECIPIENT_OVERRIDE;
    else process.env.SMTP_RECIPIENT_OVERRIDE = initial;
  });
  const createTransport = nodemailer.createTransport.bind(nodemailer);
  t.mock.method(nodemailer, 'createTransport', () => createTransport({ streamTransport: true, buffer: true }));

  const message = {
    from: 'staging@example.com',
    to: ['guest@example.com', 'hotel@example.com'],
    cc: 'ops@example.com',
    bcc: 'audit@example.com',
    subject: 'Voucher',
    text: 'Voucher',
    html: '<p>Voucher</p>',
    envelope: { from: 'bounce@example.com', to: ['hidden@example.com'] },
  };
  process.env.SMTP_RECIPIENT_OVERRIDE = 'test@example.com';
  const staging = createSmtpTransport({});
  const delivered = await staging.sendMail(message);
  assert.deepEqual(delivered.envelope, { from: 'bounce@example.com', to: ['test@example.com'] });
  const headers = delivered.message.toString().split('\r\n\r\n')[0];
  assert.match(headers, /^To: test@example\.com$/im);
  assert.doesNotMatch(headers, /^(Cc|Bcc):/im);

  const voucher = prepareVoucherEmail(message, 'intended-recipients');
  assert.equal(voucher.demo, true);
  assert.equal(voucher.options.to, 'test@example.com');

  const account = createSmtpTransport({}, 'account');
  await assert.rejects(account.sendMail(message), /Account email is limited/);
  const otp = await account.sendMail({ ...message, to: 'test@example.com' });
  assert.deepEqual(otp.envelope.to, ['test@example.com']);

  process.env.SMTP_RECIPIENT_OVERRIDE = 'test@example.com,other@example.com';
  assert.throws(() => createSmtpTransport({}), /must be a single email address/);

  delete process.env.SMTP_RECIPIENT_OVERRIDE;
  const live = await createSmtpTransport({}).sendMail({ ...message, envelope: undefined });
  assert.deepEqual(live.envelope.to, ['guest@example.com', 'hotel@example.com', 'ops@example.com', 'audit@example.com']);
  assert.equal(prepareVoucherEmail(message, 'intended-recipients').options, message);
});
