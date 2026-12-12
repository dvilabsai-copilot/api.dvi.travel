import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import type { Prisma, dvi_itinerary_plan_details } from '@prisma/client';
import { approvedRowsEvidence, planApprovedHotspotRebuild, type ApprovedDay, type RebuildRows } from '../src/modules/itineraries/engines/helpers/approved-hotspot-rebuild';
import type { SavedDay } from '../src/modules/itineraries/services/daily-optimization.types';
import { approvalHash, approvedTimelineHash, itineraryApprovalEnabled } from '../src/modules/itineraries/services/itinerary-approval-state';
import { ItineraryApprovalController } from '../src/modules/itineraries/itinerary-approval.controller';
import type { ItineraryApprovalService } from '../src/modules/itineraries/services/itinerary-approval.service';
import { proposedMapStops } from '../src/modules/itineraries/services/itinerary-approval.service';

const day: SavedDay = {
  quoteId: 'PHASE4-TEST', routeId: 8, day: 1, date: '2026-12-28', savedDate: '2026-12-28', route: { from: 'Airport', to: 'City' },
  start: 720, deadline: 1200, arrival: 720, departureKind: null, departure: null, lunch: true, vehicle: 'own',
  sightseeingAllowed: true, points: [], vias: [], fixed: [], candidates: [], approved: [], blockers: [], warnings: [],
  saved: { stops: [], arrival: null, scheduledDriveMinutes: null, recordedDriveMinutes: null, recordedKm: null, discrepancies: [] },
};
const approved: ApprovedDay = { day, warnings: [], policy: { kind: 'hotel', target: 1180, minutes: 20 },
  proposed: { arrival: 1060, road: { km: 22.5, minutes: 69 }, bufferedDriveMinutes: 100, waitingMinutes: 75,
    sightseeingMinutes: 60, arrivalMarginMinutes: 120, stops: [
      { ref: 'via1', name: 'Required way point', kind: 'via', id: null, departPrevious: 720, arrive: 755, start: 755, end: 755,
        roadMinutes: 23, bufferedDriveMinutes: 35, km: 10, fallback: false },
      { ref: 'h66', name: 'Temple', kind: 'visit', id: 66, departPrevious: 825, arrive: 850, start: 900, end: 960,
        roadMinutes: 14, bufferedDriveMinutes: 25, km: 4, fallback: false },
      { ref: 'end', name: 'Hotel', kind: 'end', id: null, departPrevious: 1020, arrive: 1060, start: 1060, end: 1060,
        roadMinutes: 32, bufferedDriveMinutes: 40, km: 8.5, fallback: false },
    ] },
};
const empty: RebuildRows = { timeline: [], entries: [], parking: [] };
test('manual fit map follows validated refs including via and destination, preserving wait and road data', () => {
  const point = { lat: 9, lon: 77 };
  const stops = proposedMapStops({ ...day, points: [{ ref: 'h66', name: 'Temple', point }] }, approved.proposed, 700);
  assert.deepEqual(stops.map(stop => stop.kind), ['start', 'via', 'visit', 'end']);
  assert.equal(stops[0].start, 700);
  assert.equal(stops[1].point, null);
  assert.deepEqual(stops[2], { kind: 'visit', name: 'Temple', point, hotspotId: 66, start: 900, end: 960,
    incoming: { start: 825, end: 850, km: 4 } });
  assert.equal(stops[3].incoming?.km, 8.5);
});
const plan = { itinerary_plan_ID: 17, entry_ticket_required: 1, nationality: 101,
  total_adult: 2, total_children: 1, total_infants: 0 } as dvi_itinerary_plan_details;
const fakeDb = (links: { route_hotspot_ID: number }[] = []) => ({
  dvi_hotspot_place: { findMany: async () => [{ hotspot_ID: 66, hotspot_adult_entry_cost: 125, hotspot_child_entry_cost: 50 }] },
  dvi_itinerary_route_activity_details: { findMany: async () => links },
}) as unknown as Prisma.TransactionClient;

