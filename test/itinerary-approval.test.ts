import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import type { Prisma, dvi_itinerary_plan_details } from '@prisma/client';
import { approvedRowsEvidence, planApprovedHotspotRebuild, type ApprovedDay, type RebuildRows } from '../src/modules/itineraries/engines/helpers/approved-hotspot-rebuild';
import type { SavedDay } from '../src/modules/itineraries/services/daily-optimization.types';
import { approvalHash, approvedTimelineHash, itineraryApprovalEnabled, loadAppliedItineraryDays, manualAiFitEnabled } from '../src/modules/itineraries/services/itinerary-approval-state';
import { ItineraryApprovalController } from '../src/modules/itineraries/itinerary-approval.controller';
import { ManualAiFitController } from '../src/modules/itineraries/manual-ai-fit.controller';
import { assertApprovalEndpoints, ItineraryApprovalService, markNewManualVisits, proposedMapStops } from '../src/modules/itineraries/services/itinerary-approval.service';
import type { PrismaService } from '../src/prisma.service';
import { fixedOpeningGapReason } from '../src/modules/itineraries/services/elastic-option-evidence';
import { savedLunchVenue } from '../src/modules/itineraries/services/en-route-lunch';
import { savedRouteStops } from '../src/modules/itineraries/services/learn-route-map';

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

test('vehicle-only manual fits use both saved route points, even when the city names match', () => {
  const start = { ref: 'start', name: 'Kovalam', point: { lat: 8.402546, lon: 76.973239 } };
  const end = { ref: 'end', name: 'Kovalam', point: { lat: 8.398813, lon: 76.982015 } };
  const route = { ...day, day: 7, route: { from: start.name, to: end.name }, points: [start, end],
    warnings: ['Pickup uses the saved route location because a pickup hotel is not selected.',
      'Arrival uses the saved route location because an overnight hotel is not selected.'] };
  const facts = { pickupHotel: null, selectedHotel: null, departureDay: false };
  assert.equal(assertApprovalEndpoints(route, facts, 2, 'manual-fit'), true);
  const stops = proposedMapStops(route, { ...approved.proposed, stops: [{ ...approved.proposed.stops.at(-1)!, name: end.name }] }, 540);
  assert.deepEqual(stops.map(stop => stop.point), [start.point, end.point]);
  for (const points of [[], [start], [{ ...start, point: null }, end], [start, { ...end, point: null }]]) {
    assert.throws(() => assertApprovalEndpoints({ ...route, points }, facts, 2, 'manual-fit'), /verified start and end/);
  }
  for (const kind of ['daily', 'stay', 'automatic'] as const) {
    assert.throws(() => assertApprovalEndpoints(route, facts, 2, kind), /actual pickup and overnight hotels/);
  }
  for (const preference of [1, 3, 0]) {
    assert.throws(() => assertApprovalEndpoints(route, facts, preference, 'manual-fit'), /actual pickup and overnight hotels/);
  }
});

test('hotel and terminal rules remain in force for manual fit reviews', () => {
  const route = { ...day, points: [{ ref: 'start', name: 'Airport', point: { lat: 8.48, lon: 76.92 } },
    { ref: 'end', name: 'Nikhil Residence', point: { lat: 8.74, lon: 76.7 } }] };
  const facts = { pickupHotel: null, selectedHotel: 'Nikhil Residence', departureDay: false };
  assert.equal(assertApprovalEndpoints(route, facts, 3, 'manual-fit'), false);
  assert.equal(assertApprovalEndpoints({ ...route, day: 2 }, { ...facts, pickupHotel: 'Hotel' }, 3, 'manual-fit'), false);
  for (const preference of [2, 3]) {
    assert.throws(() => assertApprovalEndpoints({ ...route, day: 2 }, facts, preference, 'manual-fit'), /actual pickup/);
    assert.throws(() => assertApprovalEndpoints(route, { ...facts, pickupHotel: 'Hotel', selectedHotel: null }, preference, 'manual-fit'), /overnight hotels/);
  }
  assert.equal(assertApprovalEndpoints({ ...route, day: 2 }, { pickupHotel: 'Hotel', selectedHotel: null, departureDay: true }, 3, 'manual-fit'), false);
});

