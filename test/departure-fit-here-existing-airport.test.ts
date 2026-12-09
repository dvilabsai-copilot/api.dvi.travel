import test from 'node:test';
import assert from 'node:assert/strict';
import { assertExistingAirportFitTimeline, completeExistingAirportFitTimeline, loadExistingAirportFitContext, persistExistingAirportFitRoads } from '../src/modules/itineraries/utils/departure-fit-here-policy.util';
const ctx={source:'Chennai',destination:'Chennai Domestic Airport',start:480,deadline:720};
const db = {
  dvi_itinerary_route_details: {
    findFirst: async ({ orderBy }: any) => orderBy ? { itinerary_route_ID: 2 } : {
      location_id: 1, location_name: ctx.source, next_visiting_location: ctx.destination,
      route_start_time: '08:00:00', route_end_time: '12:00:00',
    },
  },
  dvi_itinerary_plan_details: {
    findFirst: async () => ({ departure_type: 1, departure_location: ctx.destination, trip_end_date_and_time: '14:00:00' }),
  },
  dvi_stored_locations: {
    findFirst: async () => ({
      source_location_lattitude: 13.04, source_location_longitude: 80.28,
      destination_location: ctx.destination, destination_location_lattitude: 12.99,
      destination_location_longitude: 80.17,
    }),
  },
  dvi_hotspot_place: {
    findFirst: async ({ where }: any) => ({
      hotspot_latitude: where.hotspot_ID === 1 ? 13.06 : 13.02,
      hotspot_longitude: 80.26, hotspot_location: 'Chennai',
    }),
  },
  dvi_global_settings: {
    findFirst: async () => ({ itinerary_travel_by_road_buffer_time: new Date('1970-01-01T00:10:00Z') }),
  },
};
const roads = {
  async journey([from, to]: { lat: number; lon: number }[]) {
    if (to.lat === 12.99) return { distanceKm: 20, durationSeconds: 1800, legs: [] };
    assert.deepEqual([from.lat, to.lat], to.lat === 13.06 ? [13.04, 13.06] : [13.06, 13.02]);
    return { distanceKm: to.lat === 13.06 ? 4 : 5, durationSeconds: 900, legs: [] };
  },
};
const travel=(from:string,to:string,range:string,km:number)=>({type:'travel',item_type:3,fromName:from,toName:to,timeRange:range,matrixDistanceKm:km});
const visit=(id:number,name:string,range:string)=>({type:'attraction',item_type:4,hotspot_ID:id,name,timeRange:range});
const baseline=[travel('Chennai','Museum A','08:00 AM - 08:15 AM',4),visit(1,'Museum A','08:15 AM - 09:15 AM'),travel('Museum A','Museum B','09:15 AM - 09:30 AM',5),visit(2,'Museum B','09:30 AM - 10:30 AM')];
const terminal={type:'travel',item_type:7,fromName:'Museum A',toName:ctx.destination,timeRange:'11:21 AM - 12:00 PM',matrixDistanceKm:25.71};
test('replaces the stale terminal with a measured transfer from the last visit',async()=>{
 const result=await completeExistingAirportFitTimeline(db,1,2,[...baseline,terminal],ctx,2,roads);
 assert.equal(result.length,5);assert.equal(result[4].fromName,'Museum B');assert.equal(result[4].matrixDistanceKm,20);assert.equal(result[4].timeRange,'11:20 AM - 12:00 PM');
});
test('refuses to confirm when verified airport travel does not fit',async()=>{
 const slow={journey:async()=>({distanceKm:20,durationSeconds:5400,legs:[]})};
 await assert.rejects(completeExistingAirportFitTimeline(db,1,2,baseline,ctx,2,slow));
});
test('refuses a timeline missing the road between the two museums',async()=>{
 await assert.rejects(completeExistingAirportFitTimeline(db,1,2,baseline.filter((_,i)=>i!==2),ctx,2,roads));
});

test('confirmation rejects estimated legs and travel from the wrong stop', async () => {
  const rows = await completeExistingAirportFitTimeline(db, 1, 2, baseline, ctx, 2, roads);
  for (const [patch, reason] of [
    [{ isEstimatedTravel: true }, /verified travel segment.*Museum B/i],
    [{ fromName: 'Unscheduled stop' }, /does not connect the scheduled stops/i],
    [{ fromHotspotId: 42 }, /does not connect the scheduled stops/i],
  ] as const) {
    const changed = rows.map((row, i) => i === 2 ? { ...row, ...patch } : row);
    await assert.rejects(assertExistingAirportFitTimeline(db, 1, 2, changed, ctx, 2, roads), reason);
  }
});

