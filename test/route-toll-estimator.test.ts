import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchPlazas, configuredTollClass, serviceDay, estimateStoredRoute, localEstimatedToll } from '../src/modules/locations/services/route-toll-estimator';
const path:[number,number][]=[[80,12],[80.01,12],[80.02,12],[80.03,12],[80.04,12]];
const distance=4.35;
const day='2026-12-30';
const row=(id:number,lon:number,lat=12,extra:Record<string,unknown>={})=>({tollplaza_id:id,tollplaza_code:String(id),tollplaza_name:'Plaza '+id,latitude:String(lat),longitude:String(lon),active:true,data_confidence:'complete',data_source:'nhai',rate_effective_date:'2026-03-31T18:30:00Z',rate_revision_date:'2027-03-30T18:30:00Z',last_updated:'2026-01-01T00:00:00Z',car_single:'60',lcv_single:'100',bus_single:'210',...extra});
test('only plazas near the traversed geometry are counted, with different vehicle rates',()=>{
  const r=matchPlazas(path,[row(1,80.012),row(2,80.027),row(3,80.025,12.01)],day,distance,distance);
  assert.equal(r.eligible,true);assert.equal(r.plazas.length,2);assert.equal(r.totals.car,120);assert.equal(r.totals.bus,420);
});
test('nearby ambiguous, endpoint, duplicate and expired rows never become automatic rates',()=>{
  for(const data of [[row(1,80.012,12.001)],[row(1,80.0001)],[row(1,80.012),row(1,80.027)],[row(1,80.012,12,{rate_revision_date:'2026-02-01'})]]){
    const r=matchPlazas(path,data,day,distance,distance);assert.equal(r.eligible,false);assert.equal(r.totals.car,null);
  }
});
test('no match is unknown; inactive rows excluded; missing rate stays null',()=>{
  assert.equal(matchPlazas(path,[row(1,80.012,12,{active:false})],day,distance,distance).totals.car,null);
  const r=matchPlazas(path,[row(1,80.012,12,{bus_single:''})],day,distance,distance);
  assert.equal(r.totals.car,60);assert.equal(r.totals.bus,null);
});
test('road mismatch keeps master; explicit class mapping and IST date',()=>{
  assert.equal(matchPlazas(path,[row(1,80.012)],day,distance,20).totals.car,null);
  assert.equal(serviceDay('2026-03-31T18:30:00Z'),'2026-04-01');
  const prior=process.env.DVI_TOLL_VEHICLE_CLASS_MAP;try{process.env.DVI_TOLL_VEHICLE_CLASS_MAP='{"23":"car"}';assert.equal(configuredTollClass(23),'car');assert.equal(configuredTollClass(24),null);}finally{if(prior===undefined)delete process.env.DVI_TOLL_VEHICLE_CLASS_MAP;else process.env.DVI_TOLL_VEHICLE_CLASS_MAP=prior;}
});

test('reads exact master coordinates, requests full OSRM geometry and uses mapped rates only in local mode', async () => {
  const previous = {...process.env};
  const oldFetch = globalThis.fetch;
  const urls:string[]=[];
  const fakeDb = {dvi_stored_locations:{
    findFirst: async () => ({source_location:'A',destination_location:'B',source_location_longitude:'80',source_location_lattitude:'12',destination_location_longitude:'80.04',destination_location_lattitude:'12',distance}),
    findMany: async () => [{location_ID:1}],
  }};
  try {
    process.env.NODE_ENV='test';
    process.env.DVI_LOCAL_ROUTE_TOLL_ESTIMATE='true';
    process.env.DVI_TOLL_VEHICLE_CLASS_MAP='{"23":"car","24":"bus"}';
    process.env.ROUTE_OPT_OSRM_ROUTE_URL='https://fixture.invalid/route/v1/driving';
    globalThis.fetch=async (input)=>{
      const url=String(input);urls.push(url);
      if(url.includes('raw.githubusercontent.com'))return new Response(JSON.stringify([row(1,80.012),row(2,80.027)]));
      return new Response(JSON.stringify({code:'Ok',waypoints:[{location:path[0],distance:0},{location:path[path.length-1],distance:0}],routes:[{distance:distance*1000,geometry:{type:'LineString',coordinates:path}}]}));
    };
    const result=await estimateStoredRoute(fakeDb,1,day);
    assert.equal(result.plazas.length,2);
    assert.ok(urls.some(url=>url.includes('overview=full&geometries=geojson')));
    assert.equal(await localEstimatedToll(fakeDb,1,23,day),120);
    assert.equal(await localEstimatedToll(fakeDb,1,24,day),420);
    assert.equal(await localEstimatedToll(fakeDb,1,25,day),null);
    assert.equal(urls.length,2,'provider requests cached across vehicle candidates');
    process.env.DVI_LOCAL_ROUTE_TOLL_ESTIMATE='false';
    assert.equal(await localEstimatedToll(fakeDb,1,23,day),null);
    process.env.DVI_LOCAL_ROUTE_TOLL_ESTIMATE='true';
    process.env.NODE_ENV='production';
    assert.equal(await localEstimatedToll(fakeDb,1,23,day),null);
  } finally {globalThis.fetch=oldFetch;for(const key of Object.keys(process.env))if(!(key in previous))delete process.env[key];Object.assign(process.env,previous);}
});
