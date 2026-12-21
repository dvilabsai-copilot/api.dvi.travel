import { savedSelectionRun } from '../src/modules/itineraries/services/saved-selection-run';
import assert from 'node:assert/strict';
import test from 'node:test';
import { automaticVisit, captureSelection, persistSelection, protectedSelectionDays, readSelection, recordMoves, selectionMetrics } from '../src/modules/itineraries/services/hotspot-selection-evidence';
import { approvalHash } from '../src/modules/itineraries/services/itinerary-approval-state';
import { TripAdvisorContextService } from '../src/modules/itineraries/services/trip-advisor-context';
import { readLearnRouteMap, savedRouteStops } from '../src/modules/itineraries/services/learn-route-map';
import { LUNCH_LABEL } from '../src/modules/itineraries/engines/helpers/timeline-lunch-policy';

const at = (m:number) => new Date(m * 60_000);
const row = (id:number, item_type:number, start:number, end:number, hotspot_ID=0, km?:string) => ({
  item_type, route_hotspot_ID:id, itinerary_route_ID:9, hotspot_ID, hotspot_order:id, status:1, deleted:0,
  hotspot_start_time:at(start), hotspot_end_time:at(end), hotspot_travelling_distance:km, allow_break_hours:0,
});

test('approval fingerprints before nullable selection columns still work, preserving actual evidence changes', () => {
  const visit = row(2,4,550,610,1);
  const saved = {...visit, selection_run_id:null, selection_source:null, selection_evidence:null, selection_score:null,
    selection_locked:null, selection_reason:null, optimizer_version:null };
  assert.equal(approvalHash({timeline:[visit]}), approvalHash({timeline:[saved]}));
  assert.notEqual(approvalHash(visit), approvalHash({...saved, selection_locked:false}));
  assert.notEqual(approvalHash(visit), approvalHash({...saved, hotspot_ID:3}));
});

test('saved route counts both travel halves around lunch without inventing a second hotel', () => {
  const timeline = [row(1,5,690,780,0,'40'), {...row(2,3,780,825), allow_break_hours:1, via_location_name:LUNCH_LABEL},
    row(3,5,825,930,0,'80'),row(4,6,930,930)] as any;
  const stops = savedRouteStops({ routeId:9,route:{from:'Hotel A',to:'Hotel B'},points:[],vias:[] },timeline);
  assert.equal(stops.length,2);
  assert.deepEqual(stops[1].incoming,{start:690,end:930,km:120});
  assert.deepEqual(selectionMetrics(timeline,950),{km:120,driveMinutes:195,waitingMinutes:0,arrival:930,marginMinutes:20});
  assert.equal(timeline.length,4);
});

test('only changed final saves expose prior route and evidence is scoped to current visits', async t => {
  const rows:any[]=[row(1,3,540,550,1,'2'),row(2,4,550,610,1),row(3,5,610,660,0,'20')];
  let run:any;
  const db:any={
    dvi_itinerary_plan_details:{ findUnique:async()=>({itinerary_quote_ID:'QA'}), findFirst:async()=>({itinerary_plan_ID:3,itinerary_quote_ID:'QA'}) },
    dvi_itinerary_route_details:{findFirst:async()=>({itinerary_route_ID:9,route_end_time:at(700)})},
    dvi_itinerary_route_hotspot_details:{ findMany:async()=>rows, update:async({where,data}:any)=>Object.assign(rows.find(r=>r.route_hotspot_ID===where.route_hotspot_ID),data) },
    dvi_destination_planning_runs:{
      create:async({data}:any)=>run={...data,id:(run?.id??0)+1,created_at:new Date()},
      findFirst:async({where}:any)=>where.kind==='selection'?run:null },
    dvi_hotspot_place:{findMany:async()=>[{hotspot_ID:1,hotspot_name:'Beach'}]},
  };
  t.mock.method(TripAdvisorContextService.prototype,'load',async()=>({
    endpointSources:[{routeId:9}],context:{travelDays:[{day:1,start:{name:'A',point:null},end:{name:'B',point:null},
      routeDeadline:'11:40',waypoints:[],hotspots:[{id:1,name:'Beach',point:null},{id:2,name:'Garden',point:null}]}]}}));
  const input={actor:3,source:'rules',version:'v1',days:[{day:1,selected:[{id:1,reason:'On the route',score:14}],
    rejected:[{id:2,name:'Garden',reason:'Closed'}]}]};
  assert.deepEqual((await readSelection(db,'QA',1))?.history,[]);
  await persistSelection(db,3,null,input);
  const first=await readSelection(db,'QA',1);
  assert.equal(first?.history[0].changed,false);
  assert.equal(first?.selected[0].score,14);
  assert.deepEqual(first?.rejected,[{id:2,name:'Garden',reason:'Closed'}]);
  assert.deepEqual(first?.rejected,run.result.days[0].rejected);
  const before=await captureSelection(db,3);
  rows[1].hotspot_start_time = at(555);
  await persistSelection(db,3,before,input);
  assert.equal((await readSelection(db,'QA',1))?.history[0].changed,false);
  await assert.rejects(readLearnRouteMap(db,{} as any,'QA',1,{id:2,side:'before'}),/unavailable/);
  rows[1].hotspot_ID=2;
  await persistSelection(db,3,before,input);
  const next=await readSelection(db,'QA',1);
  assert.equal(next?.history[0].changed,true);
  assert.equal(next?.rejected.length,0);
  const previous=await readLearnRouteMap(db,{} as any,'QA',1,{id:3,side:'before'});
  assert.equal(previous.stops[1].hotspotId,1);
  const originalRead = db.dvi_destination_planning_runs.findFirst;
  db.dvi_destination_planning_runs.findFirst = async (args:any) =>
    args.where.id ? originalRead(args) : { id:4 };
  const unchanged=await readSelection(db,'QA',1);
  assert.equal(unchanged?.runId,3);
  assert.equal(unchanged?.history[0].changed,false);
  db.dvi_destination_planning_runs.findFirst = originalRead;
  rows[1].hotspot_ID=1;
  assert.equal((await readSelection(db,'QA',1))?.runId,null);
});

