import test from 'node:test';
import assert from 'node:assert/strict';
import { completeExistingAirportFitTimeline, persistExistingAirportFitRoads } from '../src/modules/itineraries/utils/departure-fit-here-policy.util';
const ctx={source:'Chennai',destination:'Chennai Domestic Airport',start:480,deadline:720};
const db={dvi_itinerary_route_details:{findFirst:async()=>({location_id:1,next_visiting_location:ctx.destination})},dvi_stored_locations:{findFirst:async()=>({destination_location:ctx.destination,destination_location_lattitude:12.99,destination_location_longitude:80.17})},dvi_hotspot_place:{findFirst:async()=>({hotspot_latitude:13.06,hotspot_longitude:80.26,hotspot_location:'Chennai'})},dvi_global_settings:{findFirst:async()=>({itinerary_travel_by_road_buffer_time:new Date('1970-01-01T00:10:00Z')})}};
const roads={journey:async()=>({distanceKm:20,durationSeconds:1800,legs:[]})};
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
test('writes separate measured road rows with destination IDs and a single terminal',async()=>{
 const clock=(m:number)=>new Date(Date.UTC(1970,0,1,Math.floor(m/60),m%60));
 const parse=(r:string)=>{const a=r.split(' - ').map(t=>{const m=/(\d+):(\d+) (AM|PM)/.exec(t)!;return clock((Number(m[1])%12+(m[3]==='PM'?12:0))*60+Number(m[2]));});return{start:a[0],end:a[1]};};
 const saved:any[]=[{route_hotspot_ID:10,item_type:3,hotspot_ID:1,allow_break_hours:0,hotspot_order:1},{route_hotspot_ID:11,item_type:4,hotspot_ID:1,hotspot_order:2,hotspot_start_time:clock(495),hotspot_end_time:clock(555)},{route_hotspot_ID:12,item_type:4,hotspot_ID:2,hotspot_order:4,hotspot_start_time:clock(570),hotspot_end_time:clock(630)},{route_hotspot_ID:13,item_type:7,hotspot_ID:0,hotspot_order:5}];
 const tx={dvi_itinerary_route_hotspot_details:{findMany:async()=>saved.filter(r=>r.deleted!==1).sort((a,b)=>a.hotspot_order-b.hotspot_order),update:async({where,data}:any)=>Object.assign(saved.find(r=>r.route_hotspot_ID===where.route_hotspot_ID),data),create:async({data}:any)=>saved.push({...data,route_hotspot_ID:99})}};
 const final=await completeExistingAirportFitTimeline(db,1,2,baseline,ctx,2,roads);
 await persistExistingAirportFitRoads(tx,1,2,1,final,parse,clock);
 const travelRows=saved.filter(r=>r.item_type===3||r.item_type===7).sort((a,b)=>a.hotspot_order-b.hotspot_order);
 assert.deepEqual(travelRows.map(r=>[r.item_type,r.hotspot_ID,r.hotspot_travelling_distance]),[[3,1,'4.00'],[3,2,'5.00'],[7,0,'20.00']]);
});