test('materializes approved via, separate lunch, waits and directional driving, visit prices and hotel arrival', async () => {
  const planned = await planApprovedHotspotRebuild(fakeDb(), plan, 2, [approved], empty);
  const evidence = approvedRowsEvidence(planned);
  const route = evidence.timeline.map(row => row.slice(2, 13));
  assert.deepEqual(route.find(row => row[6] === 'Lunch Break')?.slice(2, 4), [780, 825]);
  assert.deepEqual(route.find(row => row[6] === 'Required way point')?.slice(0, 8), [3, 0, 720, 755, 0, 1, 'Required way point', 0]);
  const visit = planned.timeline.find(row => row.item_type === 4);
  assert.equal(visit?.hotspot_amout, 300);
  assert.deepEqual(planned.entries.map(entry => entry.entry_ticket_cost), [125, 125, 50]);
  assert.equal(evidence.timeline.filter(row => row[2] === 6)[0][5], 1060);
  assert.equal(evidence.timeline.reduce((sum, row) => sum + Number(row[12] || 0), 0), 22.5);
  assert.equal(approvalHash(planned.entries), approvalHash(JSON.parse(JSON.stringify(planned.entries))));
});

test('keeps the original row id and times for an attached activity and rejects a missing link', async () => {
  const original = (await planApprovedHotspotRebuild(fakeDb(), plan, 2, [approved], empty)).timeline.find(row => row.item_type === 4)!;
  const before = { ...empty, timeline: [{ ...original, route_hotspot_ID: 51, hotspot_plan_own_way: 1 }] } as unknown as RebuildRows;
  const fixed: ApprovedDay = { ...approved, proposed: { ...approved.proposed, stops: approved.proposed.stops.map(stop =>
    stop.id === 66 ? { ...stop, kind: 'fixed' } : stop) } };
  const planned = await planApprovedHotspotRebuild(fakeDb([{ route_hotspot_ID: 51 }]), plan, 2, [fixed], before);
  assert.equal(planned.timeline.find(row => row.item_type === 4)?.route_hotspot_ID, 51);
  await assert.rejects(planApprovedHotspotRebuild(fakeDb([{ route_hotspot_ID: 51 }]), plan, 2, [fixed], empty), /linked visit/);
});

test('approval display fingerprint expires on a visit-time or saved-leg change', () => {
  const row = {
    route_hotspot_ID: 17, hotspot_order: 2, item_type: 3, hotspot_ID: 66, status: 1, deleted: 0,
    allow_break_hours: 0, allow_via_route: 0, via_location_name: null, hotspot_travelling_distance: '5.10',
    hotspot_start_time: new Date('1970-01-01T08:00:00Z'), hotspot_end_time: new Date('1970-01-01T08:20:00Z'),
  };
  const saved = approvedTimelineHash([row]);
  assert.equal(saved, approvedTimelineHash([JSON.parse(JSON.stringify(row))]));
  assert.notEqual(saved, approvedTimelineHash([{ ...row, hotspot_end_time: new Date('1970-01-01T08:21:00Z') }]));
  assert.notEqual(saved, approvedTimelineHash([{ ...row, hotspot_travelling_distance: '5.20' }]));
});

test('enables approvals for staging and loopback development without using the database name', () => {
  const prior = Object.fromEntries(['BASE_URL', 'DATABASE_URL', 'NODE_ENV', 'LISTEN_HOST'].map(key => [key, process.env[key]]));
  try {
    const controller = new ItineraryApprovalController({ apply: () => 'stub' } as unknown as ItineraryApprovalService);
    process.env.BASE_URL = 'https://api.dvi.travel';
    process.env.DATABASE_URL = 'mysql://test@localhost/dvi_staging_preview';
    process.env.NODE_ENV = 'production';
    process.env.LISTEN_HOST = '127.0.0.1';
    const admin = { hostname: 'staging.dvi.travel', user: { roleID: 1, userId: 12 } };
    assert.equal(itineraryApprovalEnabled(), false);
    assert.throws(() => controller.apply(admin, 'DVI-QA', 42, { confirmed: true }), /Not Found/);

    process.env.BASE_URL = 'https://staging.dvi.travel';
    process.env.DATABASE_URL = 'mysql://test@localhost/dvi_main';
    assert.equal(itineraryApprovalEnabled(), true);
    assert.throws(() => controller.apply({ ...admin, user: { ...admin.user, isImpersonating: true } }, 'DVI-QA', 42, { confirmed: true }), /Forbidden/);
    assert.throws(() => controller.apply(admin, 'DVI-QA', 42), /Confirm/);
    assert.equal(controller.apply(admin, 'DVI-QA', 42, { confirmed: true }), 'stub');

    process.env.BASE_URL = 'http://localhost:4006';
    process.env.NODE_ENV = 'development';
    assert.equal(itineraryApprovalEnabled(), true);
    process.env.LISTEN_HOST = '0.0.0.0';
    assert.equal(itineraryApprovalEnabled(), false);
  } finally {
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