test('scoped edit preserves unaffected selections and road-corridor skips while refreshing cross-day claims', async t => {
  const rows:any[]=[row(1,3,540,550,1,'2'),row(2,4,550,610,1),row(3,5,610,660,0,'20')];
  const runs:any[]=[];
  const db:any={
    dvi_itinerary_plan_details:{findUnique:async()=>({itinerary_quote_ID:'QA'})},
    dvi_itinerary_route_hotspot_details:{findMany:async()=>rows,update:async({data}:any)=>Object.assign(rows[1],data)},
    dvi_destination_planning_runs:{
      create:async({data}:any)=>{const run={...data,id:runs.length+1};runs.push(run);return run;},
      findMany:async()=>runs,
    },
  };
  t.mock.method(TripAdvisorContextService.prototype,'load',async()=>({
    endpointSources:[{routeId:9}],context:{travelDays:[{day:1,start:{name:'A',point:null},end:{name:'B',point:null},
      routeDeadline:'11:40',waypoints:[],hotspots:[{id:1,name:'Beach',point:null}]}]}}));
  const input={source:'whole-trip',actor:1,version:'3',days:[{day:1,selected:[{id:1,source:'whole-trip',reason:'Fits at opening.'}],
    rejected:[{id:2,name:'Garden',reason:'Closed'},{id:3,name:'Fort',reason:'Scheduled on Day 2.'}]}]};
  await persistSelection(db,3,null,input);
  const before=await captureSelection(db,3);
  const scoped={...input,regeneratedDays:[2],days:[{day:1,selected:[{id:1,reason:'Preserved'}],rejected:[]}]};
  await persistSelection(db,3,before,scoped);
  assert.equal(rows[1].selection_run_id,1);
  assert.equal(rows[1].selection_reason,'Fits at opening.');
  assert.deepEqual(runs[1].result.days[0].rejected,input.days[0].rejected);
  before!.days.push({day:2,stops:[{kind:'visit',hotspotId:3}]} as any);
  await persistSelection(db,3,before,scoped);
  assert.equal(rows[1].selection_run_id,3);
  assert.equal(runs[2].result.days[0].rejected[0].reason,'Closed');
  assert.match(runs[2].result.days[0].rejected[1].reason,/removed/);
  rows[1].hotspot_start_time=at(553);
  await persistSelection(db,3,before,scoped);
  assert.equal(rows[1].selection_reason,'Preserved');
  assert.deepEqual(runs[3].result.days[0].rejected,[]);
});

