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
  return { controller, req, read, routes, visits, runs, contexts, catalogue, trip, plan, timing, db, advisor };
}


import { prepareStay } from '../src/modules/itineraries/services/smart-stay';
import { protectedItineraryState } from '../src/modules/itineraries/services/itinerary-approval-state';
import { matchesConfiguredHotspotRoute, configuredHotspotsByRoute } from '../src/modules/itineraries/services/smart-add-configured-route';
import { elasticContext, advanceElasticState, openElasticDraft, removeUnmatchedElasticRequests, type ElasticDraftState } from '../src/modules/itineraries/services/elastic-draft';

const master = (from: string | null, to: string | null) => ({hotspot_location: from, hotspot_to_location: to});
test('Munnar local and transfer routes require both endpoints in the configured direction', () => {
  assert.equal(matchesConfiguredHotspotRoute(master('Munnar','Munnar'),'Munnar','Munnar'), true);
  assert.equal(matchesConfiguredHotspotRoute(master('Munnar','Munnar'),'Munnar','Thekkady'), false);
  assert.equal(matchesConfiguredHotspotRoute(master('Munnar','Thekkady'),'Munnar','Thekkady'), true);
  assert.equal(matchesConfiguredHotspotRoute(master('Munnar','Thekkady'),'Thekkady','Munnar'), false);
  assert.equal(matchesConfiguredHotspotRoute(master('Munnar','Thekkady'),'Thekkady','Thekkady'), false);
  assert.equal(matchesConfiguredHotspotRoute(master('Thekkady','Thekkady'),'Thekkady','Thekkady'), true);
  assert.equal(matchesConfiguredHotspotRoute(master('Thekkady','Cochin'),'Thekkady','Cochin'), true);
});
test('pipe lists allow multiple configured endpoints without substring, terminal, missing-value or proximity fallbacks', () => {
  assert.equal(matchesConfiguredHotspotRoute(master(' Munnar | Thekkady ',' Cochin | Munnar'),'thekkady','COCHIN'), true);
  assert.equal(matchesConfiguredHotspotRoute(master('Munnar|Thekkady','Cochin|Munnar'),'Munnar','Munnar'), true);
  assert.equal(matchesConfiguredHotspotRoute(master('Old Munnar','Thekkady'),'Munnar','Thekkady'), false);
  assert.equal(matchesConfiguredHotspotRoute(master('Cochin','Munnar'),'Cochin International Airport','Munnar'), false);
  assert.equal(matchesConfiguredHotspotRoute(master('Bangalore, International Airport','Mysore'),'Bangalore, International Airport','Mysore'), true);
  assert.equal(matchesConfiguredHotspotRoute(master('Bangalore, International Airport','Mysore'),'Bangalore','Mysore'), false);
  for (const value of ['',null,' | ']) assert.equal(matchesConfiguredHotspotRoute(master('Munnar',value),'Munnar','Munnar'), false);
  assert.equal(matchesConfiguredHotspotRoute(master('Munnar','Thekkady'),'','Thekkady'), false);
});
test('all dynamic itinerary dates use their own route ID and configured entrance', () => {
  const routes = [
    {routeId:903,from:'Airport A',to:'City A'}, {routeId:51,from:'City A',to:'City A'},
    {routeId:811,from:'City A',to:'City B'}, {routeId:48,from:'City B',to:'City B'},
    {routeId:503,from:'City B',to:'City C'}, {routeId:201,from:'City C',to:'Airport B'},
    {routeId:555,from:'City B',to:'City B'}, {routeId:321,from:'City C',to:'City D'},
  ];
  const catalogue = routes.slice(0,6).map((r,i)=>({hotspot_ID:100+i,...master(r.from,r.to)}));
  const indexed=configuredHotspotsByRoute(routes,catalogue);
  assert.deepEqual(routes.map(r=>[...indexed.get(r.routeId)!]),[[100],[101],[102],[103],[104],[105],[103],[]]);
});
test('real Elastic catalogue filters both endpoints before search, paging, aliases, and quick-pick inventory; saved timeline unchanged', async t => {
  const {db,advisor,contexts,catalogue,routes,visits}=fixture(t);
  for(const row of catalogue){row.hotspot_location='Unrelated';row.hotspot_to_location='Unrelated';}
  const config = (id:number,from:string,to:string) => {
    const row=catalogue.find(c=>c.hotspot_ID===id)!;
    row.hotspot_location=from;row.hotspot_to_location=to;
  };
  config(20,'Kochi Airport','Munnar'); // arrival only
  config(21,'Munnar','Munnar'); // local only
  config(22,'Munnar','Kochi Airport'); // departure only
  config(23,'Kochi Airport','Munnar'); // arrival page 2
  config(24,'Munnar','Munnar'); // local page 2
  config(25,'Munnar','Kochi Airport'); // departure page 2
  config(26,'Munnar',''); // missing destination
  config(27,'Munnar','Munnar|Kochi Airport'); // valid local and departure
  config(7,'Munnar','Munnar'); config(107,'Kochi Airport','Munnar'); // alias entrances have different pairs
  const before=JSON.stringify([routes,visits]);
  const state=await protectedItineraryState(db,44);
  const read=(routeId:number,mode:'day'|'stay',query:StayQuery={})=>prepareStay(db,advisor,contexts,
    {actor:22,planId:44,routeId,costs:false} as any,{mode:'stay',limit:50,...query},'SYNTHETIC',state,state.plan!,true,mode);
  const arrival=await read(11,'day');
  assert.deepEqual(arrival.visibleCatalogue.map(v=>v.id).sort((a,b)=>a-b),[7,20,23]);
  assert.equal(arrival.visibleCatalogue.find(v=>v.id===7)?.availability[0].entranceId,107);
  const local=await read(12,'day');
  assert.deepEqual(local.visibleCatalogue.map(v=>v.id).sort((a,b)=>a-b),[7,21,24,27]);
  assert.equal(local.visibleCatalogue.find(v=>v.id===7)?.availability[0].entranceId,7);
  const departure=await read(13,'day');
  assert.deepEqual(departure.visibleCatalogue.map(v=>v.id).sort((a,b)=>a-b),[22,25,27]);
  for(const item of departure.visibleCatalogue) assert.ok(item.availability.every(slot=>slot.routeId===13));
  const page1=await read(11,'day',{limit:1});
  const page2=await read(11,'day',{limit:1,offset:1});
  assert.equal(page1.response.matching,3);assert.equal(page2.response.matching,3);
  assert.notEqual(page1.response.candidates[0].id,page2.response.candidates[0].id);
  const wrong=await read(11,'day',{search:'Place 21'});
  assert.equal(wrong.response.matching,0);
  const correct=await read(11,'day',{search:'Place 20'});
  assert.deepEqual(correct.response.candidates.map(v=>v.id),[20]);
  const combined=await read(12,'stay');
  assert.deepEqual(combined.all.find(v=>v.id===21)?.availability.map(a=>a.routeId),[12]);
  assert.deepEqual(combined.all.find(v=>v.id===27)?.availability.map(a=>a.routeId),[12,13]);
  assert.ok(!elasticContext(combined).allowed.has(26));
  assert.throws(()=>advanceElasticState({requests:[],preference:'neutral',declined:[],nextSequence:1},
    [{type:'add',venueId:26}],elasticContext(combined),5));
  const saved=combined.response.beforeDays.flatMap(d=>d.controls);
  assert.equal(saved.length,6);
  assert.equal(JSON.stringify([routes,visits]),before);
});
test('only unmatched, unsaved draft requests are removed; confirmed/saved and matching requests remain',()=>{
  const state: ElasticDraftState = {requests:[1,2,3,4].map((venueId,i)=>({venueId,sequence:i+1})),
    confirmed:[2],nextSequence:5,preference:'neutral',declined:[],order:[1,2,3,4],placements:{1:99,2:99,3:99,4:99}};
  assert.equal(removeUnmatchedElasticRequests(state,new Set([4]),new Set([2,3])),true);
  assert.deepEqual(state.requests.map(r=>r.venueId),[2,3,4]);assert.deepEqual(state.confirmed,[2]);
  assert.deepEqual(state.order,[2,3,4]);assert.deepEqual(state.placements,{2:99,3:99,4:99});
  assert.equal(removeUnmatchedElasticRequests(state,new Set([4]),new Set([2,3])),false);
});