test('Elastic Smart Add uses verified saved coordinates without changing other hotel policies', () => {
  const route = { ...day, day: 2, points: [
    { ref: 'start', name: 'Saved pickup', point: { lat: 8.48, lon: 76.92 } },
    { ref: 'end', name: 'Saved destination', point: { lat: 8.74, lon: 76.7 } },
  ] };
  const facts = { pickupHotel: null, selectedHotel: null, departureDay: false };
  assert.equal(assertApprovalEndpoints(route, facts, 3, 'smart-add', true), true);
  assert.throws(() => assertApprovalEndpoints(route, facts, 3, 'smart-add'), /hotels.*before applying/);
  assert.throws(() => assertApprovalEndpoints({ ...route, points: [] }, facts, 3, 'smart-add', true), /verified start and end/);
  assert.equal(assertApprovalEndpoints(route, facts, 2, 'smart-add'), true);
});

test('a four-hour visit reports the measured schedule gap between fixed stops', () => {
  const fixed = [
    { ref: 'h1', id: 1, name: 'Garden', start: 582, end: 672 },
    { ref: 'h2', id: 2, name: 'Museum', start: 687, end: 747 },
    { ref: 'h3', id: 3, name: 'Elephant Junction', start: 957, end: 1017 },
    { ref: 'h4', id: 4, name: 'Performance', start: 1032, end: 1092 },
  ];
  const hours = { earliest: 540, latest: 1200 };
  const park = { duration: 240, windows: [{ start: 360, end: 1020 }] };
  const route = { ...day, day: 3, start: 540, arrival: null, fixed };
  assert.match(fixedOpeningGapReason(route, hours, park) ?? '', /needs 240 minutes.*longest open gap is 210 minutes before driving or lunch/);
  assert.equal(fixedOpeningGapReason(route, hours, { ...park, duration: 210 }), undefined);
});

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

