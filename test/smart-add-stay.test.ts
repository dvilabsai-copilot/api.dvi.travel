import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { PrismaService } from '../src/prisma.service';
import { SmartAddController } from '../src/modules/itineraries/smart-add.controller';
import { SmartAddService } from '../src/modules/itineraries/services/smart-add.service';
import { DailyOptimizationContextService } from '../src/modules/itineraries/services/daily-optimization-context';
import { stayIndexes, type StayQuery } from '../src/modules/itineraries/services/smart-stay';
import { approvedVenueRestrictions, stagingPinHolds } from '../src/modules/itineraries/services/destination-intelligence.service';
import type { TripAdvisorContextService } from '../src/modules/itineraries/services/trip-advisor-context';
import type { ItineraryAccessService } from '../src/modules/itineraries/services/itinerary-access.service';

const at = (hour: number) => new Date(Date.UTC(1970, 0, 1, hour));
const route = (day: number, from = 'Munnar', to = 'Munnar') =>
  ({ day, date: new Date(Date.UTC(2099, 0, day)).toISOString().slice(0, 10), from, to });
const stay = [route(1, 'Kochi Airport'), route(2), route(3, 'Munnar', 'Kochi Airport')];

test('stay includes arrival and departure but never jumps a date, city break or later return', () => {
  for (const anchor of [0, 1, 2]) {
    assert.deepEqual(stayIndexes(stay, anchor, 'stay'), [0, 1, 2]);
    assert.deepEqual(stayIndexes(stay, anchor, 'day'), [anchor]);
  }
  assert.deepEqual(stayIndexes(stay.slice(0, 1), 0, 'stay'), [0]);
  assert.deepEqual(stayIndexes(stay.slice(0, 2), 1, 'stay'), [0, 1]);
  assert.deepEqual(stayIndexes([...stay, route(4, 'Kochi Airport')], 1, 'stay'), [0, 1, 2]);
  assert.deepEqual(stayIndexes([route(1), route(3)], 1, 'stay'), [1]);
  assert.deepEqual(stayIndexes([route(1), route(2, 'Kochi')], 0, 'stay'), [0]);
  assert.throws(() => stayIndexes([], 0, 'stay'), ConflictException);
  assert.deepEqual(stayIndexes(Array.from({ length: 15 }, (_, i) => route(i + 1)), 12, 'stay'), Array.from({ length: 15 }, (_,i) => i));
});

