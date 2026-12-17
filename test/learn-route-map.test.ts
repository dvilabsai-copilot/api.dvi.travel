import test from 'node:test';
import assert from 'node:assert/strict';
import { matchSavedRoadLegs, readLearnRouteMap, savedRouteStops } from '../src/modules/itineraries/services/learn-route-map';
import { approvedTimelineHash } from '../src/modules/itineraries/services/itinerary-approval-state';

test('matches drives by scheduled time even with repeated order numbers and lunch before a manual visit', () => {
  const day = { routeId: 1, route: { from: 'Airport', to: 'Hotel' }, points: [{ ref: 'h3', name: 'Beach', point: null }], vias: [] } as any;
  const row = (item_type: number, start: string, end: string, extra = {}) => ({
    item_type, hotspot_start_time: '1970-01-01T' + start + ':00Z', hotspot_end_time: '1970-01-01T' + end + ':00Z',
    itinerary_route_ID: 1, status: 1, deleted: 0, hotspot_ID: 3, ...extra,
  });
  const rows = [row(4, '13:45', '14:45', { hotspot_plan_own_way: 1 }), row(1, '08:00', '09:00'),
    row(3, '13:00', '13:45', { allow_break_hours: 1 }), row(3, '12:20', '12:40', { hotspot_travelling_distance: '0.90' }),
    row(5, '14:45', '15:00'), row(6, '15:00', '15:00')];
  const stops = savedRouteStops(day, rows as any);
  assert.deepEqual(stops.map(s => s.name), ['Airport', 'Beach', 'Hotel']);
  assert.equal(stops[1].manual, true);
  assert.deepEqual(stops[1].incoming, { start: 740, end: 760, km: 0.9 });
  assert.equal(stops[1].point, null);
  const verified = { km: 0.9, minutes: 3, coordinates: [] };
  const wrongGraph = { ...verified, km: 0 };
  assert.deepEqual(matchSavedRoadLegs(stops, [verified, verified]), [verified, null]);
  assert.deepEqual(matchSavedRoadLegs(stops, [wrongGraph, verified]), [null, null]);
  assert.deepEqual(savedRouteStops(day, []), []);
});

test('current route uses the applied manual geometry only while dates, timeline and coordinates still match', async t => {
  const prior = process.env.BASE_URL;
  process.env.BASE_URL = 'https://staging.dvi.travel';
  t.after(() => { if (prior === undefined) delete process.env.BASE_URL; else process.env.BASE_URL = prior; });
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('No fresh directions'); });
  const date = '2026-12-24';
  const day = { routeId: 5, date, route: { from: 'Start', to: 'End' }, vias: [],
    points: ['start', 'h3', 'end'].map((ref, i) => ({ ref, name: ref, point: { lat: 17 + i, lon: 78 } })) };
  const original = structuredClone(day);
  const rows = [3, 4, 5].map((item_type, i) => ({
    item_type, itinerary_route_ID: 5, status: 1, deleted: 0, hotspot_ID: 3, hotspot_order: i + 1, route_hotspot_ID: i + 1,
    hotspot_start_time: '1970-01-01T1' + i + ':00:00Z', hotspot_end_time: '1970-01-01T1' + (i + 1) + ':00:00Z',
    hotspot_travelling_distance: ['8.70', '0', '31.30'][i], allow_break_hours: 0, allow_via_route: 0, via_location_name: null,
  }));
  const mappedLegs = [8.7, 31.3].map(km => ({ km, minutes: 20, coordinates: [[78,17], [78,18]] }));
  const applied = { id: 499, kind: 'apply', request: { planId: 2, draft: { kind: 'manual-fit', id: 493 }, reviewId: 498 },
    result: { days: [{ date, routeId: 5, timelineHash: approvedTimelineHash(rows), roadKm: 40 }] } };
  let rolledBack = false;
  const db = { dvi_itinerary_route_hotspot_details: { findMany: async () => rows }, dvi_destination_planning_runs: {
    findMany: async () => rolledBack ? [{ kind: 'apply-rollback', request: { planId: 2, applicationId: 499 } }, applied] : [applied],
    findFirst: async ({ where }: any) => {
      assert.equal(where.scope, 'quote');
      if (where.kind === 'manual-ai-fit' && where.id === 493) return { snapshot: { context: { day: original } } };
      if (where.kind === 'apply-review' && where.id === 498) return { snapshot: { mappedLegs } };
      return null;
    },
  } };
  const current = () => readLearnRouteMap(db as any, { load: async () => ({ planId: 2, day }) } as any, 'quote', 2);
  assert.deepEqual((await current()).legs, mappedLegs);
  assert.deepEqual((await current()).legs, mappedLegs);
  assert.equal(fetch.mock.callCount(), 0);
  day.date = '2026-12-25';
  assert.equal((await current()).legs, null);
  day.date = date;
  day.points[1].point.lat += 1;
  assert.equal((await current()).legs, null);
  day.points[1].point.lat -= 1;
  rows[0].hotspot_travelling_distance = '8.80';
  assert.equal((await current()).legs, null);
  rows[0].hotspot_travelling_distance = '8.70';
  mappedLegs[0].km = 8.8;
  assert.equal((await current()).legs, null);
  mappedLegs[0].km = 8.7;
  rolledBack = true;
  assert.equal((await current()).legs, null);
});

