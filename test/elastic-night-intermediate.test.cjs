const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const root = path.join(__dirname, '../src/modules/itineraries/services');
function load(name, mocks = {}) {
  const file = path.join(root, name + '.ts');
  const { outputText, diagnostics } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    fileName: file, reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, experimentalDecorators: true }
  });
  assert.equal(diagnostics.filter(d => d.category === ts.DiagnosticCategory.Error).length, 0);
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', outputText)(id => {
    if (!(id in mocks)) throw new Error('Unexpected dependency: ' + id);
    return mocks[id];
  }, mod, mod.exports);
  return mod.exports;
}
const insertion = load('elastic-night-insertion');
const key = s => s.trim().toLowerCase();
const date = day => new Date(Date.UTC(2027, 0, 16 + day));
const routes = [
  ['Airport', 'Chennai'], ['Chennai', 'Chennai'], ['Chennai', 'Pondicherry'],
  ['Pondicherry', 'Madurai'], ['Madurai', 'Airport']
].map(([location_name, next_visiting_location], index) => ({
  itinerary_route_ID: index + 11, itinerary_route_date: date(index + 1),
  no_of_days: index + 1, location_name, next_visiting_location, status: 1, deleted: 0, vehicle_usage: 'ACTIVE',
}));
const plan = { itinerary_quote_ID: 'TEST', trip_start_date_and_time: date(1),
  trip_end_date_and_time: date(5), no_of_nights: 4, no_of_days: 5, departure_type: 1 };
test('inserts after the selected contiguous Chennai stay and shifts every later day', () => {
  const at = insertion.selectedNightInsertion(plan, routes, 11, key);
  assert.deepEqual(at, { index: 2, city: 'Chennai', date: '2027-01-19', terminal: false });
  const revised = insertion.proposedNightRows(routes, at);
  assert.deepEqual(revised.map(row => row.date), [1,2,3,4,5,6].map(i => insertion.dateKey(date(i))));
  assert.equal(revised[2].added, true);
  assert.deepEqual(revised.slice(3).map(row => [row.from,row.to]), routes.slice(2).map(row => [row.location_name,row.next_visiting_location]));
  assert.equal(insertion.selectedNightInsertion(plan, routes, 12, key).index, 2);
});
test('final stay still adds one day before departure', () => {
  const at = insertion.selectedNightInsertion(plan, routes, 14, key);
  assert.equal(at.terminal, true);
  assert.equal(insertion.proposedNightRows(routes, at)[4].added, true);
});
test('rejects departure, gaps and disconnected route', () => {
  assert.equal(insertion.selectedNightInsertion(plan, routes, 15, key), undefined);
  assert.equal(insertion.selectedNightInsertion(plan, routes.map((r,i) => i===2 ? {...r,itinerary_route_date:date(5)} : r),11,key), undefined);
  assert.equal(insertion.selectedNightInsertion(plan, routes.map((r,i) => i===2 ? {...r,location_name:'Other'} : r),11,key), undefined);
});
test('does not extend a later unrelated return to the same city', () => {
  const loop = routes.map((r,i) => i===3 ? {...r,next_visiting_location:'Chennai'} : i===4 ? {...r,location_name:'Chennai'} : r);
  assert.equal(insertion.selectedNightInsertion(plan, loop, 11, key).index, 2);
});