function fixture(t: TestContext) {
  // Discovery now checks the shortlist against a measured matrix. Never call a
  // real routing provider for these synthetic locations.
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const length = url.split('?')[0].split(';').length;
    assert.ok(length <= 60);
    const values = Array.from({length}, (_,i) => Array.from({length}, (_,j) => i === j ? 0 : 300));
    return {ok:true, json:async () => ({code:'Ok', durations:values, distances:values})};
  });
  const env = process.env;
  t.after(() => { process.env = env; });
  process.env = { ...env, NODE_ENV: 'production', BASE_URL: 'https://staging.dvi.travel',
    ITINERARY_SMART_ADD_ENABLED: 'true', ITINERARY_SMART_STAY_V2_ENABLED: 'true',
    ITINERARY_SMART_SWAPS_ENABLED: 'true', DVI_SIGHTSEEING_VENUE_ALIASES: '1:101,7:107',
    DVI_DAILY_ADMISSION_REQUIRED_IDS: '' };
  const point = { lat: 10.09, lon: 77.05 };
  const active = { status: 1, deleted: 0 };
  const plan = { ...active, itinerary_plan_ID: 44, itinerary_quote_ID: 'SYNTHETIC', quotation_status: 0,
    itinerary_preference: 2, transport_trip_type: 'tour' };
  const routes = stay.map(d => ({ ...active, itinerary_route_date: new Date(d.date), itinerary_route_ID: 10 + d.day,
    itinerary_plan_ID: 44, location_name: d.from, next_visiting_location: d.to, location_id: d.day,
    route_start_time: at(8), route_end_time: at(20), excluded_hotspot_ids: [] as number[] | string,
    prefer_houseboats: false, vehicle_usage: 'ACTIVE', via_selected_hotspot_ids: [] as number[] }));
  const visits = [1, 4, 6, 9, 11, 12].map((id, i) => ({ ...active, route_hotspot_ID: 800 + i, hotspot_ID: id,
    itinerary_route_ID: 11 + Math.floor(i / 2), hotspot_order: i, item_type: 4, selection_source: i ? 'auto' : null,
    hotspot_start_time: at(9 + i), hotspot_end_time: at(10 + i), hotspot_amout: 100 }));
  const travelDays = stay.map(d => ({ ...d, start: { point }, end: { point }, waypoints: [],
    savedActivities: [] as {hotspotId: number}[], departureDay: d.day === 3,
    timeline: visits.filter(v => v.itinerary_route_ID === 10 + d.day).map(v => ({ kind: 'hotspot visit', hotspotId: v.hotspot_ID })) }));
  const trip = { planId: 44, endpointSources: routes.map(r => ({ routeId: r.itinerary_route_ID })),
    context: { travelDays, arrival: { mode: 'road' }, departure: { mode: 'road' } } };
  const advisor = { load: async () => trip } as unknown as TripAdvisorContextService;
  const catalogue = [...Array.from({ length: 40 }, (_, i) => i + 1), 101, 107].map(id => ({
    hotspot_ID: id, hotspot_name: 'Place ' + id, hotspot_priority: id, hotspot_location: 'Munnar',
    hotspot_to_location: 'Munnar', hotspot_duration: at(1), hotspot_type: 'temple', hotspot_rating: 4,
    hotspot_latitude: id === 8 || id === 7 ? '' : '10.09', hotspot_longitude: '77.05',
  }));
  const timing = catalogue.flatMap(c => c.hotspot_ID === 15 ? [] : stay.map(d => ({
    hotspot_ID: c.hotspot_ID, hotspot_timing_day: (new Date(d.date).getUTCDay() + 6) % 7,
    hotspot_start_time: at(7), hotspot_end_time: at(19), hotspot_closed: d.day === 1 && c.hotspot_ID === 10 ? 1 : 0,
  })));
  const runs: { id: number; actor_id: number; scope: string; context_hash: string; created_at: Date; kind: string }[] = [];
  const empty = { findMany: async () => [], findUnique: async () => null, findFirst: async () => null, count: async () => 0 };
  const db = new Proxy({
    dvi_itinerary_plan_details: { findUnique: async () => plan },
    dvi_itinerary_route_details: { findMany: async () => routes,
      findFirst: async ({ where }: {where: {itinerary_route_ID: number}}) => routes.find(r => r.itinerary_route_ID === where.itinerary_route_ID) },
    dvi_itinerary_route_hotspot_details: { findMany: async ({ where }: {where: {itinerary_route_ID: unknown}}) =>
      visits.filter(v => typeof where.itinerary_route_ID !== 'number' || v.itinerary_route_ID === where.itinerary_route_ID) },
    dvi_itinerary_plan_vehicle_details: { ...empty, count: async () => 1 },
    dvi_hotspot_place: { findMany: async () => catalogue },
    dvi_hotspot_timing: { findMany: async () => timing },
    dvi_hotspot_gallery_details: { findMany: async () => [{ hotspot_ID: 107, hotspot_gallery_name: 'entrance.jpg' }] },
    dvi_destination_planning_runs: { ...empty,
      findFirst: async ({ where }: {where: {id: number; actor_id: number; scope: string; kind: string}}) =>
        runs.find(r => r.id === where.id && r.actor_id === where.actor_id && r.scope === where.scope && r.kind === where.kind),
      create: async ({ data }: {data: typeof runs[number]}) => {
        assert.equal(data.kind, 'smart-stay-v2');
        const record = { ...data, id: runs.length + 1, created_at: new Date() };
        runs.push(record);
        return record;
      } },
  }, { get: (target, key) => Reflect.get(target, key) ?? empty }) as unknown as PrismaService;
  const contexts = new DailyOptimizationContextService(db, advisor);
  const service = new SmartAddService(db, contexts, null!, advisor);
  const access = { assertCanEditPlan: async (id: number) => {
    if (id !== 44) throw new ForbiddenException();
  }} as unknown as ItineraryAccessService;
  const controller = new SmartAddController(service, access);
  const req = { user: { roleID: 4, userId: 22 } };
  const read = (query: StayQuery = {}, anchor = 12) => controller.staySuggestions(req, 44, anchor, query);
  return { controller, req, read, routes, visits, runs, contexts, catalogue, trip, plan, timing };
}

