import assert from 'node:assert/strict';
import test from 'node:test';
import nodemailer from 'nodemailer';
import { HotelBlockEmailService } from '../src/modules/itineraries/services/hotel-block-email.service';

test('demo and manual Hotel Stays vouchers can use the configured TLS relay', async (t) => {
  const settings = {
    SMTP_HOST: 'smtp.example.com',
    SMTP_PORT: '587',
    SMTP_SECURE: 'false',
    SMTP_FROM: 'sales@example.com',
    SMTP_USER: 'smtp-user',
    SMTP_PASS: 'test-only',
    HOTEL_VOUCHER_SMTP_RELAY_PORT: '1587',
    VOUCHER_EMAIL_DEMO_RECIPIENT: 'demo@example.com',
  };
  for (const [key, value] of Object.entries(settings)) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = value;
  }
  const transports: unknown[] = [];
  const messages: nodemailer.SendMailOptions[] = [];
  t.mock.method(nodemailer, 'createTransport', (options: unknown) => {
    transports.push(options);
    return {
      sendMail: async (message: nodemailer.SendMailOptions) => {
        messages.push(message);
        return { rejected: [] };
      },
    };
  });
  const service = new HotelBlockEmailService({} as any);
  const voucher = { subject: 'Hotel Voucher', text: 'Voucher', html: '<p>Voucher</p>' };
  for (const hotel of ['first@example.com', 'second@example.com']) {
    await service.dispatchOfflineVoucher([hotel], voucher, undefined, true, 'expert@example.com');
  }
  assert.equal(transports.length, 1);
  assert.deepEqual(transports[0], {
    host: '127.0.0.1', port: 1587, requireTLS: true, tls: { servername: 'smtp.example.com' },
    secure: false, auth: { user: 'smtp-user', pass: 'test-only' },
  });
  assert.deepEqual(messages.map((message) => message.to), ['demo@example.com', 'demo@example.com']);
  for (const message of messages) {
    assert.match(String(message.html), /<strong>CC:<\/strong> expert@example\.com/);
    assert.equal(message.cc, undefined);
  }

  const intended = ['hotel@example.com', 'reservations@example.com'];
  assert.deepEqual(await service.dispatchOfflineVoucher(
    intended, voucher, 'expert@example.com', true, 'expert@example.com', 'intended-recipients',
  ), { demo: false, partial: false });
  assert.equal(transports.length, 1);
  assert.deepEqual(messages[2].to, intended);
  assert.deepEqual(messages[2].cc, ['expert@example.com']);
  assert.equal(messages[2].replyTo, 'expert@example.com');
  assert.equal(messages[2].html, voucher.html);
  assert.equal(messages[2].text, voucher.text);

  delete process.env.VOUCHER_EMAIL_DEMO_RECIPIENT;
  await service.dispatchOfflineVoucher(['hotel@example.com'], voucher, undefined, true);
  assert.equal(transports.length, 2);
  assert.equal((transports[1] as { host: string }).host, 'smtp.example.com');
  assert.deepEqual(messages[3].to, ['hotel@example.com']);

  process.env.VOUCHER_EMAIL_DEMO_RECIPIENT = 'demo@example.com';
  delete process.env.HOTEL_VOUCHER_SMTP_RELAY_PORT;
  await service.dispatchOfflineVoucher(['hotel@example.com'], voucher, undefined, true);
  assert.equal(transports.length, 2);
  assert.equal(messages[4].to, 'demo@example.com');

  await service.dispatchOfflineVoucher(['hotel@example.com'], voucher, undefined, true, undefined, 'intended-recipients');
  assert.equal(transports.length, 2);
  assert.deepEqual(messages[5].to, ['hotel@example.com']);
  assert.equal(messages[5].html, voucher.html);

  process.env.HOTEL_VOUCHER_SMTP_RELAY_PORT = '65536';
  const invalid = new HotelBlockEmailService({} as any);
  await assert.rejects(invalid.dispatchOfflineVoucher(['hotel@example.com'], voucher, undefined, true), /relay port is invalid/);
  assert.equal(messages.length, 6);
});