function fixture({ unavailableDay, protectedShift, closure, locked, reverse, noFit, margin } = {}) {
  const updates = [], saved = [], loads = [], markers = [], routeCreates = [];
  const originalRows = routes.map((route,i) => ({ itinerary_route_ID:route.itinerary_route_ID,
    hotspot_ID: 100+i, item_type:4, status:1, deleted:0, hotspot_order:1, selection_locked:!!locked, selection_source:'saved', selection_reason:'retained' }));
  if(margin)originalRows.push({...originalRows[2],hotspot_ID:777,hotspot_order:2});
  const rows = { timeline: originalRows };
  class Conflict extends Error {}
  const makeDay = (day, d, ids) => ({ day, date:d, routeId:routes[day-1].itinerary_route_ID, start:480,
    deadline:1200, route:{from:routes[day-1].location_name,to:routes[day-1].next_visiting_location},
    vehicle:'active', sightseeingAllowed:true, fixed:[], vias:[], points:[{ref:'start',point:{}},...new Set(ids)].map(v=>typeof v==='number'?{ref:'h'+v,point:{lat:12,lon:80}}:v).concat([{ref:'end',point:{}}]),
    candidates:[...new Set(ids)].map(id=>({id,name:id===102?'Dakshina Chitra':'Place '+id,duration:60,
      hours:closure && id===102 && d==='2027-01-20'?'closed':'master'})),
    saved:{stops:[{kind:'visit',ref:'h'+(99+day)}]} });
  const part = (day,ids) => ({ context:{day}, actual:ids, selected:ids,
    validation:{proposed:{arrival:840,stops:ids.map(id=>({id}))}}, policy:{}, warnings:[] });
  const show = ({context:{day},validation}) => ({...day, arrival:validation.proposed.arrival, target:1150,
    cutoff:1200, roadKm:20, stops:validation.proposed.stops });
  const schedule = {
    canMovePlanningDeparture:()=>true, chooseNightRoutes:async(extra,final,order,request,city)=>({local:part({...extra,day:extra.day+1,routeId:final.routeId,route:{from:city,to:city}},request),final:part({...final,day:final.day+1},order)}),
    makeExtraHotelDay:load('elastic-night-schedule',{
      './elastic-night-insertion':insertion, '../engines/helpers/approved-hotspot-rebuild':{},
      './daily-optimization-scheduler':{}, './arrival-time-policy':{},
      './daily-optimization.types':{START:'start',END:'end',venueRef:id=>'h'+id},
      './destination-intelligence.service':{}, './elastic-policy':{elasticDayVariant:(day,start,deadline)=>({...day,start,deadline})},
      './same-city-cross-day-optimizer.shared':{}, './smart-add-remaining':{},
    }).makeExtraHotelDay,
    measureNightDay:async(day,ids)=>margin && day.day===4 && ids.includes(777) ? {reason:'Temple · This position would leave less than the 20-minute arrival margin.'}:
      day.candidates.some(c=>ids.includes(c.id)&&c.hours==='closed')?{reason:'closed'}:
      day.day===3 && (noFit || (reverse&&ids[0]===900))?{reason:'outside opening hours'}:day.date===unavailableDay ? {reason:'closed on shifted date'} : part(day,ids),
    nightRouteCandidate:(day,id)=>day.candidates.find(p=>p.id===id), nextNightDate:insertion.nextDate, nightDate:insertion.dateKey,
    savedNightDay:day=>show(part(day,[99+day.day])), nightPendingAdmissions:()=>[],
    redistributeLastHotelVisits:async()=>undefined, revisedAirportPickupFloor:()=>undefined,
  };
  class Context {
    async load(q,day,d,ids=[]) {
      const dt=d||insertion.dateKey(date(day)); loads.push({day,date:dt});
      const result=makeDay(day,dt,[99+day,...ids,...(day===3&&margin?[777]:[])]);
      if(day===3&&margin)result.saved.stops.push({kind:'visit',ref:'h777'});
      return {day:result};
    }
  }
  const noopCount={count:async()=>0};
  const tx = {
    dvi_itinerary_offline_hotel_booking:noopCount,tbo_hotel_booking_confirmation:noopCount,dvi_hotel_block_request:noopCount,
    dvi_itinerary_route_activity_details:{count:async()=>protectedShift?1:0},dvi_itinerary_route_guide_details:noopCount,
    dvi_itinerary_via_route_details:noopCount,
    dvi_itinerary_plan_hotel_details:{findMany:async ({where})=>where.itinerary_route_id===113?
      [{itinerary_plan_hotel_details_ID:7,itinerary_route_date:date(3),hotel_check_in_date:date(3),hotel_check_out_date:date(4)}]:[],
      update:async arg=>markers.push(arg)},
    dvi_itinerary_plan_details:{update:async arg=>updates.push(arg),findUniqueOrThrow:async()=>({})},
    dvi_itinerary_route_details:{create:async arg=>{routeCreates.push(arg);return {itinerary_route_ID:555}},update:async arg=>updates.push(arg)},
  };
  const {ElasticNightPlannerService}=load('elastic-night-planner.service',{
    '@nestjs/common':{Injectable:()=>x=>x,Logger:class{error(){}},ConflictException:Conflict,BadRequestException:class extends Error{}},
    '@prisma/client':{Prisma:{DbNull:null}},
    '../engines/helpers/approved-hotspot-rebuild':{readApprovedRebuildRows:async()=>rows,
      planApprovedHotspotRebuild:async(db,p,a,schedule)=>({timeline:schedule.flatMap(({day,proposed})=>proposed.stops.map(stop=>({
        itinerary_route_ID:day.routeId,hotspot_ID:stop.id,item_type:4,status:1,deleted:0}))) }),
      persistApprovedHotspotRebuild:async(db,id,touched,rebuilt)=>saved.push({touched,rebuilt})},
    '../engines/itinerary-vehicles.engine':{},'../engines/route-engine.service':{},
    './daily-optimization-context':{DailyOptimizationContextService:Context}, './elastic-night':{NightPlanner:class{},NightHotelRouteConflict:Conflict},
    './elastic-night-schedule':schedule,'./elastic-night-insertion':insertion,'./daily-optimization.types':{END:'end'},
    './elastic-preview':{showElasticDay:show},'./trip-advisor-road':{},'./destination-intelligence.service':{cityKey:key},
    './itinerary-approval-state':{protectedItineraryState:async()=>({plan,routes,confirmed:false,fleet:{vehicles:[],vendors:[]}})},
    './smart-add-remaining':{venueKey:id=>id},'./trip-advisor-context':{TripAdvisorContextService:class{load(){return {}}}},
  });
  return {service:new ElasticNightPlannerService({},{}),tx,updates,saved,loads,markers,routeCreates};
}
async function evaluate(f, routeId = 11, requests=[{venueId:900}]) {
  const before = process.env.ELASTIC_HOTEL_MIN_REST_MINUTES;
  process.env.ELASTIC_HOTEL_MIN_REST_MINUTES='600';
  try { return await f.service.evaluate(f.tx,{planId:1,routeId,actor:1},{requests},new Date(Date.now()+60000)); }
  finally { if(before===undefined)delete process.env.ELASTIC_HOTEL_MIN_REST_MINUTES;else process.env.ELASTIC_HOTEL_MIN_REST_MINUTES=before; }
}
test('planner checks shifted dates, then stages only the child and preserves existing route IDs and visits', async () => {
  const f=fixture(), result=await evaluate(f);
  assert.ok(result.offer,JSON.stringify(result));
  assert.deepEqual(result.offer.days.map(d=>d.day),[1,2,3,4,5,6]);
  assert.deepEqual(result.offer.days.map(d=>d.stops.map(s=>s.id)),[[100],[101],[900],[102],[103],[104]]);
  assert.ok(f.loads.some(d=>d.day===5&&d.date==='2027-01-22'));
  assert.equal(f.updates.length,0);
  const added=await result.stage(f.tx,{planId:2,routeIds:new Map(routes.map(r=>[r.itinerary_route_ID,r.itinerary_route_ID+100]))});
  assert.equal(added,555);
  assert.equal(f.routeCreates[0].data.location_name,'Chennai');
  assert.equal(f.routeCreates[0].data.no_of_days,3);
  assert.deepEqual(f.updates.slice(1).map(u=>[u.where.itinerary_route_ID,u.data.no_of_days]),[[113,4],[114,5],[115,6]]);
  assert.deepEqual(f.saved[0].touched,[555,113,114,115]);
  assert.equal(f.saved[0].rebuilt.timeline.find(r=>r.hotspot_ID===102).selection_source,'saved');
  assert.equal(insertion.dateKey(f.markers[0].data.hotel_check_in_date),'2027-01-20');
});
test('a later-day closure blocks the whole preview before any write', async () => {
  const f=fixture({unavailableDay:'2027-01-21'}), result=await evaluate(f);
  assert.match(result.reason,/Shifted day 5.*closed/);
  assert.equal(f.updates.length,0);
});
test('protected shifted activities cannot be silently moved', async () => {
  const f=fixture({protectedShift:true}), result=await evaluate(f);
  assert.match(result.reason,/rebooking/);
  assert.equal(f.updates.length,0);
});

