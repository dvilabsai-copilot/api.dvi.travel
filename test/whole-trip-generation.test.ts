import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SmartAddController, WholeTripSettingsController } from '../src/modules/itineraries/smart-add.controller';
import { editedRouteIds, applyGeneration, displacedByRetime, generationDays, editedRouteCutoff, editableGenerationDays,
  retimedGenerationDays, type GenerationFallback, type HotelGeneration } from '../src/modules/itineraries/services/itinerary-plan-persistence.service';
import { HotspotEngineService } from '../src/modules/itineraries/engines/hotspot-engine.service';
import { WholeTripService, tripDayProtection } from '../src/modules/itineraries/services/whole-trip.service';
import { globalDefaults, placeDefaults } from '../src/modules/itineraries/services/whole-trip-settings';

test('extending a six-day trip rebuilds all seven timelines including Day 2, just like Create', () => {
  const routes = Array.from({length:7}, (_,i) => ({itinerary_route_ID:30467 + i}));
  assert.deepEqual(generationDays(routes), [1,2,3,4,5,6,7]);
  assert.deepEqual(generationDays(routes.slice(0,1)), [1]);
  assert.deepEqual(generationDays([]), []);
});

test('scoped destination and endpoint edits optimize only the actual rebuilt route', () => {
  const routes = [74,93,105].map(itinerary_route_ID => ({itinerary_route_ID}));
  assert.deepEqual(generationDays(routes, 93), [2]);
  assert.deepEqual(generationDays(routes, 105), [3]);
  assert.deepEqual(generationDays(routes, 74), [1]);
  assert.deepEqual(generationDays(routes, 3), []);
  assert.deepEqual(generationDays(routes, 0), []);
  assert.deepEqual(generationDays([], 93), []);
});

test('an explicit earlier last-day cutoff survives Edit without weakening the terminal deadline', () => {
  const start = 8 * 3600, latest = 19 * 3600 + 600;
  assert.equal(editedRouteCutoff('19:00:00',start,latest),19 * 3600);
  assert.equal(editedRouteCutoff('19:00',start,latest),19 * 3600);
  for (const value of ['19:11:00','07:59','25:00','08:61','invalid',undefined])
    assert.equal(editedRouteCutoff(value,start,latest),latest);
});

function generationRoutes() {
  return [['Madurai Airport','Madurai'],['Madurai','Rameswaram'],['Rameswaram','Cochin'],
    ['Cochin','Munnar'],['Munnar','Madurai'],['Madurai','Madurai Airport']].map(([from,to], i) => ({
    location_name:from, next_visiting_location:to, itinerary_route_ID:50+i,
    itinerary_route_date:new Date(Date.UTC(2099,0,1+i)), route_end_time:new Date(Date.UTC(1970,0,1,20)), vehicle_usage:'ACTIVE' as const,
    prefer_houseboats:false, via_selected_hotspot_ids:[] as number[],
  }));
}

