import { isEmail } from 'class-validator';
import nodemailer from 'nodemailer';
import type SMTPTransport from 'nodemailer/lib/smtp-transport';

export function smtpRecipientOverride(): string | undefined {
  const recipient = process.env.SMTP_RECIPIENT_OVERRIDE?.trim();
  if (recipient && !isEmail(recipient)) {
    throw new Error('SMTP_RECIPIENT_OVERRIDE must be a single email address.');
  }
  return recipient || undefined;
}

export function createSmtpTransport(
  options: SMTPTransport.Options,
  kind: 'notification' | 'account' = 'notification',
) {
  const recipient = smtpRecipientOverride();
  const transport = nodemailer.createTransport(options);
  if (!recipient) return transport;

  transport.use('compile', (mail, done) => {
    if (mail.data.raw) {
      return done(new Error('Raw email is unavailable with an SMTP recipient override.'));
    }
    if (kind === 'account' && (
      typeof mail.data.to !== 'string' ||
      mail.data.to.trim().toLowerCase() !== recipient.toLowerCase()
    )) {
      return done(new Error('Account email is limited to the configured SMTP test inbox.'));
    }
    mail.data.to = recipient;
    delete mail.data.cc;
    delete mail.data.bcc;
    if (mail.data.envelope) {
      mail.data.envelope = { from: mail.data.envelope.from || '', to: [recipient] };
    }
    done();
  });

  // An explicit SMTP envelope can otherwise override the visible recipient fields.
  transport.use('stream', (mail, done) => {
    const { from } = mail.message.getEnvelope();
    mail.message.setEnvelope({ from: from || '', to: recipient });
    done();
  });
  return transport;
}