test('offline voucher From header includes the configured sender name or the legacy default', async () => {
  const originalAddress = process.env.SMTP_FROM;
  const originalName = process.env.SMTP_FROM_NAME;
  try {
    process.env.SMTP_FROM = 'sales@example.com';
    const service = new HotelBlockEmailService({
      dvi_global_settings: { findFirst: async () => null },
    } as any);
    const transport = nodemailer.createTransport({ streamTransport: true, buffer: true });
    let header = '';
    (service as any).getTransporter = () => ({
      sendMail: async (message: nodemailer.SendMailOptions) => {
        const sent = await transport.sendMail(message);
        header = sent.message.toString().split('\r\n').find((line) => line.startsWith('From:')) ?? '';
        return sent;
      },
    });
    const voucher = { subject: 'Hotel Voucher', text: 'Voucher', html: '<p>Voucher</p>' };
    process.env.SMTP_FROM_NAME = 'Reservations Team';
    await service.dispatchOfflineVoucher(['hotel@example.com'], voucher);
    assert.equal(header, 'From: Reservations Team <sales@example.com>');
    delete process.env.SMTP_FROM_NAME;
    await service.dispatchOfflineVoucher(['hotel@example.com'], voucher);
    assert.equal(header, 'From: Do View Holidays <sales@example.com>');
  } finally {
    if (originalAddress === undefined) delete process.env.SMTP_FROM;
    else process.env.SMTP_FROM = originalAddress;
    if (originalName === undefined) delete process.env.SMTP_FROM_NAME;
    else process.env.SMTP_FROM_NAME = originalName;
  }
});

test('hotel-hold release, reminder, and expiry route to intended recipients when enabled', async (t) => {
  const settings = {
    HOTEL_BLOCK_EMAIL_ENABLED: 'true',
    HOTEL_HOLD_USE_INTENDED_RECIPIENTS: undefined,
    SMTP_RECIPIENT_OVERRIDE: undefined,
    DEMO_HOTEL_EMAIL: undefined,
    SMTP_FROM: 'sender@example.com',
  };
  for (const [key, value] of Object.entries(settings)) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const messages: nodemailer.SendMailOptions[] = [];
  const service = new HotelBlockEmailService({
    dvi_global_settings: { findFirst: async () => ({ cc_email_id: 'operations@example.com' }) },
  } as any);
  t.mock.method(service as any, 'getTransporter', () => ({
    sendMail: async (message: nodemailer.SendMailOptions) => {
      messages.push(message);
      return { messageId: 'test' };
    },
  }));

  const request = {
    hotelName: 'Test Hotel', provider: 'OFFLINE', checkIn: '2026-11-22',
    checkOut: '2026-11-23', roomType: 'Deluxe', roomCount: 1,
  };
  const input = {
    quotationReference: 'DVI-TEST',
    request,
    itineraryUrl: 'https://example.com/itinerary',
    recipients: [
      { role: 'Agent' as const, name: 'Selected Agent', email: 'agent@example.com' },
      { role: 'Travel Expert' as const, name: 'Assigned Expert', email: 'expert@example.com' },
    ],
  };
  const release = () => service.dispatch({
    recipient: 'hotel@example.com',
    quotationReference: input.quotationReference,
    request: { ...request, emailKind: 'RELEASE' },
  });

  assert.equal((await release()).testDelivery, true);
  assert.equal(messages[0].to, 'dhisoftai@gmail.com');

  process.env.HOTEL_HOLD_USE_INTENDED_RECIPIENTS = 'true';
  const results = [
    await release(),
    await service.dispatchReminder({ ...input, remainingTime: '2 hours' }),
    await service.dispatchAgentHoldExpired(input),
  ];
  const expected = [
    'hotel@example.com',
    'agent@example.com, expert@example.com',
    'agent@example.com, expert@example.com',
  ];
  assert.deepEqual(results.map(({ recipient }) => recipient), expected);
  for (const [index, message] of messages.slice(1).entries()) {
    assert.equal(message.to, expected[index]);
    assert.deepEqual(message.cc, ['operations@example.com']);
    assert.doesNotMatch(String(message.text), /TEST NOTICE|DEMO NOTICE/);
    assert.doesNotMatch(String(message.html), /TEST NOTICE|DEMO NOTICE/i);
    assert.equal(results[index].testDelivery, false);
  }

  process.env.DEMO_HOTEL_EMAIL = 'true';
  assert.equal((await release()).testDelivery, true);
  assert.equal(messages.at(-1)?.to, 'dhisoftai@gmail.com');
});