test('40 venues minus six visits leaves 34, including beyond the routing shortlist. No itinerary writes or costs', async t => {
  const { read, visits, routes, runs, contexts } = fixture(t);
  const before = JSON.stringify([routes, visits]);
  const result = await read({ limit: 50 });
  assert.equal(result.total, 34);
  assert.deepEqual(result.beforeDays.map(d => d.routeId), [11, 12, 13]);
  assert.equal(result.beforeDays.flatMap(d => d.timeline).length, 6);
  assert.equal(result.beforeDays[0].controls[0].locked, true);
  assert.equal(result.beforeDays[0].controls[1].locked, false);
  assert.equal(JSON.stringify(result).match(/"(entry|parking|prices|snapshot)":/), null);
  assert.equal(result.actions.confirm, false);
  assert.equal(result.recommendedIds.length, 5);
  assert.deepEqual(result.candidates.slice(0, 5).map(c => c.id),result.recommendedIds);
  assert.ok(result.candidates.some(c => c.availability.some(a => 'detourMinutes' in a && Number.isFinite(a.detourMinutes))));
  const repeated = await read({ sessionId: result.sessionId, limit: 50 });
  assert.deepEqual(repeated.recommendedIds, result.recommendedIds);
  assert.deepEqual(repeated.candidates, result.candidates);
  assert.equal(new Set(result.candidates.map(c => c.id)).size, 34);
  const venue = (id: number) => result.candidates.find(c => c.id === id)!;
  assert.deepEqual(venue(7).gallery, ['entrance.jpg']);
  assert.equal(venue(7).availability[0].entranceId, 107);
  assert.equal(venue(8).availability[0].code, 'pin');
  assert.equal(venue(15).availability[0].code, 'hours');
  assert.deepEqual(venue(10).availability.map(a => a.code), ['closed', 'unchecked', 'unchecked']);
  assert.deepEqual(venue(40).availability[1].windows, [{ start: 420, end: 1140 }]);
  const normal = await contexts.load('SYNTHETIC', 2);
  assert.ok(!normal.day.candidates.some(c => c.id === 40));
  const preferred = await contexts.load('SYNTHETIC', 2, undefined, [40], undefined, undefined, true);
  assert.ok(preferred.day.candidates.some(c => c.id === 40));
  assert.ok(preferred.day.points.length <= 60);
  assert.equal(JSON.stringify([routes, visits]), before);
  assert.equal(runs.length, 1);
});

test('the stay contains other-day inventory missing from the anchor, including an empty day result', async t => {
  const { read, catalogue, req } = fixture(t);
  for (const place of catalogue) {
    place.hotspot_location = place.hotspot_to_location = 'Kochi Airport';
    place.hotspot_latitude = '10.15';
    place.hotspot_longitude = '76.4';
  }
  const single = await read({ mode: 'day' });
  assert.equal(single.total, 0);
  assert.deepEqual(single.recommendedIds, []);
  assert.equal(single.beforeDays[0].controls.length, 2);
  req.user.roleID = 1;
  const combined = await read({ limit: 50 });
  assert.equal(combined.total, 34);
  assert.equal(combined.beforeDays[0].entry, 200);
  assert.deepEqual(combined.candidates.find(c => c.id === 40)!.availability.map(a => a.routeId), [11, 13]);
  assert.deepEqual(combined.candidates.find(c => c.id === 40)!.gallery, []);
});

test('a transfer, a missing hotel or a disabled swap never releases a saved visit', async t => {
  const { plan, read } = fixture(t);
  process.env.ITINERARY_SMART_SWAPS_ENABLED = 'false';
  const noSwaps = await read();
  assert.ok(noSwaps.requestable > 0);
  assert.ok(noSwaps.beforeDays.every(d => d.controls.every(c => c.locked)));
  plan.transport_trip_type = 'transfer';
  assert.equal((await read()).requestable, 0);
  plan.transport_trip_type = 'tour';
  plan.itinerary_preference = 3;
  const missing = await read();
  assert.equal(missing.requestable, 0);
  assert.ok(missing.beforeDays.every(d => d.protectedBy.some(reason => reason.includes('hotels'))));
});