test('retimed endpoints leave other stays alone but release a missed arrival margin or lost automatic visit', async () => {
  const routes = generationRoutes();
  type Before = NonNullable<Parameters<typeof retimedGenerationDays>[4]>;
  const prior = {days:[{routeId:50,day:1,lockedIds:[],stops:[{kind:'visit',hotspotId:34}]}]} as unknown as Before;
  const saved = [{item_type:4,hotspot_ID:34,hotspot_end_time:new Date(Date.UTC(1970,0,1,18,45))}];
  const tx = {dvi_itinerary_route_hotspot_details:{findMany:async () => saved}} as unknown as Parameters<typeof retimedGenerationDays>[0];
  const toggles = new Set([54,50]);
  const endpoints = new Set([50,55]);
  assert.deepEqual(editedRouteIds(routes,toggles,endpoints),[50,54,55]);
  assert.deepEqual(editedRouteIds(routes,toggles,new Set()),[50,54]);
  assert.throws(() => editedRouteIds(routes,new Set([91]),endpoints),/Reopen/);
  assert.throws(() => editedRouteIds(routes,new Set(),new Set()),/Reopen/);
  assert.deepEqual(await retimedGenerationDays(tx,1,routes,endpoints,prior,toggles),[1,5,6]);
  const scope = (...ids: number[]) => retimedGenerationDays(tx,1,routes,new Set(ids),prior);
  assert.deepEqual(await scope(),[]);
  assert.deepEqual(await scope(50,55),[1,6]);
  const end = {item_type:6,hotspot_ID:0,hotspot_end_time:new Date(Date.UTC(1970,0,1,19,40))};
  saved.push(end);
  assert.deepEqual(await scope(50,55),[1,6]);
  end.hotspot_end_time.setUTCMinutes(41);
  assert.deepEqual(await scope(50,55),[1,2,6]);
  assert.deepEqual(await retimedGenerationDays(tx,1,routes,endpoints,prior,toggles),[1,2,5,6]);
  assert.deepEqual(await retimedGenerationDays(tx,1,routes,new Set(),prior,toggles),[1,5]);
  prior.days[0].lockedIds = [34];
  assert.deepEqual(await scope(50),[1]);
  prior.days[0].lockedIds = [];
  saved.pop();
  saved.pop();
  assert.deepEqual(await scope(50),[1,2]);
  assert.deepEqual(await scope(50,55),[1,2,6]);
  routes[1].itinerary_route_date = new Date(Date.UTC(2099,0,3));
  assert.deepEqual(await scope(50),[1]);
});

test('expanding the search to a neighbouring stay day does not refresh its saved parking', async () => {
  const routes = generationRoutes();
  const timed = new Set([50]), toggled = new Set([54]);
  const scope = editedRouteIds(routes,toggled,timed);
  const prior = {days:[{routeId:50,day:1,lockedIds:[],stops:[{kind:'visit',hotspotId:34}]}]} as any;
  const removed: number[] = [];
  const tx = {
    $queryRaw:async () => [],
    dvi_itinerary_route_hotspot_details:{findMany:async () => []},
    dvi_itinerary_route_details:{findMany:async () => []},
    dvi_itinerary_route_hotspot_parking_charge:{
      findMany:async ({where}:any) => [50,51,54].filter(id=>where.itinerary_route_ID.in.includes(id))
        .map(id=>({itinerary_hotspot_parking_charge_ID:1000+id})),
      deleteMany:async ({where}:any) => {
        removed.push(...where.itinerary_hotspot_parking_charge_ID.in);
        return {count:removed.length};
      },
    },
  };
  const search = await retimedGenerationDays(tx as any,1,routes,timed,prior,toggled);
  assert.deepEqual(search,[1,2,5]);
  const engine = new HotspotEngineService({$transaction:(fn:any)=>fn(tx)} as any);
  await engine.rebuildParkingCharges(1,1,scope);
  assert.deepEqual(removed,[1050,1054]);
});

test('generation and Optimize protect only active unresolved transfers and explain exclusions', () => {
  const day = {day:2,routeId:51,vehicle:'active' as const,sightseeingAllowed:true};
  const row = {itinerary_route_ID:51,status:1,deleted:0,item_type:7,is_conflict:1};
  for (const scope of [undefined,[1],[2]]) {
    assert.match(tripDayProtection(day,[row],scope)!,/pickup/);
    assert.match(tripDayProtection({...day,vehicle:'standby'},[],scope)!,/standby/);
    assert.match(tripDayProtection({...day,vehicle:'unavailable'},[],scope)!,/No vehicle/);
    assert.match(tripDayProtection({...day,sightseeingAllowed:false},[],scope)!,/excludes sightseeing/);
  }
  assert.equal(tripDayProtection(day,[{...row,deleted:1},{...row,status:0},{...row,itinerary_route_ID:52},
    {...row,item_type:4},{...row,is_conflict:0}]),undefined);
  assert.match(tripDayProtection(day,[],[1])!,/outside the edited stay/);
});

