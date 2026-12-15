import assert from 'node:assert/strict';
import test from 'node:test';
import { findBoundedDraftRoadOrders, findExactDraftRoadSeed } from '../src/modules/itineraries/services/itinerary-route-optimization.service';
import { ItineraryRouteRoadMatrix } from '../src/modules/itineraries/services/itinerary-route-road-matrix.service';

// Directed, day-specific fixtures; not live road/provider/hotel tests.
for(const days of [5,10,17,19,20,25,30,40]){
  test('one-click count and endpoint preservation for '+days+' days',()=>{
    const desired=Array.from({length:days-1},(_,i)=>'C'+Math.floor(i/2));
    const chain=['Arrival',...desired,'Departure'];
    const original=desired.slice().reverse();
    const leg=(a:string,b:string,day:number)=>a===chain[day]&&b===chain[day+1]?1:null;
    const result=findBoundedDraftRoadOrders('Arrival','Departure',original,leg,null,128,4);
    assert.deepEqual(result[0],desired);
    assert.deepEqual(findBoundedDraftRoadOrders('Arrival','Departure',desired,leg,null,128,4)[0],desired);
  });
}
test('infeasible edge does not become zero; no valid path stays empty',()=>{
  assert.deepEqual(findBoundedDraftRoadOrders('S','E',['A','B'],()=>null),[]);
});
test('asymmetric, constrained, repeated-location route is stable across input orders',()=>{
  const target=['A','B','B','C','D']; const all=['S',...target,'E'];
  const leg=(a:string,b:string,day:number)=>a===all[day]&&b===all[day+1]?1:a===b?0:30;
  const orders=[target.slice().reverse(),['B','D','A','C','B'],target];
  for(const order of orders){
    const result=findBoundedDraftRoadOrders('S','E',order,leg,null,256,6);
    assert.deepEqual(result[0],target);
    assert.deepEqual(result[0].slice().sort(),order.slice().sort());
  }
});
test('exact seed and beam use the same directed edge constraints',()=>{
  const target=['A','B','C','B'];const chain=['S',...target,'E'];
  const leg=(a:string,b:string,day:number)=>a===chain[day]&&b===chain[day+1]?2:null;
  const seed=findExactDraftRoadSeed('S','E',['B','C','B','A'],leg);
  assert.deepEqual(seed,target);
  assert.deepEqual(findBoundedDraftRoadOrders('S','E',['B','C','B','A'],leg,seed)[0],target);
});

test('independent route verification keeps each daily duration, including a literal stay',async()=>{
  const names=['A','B','C','D'];
  const rows=names.slice(1).map((name,i)=>({source_location:'A',source_location_lattitude:'10',source_location_longitude:'75',destination_location:name,destination_location_lattitude:String(10+(i+1)*0.01),destination_location_longitude:'75'}));
  const prisma={dvi_stored_locations:{findMany:async()=>rows}} as any;
  let routeCalls=0;
  const provider:typeof fetch=async input=>{
    const url=new URL(String(input));
    const waypoints=decodeURIComponent(url.pathname.split('/').at(-1)!).split(';').map(value=>({location:value.split(',').map(Number),distance:0}));
    const ids=waypoints.map(w=>Math.round((w.location[1]-10)*100));
    const metres=(a:number,b:number)=>a===b?0:Math.abs(a-b)*2000+100+(a<b?1:2);
    if(url.pathname.includes('/table/'))return Response.json({code:'Ok',sources:waypoints,destinations:waypoints,distances:ids.map(a=>ids.map(b=>metres(a,b))),durations:ids.map(a=>ids.map(b=>metres(a,b)/10))});
    routeCalls++;
    const legs=ids.slice(1).map((b,i)=>({distance:metres(ids[i],b),duration:metres(ids[i],b)/10}));
    return Response.json({code:'Ok',waypoints,routes:[{legs,distance:legs.reduce((sum,l)=>sum+l.distance,0),duration:legs.reduce((sum,l)=>sum+l.duration,0)}]});
  };
  const matrix=await ItineraryRouteRoadMatrix.load(prisma,names,provider,{OSRM_BASE_URL:'https://test.invalid/route/v1/driving'});
  const result=await matrix.verifyJourney(['A','B','B','C','D'],true);
  assert.ok(result);assert.equal(routeCalls,2);
  assert.deepEqual(result.segmentDistancesKm,[2.101,0,2.101,2.101]);
  assert.deepEqual(result.segmentDurationsMinutes,[210.1/60,0,210.1/60,210.1/60]);
});