test('reopening warns about removed draft venues once and preserves matching and confirmed requests', async t => {
  const { db, advisor, contexts, catalogue } = fixture(t);
  catalogue.find(row => row.hotspot_ID === 26)!.hotspot_to_location = '';
  const saved = await protectedItineraryState(db, 44);
  const scope = { actor: 22, planId: 44, routeId: 12, costs: false };
  const stay = await prepareStay(db, advisor, contexts, scope, {mode: 'stay'}, 'SYNTHETIC', saved, saved.plan!, true, 'day');
  const state: ElasticDraftState = {
    requests: [1, 21, 26, 999].map((venueId, index) => ({venueId, sequence: index + 1})),
    confirmed: [1], nextSequence: 5, preference: 'neutral', declined: [],
    order: [26, 999, 21, 1], placements: {21: 12, 26: 12},
  };
  let row = { id: '11111111-1111-4111-8111-111111111111', version: 3, saved_hash: stay.snapshot.baseline,
    state, expires_at: new Date(Date.now() + 60000), discarded_at: null };
  const drafts = {
    findFirst: async () => row,
    updateMany: async ({data}: {data: {state: ElasticDraftState}}) => {
      row = {...row, version: row.version + 1, state: data.state};
      return {count: 1};
    },
  };
  const client = Object.assign(db, {dvi_elastic_draft: drafts});
  const first = await openElasticDraft(client, scope, stay, {mode: 'day'});
  assert.equal(first.warnings.length, 1);
  assert.match(first.warnings[0], /Place 26, Hotspot #999.*no Hotspot Master route matched.*saved itinerary is unchanged/);
  assert.deepEqual(first.draft.confirmed, [1]);
  assert.deepEqual(first.draft.order, [21, 1]);
  assert.deepEqual(first.draft.placements, {21: 12});
  assert.equal(first.draft.version, 4);
  const again = await openElasticDraft(client, scope, stay, {mode: 'day', resumeId: row.id});
  assert.deepEqual(again.warnings, []);
  assert.deepEqual(again.draft, first.draft);
});