test('the shared voucher setting redirects configured delivery and preserves live addressing', async (t) => {
  const previousInbox = process.env.VOUCHER_EMAIL_DEMO_RECIPIENT;
  const previousHotelDemo = process.env.DEMO_HOTEL_EMAIL;
  process.env.DEMO_HOTEL_EMAIL = 'true';
  t.after(() => {
    if (previousInbox === undefined) delete process.env.VOUCHER_EMAIL_DEMO_RECIPIENT;
    else process.env.VOUCHER_EMAIL_DEMO_RECIPIENT = previousInbox;
    if (previousHotelDemo === undefined) delete process.env.DEMO_HOTEL_EMAIL;
    else process.env.DEMO_HOTEL_EMAIL = previousHotelDemo;
  });
  const service = new HotelBlockEmailService({
    dvi_global_settings: { findFirst: async () => ({ cc_email_id: 'sales@example.com' }) },
  } as any);
  let sent: nodemailer.SendMailOptions | undefined;
  (service as any).getTransporter = () => ({ sendMail: async (message: nodemailer.SendMailOptions) => {
    sent = message;
    return { rejected: [] };
  } });
  const subject = 'DVi Holidays - Hotel Voucher of Itinerary #QUOTE-001';
  const html = '<!doctype html><html><body><p>Voucher</p></body></html>';
  const message = { subject, text: 'Voucher', html };
  const recipients = ['hotel@example.com', 'reservations@example.com'];
  process.env.VOUCHER_EMAIL_DEMO_RECIPIENT = 'demo@example.com';
  assert.deepEqual(await service.dispatchOfflineVoucher(
    recipients, message, 'expert@example.com',
  ), { demo: true, partial: false });
  assert.equal(sent?.to, 'demo@example.com');
  assert.equal(sent?.subject, subject);
  assert.equal(sent?.cc, undefined);
  assert.equal(sent?.bcc, undefined);
  assert.equal(sent?.replyTo, undefined);
  assert.match(String(sent?.html), /^<!doctype html><html><body><div/);
  assert.match(String(sent?.html), /<strong>To:<\/strong> hotel@example.com, reservations@example.com/);
  assert.match(String(sent?.html), /<strong>CC:<\/strong> sales@example.com/);
  assert.match(String(sent?.html), /<strong>BCC:<\/strong> None/);
  assert.match(String(sent?.text), /CC: sales@example.com\nBCC: None/);

  await service.dispatchOfflineVoucher(recipients, message, 'expert@example.com', true);
  assert.match(String(sent?.html), /<strong>CC:<\/strong> None/);

  await service.dispatchOfflineVoucher(recipients, message, 'expert@example.com', true, 'expert@example.com');
  assert.equal(sent?.to, 'demo@example.com');
  assert.equal(sent?.cc, undefined);
  assert.match(String(sent?.html), /<strong>CC:<\/strong> expert@example.com/);

  process.env.VOUCHER_EMAIL_DEMO_RECIPIENT = '';
  assert.deepEqual(await service.dispatchOfflineVoucher(
    recipients, message, 'expert@example.com',
  ), { demo: false, partial: false });
  assert.deepEqual(sent?.to, recipients);
  assert.deepEqual(sent?.cc, ['sales@example.com']);
  assert.equal(sent?.replyTo, 'expert@example.com');
  assert.equal(sent?.html, html);
  assert.equal(sent?.text, 'Voucher');

  await service.dispatchOfflineVoucher(recipients, message, undefined, true);
  assert.deepEqual(sent?.to, recipients);
  assert.equal(sent?.cc, undefined);
  assert.equal(sent?.html, html);

  await service.dispatchOfflineVoucher(recipients, message, 'expert@example.com', true, 'expert@example.com');
  assert.deepEqual(sent?.to, recipients);
  assert.deepEqual(sent?.cc, ['expert@example.com']);
  assert.equal(sent?.replyTo, 'expert@example.com');

  await service.dispatchOfflineVoucher(recipients, message, 'Hotel@Example.com', true, 'Hotel@Example.com');
  assert.equal(sent?.cc, undefined);
});