test('Learn separates recorded scheduling decisions from a saved timeline and current hours', async t => {
  const rows:any[] = [row(1,3,942,960,1,'4.30'),row(2,4,960,1050,1)];
  let run:any;
  const db:any = {
    dvi_itinerary_plan_details:{findUnique:async()=>({itinerary_quote_ID:'QA'}),findFirst:async()=>({itinerary_plan_ID:3,itinerary_quote_ID:'QA'})},
    dvi_itinerary_route_details:{findFirst:async()=>({itinerary_route_ID:9,route_end_time:at(1200),itinerary_route_date:new Date('2026-12-26')})},
    dvi_itinerary_route_hotspot_details:{findMany:async()=>rows,update:async({data}:any)=>Object.assign(rows[1],data)},
    dvi_destination_planning_runs:{create:async({data}:any)=>run={...data,id:5,created_at:new Date()},findFirst:async()=>run},
    dvi_itinerary_quote_revision:{findUnique:async()=>null},
    dvi_hotspot_place:{findMany:async()=>[{hotspot_ID:1,hotspot_name:'Temple'}]},
    dvi_hotspot_timing:{findMany:async()=>[]},dvi_hotspot_verified_hours:{findMany:async()=>[]},
  };
  t.mock.method(TripAdvisorContextService.prototype,'load',async()=>({
    endpointSources:[{routeId:9}],context:{travelDays:[{day:1,start:{name:'A',point:null},end:{name:'B',point:null},
      routeDeadline:'20:00',waypoints:[],hotspots:[{id:1,name:'Temple',point:null}]}]}}));
  const old=await readSelection(db,'QA',1);
  assert.equal(old?.selected[0].reason,'');
  assert.equal(old?.selected[0].originalReasonMissing,true);
  assert.deepEqual(old?.selected[0].details,['16:00–17:30 (90 min)','18 min drive / 4.3 km']);
  const input={source:'whole-trip',actor:1,version:'1',days:[{day:1,selected:[{
    id:1,source:'retained',reason:'Retained from the planned itinerary.',evidence:{priority:1,minimumDetour:14}
  }],rejected:[]}]};
  await persistSelection(db,3,null,input,undefined,new Map([['9/1','Reserved an opening slot.']]));
  const current=await readSelection(db,'QA',1);
  assert.equal(rows[1].selection_reason,'Reserved an opening slot.');
  assert.equal(current?.selected[0].reason,rows[1].selection_reason);
  assert.equal(current?.selected[0].originalReasonMissing,false);
  assert.deepEqual(current?.selected[0].details.slice(-2),['Priority 1','Minimum detour 14 min']);
  const before=await captureSelection(db,3,true);
  Object.assign(input.days[0].selected[0].evidence,{hours:{date:'2026-12-26',source:'official',windows:[{start:960,end:1080}]}});
  await persistSelection(db,3,before,input);
  const edited=await readSelection(db,'QA',1);
  assert.equal(rows[1].selection_reason,'Reserved an opening slot.');
  assert.equal(edited?.selected[0].reason,rows[1].selection_reason);
  assert.match(edited!.selected[0].fit!,/right at opening/);
  const historical=run;
  rows[1].selection_reason='Retained from the planned itinerary.';
  db.dvi_destination_planning_runs.findMany=async()=>[historical];
  const recovered=await captureSelection(db,3,true);
  assert.equal(recovered!.priorReasons!.get('9/1'),'Reserved an opening slot.');
  rows[1].hotspot_plan_own_way=1;
  await persistSelection(db,3,null,input,undefined,new Map([['9/1','Wrong reason']]));
  assert.equal(rows[1].selection_reason,'Manually selected on this route.');
});

test('Learn counts the physical venue once and displays the exact archived skip reason without invoking the optimizer', async t => {
  const {learnDayHistory}=await import('../src/modules/itineraries/services/learn-day-history');
  const {learnVenueNames}=await import('../src/modules/itineraries/services/sightseeing-venue-identity');
  const prev=process.env.DVI_SIGHTSEEING_VENUE_ALIASES;
  t.after(()=>{if(prev===undefined) delete process.env.DVI_SIGHTSEEING_VENUE_ALIASES;else process.env.DVI_SIGHTSEEING_VENUE_ALIASES=prev;});
  process.env.DVI_SIGHTSEEING_VENUE_ALIASES='26:934';
  const name=await learnVenueNames({dvi_hotspot_place:{findMany:async()=>[{hotspot_ID:26,hotspot_name:'Meenakshi Amman Temple'}]}} as any,[934]);
  assert.equal(name(934,'Test entrance'),'Meenakshi Amman Temple');
  assert.equal(name(31,'Gandhi Museum'),'Gandhi Museum');
  const places=Array.from({length:10},(_,i)=>({id:26+i,name:'Place '+i,reason:'Closed on this date.'}));
  places[5].reason='Scheduled on Day 2.';
  const db={dvi_hotspot_place:{findMany:async()=>[{hotspot_ID:26,hotspot_name:'Meenakshi Amman Temple'}]}};
  const saved={selected:[934,27,28,29].map(id=>({id,name:'Venue '+id})),rejected:places};
  const result=await learnDayHistory(db as any,saved as any);
  assert.equal(result.rejected.length,6);
  assert.deepEqual(result.rejected,places.slice(4));
  assert.equal(result.selected[0].name,'Meenakshi Amman Temple');
  assert.equal(result.selected[0].id,934);
  assert.equal(saved.rejected.length,10);
});