test('standby, houseboat, via, manual and pickup days stay protected without suppressing the rest', () => {
  const routes: Parameters<typeof editableGenerationDays>[0][number][] = generationRoutes();
  routes[0].vehicle_usage = 'STANDBY';
  routes[1].prefer_houseboats = true;
  routes[2].via_selected_hotspot_ids = [54];
  const before = {days:[{day:4,stops:[{manual:true}]}]} as unknown as Parameters<typeof editableGenerationDays>[2];
  assert.deepEqual(editableGenerationDays(routes,generationDays(routes),before,new Set([55])),[5]);
  assert.deepEqual(editableGenerationDays(routes,[1,6],null,new Set([55])),[]);
  assert.deepEqual(editableGenerationDays(routes,[],null,new Set()),[]);
});

test('a locked, via or manual visit does not expand the endpoint scope after retiming', async () => {
  const tx = {dvi_itinerary_route_hotspot_details:{findMany:async ({where}:any) => {
    assert.deepEqual(where,{itinerary_plan_ID:2,itinerary_route_ID:93,deleted:0,status:1,item_type:4});
    return [{item_type:4,hotspot_ID:4}];
  }}} as any;
  const visit = (hotspotId: number) => ({hotspotId,kind:'visit'});
  const prior = {routeId:93,lockedIds:[],stops:[visit(4),visit(5)]} as any;
  assert.equal(await displacedByRetime(tx,2,prior),true);
  assert.equal(await displacedByRetime(tx,2,{...prior,lockedIds:[5]}),false);
  assert.equal(await displacedByRetime(tx,2,{...prior,stops:[visit(4)]}),false);
  assert.equal(await displacedByRetime(tx,2,{...prior,stops:[{...visit(5),manual:true}]}),false);
  assert.equal(await displacedByRetime(tx,2,{...prior,stops:[{kind:'via'},visit(5)]}),false);
  assert.equal(await displacedByRetime(tx,2,undefined),false);
});

test('save adapter passes prior locks, enforces scope and budget, never persists unverified trials', async t => {
  const routes = [{itinerary_route_ID:15},{itinerary_route_ID:23}];
  const before = {days:[{day:1, lockedIds:[128]}]} as any;
  const reasons: GenerationFallback[] = [];
  const run = (elapsed = 0) => applyGeneration({} as any,4,5,[1],routes,before,false,Date.now()-elapsed,{warn() {}},
    undefined,undefined,reason => reasons.push(reason));
  let calls = 0;
  const mock = t.mock.method(WholeTripService.prototype,'calculate',async (plan: number, opts: any, actor: number) => {
    calls++;
    assert.deepEqual([plan,actor,opts], [4,5,{generation:true,costs:true,admin:true,allowedDays:[1],lockedByDay:{1:[128]}}]);
    return {routeIds:[]};
  });
  assert.equal(await run(70_000),'base');
  assert.equal(reasons[0].code,'PLANNING_TIMEOUT');
  assert.equal(calls,0);
  assert.equal(await run(),'whole-trip');
  assert.equal(calls,1);
  mock.mock.mockImplementation(async () => ({routeIds:[23]}));
  assert.equal(await run(),'base');
  mock.mock.mockImplementation(async () => { throw new Error('Roads unavailable'); });
  assert.equal(await run(),'base');
  assert.equal(reasons.at(-1)?.code,'PLANNING_UNVERIFIED');
  assert.ok(!reasons.at(-1)?.message.includes('Roads unavailable'));
  mock.mock.mockImplementation(async () => ({routeIds:[15]}));
  await assert.rejects(run(),TypeError); // an invalid transaction must propagate write errors
});