test('changed legs must match the verified distance and allow the full rounded-up duration', async () => {
  const rows = await completeExistingAirportFitTimeline(db, 1, 2, baseline, ctx, 2, roads);
  const changedDistance = rows.map((row, i) => i === 2 ? { ...row, matrixDistanceKm: 0.1 } : row);
  await assert.rejects(assertExistingAirportFitTimeline(db, 1, 2, changedDistance, ctx, 2, roads), /does not fit/i);
  const slow = {
    journey: (points: { lat: number; lon: number }[]) => points[1].lat === 13.02
      ? Promise.resolve({ distanceKm: 5, durationSeconds: 901, legs: [] }) : roads.journey(points),
  };
  await assert.rejects(assertExistingAirportFitTimeline(db, 1, 2, rows, ctx, 2, slow), /does not fit/i);
  const unavailable = {
    journey: (points: { lat: number; lon: number }[]) => points[1].lat === 13.02
      ? Promise.resolve(null) : roads.journey(points),
  };
  await assert.rejects(assertExistingAirportFitTimeline(db, 1, 2, rows, ctx, 2, unavailable), /unavailable/i);
});

test('reuses an unchanged saved road and verifies it again if the travel budget changes', async () => {
  const saved = [
    { ...baseline[0], hotspot_ID: 1 },
    baseline[1],
    { ...baseline[2], hotspot_ID: 2 },
    baseline[3],
    terminal,
  ];
  const existing = await loadExistingAirportFitContext(db, 1, 2, saved);
  assert.ok(existing);
  const terminalOnly = {
    journey: (points: { lat: number; lon: number }[]) => {
      if (points[1].lat !== 12.99) return Promise.resolve(null);
      return roads.journey(points);
    },
  };
  const rows = await completeExistingAirportFitTimeline(db, 1, 2, baseline, existing, 2, terminalOnly);
  const shorter = rows.map((row, i) => i === 2 ? { ...row, timeRange: '09:15 AM - 09:25 AM' } : row);
  await assert.rejects(assertExistingAirportFitTimeline(db, 1, 2, shorter, existing, 2, terminalOnly), /unavailable/i);
});

test('writes separate measured road rows with destination IDs and a single terminal',async()=>{
 const clock=(m:number)=>new Date(Date.UTC(1970,0,1,Math.floor(m/60),m%60));
 const parse=(r:string)=>{const a=r.split(' - ').map(t=>{const m=/(\d+):(\d+) (AM|PM)/.exec(t)!;return clock((Number(m[1])%12+(m[3]==='PM'?12:0))*60+Number(m[2]));});return{start:a[0],end:a[1]};};
 const saved:any[]=[{route_hotspot_ID:10,item_type:3,hotspot_ID:1,allow_break_hours:0,hotspot_order:1},{route_hotspot_ID:11,item_type:4,hotspot_ID:1,hotspot_order:2,hotspot_start_time:clock(495),hotspot_end_time:clock(555)},{route_hotspot_ID:12,item_type:4,hotspot_ID:2,hotspot_order:4,hotspot_start_time:clock(570),hotspot_end_time:clock(630)},{route_hotspot_ID:13,item_type:7,hotspot_ID:0,hotspot_order:5}];
 const tx={dvi_itinerary_route_hotspot_details:{findMany:async()=>saved.filter(r=>r.deleted!==1).sort((a,b)=>a.hotspot_order-b.hotspot_order),update:async({where,data}:any)=>Object.assign(saved.find(r=>r.route_hotspot_ID===where.route_hotspot_ID),data),create:async({data}:any)=>saved.push({...data,route_hotspot_ID:99})}};
 const final=await completeExistingAirportFitTimeline(db,1,2,baseline,ctx,2,roads);
 await persistExistingAirportFitRoads(tx,1,2,1,final,parse,clock);
 const travelRows=saved.filter(r=>r.item_type===3||r.item_type===7).sort((a,b)=>a.hotspot_order-b.hotspot_order);
 assert.deepEqual(travelRows.map(r=>[r.item_type,r.hotspot_ID,r.hotspot_travelling_distance]),[[3,1,'4.00'],[3,2,'5.00'],[7,0,'20.00']]);
 const reloaded = await loadExistingAirportFitContext(db, 1, 2, saved);
 assert.ok(reloaded);
 await assertExistingAirportFitTimeline(db, 1, 2, final, reloaded, 2, {
   journey: (points) => {
     assert.equal(points[1].lat, 12.99, 'unchanged road legs should reuse the saved metrics after reload');
     return roads.journey(points);
   },
 });
});