test('stores a routed lunch as a drive and separate protected break with a pin after refresh', async () => {
  const lunch = savedLunchVenue('Lunch at Nala International, Kothamangalam')!;
  const [inbound, visit, hotel] = approved.proposed.stops;
  const itinerary = { ...approved, day: { ...day, lunchStop: lunch },
    proposed: { ...approved.proposed, stops: [
      { ...inbound, ...lunch, kind: 'lunch' as const, start: 780, end: 825 },
      visit, hotel,
    ] } };
  const planned = await planApprovedHotspotRebuild(fakeDb(), plan, 2, [itinerary], empty);
  const rows = planned.timeline.map((row, i) => ({ ...row, route_hotspot_ID: i + 1 })) as RebuildRows['timeline'];
  assert.equal(rows.filter(row => row.allow_break_hours && row.via_location_name === 'Lunch Break').length, 1);
  const stop = savedRouteStops(itinerary.day, rows).find(item => item.kind === 'lunch');
  assert.deepEqual(stop, {
    kind: 'lunch', name: lunch.name, start: 780, end: 825, point: lunch.point, hotspotId: null,
    incoming: { start: 720, end: 755, km: 10 },
  });
  assert.equal(approvedRowsEvidence(planned).timeline.reduce((sum, row) => sum + Number(row[12] || 0), 0), 22.5);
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
    assert.equal(manualAiFitEnabled(), false);
    assert.throws(() => controller.apply(admin, 'DVI-QA', 42, { confirmed: true }), /Not Found/);

    process.env.BASE_URL = 'https://staging.dvi.travel';
    process.env.DATABASE_URL = 'mysql://test@localhost/dvi_main';
    assert.equal(itineraryApprovalEnabled(), true);
    assert.equal(manualAiFitEnabled(), true);
    assert.throws(() => controller.apply({ ...admin, user: { ...admin.user, isImpersonating: true } }, 'DVI-QA', 42, { confirmed: true }), /Forbidden/);
    assert.throws(() => controller.apply(admin, 'DVI-QA', 42), /Confirm/);
    assert.equal(controller.apply(admin, 'DVI-QA', 42, { confirmed: true }), 'stub');

    process.env.BASE_URL = 'http://localhost:4006';
    process.env.NODE_ENV = 'development';
    assert.equal(itineraryApprovalEnabled(), true);
    assert.equal(manualAiFitEnabled(), true);
    process.env.LISTEN_HOST = '0.0.0.0';
    assert.equal(itineraryApprovalEnabled(), false);
  } finally {
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('production permits manual fits only, including repeat confirmation and reload', async t => {
  const prior = { ...process.env };
  t.after(() => { process.env = prior; });
  process.env.NODE_ENV = 'production';
  process.env.ITINERARY_AUTO_OPTIMIZATION_ENABLED = 'false';
  for (const url of ['invalid', 'http://dvi.travel', 'https://dvi.travel.example.com']) {
    process.env.BASE_URL = url;
    assert.equal(manualAiFitEnabled(), false);
  }
  process.env.BASE_URL = 'https://dvi.travel';
  assert.equal(itineraryApprovalEnabled(), false);
  const draft = { kind: 'manual-fit', id: 7, day: 1 } as const;
  const saved = (id: number, kind: string) => ({ id, kind: 'apply', request: { planId: 17, draft: { kind } },
    result: { days: [{ routeId: 8, timelineHash: String(id) }] } });
  const runs = {
    findFirst: async ({ where }) => where.kind === 'apply' ? { id: 12 }
      : { request: { draft: where.id === 42 ? draft : { kind: 'stay', id: 7 } } },
    findMany: async () => [saved(13, 'daily'), saved(12, 'manual-fit'), saved(11, 'manual-fit')],
  };
  const db = { dvi_destination_planning_runs: runs } as unknown as PrismaService;
  const approvals = new ItineraryApprovalService(db, null, null, null, null);
  const quote = 'DVI-QA';
  assert.equal((await approvals.review(quote, draft, 3)).id, 12);
  assert.equal((await approvals.apply(quote, 42, 3, true)).duplicate, true);
  await assert.rejects(approvals.apply(quote, 41, 3, true), /Manual fit review not found/);
  await assert.rejects(approvals.apply(quote, 42, 3), /Not Found/);
  await assert.rejects(approvals.review(quote, { kind: 'stay', id: 7 }, 3), /Not Found/);
  await assert.rejects(approvals.review(quote, { ...draft, kind: 'daily' }, 3), /Not Found/);
  await assert.rejects(approvals.history(quote), /Not Found/);
  await assert.rejects(approvals.rollback(quote, 12, 3), /Not Found/);
  assert.equal((await loadAppliedItineraryDays(db, quote, 17)).get(8)?.timelineHash, '12');
  assert.equal((await loadAppliedItineraryDays(db, quote, 18)).size, 0);
  process.env.ITINERARY_AUTO_OPTIMIZATION_ENABLED = 'true';
  assert.equal((await loadAppliedItineraryDays(db, quote, 17)).get(8)?.timelineHash, '13');

  const actor = { user: { userId: 3 } };
  const access = t.mock.fn(async () => {});
  const fit = new ManualAiFitController({
    preview: async () => 'preview', roadMap: async () => 'map', confirm: async () => 'confirmed',
  } as unknown as ConstructorParameters<typeof ManualAiFitController>[0],
  { assertCanEditPlan: access } as unknown as ConstructorParameters<typeof ManualAiFitController>[1]);
  assert.equal(await fit.preview(actor, 17, 8, { selectedHotspotId: 66 }), 'preview');
  assert.equal(await fit.roadMap(actor, 17, 42), 'map');
  assert.equal(await fit.confirm(actor, 17, 42, { confirmed: true }), 'confirmed');
  assert.equal(access.mock.callCount(), 3);
  await assert.rejects(fit.confirm(actor, 17, 42, {}), /Confirm/);
  await assert.rejects(fit.preview({}, 17, 8, {}), /Forbidden/);
  await assert.rejects(fit.preview({ user: { ...actor.user, isImpersonating: true } }, 17, 8, {}), /Forbidden/);
});

test('restoring a deleted visit preserves history and review evidence', async () => {
  const original = (await planApprovedHotspotRebuild(fakeDb(), plan, 2, [approved], empty)).timeline.find(row => row.item_type === 4)!;
  const historical = { ...original, route_hotspot_ID: 51, status: 0, deleted: 1, hotspot_plan_own_way: 0 };
  const before = { ...empty, timeline: [historical] } as unknown as RebuildRows;
  const review = await planApprovedHotspotRebuild(fakeDb(), plan, 2, [approved], before);
  const apply = await planApprovedHotspotRebuild(fakeDb(), plan, 2, [approved], before);
  markNewManualVisits(review, before, [66]);
  markNewManualVisits(apply, before, [66]);
  assert.equal(review.timeline.find(row => row.route_hotspot_ID === 51)?.hotspot_plan_own_way, 0);
  assert.equal(review.timeline.find(row => row.item_type === 4 && row.deleted === 0 && row.hotspot_ID === 66)?.hotspot_plan_own_way, 1);
  assert.equal(historical.hotspot_plan_own_way, 0);
  assert.deepEqual(approvedRowsEvidence(review), approvedRowsEvidence(apply));
});

test('marking manual visits leaves existing active and unrelated historical visits unchanged', async () => {
  const planned = await planApprovedHotspotRebuild(fakeDb(), plan, 2, [approved], empty);
  const visit = planned.timeline.find(row => row.item_type === 4)!;
  visit.hotspot_plan_own_way = 0;
  const before = { ...empty, timeline: [{ ...visit, route_hotspot_ID: 52 }] } as unknown as RebuildRows;
  const historical = { ...visit, hotspot_ID: 77, status: 0, deleted: 1, hotspot_plan_own_way: 0 };
  planned.timeline.push(historical);
  markNewManualVisits(planned, before, [66, 77]);
  assert.equal(visit.hotspot_plan_own_way, 0);
  assert.equal(historical.hotspot_plan_own_way, 0);
});

test('only the latest exact approval in this actor, quote and stay session is current', async () => {
  const {assertCurrentStayReview} = await import('../src/modules/itineraries/services/itinerary-approval.service');
  const now = new Date();
  const reviews = [
    {id:17, session:1, actor:42, scope:'QA', created_at:now},
    {id:18, session:1, actor:42, scope:'QA', created_at:now},
    {id:19, session:2, actor:42, scope:'QA', created_at:now},
    {id:20, session:1, actor:43, scope:'QA', created_at:now},
    {id:21, session:1, actor:42, scope:'Other', created_at:now},
    {id:22, session:3, actor:42, scope:'QA', created_at:new Date(+now-15*60000)},
  ];
  const db = {dvi_destination_planning_runs:{findFirst: async ({where,orderBy}: {where:{kind:string;scope:string;actor_id:number;request:{path:string;equals:number}};orderBy:{id:string}})=>{
    assert.deepEqual(orderBy,{id:'desc'});
    assert.equal(where.kind,'apply-review');
    assert.equal(where.request.path,'$.staySessionId');
    return reviews.slice().reverse().find(r=>r.session===where.request.equals &&
      r.actor===where.actor_id && r.scope===where.scope);
  }}} as unknown as Prisma.TransactionClient;
  await assertCurrentStayReview(db,'QA',42,1,18);
  await assertCurrentStayReview(db,'QA',42,2,19);
  for(const [session,id] of [[1,17],[3,22],[4,23],[1,21],[1,20]]) {
    await assert.rejects(assertCurrentStayReview(db,'QA',42,session,id),/replaced or expired/);
  }
});