test('preview derives permissions server-side and rejects hidden options or impersonation', async t => {
  const env = process.env;
  t.after(() => { process.env = env; });
  process.env = {...env,BASE_URL:'https://staging.dvi.travel',ITINERARY_SMART_ADD_ENABLED:'true'};
  const req = { user: { userId: 3, roleID: 4 } };
  let permissionChecks = 0;
  const controller = new SmartAddController({capability:() => ({enabled:true})} as any,
    {assertCanEditPlan:async () => { permissionChecks++; }} as any,
    {enabled:async () => true,preview:async (id: number,options: object, actor: number) => [id, options, actor]} as any);
  assert.deepEqual(await controller.capability(req,4),{enabled:true,wholeTrip:true});
  assert.deepEqual(await controller.wholeTrip(req,4,{requestedId:7,flexible:false}),
    [4,{requestedId:7,flexible:false,costs:false,admin:false},3]);
  assert.equal(permissionChecks,2);
  for (const body of [{requestedId:0},{flexible:1},{admin:true},{generation:true},{allowedDays:[1]}])
    await assert.rejects(controller.wholeTrip(req,4,body as any),/Invalid preview/);
  await assert.rejects(controller.wholeTrip({user:{...req.user,isImpersonating:true}},4,{}),/Forbidden/);
  process.env.BASE_URL='https://dvi.travel';
  await assert.rejects(controller.wholeTrip(req,4,{}),/Not Found/);
});

test('global and per-hotspot settings require a direct administrator session', async t => {
  const env = process.env;
  t.after(() => { process.env = env; });
  process.env = {...env,BASE_URL:'https://staging.dvi.travel',ITINERARY_SMART_ADD_ENABLED:'true'};
  const actor = {user:{userId:4,roleID:1}};
  const saved: any[] = [];
  const controller = new WholeTripSettingsController({dvi_destination_planning_runs:{
    findFirst:async () => null,create:async ({data}:any) => saved.push(data)},
    dvi_hotspot_place:{count:async () => 1}} as any);
  assert.throws(() => controller.global({user:{...actor.user,roleID:3}}),/Forbidden/);
  assert.throws(() => controller.updateHotspot({user:{...actor.user,isImpersonating:true}},34,placeDefaults),/Forbidden/);
  assert.deepEqual(await controller.global(actor),globalDefaults);
  assert.deepEqual(await controller.hotspot(actor,34),placeDefaults);
  await assert.rejects(controller.updateGlobal(actor,{...globalDefaults,earliestLunch:10}),/Check/);
  assert.equal(saved.length,0);
  await controller.updateHotspot(actor,34,placeDefaults);
  await controller.updateGlobal(actor,{...globalDefaults,showPreview:false});
  assert.deepEqual(saved.map(x => [x.actor_id,x.scope]),[[4,'hotspot-34'],[4,'global']]);
});

test('hotel Create and route Edit finish once after the selected stay is available and before template capture', async () => {
  const { ItinerariesService } = await import('../src/modules/itineraries/itineraries.service');
  async function run(edit: boolean, changed: boolean, failedSearch = false) {
    const events: string[] = [];
    const svc = Object.assign(Object.create(ItinerariesService.prototype), {
      logItineraryApiTiming: () => 0,
      planPersistenceService: {
        createPlan: async (...args: any[]) => {
          events.push('base');
          args[6].finish = async () => {
            events.push('optimize');
            return { strategy: 'whole-trip', changed };
          };
          return { planId: 9, quoteId: 'QA', routeChanged: edit, generationStrategy: 'base' };
        },
        saveReusableTemplate: async () => events.push('template'),
      },
      hotelAvailabilitySnapshotService: { resetAndPersist: async () => {
        events.push('hotels');
        if (failedSearch) throw new Error('inventory unavailable');
        return { response: { hotels: [] } };
      } },
      reconcileHouseboatTimelineAfterSave: async () => {},
      reconcileAirportPickupAfterSave: async () => events.push('pickup'),
      forceRebuildVehiclePricingAfterHotspotChange: async () => events.push('price'),
    });
    const request = svc.createPlan({ plan: { itinerary_plan_id: edit ? 9 : 0, itinerary_preference: 3, no_of_nights: 5 } },
      { user: { userId: 2 } }, false, 'itineary_basic_info');
    if (failedSearch) {
      await assert.rejects(request);
      assert.deepEqual(events,['base','hotels']);
      return;
    }
    const response = await request;
    assert.equal(response.generationStrategy,'whole-trip');
    assert.equal(JSON.stringify(response).includes('finish'),false);
    assert.deepEqual(events,['base','hotels','pickup','optimize',...(changed ? ['price'] : []),'template']);
  }
  await run(false,true);
  await run(true,true);
  await run(false,false);
  await run(false,true,true);
});