test('hotel package ranking compares shifted nights with their original hotel, not their old date', () => {
  const stubbed = Object.fromEntries([
    '@nestjs/common','@prisma/client','../engines/helpers/approved-hotspot-rebuild',
    './itinerary-approval-state','./itinerary-revision.service','./elastic-draft','./elastic-preview','./saved-visit-admission',
  ].map(name=>[name,{}]));
  stubbed['@nestjs/common']={ConflictException:class extends Error{}};
  stubbed['./elastic-night-schedule']={nightDate:insertion.dateKey,nextNightDate:insertion.nextDate};
  const {preferRetainedNightHotels}=load('elastic-night',stubbed);
  const row=(group,d,hotel)=>({group_type:group,itinerary_route_date:date(d),hotel_provider:'master',
    hotel_id:hotel,hotel_code:null,selected_price_per_night:100,total_hotel_cost:100});
  const original=[row(1,1,1),row(1,2,1),row(1,3,2),row(1,4,3)];
  const correct=[row(2,1,1),row(2,2,1),row(2,3,1),row(2,4,2),row(2,5,3)];
  const wrong=[row(3,1,1),row(3,2,1),row(3,3,2),row(3,4,3),row(3,5,5)];
  assert.deepEqual(preferRetainedNightHotels([3,2],original,[...wrong,...correct],1,'2027-01-19'),[2,3]);
});

