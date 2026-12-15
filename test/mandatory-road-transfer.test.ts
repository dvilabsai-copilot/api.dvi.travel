import assert from 'node:assert/strict';
import test from 'node:test';
import { loadMandatoryRoadMetric } from '../src/modules/itineraries/services/itinerary-route-road-matrix.service';
import { MandatoryRoadTransferResolver, mandatoryInteriorWindowFits, sharedMandatoryRoadEnabled } from '../src/modules/itineraries/engines/helpers/mandatory-road-transfer.helper';
import { findExactDraftRoadSeed } from '../src/modules/itineraries/services/itinerary-route-optimization.service';
import { TravelSegmentBuilder } from '../src/modules/itineraries/engines/helpers/travel-segment.builder';

const from={lat:10,lon:75},to={lat:13.5,lon:75};
const env={OSRM_BASE_URL:'https://routing.invalid/route/v1/driving'};
const fixture=(options:{farSnap?:boolean;invalidLeg?:boolean;short?:boolean;fail?:boolean}={})=>{
  const calls:string[]=[];
  const fetcher:typeof fetch=async input=>{
    const url=String(input); calls.push(url);
    if(options.fail)return new Response('',{status:503});
    const waypoints=url.split('?')[0].split('/').at(-1)!.split(';').map(raw=>({location:raw.split(',').map(Number),distance:0}));
    if(options.farSnap)waypoints[0].location[1]+=1;
    const distance=options.short?10:439540,duration=7.5*3600;
    return Response.json({code:'Ok',waypoints,routes:[{distance,duration,legs:[{distance:options.invalidLeg?distance+100:distance,duration}]}]});
  };
  return {fetcher,calls};
};
test('mandatory route uses the configured endpoint and validates actual snapped endpoints and legs',async()=>{
  const provider=fixture();
  const metric=await loadMandatoryRoadMetric(from,to,provider.fetcher,{...env,ROUTE_OPT_OSRM_ROUTE_URL:'https://approved.invalid/route/v1/driving'});
  assert.deepEqual(metric,{distanceKm:439.54,durationMinutes:450});
  assert.match(provider.calls[0],/^https:\/\/approved\.invalid\/route\/v1\/driving\/75\.000000,10\.000000;75\.000000,13\.500000\?/);
  for(const bad of [{farSnap:true},{invalidLeg:true},{short:true},{fail:true}])assert.equal(await loadMandatoryRoadMetric(from,to,fixture(bad).fetcher,env),null);
  assert.equal(await loadMandatoryRoadMetric(from,from,provider.fetcher,env),null);
});
test('lunch and both buffers are included without shortening the road journey',()=>{
  assert.equal(mandatoryInteriorWindowFits(8*3600,20*3600,3600,3600,{distanceKm:439.54,durationMinutes:450}),true);
  assert.equal(mandatoryInteriorWindowFits(8*3600,20*3600,3600,3600,{distanceKm:439.54,durationMinutes:582}),false);
  assert.equal(mandatoryInteriorWindowFits(8*3600,8*3600,0,0,{distanceKm:10,durationMinutes:20}),false);
});
test('directed coordinates are cached within a timeline build and invalid responses fail closed',async()=>{
  const p=fixture(); const resolver=new MandatoryRoadTransferResolver(20,p.fetcher,env);
  const first=await resolver.resolve(from,to,'01:00:00',true);
  assert.deepEqual(first,{distanceKm:439.54,travelTime:'07:30:00',bufferTime:'01:00:00'});
  assert.deepEqual(await resolver.resolve(from,to,'01:00:00',false),first);
  assert.equal(p.calls.length,1);
  await resolver.resolve(to,from,'01:00:00',false);
  assert.equal(p.calls.length,2);
  assert.equal(await resolver.resolve(undefined,to,'01:00:00',false),null);
  const failed=new MandatoryRoadTransferResolver(20,fixture({fail:true}).fetcher,env);
  assert.equal(await failed.resolve(from,to,'01:00:00',false),null);
});
test('validated mandatory road leg is actually persisted by the existing travel segment builder',async()=>{
  const resolver=new MandatoryRoadTransferResolver(20,fixture().fetcher,env);
  const scheduledRoadLeg=await resolver.resolve(from,to,'01:00:00',false);
  assert.ok(scheduledRoadLeg);
  // No database access: passing the verified leg must bypass the legacy estimator.
  const result=await new TravelSegmentBuilder().buildTravelSegment({} as any,{
    planId:1,routeId:2,order:3,item_type:5,startTime:'09:00:00',travelLocationType:2,userId:1,
    sourceLocationName:'Origin',destinationLocationName:'Destination',sourceCoords:from,destCoords:to,scheduledRoadLeg,
  });
  assert.equal(result.row.hotspot_travelling_distance,'439.54');
  assert.equal(result.nextTime,'17:30:00');
});
test('rollout is opt-in and public demo cannot be used accidentally for save-time batching',async()=>{
  assert.equal(sharedMandatoryRoadEnabled({DVI_ROUTE_OPT_ROAD_MATRIX_ENABLED:'true'}),false);
  assert.equal(sharedMandatoryRoadEnabled({DVI_ROUTE_OPT_ROAD_MATRIX_ENABLED:'true',DVI_ROUTE_OPT_SHARED_MANDATORY_ROAD_ENABLED:'true'}),true);
  const p=fixture();const resolver=new MandatoryRoadTransferResolver(20,p.fetcher,{OSRM_BASE_URL:'https://router.project-osrm.org/route/v1/driving'});
  assert.equal(await resolver.resolve(from,to,'01:00:00',false),null);assert.equal(p.calls.length,0);
});
test('exact count-state seed handles repeated visits, directed edges, impossible paths and bounded state space',()=>{
  const edges=new Map([['S:B',2],['B:B',0],['B:A',1],['A:E',1],['S:A',10],['A:B',10],['B:E',10]]);
  const cost=(a:string,b:string)=>edges.get(`${a}:${b}`)??null;
  assert.deepEqual(findExactDraftRoadSeed('S','E',['A','B','B'],cost),['B','B','A']);
  assert.equal(findExactDraftRoadSeed('S','E',['A','B','B'],()=>null),null);
  assert.equal(findExactDraftRoadSeed('S','E',Array.from({length:30},(_,i)=>String(i)),()=>1),null);
  assert.equal(findExactDraftRoadSeed('S','E',['A','B','B'],(a,b,day)=>day===0&&b==='B'?null:cost(a,b))?.[0],'A');
});

test('exact search handles a 20-day repeated-destination draft without removing occurrences',()=>{
  const visits=['A','B','C','D','E','F','G','H','I','J','A','B','C','D','E','F','A','C','H'];
  const result=findExactDraftRoadSeed('S','T',visits,(a,b)=>a===b?0:1);
  assert.ok(result);
  assert.deepEqual([...result].sort(),[...visits].sort());
  assert.equal(result.length,19);
});
