import assert from 'node:assert/strict';
import { test } from 'node:test';
import { corridorDistance } from '../src/modules/itineraries/services/sightseeing-corridor';
import { parseStayRequest, assertStayAllocation } from '../src/modules/itineraries/services/smart-stay-options';
import { SmartAddService } from '../src/modules/itineraries/services/smart-add.service';

test('curved Kochi to Munnar fixture excludes straight-line shortcuts and invalid or disconnected roads', () => {
  const a = [{lat:10,lon:76.3},{lat:10,lon:77.1}];
  const leg = {coordinates:[[76.3,10],[76.7,10.3],[77.1,10]] as [number,number][], km:130, minutes:190};
  const distance = corridorDistance(a,[leg])!;
  assert.ok(distance({lat:10.29,lon:76.7}) < 7);
  assert.ok(distance({lat:10,lon:76.7}) > 7);
  assert.equal(corridorDistance(a,null),undefined);
  assert.equal(corridorDistance(a,[{...leg,minutes:NaN}]),undefined);
  assert.equal(corridorDistance(a,[{...leg,coordinates:leg.coordinates.slice(1)}]),undefined);
});

const request = {sessionId:4,requestVersion:5,mode:'stay' as const,requestedIds:[1,2,3],allowMoves:true,release:[14],earlier:false};
test('stay requests reject duplicate visits, extra fields, and excessive selection or release', () => {
  assert.equal(parseStayRequest(request),request);
  for (const bad of [{requestedIds:[1,1]},{requestedIds:[1,2,3,4,5,6]},{requestedIds:[]},{routeIds:[7]},
    {release:Array.from({length:15},(_,i)=>i+1)},{release:[0]},{allowMoves:1}]) {
    assert.throws(() => parseStayRequest({...request,...bad} as typeof request));
  }
});

test('approve only A and C with a named move and one released row on the original date', () => {
  type Args = Parameters<typeof assertStayAllocation>;
  const controls = [{route:10,id:8,rowId:13,auto:true,locked:false},{route:10,id:9,rowId:14,auto:true,locked:false}];
  const snapshot = {routes:[{routeId:10,date:'2099-01-01',protectedBy:[],controls},
    {routeId:20,date:'2099-01-02',protectedBy:[],controls:[]}],
    candidates:[1,2,3].map(id=>({id,routes:[{routeId:20,entranceId:id}]}))} as unknown as Args[0];
  const consent = {optionId:'123-4',included:[1,3],moves:[{rowId:13,to:2}]};
  const proof = {consent,request,sessionId:4,preferred:[],omitted:[]};
  const batch = {parts:[{context:{day:{routeId:10,day:1,date:'2099-01-01'}},added:[],rowIds:[13,14]},
    {context:{day:{routeId:20,day:2,date:'2099-01-02'}},added:[8,1,3],rowIds:[]}],release:[14]} as unknown as Args[2];
  assertStayAllocation(snapshot,proof,batch);
  for (const forged of [{...consent,included:[1,2,3]},{...consent,moves:[]},{...consent,moves:[{rowId:13,to:1}]}]) {
    assert.throws(()=>assertStayAllocation(snapshot,{...proof,consent:forged},batch));
  }
  assert.throws(()=>assertStayAllocation(snapshot,{...proof,request:{...request,release:[]}},batch));
  controls[0].locked = true;
  assert.throws(()=>assertStayAllocation(snapshot,proof,batch));
});

test('identical concurrent requests share work, cap other work and release slots after failure', async () => {
  const service = new SmartAddService(null!,null!,null!,null!);
  const scope = {planId:10,routeId:22,actor:1,costs:false};
  let calls = 0;
  const work = () => service['runStay'](scope,'compare',request,async () => ++calls);
  const first = work(), duplicate = work();
  const failure = service['runStay'](scope,'discover',{},async () => {throw Error('cancelled');});
  await Promise.all([assert.rejects(failure,/cancelled/),
    assert.rejects(service['runStay'](scope,'review',{},async () => 3), /still running/)]);
  assert.deepEqual(await Promise.all([first,duplicate]),[1,1]);
  assert.equal(await work(),2);
});