test('existing final-stay planner still previews and stages the original departure route pattern', async () => {
  const f=fixture(), result=await evaluate(f,14);
  assert.ok(result.offer,JSON.stringify(result));
  assert.deepEqual(result.offer.days.map(d=>d.stops.map(s=>s.id)),[[100],[101],[102],[103],[900],[104]]);
  const added=await result.stage(f.tx,{planId:2,routeIds:new Map(routes.map(r=>[r.itinerary_route_ID,r.itinerary_route_ID+100]))});
  assert.equal(added,115);
  assert.equal(f.routeCreates[0].data.no_of_days,6);
  assert.deepEqual(f.saved[0].touched,[115,555]);
});

test('original-date visit is preserved on the added day with the requested museum, including on save',async()=>{
  const f=fixture({closure:true}), r=await evaluate(f);
  assert.ok(r.offer,JSON.stringify(r));
  assert.deepEqual(r.offer.days.map(d=>d.stops.map(s=>s.id)),[[100],[101],[900,102],[],[103],[104]]);
  assert.match(r.offer.days[2].warnings[0],/Kept on 2027-01-19.*Dakshina Chitra/);
  assert.equal(f.updates.length,0);
  await r.stage(f.tx,{planId:2,routeIds:new Map(routes.map(r=>[r.itinerary_route_ID,r.itinerary_route_ID+100]))});
  const kept=f.saved[0].rebuilt.timeline.filter(t=>t.hotspot_ID===102);
  assert.equal(kept.length,1);
  assert.equal(kept[0].itinerary_route_ID,555);
  assert.equal(kept[0].selection_source,'saved');
});
test('tries reverse order when requested museum first cannot fit',async()=>{
  const r=await evaluate(fixture({closure:true,reverse:true}));
  assert.deepEqual(r.offer.days[2].stops.map(s=>s.id),[102,900]);
});
test('blocks when neither visit order fits without removing a stop',async()=>{
  const f=fixture({closure:true,noFit:true}),r=await evaluate(f);
  assert.match(r.reason,/Dakshina Chitra.*outside opening hours/);
  assert.equal(f.updates.length,0);
});
test('locked visits stay protected',async()=>{
  const f=fixture({closure:true,locked:true}),r=await evaluate(f);
  assert.match(r.reason,/locked visits/);
  assert.equal(f.updates.length,0);
});

