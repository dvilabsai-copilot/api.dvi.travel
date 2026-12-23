import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dailyRoadEligibility, validateDailyDraft } from '../src/modules/itineraries/services/daily-optimization-scheduler';
import { timelineLunch, timelineMatches, validTimelineEdit } from '../src/modules/itineraries/services/elastic-timeline';
import type { Candidate, DraftRoads, SavedDay } from '../src/modules/itineraries/services/daily-optimization.types';

function fixture(edits: NonNullable<SavedDay['timelineEdits']> = []) {
  const candidates: Candidate[] = [1, 2].map(id => ({id,name:'Visit '+id,membership:['source'],type:'temple',priority:1,rating:4,duration:40,windows:[{start:540,end:1200}],weeklyClosures:[],hours:'master',sources:[],preference:null}));
  const points = ['start','h1','h2','end'].map((ref,i)=>({ref,name:ref,point:{lat:9.9+i/100,lon:78.1}}));
  const day: SavedDay = {quoteId:'DVI-TEST',routeId:15,day:2,savedDate:'2026-12-14',date:'2026-12-14',route:{from:'A',to:'B'},start:540,deadline:720,arrival:null,departureKind:null,departure:null,lunch:false,lunchRequired:false,vehicle:'active',sightseeingAllowed:true,points,vias:[],fixed:[],candidates,blockers:[],warnings:[],approved:[],saved:{stops:[],arrival:660,scheduledDriveMinutes:0,recordedDriveMinutes:0,recordedKm:0,discrepancies:[]},timelineEdits:edits};
  const roads: DraftRoads = {refs:points.map(p=>p.ref),matrix:points.map((_,i)=>points.map((__,j)=>i===j?[0,0]:[5,2]))};
  const run = () => validateDailyDraft(dailyRoadEligibility(day,roads),[{id:1,preference:null},{id:2,preference:null}]);
  return {day,roads,run};
}
test('duration and waiting edits propagate through later visits, preserving measured roads',()=>{
  const base=fixture();const old=base.run().proposed!;
  const next=fixture([{routeId:15,ref:'h1',field:'visit-duration',value:50},{routeId:15,ref:'h2',field:'wait-visit',value:5}]);
  const result=next.run().proposed!;
  assert.equal(result.stops[0].end-result.stops[0].start,50);
  assert.equal(result.stops[1].start-result.stops[1].arrive,5);
  assert.equal(result.arrival,old.arrival+15);
  assert.equal(result.road!.minutes,old.road!.minutes);
  assert.equal(timelineMatches(next.day,result.stops,result.lunch),true);
});
test('protected minimum buffer cannot be erased and edited arrival must match',()=>{
  const next=fixture([{routeId:15,ref:'h1',field:'drive-buffer',value:0}]);
  const result=next.run();
  assert.equal(result.proposed ? timelineMatches(next.day,result.proposed.stops,result.proposed.lunch):false,false);
});
test('lunch controls preserve mandatory meal policy; optional lunch is toggleable',()=>{
  const {day}=fixture([{routeId:15,ref:'lunch',field:'lunch',value:0}]);
  assert.equal(timelineLunch({...day,lunch:true,lunchRequired:true},540,720).lunch,true);
  assert.equal(timelineLunch({...day,lunch:true},540,720).lunch,false);
  assert.equal(timelineLunch({...day,timelineEdits:[{routeId:15,ref:'lunch',field:'lunch',value:1}]},540,720).lunch,true);
  assert.equal(validTimelineEdit('h1','visit-duration',0),false);
  assert.equal(validTimelineEdit('h1','drive-start',1439),true);
  assert.equal(validTimelineEdit('fixed','visit-duration',30),false);
});
