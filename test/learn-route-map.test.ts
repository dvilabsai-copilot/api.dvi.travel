import test from 'node:test';
import assert from 'node:assert/strict';
import { matchSavedRoadLegs, readLearnRouteMap, savedRouteStops } from '../src/modules/itineraries/services/learn-route-map';
import { approvedTimelineHash } from '../src/modules/itineraries/services/itinerary-approval-state';
import { savedRoadShapes, proposedSmartAddRoadShapes } from '../src/modules/itineraries/services/trip-advisor-road';
import { conflictingSupplierLocation } from '../src/modules/itineraries/services/trip-advisor-context';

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

test('Learn aligns the saved hotel pickup with the timeline after refresh and Undo', async t => {
  const prior = process.env.BASE_URL;
  process.env.BASE_URL = 'https://staging.dvi.travel';
  t.after(() => { if (prior === undefined) delete process.env.BASE_URL; else process.env.BASE_URL = prior; });
  const day = { routeId: 1, date: '2026-12-21', route: { from: 'Munnar', to: 'Munnar' },
    points: [{ ref: 'start', name: 'Clouds Valley', point: null }, { ref: 'h3', name: 'Lockhart Gap', point: null }], vias: [] };
  const row = (item_type: number, start: string, end: string, extra = {}) => ({
    item_type, hotspot_start_time: '1970-01-01T' + start + ':00Z', hotspot_end_time: '1970-01-01T' + end + ':00Z',
    itinerary_route_ID: 1, status: 1, deleted: 0, hotspot_ID: 0, allow_break_hours: 0, allow_via_route: 0,
    via_location_name: null as string | null, ...extra,
  });
  const wait = row(3, '08:20', '09:00', { allow_break_hours: 1, via_location_name: null });
  const rows = [row(1, '07:00', '08:00'), row(3, '08:00', '08:20', { hotspot_ID: 3, hotspot_travelling_distance: '13.22' }),
    wait, row(4, '09:00', '10:30', { hotspot_ID: 3 }), row(5, '10:30', '11:00')];
  const initial = structuredClone(rows);
  const approved = { id: 100, kind: 'apply', request: { planId: 2 }, result: {
    days: [{ routeId: 1, date: day.date, timelineHash: approvedTimelineHash(rows as any) }],
  } };
  const undo = { id: 101, kind: 'apply-rollback', request: { planId: 2, applicationId: approved.id } };
  let runs: unknown[] = [];
  let samePickupAndOvernightHotel = true;
  const db = { dvi_itinerary_route_hotspot_details: { findMany: async () => rows },
    dvi_destination_planning_runs: { findMany: async () => runs } };
  const context = { load: async () => ({ planId: 2, day, samePickupAndOvernightHotel }) };
  const read = async () => (await readLearnRouteMap(db as any, context as any, 'QA', 2)).stops[1].incoming;
  const shifted = { start: 520, end: 540, km: 13.22 };
  const saved = { start: 480, end: 500, km: 13.22 };
  assert.deepEqual(await read(), shifted);
  assert.deepEqual(await read(), shifted);
  runs = [approved];
  assert.deepEqual(await read(), saved);
  runs = [undo, approved];
  assert.deepEqual(await read(), shifted);
  samePickupAndOvernightHotel = false;
  assert.deepEqual(await read(), saved);
  samePickupAndOvernightHotel = true;
  wait.via_location_name = 'Lunch Break';
  assert.deepEqual(await read(), saved);
  wait.via_location_name = null;
  assert.deepEqual(rows, initial);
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

test('missing pins and OSRM NoSegment leave only their adjacent saved drives empty', async () => {
  const pins = [1,2,3,4,5].map(lat => ({lat,lon:75}));
  const request = (async (url: string) => {
    const points = new URL(url).pathname.split('/').at(-1)!.split(';').map(p => p.split(',').map(Number));
    if (points.length === 5) return { ok: false, status: 400,
      json: async () => ({ code: 'NoSegment', message: 'Could not find a matching segment for coordinate 2' }) };
    const legs = points.slice(1).map((b, i) => ({distance: 200, duration: 300,
      steps:[{ geometry:{type:'LineString', coordinates:[points[i],b]} }]}));
    return { ok:true, status:200, json:async()=>({code:'Ok',routes:[{legs}]}) };
  }) as any;
  for (const middle of [null, pins[2]]) {
    const input = [pins[0],pins[1],middle,pins[3],pins[4]];
    const actual = await savedRoadShapes(input, true, request);
    assert.deepEqual(actual?.map(r => r?.coordinates ?? null), [[[75,1],[75,2]],null,null,[[75,4],[75,5]]]);
    assert.equal(await proposedSmartAddRoadShapes(input,request), null);
  }
  assert.equal(await savedRoadShapes([pins[0],null,pins[1]], false,request),null);
});

test('a legacy duplicate hotel leg before a newly inserted visit is not another destination', () => {
  const day = { routeId: 1, route: { from:'Hyderabad',to:'Hyderabad' }, vias:[],points:[] } as any;
  const rows = [[5,540,605,0,61.67],[3,605,615,194,61.67],[4,615,1095,194,0],[5,1095,1218,0,52.58],[6,1218,1218,0,0]]
    .map(([item_type,a,b,hotspot_ID,km])=>({ item_type,hotspot_ID,itinerary_route_ID:1,status:1,deleted:0,
      hotspot_start_time:new Date(a*60000),hotspot_end_time:new Date(b*60000),hotspot_travelling_distance:km }));
  const original = structuredClone(rows);
  const stops = savedRouteStops(day,rows as any);
  assert.deepEqual(stops.map(s=>s.kind),['start','visit','end']);
  assert.deepEqual(stops.map(s=>s.incoming?.km),[undefined,61.67,52.58]);
  assert.deepEqual(rows,original);
  rows[1].hotspot_ID = 0;
  assert.deepEqual(savedRouteStops(day,rows as any),stops);
  rows[1].hotspot_ID = 195;
  assert.equal(savedRouteStops(day,rows as any).length,4);
  rows[1].hotspot_ID = 0;
  rows[0].hotspot_travelling_distance = 5;
  assert.equal(savedRouteStops(day,rows as any).length,4);
});

test('supplier city conflicts require both a city mismatch and a distant point', () => {
  const hotel = {lat:21.05426,lon:86.49271};
  const town = {lat:11.3971,lon:79.7005};
  assert(conflictingSupplierLocation(hotel,'Bhadrak',town,'Chidambaram, Bus Stand'));
  assert(!conflictingSupplierLocation(hotel,'Bhadrak',town,'Bhadrak, Bus Stand'));
  assert(!conflictingSupplierLocation(town,'Alternative spelling',town,'Chidambaram'));
  assert(!conflictingSupplierLocation(hotel,'Bhadrak',null,'Chidambaram'));
});

test('a break-only standby day has no invented journey', async () => {
  const db = { dvi_itinerary_route_hotspot_details:{ findMany:async()=>[{item_type:3,allow_break_hours:1}] } };
  const context = {load:async()=>({planId:2,day:{routeId:9}})};
  const result = await readLearnRouteMap(db as any,context as any,'Q',1);
  assert.deepEqual(result.stops,[]);
  assert.match(result.note!, /Only breaks/);
  assert.equal(result.legs,null);
});

test('staging locality estimate is display-only, scoped, and never supplies a hotel or overwrites a real pin', async t => {
  const env = { BASE_URL:'https://staging.dvi.travel', ITINERARY_SMART_ADD_ENABLED:'true',
    DVI_LEARN_LOCALITY_PINS:'Mattancherry:9.95891:76.25884' };
  for (const [key,value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(()=>{ if(previous === undefined) delete process.env[key]; else process.env[key]=previous; });
  }
  const day = {routeId:8,route:{from:'Kochi',to:'Mattancherry'},vias:[],
    points:[{ref:'start',name:'Kochi',point:{lat:9.93,lon:76.27}},{ref:'end',name:'Mattancherry',point:null}]};
  const rows = [{item_type:5,itinerary_route_ID:8,status:1,deleted:0,hotspot_start_time:new Date(0),
    hotspot_end_time:new Date(900000),hotspot_travelling_distance:'3.70'}];
  const db = {dvi_itinerary_route_hotspot_details:{findMany:async()=>rows},dvi_destination_planning_runs:{findMany:async()=>[]}};
  let hotelFreeImport = true;
  const read = () => readLearnRouteMap(db as any,{load:async()=>({planId:1,day,hotelFreeImport})} as any,'Q',1);
  const leg = {distance:3700,duration:120,steps:[{geometry:{type:'LineString',coordinates:[[76.27,9.93],[76.26,9.96]]}}]};
  const fetch = t.mock.method(globalThis,'fetch',async()=>({ok:true,json:async()=>({code:'Ok',routes:[{legs:[leg]}]})}));
  const result = await read();
  assert.match(result.note!, /Locality estimate for Mattancherry/);
  assert.equal((result.legs?.[0] as any).estimated,true);
  assert.equal(day.points[1].point,null);
  hotelFreeImport = false;
  assert.equal((await read()).stops[1].point,null);
  hotelFreeImport = true;
  day.route.from = 'Another city';
  assert.equal((await read()).stops[1].point,null);
  day.route.from = 'Kochi';
  process.env.BASE_URL = 'https://example.org';
  assert.equal((await read()).stops[1].point,null);
  assert.equal(fetch.mock.callCount(),1);
  process.env.BASE_URL = env.BASE_URL;
  day.points[1].point={lat:9.951,lon:76.251};
  assert.deepEqual((await read()).stops[1].point,day.points[1].point);
});

test('an isolated point that blocks every leg still names the road access issue', async t => {
  const day={routeId:8,route:{from:'A',to:'B'},vias:[],
    points:['start','h2','end'].map((ref,i)=>({ref,name:i===1?'Island':ref,point:{lat:9+i,lon:78}}))};
  const rows=[3,4,5].map((item_type,i)=>({item_type,itinerary_route_ID:8,status:1,deleted:0,
    hotspot_ID:i===2?0:2,hotspot_start_time:new Date(600000*i),hotspot_end_time:new Date(600000*(i+1))}));
  const db = {dvi_itinerary_route_hotspot_details:{findMany:async()=>rows},dvi_destination_planning_runs:{findMany:async()=>[]}};
  t.mock.method(globalThis,'fetch',async()=>({ok:false,status:400,json:async()=>({
    code:'NoSegment',message:'Could not find a matching segment for coordinate 1'})}));
  const map = await readLearnRouteMap(db as any,{load:async()=>({planId:1,day})} as any,'Q',1);
  assert.equal(map.legs,null);
  assert.match(map.note!,/No verified driving access for Island/);
});

test('Smart Add uses the approved geometry of the requested batch part, including after reload', async t => {
  const prior = process.env.BASE_URL;
  process.env.BASE_URL = 'https://staging.dvi.travel';
  t.after(() => { if (prior === undefined) delete process.env.BASE_URL; else process.env.BASE_URL = prior; });
  const request = t.mock.method(globalThis,'fetch',async()=>{ throw Error('Unexpected map refresh'); });
  const day = { day:4, routeId:55, date:'2027-02-12', route:{from:'A',to:'B'}, vias:[],
    points:['start','end'].map((ref,i)=>({ref,name:ref,point:{lat:8+i,lon:77}})) };
  const other = { ...day, day:2,routeId:22 };
  const timeline = [{item_type:5,itinerary_route_ID:55,route_hotspot_ID:1,status:1,deleted:0,hotspot_ID:0,
    hotspot_start_time:new Date(540*60000),hotspot_end_time:new Date(555*60000),hotspot_travelling_distance:'11.50'}];
  const right = [{km:11.5,minutes:15,coordinates:[[77,8],[77,9]]}];
  const applied = { id:123,kind:'apply',request:{planId:2,reviewId:13,draft:{kind:'smart-add',id:45}},
    snapshot:{after:{timeline}},result:{days:[{date:day.date,routeId:55,timelineHash:approvedTimelineHash(timeline),roadKm:11.5}]} };
  const db = { dvi_itinerary_plan_details:{findFirst:async()=>({itinerary_plan_ID:2})},
    dvi_itinerary_route_hotspot_details:{findMany:async()=>timeline},
    dvi_destination_planning_runs:{findMany:async()=>[applied],findFirst:async({where}:any)=>{
      if(where.kind==='apply')return applied;
      if(where.kind==='smart-add')return {snapshot:{context:{day:other},batch:{parts:[other,day].map(d=>({context:{day:d}}))}}};
      if(where.kind==='apply-review')return {snapshot:{mappedLegs:[[{...right[0],minutes:20}],right]}};
      return null;
    }} };
  const context = {load:async()=>({planId:2,day})};
  const read = (revision?:{id:number;side:'after'}) => readLearnRouteMap(db as any,context as any,'QA',4,revision);
  assert.deepEqual((await read({id:123,side:'after'})).legs,right);
  assert.deepEqual((await read()).legs,right);
  assert.equal(request.mock.callCount(),0);
});