test('lifecycle email dispatch always uses the requested test inbox and records intended recipients', async () => {
  const previousEnabled = process.env.HOTEL_BLOCK_EMAIL_ENABLED;
  const previousDemo = process.env.DEMO_HOTEL_EMAIL;
  const previousDemoRecipient = process.env.DEMO_HOTEL_EMAIL_RECIPIENT;
  try {
    process.env.HOTEL_BLOCK_EMAIL_ENABLED = 'true';
    process.env.DEMO_HOTEL_EMAIL = 'true';
    const service = new HotelBlockEmailService({
      dvi_global_settings: { findFirst: async () => ({ cc_email_id: 'sales@dvi.co.in' }) },
    } as any);
    const messages: any[] = [];
    (service as any).getTransporter = () => ({ sendMail: async (message: any) => { messages.push(message); return { messageId: `test-${messages.length}` }; } });
    const recipients = [
      { role: 'Agent' as const, name: 'Selected Agent', email: 'agent@real-domain.example' },
      { role: 'Travel Expert' as const, name: 'Assigned Expert', email: 'expert@real-domain.example' },
    ];
    const request = { hotelName: 'Test Hotel', provider: 'OFFLINE', checkIn: '2026-11-22', checkOut: '2026-11-23', roomType: 'Deluxe', roomCount: 1 };

    const reminder = await service.dispatchReminder({ recipients, quotationReference: 'DVI-TEST', itineraryUrl: 'http://localhost/itinerary', request, remainingTime: '2 hours' });
    const expired = await service.dispatchAgentHoldExpired({ recipients, quotationReference: 'DVI-TEST', itineraryUrl: 'http://localhost/itinerary', request });
    const release = await service.dispatch({ recipient: 'hotel@real-domain.example', quotationReference: 'DVI-TEST', request: { ...request, emailKind: 'RELEASE' } });
    const holdNotice = await service.dispatch({ recipient: 'hotel@real-domain.example', quotationReference: 'DVI-TEST', request: { ...request, emailKind: 'HOLD_NOTICE' } });
    const holdCreated = await service.dispatchAgentHoldCreated({ recipients, quotationReference: 'DVI-TEST', itineraryUrl: 'https://staging.dvi.travel/itinerary-details/DVI-TEST', request });

    assert.deepEqual(messages.map(({ to }) => to), Array(5).fill('dhisoftai@gmail.com'));
    for (const message of messages.slice(0, 2)) {
      assert.match(message.text, /TEST NOTICE/);
      assert.match(message.text, /Agent: Selected Agent/);
      assert.match(message.text, /Travel Expert: Assigned Expert/);
      assert.match(message.text, /not been contacted/i);
    }
    assert.match(messages[2].text, /TEST NOTICE/);
    assert.match(messages[2].text, /Intended hotelier email: hotel@real-domain\.example/);
    assert.match(messages[2].text, /not been contacted/i);
    assert.match(messages[3].text, /TEST NOTICE/);
    assert.match(messages[3].text, /Intended hotelier email: hotel@real-domain\.example/);
    assert.match(messages[3].text, /not been contacted/i);
    assert.match(messages[4].text, /TEST NOTICE/);
    assert.match(messages[4].text, /Travel Expert: Assigned Expert \(expert@real-domain\.example\)/);
    assert.doesNotMatch(messages[4].text, /Agent: Selected Agent|agent@real-domain\.example/);
    assert.deepEqual(messages[4].cc, ['sales@dvi.co.in']);
    assert.match(messages[4].text, /not been contacted/i);
    assert.equal(reminder.testDelivery, true);
    assert.equal(expired.testDelivery, true);
    assert.equal(release.testDelivery, true);
    assert.equal(holdNotice.testDelivery, true);
    assert.equal(holdCreated.testDelivery, true);
  } finally {
    if (previousEnabled === undefined) delete process.env.HOTEL_BLOCK_EMAIL_ENABLED;
    else process.env.HOTEL_BLOCK_EMAIL_ENABLED = previousEnabled;
    if (previousDemo === undefined) delete process.env.DEMO_HOTEL_EMAIL;
    else process.env.DEMO_HOTEL_EMAIL = previousDemo;
    if (previousDemoRecipient === undefined) delete process.env.DEMO_HOTEL_EMAIL_RECIPIENT;
    else process.env.DEMO_HOTEL_EMAIL_RECIPIENT = previousDemoRecipient;
  }
});

test('pending-payment hold-created email is addressed only to the Travel Expert when live delivery is enabled', async () => {
  const previousEnabled = process.env.HOTEL_BLOCK_EMAIL_ENABLED;
  const previousDemo = process.env.DEMO_HOTEL_EMAIL;
  try {
    process.env.HOTEL_BLOCK_EMAIL_ENABLED = 'true';
    process.env.DEMO_HOTEL_EMAIL = 'false';
    const service = new HotelBlockEmailService({
      dvi_global_settings: { findFirst: async () => ({ cc_email_id: 'sales@dvi.co.in' }) },
    } as any);
    let sentMessage: any;
    (service as any).getTransporter = () => ({
      sendMail: async (message: any) => { sentMessage = message; return { messageId: 'live-test' }; },
    });

    const result = await service.dispatchAgentHoldCreated({
      recipients: [
        { role: 'Agent', name: 'Selected Agent', email: 'agent@real-domain.example' },
        { role: 'Travel Expert', name: 'Assigned Expert', email: 'expert@real-domain.example' },
      ],
      quotationReference: 'DVI-TEST',
      itineraryUrl: 'https://staging.dvi.travel/itinerary-details/DVI-TEST',
      request: { hotelName: 'Test Hotel', provider: 'OFFLINE', checkIn: '2026-11-22', checkOut: '2026-11-23', roomType: 'Deluxe', roomCount: 1 },
    });

    assert.equal(sentMessage.to, 'expert@real-domain.example');
    assert.deepEqual(sentMessage.cc, ['sales@dvi.co.in']);
    assert.doesNotMatch(sentMessage.to, /agent@real-domain\.example/);
    assert.equal(result.testDelivery, false);
  } finally {
    if (previousEnabled === undefined) delete process.env.HOTEL_BLOCK_EMAIL_ENABLED;
    else process.env.HOTEL_BLOCK_EMAIL_ENABLED = previousEnabled;
    if (previousDemo === undefined) delete process.env.DEMO_HOTEL_EMAIL;
    else process.env.DEMO_HOTEL_EMAIL = previousDemo;
  }
});
