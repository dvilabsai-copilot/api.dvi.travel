import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SmartAddController, WholeTripSettingsController } from '../src/modules/itineraries/smart-add.controller';
import { applyGeneration, generationDays } from '../src/modules/itineraries/services/itinerary-plan-persistence.service';
import { WholeTripService } from '../src/modules/itineraries/services/whole-trip.service';
import { globalDefaults, placeDefaults } from '../src/modules/itineraries/services/whole-trip-settings';

test('generation scope covers only affected connected stays, scoped rebuilds stay on one day', () => {
  const legs = [['Chennai','Madurai'],['Madurai','Madurai'],['Madurai','Trichy'],['Trichy','Trichy'],
    ['Trichy','Madurai'],['Madurai','Madurai']].map(([location_name,next_visiting_location]) => ({ location_name,next_visiting_location }));
  assert.deepEqual(generationDays([], legs, false, false), [1,2,3,4,5,6]);
  assert.deepEqual(generationDays(legs, legs, false, false), []);
  assert.deepEqual(generationDays(legs, legs, true, false), [1,2,3]);
  assert.deepEqual(generationDays(legs, legs, false, true), [5,6]);
  assert.deepEqual(generationDays(legs, legs, false, false, 3), [3]);
  assert.deepEqual(generationDays(legs, legs, false, false, 0), []);
  assert.deepEqual(generationDays(legs.slice(0,-1),legs,false,false), [5,6]);
  assert.deepEqual(generationDays([], [], true, true), []);
});

test('save adapter passes prior locks, enforces scope and budget, never persists unverified trials', async t => {
  const routes = [{itinerary_route_ID:15},{itinerary_route_ID:23}];
  const before = {days:[{day:1, lockedIds:[128]}]} as any;
  const run = (elapsed = 0) => applyGeneration({} as any,4,5,[1],routes,before,false,Date.now()-elapsed,{warn() {}});
  let calls = 0;
  const mock = t.mock.method(WholeTripService.prototype,'calculate',async (plan: number, opts: any, actor: number) => {
    calls++;
    assert.deepEqual([plan,actor,opts], [4,5,{generation:true,costs:true,admin:true,allowedDays:[1],lockedByDay:{1:[128]}}]);
    return {routeIds:[]};
  });
  assert.equal(await run(70_000),'base');
  assert.equal(calls,0);
  assert.equal(await run(),'whole-trip');
  assert.equal(calls,1);
  mock.mock.mockImplementation(async () => ({routeIds:[23]}));
  assert.equal(await run(),'base');
  mock.mock.mockImplementation(async () => { throw new Error('Roads unavailable'); });
  assert.equal(await run(),'base');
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
    {enabled:async () => true,preview:async (id: number,options: object) => [id, options]} as any);
  assert.deepEqual(await controller.capability(req,4),{enabled:true,wholeTrip:true});
  assert.deepEqual(await controller.wholeTrip(req,4,{requestedId:7,flexible:false}),
    [4,{requestedId:7,flexible:false,costs:false,admin:false}]);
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