test('closure plus temple margin with zero requests retains both exactly once, including on child revision',async()=>{
  const f=fixture({closure:true,margin:true}), r=await evaluate(f,11,[]);
  assert.ok(r.offer,JSON.stringify(r));
  assert.deepEqual(r.offer.days.map(d=>d.stops.map(s=>s.id)),[[100],[101],[102,777],[],[103],[104]]);
  assert.equal(f.updates.length,0);
  await r.stage(f.tx,{planId:2,routeIds:new Map(routes.map(r=>[r.itinerary_route_ID,r.itinerary_route_ID+100]))});
  for(const id of [102,777])assert.deepEqual(f.saved[0].rebuilt.timeline.filter(t=>t.hotspot_ID===id).map(t=>t.itinerary_route_ID),[555]);
});
test('closure plus temple margin keeps requested museum too',async()=>{
  const r=await evaluate(fixture({closure:true,margin:true}));
  assert.deepEqual(r.offer.days[2].stops.map(s=>s.id),[900,102,777]);
});
test('no feasible alternative leaves child unwritten',async()=>{
  const f=fixture({closure:true,margin:true,noFit:true}),r=await evaluate(f,11,[]);
  assert.match(r.reason,/20-minute arrival margin/);
  assert.equal(f.updates.length,0);
});
test('alternate order uses the same road data and rejects arrival past target',async()=>{
  let loads=0;
  const scheduler={
    admissionUnconfirmed:()=>false, loadDailyRoadContext:async()=>{loads++;return {roads:{}};},
    dailyRoadEligibility:day=>({day}),
    validateDailyDraft:(_,stops)=>({policy:{target:1180},blockers:[],skipped:[],
      proposed:{arrival:stops[0].id===777?1178:1185,road:{},stops:stops.map(s=>({...s,kind:'visit'}))}}),
  };
  const {measureNightDay}=load('elastic-night-schedule',{
    './elastic-night-insertion':insertion,'../engines/helpers/approved-hotspot-rebuild':{},
    './daily-optimization-scheduler':scheduler,'./arrival-time-policy':{},'./daily-optimization.types':{},
    './destination-intelligence.service':{},'./elastic-policy':{},'./same-city-cross-day-optimizer.shared':{},'./smart-add-remaining':{},
  });
  const day={start:480,deadline:1200,fixed:[],vias:[],candidates:[]};
  const result=await measureNightDay(day,[101,777],Date.now()+2000,undefined,480,true);
  assert.deepEqual(result.actual,[777,101]);
  assert.equal(loads,1);
  assert.ok(result.validation.proposed.arrival<=1180);
  const fixedOrder=await measureNightDay(day,[101,777],Date.now()+2000);
  assert.ok(fixedOrder.reason);
});

test('multiple relocations can find a verified order without dropping visits', async()=>{
  const scheduler={admissionUnconfirmed:()=>false,loadDailyRoadContext:async()=>({roads:{}}),
    dailyRoadEligibility:day=>({day}),validateDailyDraft:(_,stops)=>({policy:{target:1180},blockers:[],skipped:[],
      proposed:{arrival:stops.map(s=>s.id).join() === '2,1,4,3' ? 1170 : 1190,road:{},stops:stops.map(s=>({...s,kind:'visit'}))}})};
  const {measureNightDay}=load('elastic-night-schedule',{'./elastic-night-insertion':insertion,'../engines/helpers/approved-hotspot-rebuild':{},
    './daily-optimization-scheduler':scheduler,'./arrival-time-policy':{},'./daily-optimization.types':{},'./destination-intelligence.service':{},
    './elastic-policy':{},'./same-city-cross-day-optimizer.shared':{},'./smart-add-remaining':{}});
  const day={start:480,deadline:1200,fixed:[],vias:[],candidates:[]};
  const result=await measureNightDay(day,[1,2,3,4],Date.now()+2000,undefined,480,true);
  assert.deepEqual(result.actual,[2,1,4,3]);
  assert.ok((await measureNightDay({...day,fixed:[{}]},[1,2,3,4],Date.now()+2000,undefined,480,true)).reason);
});