test('retained stops use only an exact replay and never overwrite the original reasons', async () => {
  const { matchedReplayReasons, replayKey } = await import('../src/modules/itineraries/services/hotspot-selection-evidence');
  const date = new Date('2026-12-26');
  const ids=[27,934];
  const saved:any={day:1,current:{routeId:9,timelineKey:'key',stops:ids.map(hotspotId=>({
    kind:'visit',hotspotId,start:960,point:{lat:9,lon:78},manual:false,
  }))},selected:ids.map(id=>({id,source:'retained',reason:'Retained from the planned itinerary.'}))};
  const reasons=['Scheduled a priority visit.','Reserved an opening slot.'];
  const replay={...saved,selected:ids.map((id,i)=>({id,source:'retained',reason:reasons[i],evidence:{basis:reasons[i]}}))};
  assert.deepEqual(matchedReplayReasons(saved,replay),reasons);
  assert.equal(saved.selected[0].reason,'Retained from the planned itinerary.');
  const key=replayKey(863,saved.current,date);
  assert.notEqual(key,replayKey(864,saved.current,date));
  assert.notEqual(key,replayKey(863,saved.current,new Date('2026-12-27')));
  for (const mutate of [
    (r:any)=>r.selected.reverse(),(r:any)=>r.selected.pop(),(r:any)=>r.day++,
    (r:any)=>r.current.stops[0].point.lon++,(r:any)=>r.current.stops[0].start++,
    (r:any)=>r.current.stops[0].manual=true,(r:any)=>r.current.timelineKey='other',
    (r:any)=>r.selected[1].evidence={},(r:any)=>r.selected[1].locked=true,
  ]) {
    const other=structuredClone(replay); mutate(other);
    assert.equal(matchedReplayReasons(saved,other),undefined);
  }
  saved.selected[0].reason='Original saved decision.';
  assert.equal(matchedReplayReasons(saved,replay),undefined);
  assert.equal(matchedReplayReasons(saved),undefined);
});

test('card and travel display use the reviewed name without changing saved route inputs',async()=>{
  const {displayVenueSegments}=await import('../src/modules/itineraries/services/sightseeing-venue-identity');
  const raw='Temple (QA4 east approach)';
  const masters=[{hotspot_ID:934,hotspot_name:raw}];
  const rows=[{type:'attraction',hotspotId:934,name:raw,amount:42},{type:'travel',from:raw,to:'Museum',
    displayFromName:raw,text:'Travelling from '+raw+' to Museum',distance:'4 km'},{type:'attraction',hotspotId:7,name:'Park (east)'}];
  const clean=displayVenueSegments(rows,masters,(id,name)=>id===934?'Temple':name);
  assert.deepEqual(clean[0],{...rows[0],name:'Temple'});
  assert.deepEqual(clean[1],{...rows[1],from:'Temple',displayFromName:'Temple',text:'Travelling from Temple to Museum'});
  assert.equal(clean[2],rows[2]);
  assert.equal(rows[0].name,raw);
  assert.equal(displayVenueSegments(rows,masters,(_,name)=>name),rows);
  assert.deepEqual(displayVenueSegments([],[],(_,name)=>name),[]);
});