test('Before shows the previous matching review as of that edit, without borrowing later geometry', async t => {
  const prior = process.env.BASE_URL;
  process.env.BASE_URL = 'https://staging.dvi.travel';
  t.after(() => { if (prior === undefined) delete process.env.BASE_URL; else process.env.BASE_URL = prior; });
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('No fresh directions'); });
  const day = { day: 2, routeId: 5, date: '2026-12-24', route: { from: 'Start', to: 'End' }, vias: [],
    points: ['start', 'h841', 'h172', 'end'].map((ref, i) => ({ ref, name: ref, point: { lat: 17 + i / 10, lon: 78 } })) };
  const previous = structuredClone(day);
  const timeline = [3, 4, 3, 4, 5].map((item_type, i) => ({
    item_type, itinerary_route_ID: 5, status: 1, deleted: 0, hotspot_ID: i < 2 ? 841 : 172,
    hotspot_order: i + 1, route_hotspot_ID: i + 1, allow_break_hours: 0, allow_via_route: 0, via_location_name: null,
    hotspot_start_time: '1970-01-01T1' + i + ':00:00Z', hotspot_end_time: '1970-01-01T1' + (i + 1) + ':00:00Z',
    hotspot_travelling_distance: ['15.40', '0', '8.70', '0', '13.00'][i],
  }));
  const mappedLegs = [15.4, 8.7, 13].map(km => ({ km, minutes: 20, coordinates: [[78,17], [78,18]] }));
  const earlier = { id: 470, kind: 'apply', request: { planId: 2, draft: { kind: 'manual-fit', id: 468 }, reviewId: 469 },
    result: { days: [{ date: day.date, routeId: 5, timelineHash: approvedTimelineHash(timeline) }] } };
  const edit = { id: 499, kind: 'apply', request: { planId: 2, draft: { kind: 'manual-fit', id: 493 }, reviewId: 498 },
    snapshot: { before: { timeline }, after: { timeline } } };
  const rollback = { id: 501, kind: 'apply-rollback', request: { planId: 2, applicationId: 470 } };
  const db = { dvi_itinerary_plan_details: { findFirst: async () => ({ itinerary_plan_ID: 2 }) },
    dvi_destination_planning_runs: {
      findMany: async ({ where }: any) => {
        assert.equal(where.scope, 'quote');
        assert.equal(where.id.lt, edit.id);
        return [rollback, edit, earlier].filter(row => row.id < where.id.lt);
      },
      findFirst: async ({ where }: any) => {
        assert.equal(where.scope, 'quote');
        if (where.kind === 'apply' && where.id === edit.id) return edit;
        if (where.kind === 'manual-ai-fit') return { snapshot: { context: { day: where.id === 468 ? previous : day } } };
        if (where.kind === 'apply-review' && where.id === 469) return { snapshot: { mappedLegs } };
        return null;
      },
    } };
  const before = () => readLearnRouteMap(db as any, {} as any, 'quote', 2, { id: 499, side: 'before' });
  assert.deepEqual((await before()).legs, mappedLegs);
  assert.deepEqual((await before()).legs, mappedLegs);
  assert.equal(fetch.mock.callCount(), 0);
  previous.points[2].point.lat += 1;
  assert.equal((await before()).legs, null);
  previous.points[2].point.lat = day.points[2].point.lat;
  mappedLegs[1].km = 8.8;
  assert.equal((await before()).legs, null);
  mappedLegs[1].km = 8.7;
  timeline[2].hotspot_travelling_distance = '8.80';
  assert.equal((await before()).legs, null);
  timeline[2].hotspot_travelling_distance = '8.70';
  rollback.id = 490;
  assert.equal((await before()).legs, null);
  earlier.request.planId = 3;
  rollback.id = 501;
  assert.equal((await before()).legs, null);
});

test('Learn draws current estimates without replacing saved distances', async t => {
  const env = { BASE_URL:'https://staging.dvi.travel', ITINERARY_SMART_ADD_ENABLED:'true',
    ROUTE_OPT_OSRM_ROUTE_URL:'http://127.0.0.1/route/v1/driving' };
  for (const [k,v] of Object.entries(env)) {
    const previous = process.env[k];
    process.env[k] = v;
    t.after(() => { if (previous === undefined) delete process.env[k]; else process.env[k] = previous; });
  }
  const day = {routeId:8,route:{from:'Start',to:'Hotel'},vias:[],
    points:['start','h2','end'].map((ref,i)=>({ref,name:ref,point:{lat:9+i,lon:78}}))};
  const rows = [3,4,5,6].map((item_type,i)=>({item_type,itinerary_route_ID:8,status:1,deleted:0,
    hotspot_ID:i<2?2:0,hotspot_start_time:new Date(100000*i),hotspot_end_time:new Date(100000*(i+1)),
    hotspot_travelling_distance:['4.10','0','347.75','0'][i]}));
  const db = {dvi_itinerary_route_hotspot_details:{findMany:async()=>rows},
    dvi_destination_planning_runs:{findMany:async()=>[]}} as any;
  const context = {load:async()=>({planId:1,day})} as any;
  const legs = [4100,299100].map((distance,i)=>({distance,duration:120,
    steps:[{geometry:{type:'LineString',coordinates:[[78,9+i],[78,10+i]]}}]}));
  t.mock.method(globalThis,'fetch',async()=>({ok:true,json:async()=>({code:'Ok',routes:[{legs}]})}));
  const result = await readLearnRouteMap(db,context,'QA',1);
  assert.equal(result.stops[2].incoming?.km,347.75);
  assert.deepEqual(result.legs?.map(leg=>leg?.km),[4.1,299.1]);
  assert(!('estimated' in result.legs![0]!));
  assert.equal((result.legs![1] as any).estimated,true);
  day.points.pop();
  assert.equal((await readLearnRouteMap(db,context,'QA',1)).legs,null);
});