test('vehicle-only create finalizes after vehicle setup and refreshes pricing before template capture', async () => {
  const { ItinerariesService } = await import('../src/modules/itineraries/itineraries.service');
  const events:string[]=[];
  const svc=Object.assign(Object.create(ItinerariesService.prototype),{
    logItineraryApiTiming:()=>0,
    planPersistenceService:{
      createPlan:async(...args:any[])=>{
        events.push('vehicle');
        args[6].finish=async()=>{events.push('optimize');return {strategy:'whole-trip',changed:true}};
        return {planId:9,quoteId:'QA',generationStrategy:'base'};
      },
      saveReusableTemplate:async()=>events.push('template'),
    },
    reconcileHouseboatTimelineAfterSave:async()=>{},
    forceRebuildVehiclePricingAfterHotspotChange:async()=>events.push('price'),
  });
  const result=await svc.createPlan({plan:{itinerary_plan_id:0,itinerary_preference:2,no_of_nights:2}},
    {user:{userId:2}},false,'itineary_basic_info');
  assert.equal(result.generationStrategy,'whole-trip');
  assert.deepEqual(events,['vehicle','optimize','price','template']);
});

test('same-day Edit runs deferred generation once after releasing prior hotels and exposes a safe fallback', async () => {
  const { ItinerariesService } = await import('../src/modules/itineraries/itineraries.service');
  const events:string[]=[];
  const fallback:GenerationFallback = {code:'PLANNING_TIMEOUT',message:'Retained the base schedule.'};
  const svc=Object.assign(Object.create(ItinerariesService.prototype),{
    logItineraryApiTiming:()=>0,
    hotelAvailabilitySnapshotService:{ resetSelectionsOnly:async()=>events.push('clear') },
    planPersistenceService:{
      createPlan:async(...args:unknown[])=>{
        const hook=args[6] as HotelGeneration;
        hook.skipTemplate=true;
        hook.finish=async()=>{events.push('optimize');return {strategy:'base',changed:false,fallback};};
        return {planId:9,quoteId:'QA',generationStrategy:'base',itineraryReviewWarnings:['Prior warning']};
      },
      saveReusableTemplate:async()=>events.push('template'),
    },
    forceRebuildVehiclePricingAfterHotspotChange:async()=>events.push('price'),
  });
  const result=await svc.createPlan({plan:{itinerary_plan_id:9,itinerary_preference:3,no_of_nights:0}},
    {user:{userId:2}},false,'itineary_basic_info');
  assert.equal(result.generationStrategy,'base');
  assert.deepEqual(result.generationFallback,fallback);
  assert.deepEqual(result.itineraryReviewWarnings,['Prior warning',fallback.message]);
  assert.deepEqual(events,['clear','optimize']);
});

 test('whole trip apply rejects invalid consent and retained days before saving', async t => {
  const env = process.env;
  t.after(() => { process.env = env; });
  process.env = {...env,BASE_URL:'https://staging.dvi.travel',ITINERARY_SMART_ADD_ENABLED:'true'};
  const req = {user:{userId:3,roleID:4}};
  let calls = 0;
  const controller = new SmartAddController({capability:()=>({enabled:true})} as any,
    {assertCanEditPlan:async()=>{}} as any,
    {enabled:async()=>true,apply:async()=>{calls++;return {state:'applied'};}} as any);
  const body = {fingerprint:'a'.repeat(64),proposalHash:'b'.repeat(64),day:1,approvedRemovals:[]};
  for (const invalid of [{...body,flexible:true},{...body,retainedDays:[2,2]}, {...body,approvedRemovals:[0]}, {...body,proposalHash:'bad'}])
    await assert.rejects(controller.applyWholeTrip(req,4,invalid),/Review the latest/);
  assert.equal(calls,0);
  await assert.rejects(controller.applyWholeTrip({user:{...req.user,isImpersonating:true}},4,body),/Forbidden/);
  assert.deepEqual(await controller.applyWholeTrip(req,4,body),{state:'applied'});
  assert.equal(calls,1);
});