test('sessions bind actor, anchor, mode, time, baseline and hours. Search and pagination reuse a session', async t => {
  const { read, req, runs, visits, timing } = fixture(t);
  const first = await read({ limit: 10 });
  const sessionId = first.sessionId;
  const second = await read({ sessionId, offset: 10, limit: 10 });
  assert.equal(new Set([...first.candidates, ...second.candidates].map(c => c.id)).size, 20);
  assert.equal((await read({ sessionId, search: 'pLace 40' })).matching, 1);
  assert.equal((await read({ sessionId, search: 'missing' })).matching, 0);
  assert.equal(runs.length, 1);
  await assert.rejects(read({ sessionId }, 13), ConflictException);
  await assert.rejects(read({ sessionId, mode: 'day' }), ConflictException);
  req.user.userId++;
  await assert.rejects(read({ sessionId }), ConflictException);
  req.user.userId--;
  visits[0].hotspot_amout++;
  await assert.rejects(read({ sessionId }), ConflictException);
  visits[0].hotspot_amout--;
  timing.find(r => r.hotspot_ID === 40)!.hotspot_closed = 1;
  await assert.rejects(read({ sessionId }), ConflictException);
  timing.find(r => r.hotspot_ID === 40)!.hotspot_closed = 0;
  assert.equal((await read({ sessionId })).sessionId, sessionId);
  runs[0].created_at = new Date(0);
  await assert.rejects(read({ sessionId }), ConflictException);
});

test('protected dates keep their saved timeline. No scheduled, booked, via or excluded aliases return as new', async t => {
  const { read, routes, trip, plan } = fixture(t);
  routes[0].prefer_houseboats = true;
  routes[1].vehicle_usage = 'STANDBY';
  routes[2].via_selected_hotspot_ids = [14];
  routes[0].excluded_hotspot_ids = '[107]';
  trip.context.travelDays[0].savedActivities.push({ hotspotId: 19 });
  const result = await read({ limit: 50 });
  assert.equal(result.requestable, 0);
  assert.equal(result.beforeDays.length, 3);
  assert.ok(result.beforeDays.every(d => d.protectedBy.length && d.timeline.length === 2 && d.controls.every(c => c.locked)));
  assert.ok(!result.candidates.some(c => [1, 101, 7, 107, 14, 19].includes(c.id)));
  const single = await read({ mode: 'day', limit: 50 });
  assert.equal(single.beforeDays.length, 1);
  assert.ok(!single.candidates.some(c => [1, 101, 7, 107, 14, 19].includes(c.id)));
  plan.quotation_status = 1;
  await assert.rejects(read(), ConflictException);
});

test('V2 requires both flags, direct access and current scope. Never accepts client-supplied route lists', async t => {
  const { controller, req, read, runs, trip } = fixture(t);
  delete process.env.ITINERARY_SMART_STAY_V2_ENABLED;
  assert.equal((await controller.capability(req, 44)).enabled, true);
  await assert.rejects(read(), NotFoundException);
  process.env.ITINERARY_SMART_STAY_V2_ENABLED = 'true';
  process.env.BASE_URL = 'https://dvi.travel.example.com';
  await assert.rejects(read(), NotFoundException);
  process.env.BASE_URL = 'https://dvi.travel';
  process.env.ITINERARY_SMART_ADD_ENABLED = 'false';
  await assert.rejects(read(), NotFoundException);
  process.env.ITINERARY_SMART_ADD_ENABLED = 'true';
  await assert.rejects(controller.staySuggestions({ user: { ...req.user, isImpersonating: true } }, 44, 12, {}), ForbiddenException);
  await assert.rejects(controller.staySuggestions(req, 45, 12, {}), ForbiddenException);
  await assert.rejects(read({}, 999), NotFoundException);
  for (const body of [{ mode: 'trip' }, { limit: 51 }, { offset: 1 }, { routeIds: [13] }, { costs: true }, { search: 'x'.repeat(81) }]) {
    await assert.rejects(read(body as StayQuery), BadRequestException);
  }
  trip.planId = 45;
  await assert.rejects(read(), ConflictException);
  assert.equal(runs.length, 0);
});

