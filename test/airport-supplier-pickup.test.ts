import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveSupplierAirportPickup, resolveStoredAirportPair, isUnresolvedSupplierPickup } from '../src/modules/itineraries/engines/helpers/airport-supplier-pickup.helper';
const row={hotel_id:null,hotel_code:'TBO-100',hotel_provider:'TBO',selected_price_snapshot:JSON.stringify({provider:'tbo',hotelName:'Fixture Hotel',providerHotelCode:'TBO-100'})};
const master={tbo_hotel_code:'TBO-100',status:1,hotel_name:'Fixture Hotel',hotel_latitude:'13.08',hotel_longitude:'80.25'};
function db(rows:any[]=[row],m:any=master,group:any=null,stays:any[]=[]){
  return {
    dvi_itinerary_plan_details:{findUnique:async()=>({selected_hotel_group_type:group})},
    dvi_itinerary_plan_hotel_details:{findMany:async(q:any)=>{
      assert.equal(q.where.group_type,group??1);
      assert.equal(q.where.itinerary_plan_id,1);
      assert.equal(q.where.deleted,0);
      assert.equal(q.where.status,1);
      if (q.where.itinerary_route_id !== undefined) {
        assert.equal(q.where.itinerary_route_id,20);
        return rows;
      }
      assert.equal(q.where.hotel_required,1);
      return stays;
    }},
    tbo_hotel_master:{findUnique:async(q:any)=>{assert.equal(q.where.tbo_hotel_code,'TBO-100');return m;}},
  };
}
test('null local hotel id resolves exact supplier code and coordinates',async()=>{assert.deepEqual(await resolveSupplierAirportPickup(db(),1,20),{point:{lat:13.08,lon:80.25},code:'TBO-100',name:'Fixture Hotel'});});
test('selected group is preserved',async()=>{assert.equal((await resolveSupplierAirportPickup(db([row],master,3),1,20)).code,'TBO-100');});
test('same property across room rows is accepted',async()=>{assert.equal((await resolveSupplierAirportPickup(db([row,row]),1,20)).code,'TBO-100');});
test('different properties or conflicting codes fail closed',async()=>{await assert.rejects(resolveSupplierAirportPickup(db([row,{...row,hotel_code:'OTHER'}]),1,20),/conflicting/);await assert.rejects(resolveSupplierAirportPickup(db([row,{...row,hotel_code:'OTHER',selected_price_snapshot:null}]),1,20),/multiple/);});
test('unsupported provider and ambiguous legacy identity fail closed',async()=>{await assert.rejects(resolveSupplierAirportPickup(db([{...row,hotel_provider:'axisrooms'}]),1,20),/supplier is not supported/);await assert.rejects(resolveSupplierAirportPickup(db([{...row,hotel_provider:null,selected_price_snapshot:null}]),1,20),/identity cannot be verified/);});
test('missing master, missing coordinates and local hotel identities fail closed',async()=>{await assert.rejects(resolveSupplierAirportPickup(db([row],null),1,20),/active TBO master/);await assert.rejects(resolveSupplierAirportPickup(db([row],{...master,hotel_latitude:''}),1,20),/coordinates/);await assert.rejects(resolveSupplierAirportPickup(db([{...row,hotel_id:5}]),1,20),/supplier-only/);});

const linkedStay = {
  ...row,
  selected_price_snapshot: JSON.stringify({ ...JSON.parse(row.selected_price_snapshot), authoritativeRouteIds: [19, 20] }),
};
test('resolves a supplier stay anchored on the first night for the covered second night', async () => {
  const otherStay = { ...row, hotel_code: 'OTHER', selected_price_snapshot: { authoritativeRouteIds: [17, 18] } };
  const pickup = await resolveSupplierAirportPickup(db([], master, 3, [otherStay, linkedStay]), 1, 20);
  assert.deepEqual(pickup, { point: { lat: 13.08, lon: 80.25 }, code: 'TBO-100', name: 'Fixture Hotel' });
});
test('does not replace an exact night selection with another stay or guess uncovered nights', async () => {
  await assert.rejects(resolveSupplierAirportPickup(db([{ ...row, hotel_code: null, selected_price_snapshot: null }], master, null, [linkedStay]), 1, 20), /no supplier code/);
  await assert.rejects(resolveSupplierAirportPickup(db([], master, null, [row]), 1, 20), /no unique supplier-only/);
});
test('conflicting stays that cover the same night cannot supply a pickup', async () => {
  const otherStay = { ...linkedStay, hotel_code: 'OTHER', selected_price_snapshot: { authoritativeRouteIds: [18, 20] } };
  await assert.rejects(resolveSupplierAirportPickup(db([], master, null, [linkedStay, otherStay]), 1, 20), /multiple supplier properties/);
});

const pair={source_location:'Pickup',destination_location:'Airport',source_location_lattitude:'13.1',source_location_longitude:'80.2',destination_location_lattitude:'12.9',destination_location_longitude:'80.1'};
const pairDb=(rows:any[])=>({dvi_stored_locations:{findMany:async(q:any)=>{assert.equal(q.where.source_location,'Pickup');assert.equal(q.where.destination_location,'Airport');return rows;}}});
test('exact saved route endpoints work independently of a missing supplier hotel',async()=>{assert.deepEqual(await resolveStoredAirportPair(pairDb([]),pair,'Pickup','Airport'),{from:{lat:13.1,lon:80.2},to:{lat:12.9,lon:80.1}});});
test('stale location ID may use an unambiguous exact directional pair',async()=>{assert.ok(await resolveStoredAirportPair(pairDb([pair,pair]),{...pair,source_location:'Wrong'},'Pickup','Airport'));});
test('missing, reversed, conflicting or invalid coordinate pairs cannot produce a quote estimate',async()=>{for(const rows of [[],[{...pair,source_location:'Airport',destination_location:'Pickup'}],[pair,{...pair,source_location_lattitude:'13.2'}],[{...pair,source_location_lattitude:''}]])assert.equal(await resolveStoredAirportPair(pairDb(rows),null,'Pickup','Airport'),null);});
test('only expected supplier-data errors enable planned-pickup fallback',()=>{assert.equal(isUnresolvedSupplierPickup(new Error('Airport pickup: selected supplier hotel is not in the active TBO master.')),true);assert.equal(isUnresolvedSupplierPickup(new Error('Database disconnected')),false);});
