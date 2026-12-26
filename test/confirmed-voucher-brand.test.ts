import assert from 'node:assert/strict';
import test from 'node:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadConfirmedAgentVoucherBrand, readAgentVoucherLogo } from '../src/modules/itineraries/services/confirmed-voucher-brand';
import { renderOfflineHotelVoucher } from '../src/modules/itineraries/templates/offline-hotel-voucher.template';
import { renderTransportVoucherHtml } from '../src/modules/itineraries/templates/transport-voucher.template';
import type { TransportVoucherDetails } from '../src/modules/itineraries/dto/transport-voucher-details.dto';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ioAAAAASUVORK5CYII=', 'base64');
const logo = 'data:image/png;base64,' + png.toString('base64');

test('agent logo prefers invoice, then site; unsafe or missing paths do not use DVI logo', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'voucher-brand-'));
  try {
    const gallery = path.join(root, 'public', 'uploads', 'agent_gallery');
    fs.mkdirSync(gallery, { recursive: true });
    fs.writeFileSync(path.join(gallery, 'invoice.png'), png);
    fs.writeFileSync(path.join(gallery, 'site.png'), png);
    fs.writeFileSync(path.join(gallery, 'broken.jpg'), 'not an image');
    assert.equal(readAgentVoucherLogo(root, ['invoice.png', 'site.png'])?.dataUri, logo);
    assert.equal(readAgentVoucherLogo(root, ['missing.png', '/uploads/agent_gallery/site.png'])?.dataUri, logo);
    assert.equal(readAgentVoucherLogo(root, ['broken.jpg', '../site.png', 'https://other.example/site.png', '/uploads/logo/dvi-voucher-logo.png']), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('brand comes from the assigned confirmed agent, with name fallback and no DVI logo', async () => {
  const calls: number[] = [];
  const prisma = {
    dvi_confirmed_itinerary_plan_details: { findFirst: async ({ where }: any) => {
      assert.equal(where.itinerary_plan_ID, 42);
      return { agent_id: 7 };
    } },
    dvi_agent: { findFirst: async ({ where }: any) => {
      calls.push(where.agent_ID);
      return { agent_name: 'Example Agent', agent_email_id: 'agent@example.test' };
    } },
    dvi_agent_configuration: { findFirst: async ({ where }: any) => {
      calls.push(where.agent_id);
      return { company_name: 'Example Travel', invoice_logo: null };
    } },
  };
  const result = await loadConfirmedAgentVoucherBrand(prisma as any, 42, os.tmpdir());
  assert.deepEqual(calls, [7, 7]);
  assert.equal(result?.name, 'Example Travel');
  assert.equal(result?.email, 'agent@example.test');
  assert.equal(result?.logo, null);
  prisma.dvi_confirmed_itinerary_plan_details.findFirst = async () => ({ agent_id: 0 });
  assert.equal(await loadConfirmedAgentVoucherBrand(prisma as any, 42, os.tmpdir()), null);
  assert.deepEqual(calls, [7, 7]);
});

const flight = { airline: '', flightNo: '', from: '', to: '', date: '', time: '' };
const vehicle = { type: 'Sedan', vehicleNo: 'TEST-123', seatingCapacity: '4', ac: 'AC', luggageSpace: '2', insurance: '--' };
const transport: TransportVoucherDetails = {
  voucher: { voucherNo: 'V123', date: '22 Dec 2026', title: 'QUOTE123', dateRange: '22-23 Dec' },
  company: { name: 'Example Travel', tagline: '', phone: '12345', email: 'agent@example.test', website: '' },
  guest: { name: 'Guest Example', pax: '2 Adults', contactNo: '--', email: '--', pickupLocation: 'City A', dropLocation: 'City B' },
  trip: { tourType: 'Private', travelRegion: 'City A - City B', checkInDate: '22 Dec', checkOutDate: '23 Dec', duration: '2 Days' },
  flight: { arrival: flight, departure: flight }, vehicle, vehicles: [vehicle],
  days: [{ dayNo: 1, date: '22 Dec', weekday: 'Tue', routeAndPlaces: 'City A', travelRoute: 'City A', startTime: '08:00', endTime: '18:00' }],
  footer: { inclusions: ['Vehicle'], notes: ['Note'], emergencyPhone: '12345', emergencyEmail: 'agent@example.test' },
};

test('transport agent header uses the agent logo and address, not DVI header', () => {
  const agent = renderTransportVoucherHtml(transport, { agentBranded: true, agentAddress: 'Example Street', logoDataUri: logo });
  assert.ok(agent.includes(logo));
  assert.match(agent, /Example Street/);
  assert.match(agent, /Guest Example/);
  assert.doesNotMatch(agent, /DoView Holidays India Pvt\. Ltd\./);
  assert.doesNotMatch(agent, /<div class="dvi-mark">DVI<\/div>/);
  const noLogo = renderTransportVoucherHtml(transport, { agentBranded: true });
  assert.match(noLogo, /Example Travel/);
  assert.doesNotMatch(noLogo, /<div class="dvi-mark">DVI<\/div>/);
  assert.match(renderTransportVoucherHtml(transport), /DoView Holidays India Pvt\. Ltd\./);
});

test('hotel agent voucher keeps booking data, changes logo, and removes DVI supplier promotions; legacy unchanged', () => {
  const context = {
    quote: 'QUOTE123', siteTitle: 'Example Travel', logoUrl: logo, customerName: 'Guest Example',
    customerSalutation: 'Mr', occupancy: '2 Adults',
    travelExpert: { name: 'Example Travel', phone: '12345', email: 'agent@example.test' },
  };
  const stay = { routeId: 1, hotelKey: 'offline:1', hotelName: 'Example Hotel', checkIn: '2026-12-22', checkOut: '2026-12-23' };
  const details = { confirmedBy: 'Hotel desk', emails: [], phone: '12345', status: 'confirmed' as const,
    rooms: [{ category: 'Deluxe', quantity: 1, rate: 1000, extraBeds: 0, extraBedRate: 0, childrenWithoutBed: 0, childWithoutBedRate: 0 }],
    cancellationPolicies: [],
  };
  const legacy = renderOfflineHotelVoucher(context, stay, details, { brandedPreview: true, hidePrices: true }).html;
  const explicitLegacy = renderOfflineHotelVoucher(context, stay, details, { brandedPreview: true, hidePrices: true, agentBranded: false }).html;
  assert.equal(legacy, explicitLegacy);
  const agent = renderOfflineHotelVoucher(context, stay, details, { brandedPreview: true, hidePrices: true, agentBranded: true }).html;
  assert.ok(agent.includes(logo));
  assert.match(agent, /Example Hotel/);
  assert.match(agent, /Guest Example/);
  assert.match(agent, /Deluxe/);
  assert.match(agent, /QUOTE123/);
  assert.doesNotMatch(agent, /Grow Your Hotel Business with|Partner with DVI Holidays|DOVIEW HOLIDAY INDIA PVT LTD/);
  const noLogo = renderOfflineHotelVoucher({ ...context, logoUrl: undefined }, stay, details, { brandedPreview: true, hidePrices: true, agentBranded: true }).html;
  assert.match(noLogo, /<strong>Example Travel<\/strong>/);
  assert.match(legacy, /Grow Your Hotel Business with/);
});