test('QA display tags and fixture exclusions leave genuine names and saved identities intact', async () => {
  const { sightseeingDisplayName, excludedSightseeingFixtures, learnVenueNames } =
    await import('../src/modules/itineraries/services/sightseeing-venue-identity');
  const prior = process.env.DVI_SIGHTSEEING_EXCLUDED_FIXTURES;
  try {
    process.env.DVI_SIGHTSEEING_EXCLUDED_FIXTURES = '1,2, 2, -7,0,34x,9999999999999999999';
    assert.deepEqual(excludedSightseeingFixtures(), [1,2]);
    assert.equal(sightseeingDisplayName('Gallery [QA Fit Here]'), 'Gallery');
    assert.equal(sightseeingDisplayName('Gallery [East gate]'), 'Gallery [East gate]');
    const display = await learnVenueNames({} as never, []);
    assert.equal(display(1, 'Saved visit [QA Demo]'), 'Saved visit');
  } finally {
    if (prior == null) delete process.env.DVI_SIGHTSEEING_EXCLUDED_FIXTURES;
    else process.env.DVI_SIGHTSEEING_EXCLUDED_FIXTURES = prior;
  }
});

test('reviewed pin holds match both coordinates and only apply on staging, keeping saved days intact', async t => {
  const { read, visits, routes, catalogue } = fixture(t);
  const before = JSON.stringify([visits,routes]);
  process.env.DVI_SIGHTSEEING_PIN_HOLDS = '1:10.09:77.05,2:10.09:77.05,3:10.0900001:77.05,5:10.09:77.051,bad';
  const session = await read({limit:50});
  const slot = (id: number) => session.candidates.find(c => c.id === id)!.availability.find(a => a.day === 2)!;
  assert.ok(session.beforeDays[0].protectedBy.some(reason => reason.includes('verified map pin')));
  assert.ok(session.beforeDays[0].controls.every(c => c.locked));
  assert.ok(session.beforeDays[0].timeline.some(t => t.hotspotId === 1));
  assert.equal(slot(2).code,'pin');
  assert.equal(slot(2).requestable,false);
  assert.ok(!session.recommendedIds.includes(2));
  assert.equal(slot(3).pin,'available');
  assert.equal(slot(5).pin,'available');
  catalogue.find(c => c.hotspot_ID===2)!.hotspot_longitude = '77.05000001';
  await assert.rejects(read({sessionId:session.sessionId}),ConflictException);
  assert.equal((await read({limit:50})).candidates.find(c => c.id===2)!.availability[1].pin,'available');
  assert.equal(JSON.stringify([visits,routes]),before);
  process.env.BASE_URL = 'https://dvi.travel';
  assert.equal(stagingPinHolds().size,0);
  process.env.BASE_URL = 'https://staging.dvi.travel.invalid';
  assert.equal(stagingPinHolds().size,0);
  process.env.BASE_URL = 'https://staging.dvi.travel';
  process.env.DVI_SIGHTSEEING_PIN_HOLDS = '';
  assert.equal(stagingPinHolds().size,0);
});

test('an exact temporary hold cannot undo an existing booking requirement or another approved hold', async t => {
  fixture(t);
  process.env.DVI_SIGHTSEEING_PIN_HOLDS = '2:10.09:77.05';
  const db = {
    dvi_destination_intelligence_versions:{findMany:async()=>[{entries:[{id:2,admission:'reservation'},{id:3,routingHold:true}]}]},
    dvi_hotspot_place:{findMany:async()=>[{hotspot_ID:2,hotspot_latitude:'10.0900',hotspot_longitude:'77.050'}]},
  } as unknown as PrismaService;
  const rules = await approvedVenueRestrictions(db);
  assert.deepEqual(rules.get(2),{routingHold:true,reservation:true});
  assert.deepEqual(rules.get(3),{routingHold:true,reservation:false});
});
