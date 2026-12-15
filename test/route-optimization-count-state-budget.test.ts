import assert from 'node:assert/strict';
import test from 'node:test';
import { findExactDraftRoadSeed } from '../src/modules/itineraries/services/itinerary-route-optimization.service';

test('sparse feasible directed graph can fit actual state budget despite huge theoretical count',()=>{
  const middle=Array.from({length:19},(_,i)=>'City '+i);
  const chain=['Start',...middle,'End'];
  const metric=(a:string,b:string,day:number)=>a===chain[day]&&b===chain[day+1]?1:null;
  assert.deepEqual(findExactDraftRoadSeed('Start','End',middle,metric,100),middle);
  assert.equal(findExactDraftRoadSeed('Start','End',middle,metric,5),null);
});

test('actual state-budget exhaustion never claims exact success',()=>{
  const middle=['A','B','C','D','E'];
  assert.equal(findExactDraftRoadSeed('Start','End',middle,()=>1,2),null);
});

test('exact search retains every repeated destination occurrence',()=>{
  const middle=['A','B','A','C','B'];
  const chain=['Start',...middle,'End'];
  const metric=(a:string,b:string,day:number)=>a===chain[day]&&b===chain[day+1]?1:null;
  assert.deepEqual(findExactDraftRoadSeed('Start','End',middle,metric,100),middle);
});