test('a legacy visit is movable only with a matching unlocked automatic parent decision', async () => {
  const trip:any={planId:3,endpointSources:[{routeId:9}],context:{travelDays:[{
    day:1,date:'2026-12-26',start:{name:'A'},end:{name:'B'},waypoints:[],hotspots:[{id:34,name:'Temple'}],
  }]}};
  const rows:any[]=[row(1,3,540,550,34,'2'),row(2,4,550,610,34),row(3,5,610,660,0,'20')];
  const parent=rows.map(r=>({...r,itinerary_route_ID:8,selection_run_id:77,selection_source:'retained',selection_locked:false}));
  const decision={id:34,locked:false,source:'retained'};
  let result:any, revision:any;
  const db:any={
    dvi_itinerary_quote_revision:{findUnique:async({where}:any)=>where.plan_id===3?revision:
      {plan_id:2,original_plan_id:2,quote_id:'PARENT',status:'READY'}},
    dvi_itinerary_route_details:{findFirst:async({where}:any)=>{
      assert.equal(where.itinerary_route_date.toISOString().slice(0,10),'2026-12-26');
      return {itinerary_route_ID:8};
    }},
    dvi_itinerary_route_hotspot_details:{findMany:async()=>parent},
    dvi_destination_planning_runs:{findFirst:async({where}:any)=>{
      assert.equal(where.scope,'PARENT'); assert.equal(where.id,77);
      return {result};
    }},
  };
  const current=async()=>(await protectedSelectionDays(db,trip,rows))[0];
  const saved=await current();
  assert.deepEqual(saved.lockedIds,[34]);
  revision={status:'READY',original_plan_id:2,parent_plan_id:2};
  result={source:'whole-trip',days:[{day:1,current:{...saved,routeId:8},selected:[decision]}]};
  assert.deepEqual((await current()).lockedIds,[]);
  for(const [obj,key,value] of [
    [revision,'original_plan_id',4],[revision,'status','PENDING'],[decision,'locked',true],
    [decision,'source','manual'],[result,'source','smart-add'],[rows[1],'selection_locked',true],
    [rows[1],'hotspot_plan_own_way',1],[parent[1],'selection_locked',true],
    [rows[1],'hotspot_start_time',at(555)],[trip.context.travelDays[0].hotspots[0],'point',{lat:9,lon:78}],
  ] as const){
    const old=obj[key]; obj[key]=value;
    assert.deepEqual((await current()).lockedIds,[34],key);
    obj[key]=old;
  }
  assert.deepEqual((await current()).lockedIds,[]);
});

test('manual, requested, unknown and explicitly locked rows stay protected', () => {
  const auto={selection_locked:false,hotspot_plan_own_way:0,selection_source:'whole-trip'};
  assert(automaticVisit(auto));
  assert(!automaticVisit({...auto,selection_locked:true}));
  assert(!automaticVisit({...auto,hotspot_plan_own_way:1}));
  for(const source of [null,'requested','unknown','manual','fixed'])
    assert(!automaticVisit({...auto,selection_source:source}));
});

test('Learn records both sides of a real move, without treating repeats as moves', () => {
  const temple={kind:'visit',hotspotId:34,name:'Temple'};
  const before:any={days:[
    {day:1,stops:[temple],metrics:{arrival:1200}},
    {day:2,stops:[],metrics:{waitingMinutes:77,arrival:1147}},
  ]};
  const days:any[]=[
    {day:1,current:{metrics:{arrival:1128}},selected:[{id:1,evidence:{target:1180}}],rejected:[{id:34,reason:'Scheduled on Day 2.'}]},
    {day:2,current:{metrics:{arrival:1147,waitingMinutes:1}},selected:[{id:34,evidence:{target:1180,facts:' 60 min.'}}],rejected:[]},
  ];
  for(const original of [[],[temple,temple],[{...temple,manual:true}]]){
    const old=structuredClone(before);
    old.days[0].stops=original;
    recordMoves(old,days);
    assert.equal(days[0].rejected[0].reason,'Scheduled on Day 2.');
  }
  recordMoves(before,days);
  const reason=days[0].rejected[0].reason;
  assert.match(reason,/Moved from Day 1 to Day 2.*72 min earlier.*19:40.*77 to 1 min.*19:07/);
  assert.equal(days[1].selected[0].reason,reason+' 60 min.');
  assert.equal(days[1].selected[0].source,'moved');
  assert.equal(days[0].rejected.length,1);
});


test('long empty days sort only run IDs and read the exact evidence within the same plan', async () => {
  const where = {kind:'selection',scope:'QA',request:{path:'$.planId',equals:3}};
  const result = {notes:'x'.repeat(300_000)};
  let calls = 0;
  const db = {dvi_destination_planning_runs:{findFirst:async (query:any) => {
    calls++;
    if (query.orderBy) {
      assert.deepEqual(query,{where,orderBy:{id:'desc'},select:{id:true}});
      return {id:17};
    }
    assert.deepEqual(query.where,{...where,id:17});
    assert.deepEqual(query.select,{id:true,created_at:true,result:true});
    return {id:17,result};
  }}} as any;
  assert.equal((await savedSelectionRun(db,'QA',3))?.result,result);
  assert.equal(calls,2);
  assert.equal((await savedSelectionRun(db,'QA',3,17))?.result,result);
  assert.equal(calls,3);
  db.dvi_destination_planning_runs.findFirst=async()=>null;
  assert.equal(await savedSelectionRun(db,'QA',3),null);
});
