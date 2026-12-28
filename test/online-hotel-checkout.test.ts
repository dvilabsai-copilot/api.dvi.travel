import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prepareIntent, planPayload, packageGuestDetails, verifiedSelection, assertConfirmation, claimConfirmation, mapStayRoutes, selectVerifiedStays, payableHotelTotal } from '../src/modules/itineraries/services/online-hotel-checkout-core';
const body={agentId:17,guest:{title:'Mr',name:'Testing Guest',mobile:'9999999999',nationality:'IN'},stays:[{city:'Chennai',provider:'tbo',hotelCode:'123',roomType:'Deluxe',mealPlan:'CP',checkIn:'2026-12-29',checkOut:'2026-12-31',roomCount:1,adults:2,children:0,infants:0,extraBeds:0,categoryIds:[1],total:1}]};
const intent=prepareIntent(body,'2026-12-28');
const rows=[1,2].map(routeId=>({routeId,provider:'tbo',hotelCode:'123',roomType:'Deluxe',mealPlan:'CP',currency:'INR',totalPrice:1500,bookingCode:'123!TB!1'}));
test('hotel-only plan has no transport, guide or child rooming; client total ignored',()=>{
  const plan=planPayload(intent,1);
  assert.equal(plan.plan.itinerary_preference,1);assert.equal(plan.plan.no_of_nights,2);assert.equal(plan.routes.length,3);assert.equal(plan.vehicles.length,0);assert.equal(plan.travellers.length,2);assert.equal(plan.plan.budget,0);
  assert.equal(intent.hash,prepareIntent({...body,stays:[{...body.stays[0],total:999999}]},'2026-12-28').hash);
});
test('rejects expired dates, unverified provider, multi-room and invalid guest',()=>{
  for(const stay of [{checkIn:'2026-12-27'},{provider:'offline'},{roomCount:2},{children:1},{mealPlan:'unknown'}]) assert.throws(()=>prepareIntent({...body,stays:[{...body.stays[0],...stay}]},'2026-12-28'));
  assert.throws(()=>prepareIntent({...body,guest:{...body.guest,mobile:''}},'2026-12-28'));
});
test('requires exact full stay, supplier identity, code and positive INR price',()=>{
  const result={status:'AVAILABLE',success:true,logicalStay:{checkInDate:intent.stays[0].checkIn,checkOutDate:intent.stays[0].checkOut},selections:rows};
  verifiedSelection(result,intent.stays[0],[1,2]);
  for(const change of [{roomType:'Other'},{totalPrice:0},{bookingCode:'fake'},{currency:'USD'},{hotelCode:'999'}]) assert.throws(()=>verifiedSelection({...result,selections:[{...rows[0],...change},rows[1]]},intent.stays[0],[1,2]));
  assert.throws(()=>verifiedSelection({...result,selections:[rows[0]]},intent.stays[0],[1,2]));
});
test('requires same hotel/date/room/meal and voucher mode',()=>{
  const booking={provider:'tbo',hotelCode:'123',roomType:'Deluxe',mealPlan:'CP',checkInDate:intent.stays[0].checkIn,checkOutDate:intent.stays[0].checkOut,numberOfRooms:1,routeId:1,guestNationality:'IN',bookingCode:'123!TB!1',passengers:[{},{}]};
  assertConfirmation({hotel_group_type:1,hotel_bookings:[booking]},[{...intent.stays[0],routeIds:[1,2]}]);
  for(const change of [{hotelCode:'other'},{isVoucherBooking:false},{numberOfRooms:2},{checkOutDate:'2027-01-01'}]) assert.throws(()=>assertConfirmation({hotel_group_type:1,hotel_bookings:[{...booking,...change}]},[{...intent.stays[0],routeIds:[1,2]}]));
});
function repository() {
  const row={id:1,state:'READY',plan_id:12,confirmed_plan_id:null as number|null};
  const repo={updateMany:async({where,data}:any)=>{if(row.state!==where.state)return{count:0};Object.assign(row,data);return{count:1};},update:async({data}:any)=>{Object.assign(row,data);return row;}};
  return {row,repo};
}
test('disabled checkout never invokes supplier/wallet',async()=>{
  const {row,repo}=repository();let calls=0;
  await assert.rejects(claimConfirmation(repo,row,false,async()=>{calls++;}));assert.equal(calls,0);assert.equal(row.state,'READY');
});
test('concurrent requests and replay invoke booking once',async()=>{
  const {row,repo}=repository();let calls=0;
  let release!:()=>void;const gate=new Promise<void>(r=>release=r);
  const action=async()=>{calls++;await gate;return{success:true,confirmed_itinerary_plan_ID:34};};
  const running=claimConfirmation(repo,{...row},true,action);
  await assert.rejects(claimConfirmation(repo,{...row},true,action));
  release();await running;
  const replay=await claimConfirmation(repo,{...row},true,action);
  assert.equal(replay.confirmed_itinerary_plan_ID,34);assert.equal(calls,1);
});
test('unknown supplier outcome requires reconciliation, never automatic retry',async()=>{
  const {row,repo}=repository();let calls=0;
  await assert.rejects(claimConfirmation(repo,row,true,async()=>{calls++;throw Error('timeout');}));
  assert.equal(row.state,'RECONCILE');
  await assert.rejects(claimConfirmation(repo,row,true,async()=>{calls++;}));
  assert.equal(calls,1);
});

const multiBody={...body,stays:[body.stays[0],{...body.stays[0],city:'Pondicherry',hotelCode:'456',roomType:'Premium',checkIn:'2026-12-31',checkOut:'2027-01-02'}]};
const multi=prepareIntent(multiBody,'2026-12-28');
const saved=mapStayRoutes(multi.stays,['2026-12-29','2026-12-30','2026-12-31','2027-01-01','2027-01-02'].map((d,j)=>({itinerary_route_ID:j+1,itinerary_route_date:new Date(d)})));
test('multiple hotels share a hotel-only quote with exact consecutive overnight destinations and no vehicles',()=>{
  const payload=planPayload(multi,1);
  assert.deepEqual(payload.routes.map(r=>r.next_visiting_location),['Chennai','Chennai','Pondicherry','Pondicherry','Pondicherry']);
  assert.equal(payload.routes[2].location_name,'Chennai');
  assert.equal(payload.plan.no_of_nights,4);
  assert.equal(payload.plan.arrival_point,'Chennai');
  assert.equal(payload.plan.departure_point,'Pondicherry');
  assert.equal(payload.plan.agent_id,17);
  assert.equal(payload.vehicles.length,0);
  assert.ok(payload.travellers.every(t=>t.room_id===1));
  assert.deepEqual(saved.map(s=>s.routeIds),[[1,2],[3,4]]);
  assert.notEqual(multi.hash,intent.hash);
});
test('rejects gaps, overlaps, same-city adjacent stays and differing occupancy or meal',()=>{
  for(const change of [{checkIn:'2027-01-01'},{checkIn:'2026-12-30'},{city:'Chennai'},{adults:1},{mealPlan:'EP'}]) {
    assert.throws(()=>prepareIntent({...multiBody,stays:[multiBody.stays[0],{...multiBody.stays[1],...change}]},'2026-12-28'));
  }
  assert.throws(()=>mapStayRoutes(multi.stays,[{itinerary_route_ID:1,itinerary_route_date:new Date('2026-12-29')}]));
});
const selectionResponse=(s:typeof saved[number])=>({status:'AVAILABLE',success:true,logicalStay:{checkInDate:s.checkIn,checkOutDate:s.checkOut},selections:s.routeIds.map(routeId=>({routeId,provider:'tbo',hotelCode:s.hotelCode,roomType:s.roomType,mealPlan:s.meal,currency:'INR',totalPrice:1500,bookingCode:s.hotelCode+'!TB!1'}))});
test('preview every selected hotel before saving selections through the existing services',async()=>{
  const calls:string[]=[];
  await selectVerifiedStays(saved,99,17,async selection=>{calls.push('preview:'+selection.hotelCode);return selectionResponse(saved.find(s=>s.hotelCode===selection.hotelCode)!);},async selection=>{assert.equal(selection.planId,99);assert.equal(selection.groupType,1);assert.equal(selection.reusePreviewSnapshot,true);calls.push('select:'+selection.hotelCode);return selectionResponse(saved.find(s=>s.hotelCode===selection.hotelCode)!);});
  assert.deepEqual(calls,['preview:123','preview:456','select:123','select:456']);
});
test('if any stay is unavailable, no selection is saved',async()=>{
  let writes=0;
  await assert.rejects(selectVerifiedStays(saved,99,17,async selection=>selection.hotelCode==='456'?{status:'UNAVAILABLE'}:selectionResponse(saved[0]),async()=>{writes++;}));
  assert.equal(writes,0);
});
test('existing package confirmation must match every selected stay and the voucher mode',()=>{
  const bookings=saved.map(s=>({provider:'tbo',hotelCode:s.hotelCode,roomType:s.roomType,mealPlan:s.meal,checkInDate:s.checkIn,checkOutDate:s.checkOut,numberOfRooms:1,routeId:s.routeIds[0],routeIds:s.routeIds,guestNationality:'IN',bookingCode:s.hotelCode+'!TB!1',passengers:[{},{}]}));
  assertConfirmation({hotel_group_type:1,hotel_bookings:bookings},saved);
  assert.throws(()=>assertConfirmation({hotel_group_type:1,hotel_bookings:[bookings[0]]},saved));
  assert.throws(()=>assertConfirmation({hotel_group_type:1,hotel_bookings:[bookings[0],bookings[0]]},saved));
  assert.throws(()=>assertConfirmation({hotel_group_type:1,hotel_bookings:[bookings[0],{...bookings[1],isVoucherBooking:false}]},saved));
  assert.throws(()=>assertConfirmation({hotel_group_type:1,hotel_bookings:[bookings[0],{...bookings[1],routeIds:[1,2]}]},saved));
});
test('payable total uses existing cost breakdown and rejects vehicle/guide/activity charges',()=>{
  assert.equal(payableHotelTotal({netPayable:17503,totalHotelAmount:17503,totalVehicleAmount:0}),17503);
  for(const bad of [{netPayable:0,totalHotelAmount:500},{netPayable:500},{netPayable:1000,totalHotelAmount:500,totalVehicleCost:500},{netPayable:1500,totalHotelAmount:1000,totalGuideCost:500}]) assert.throws(()=>payableHotelTotal(bad));
});

test('lead guest uses the existing package guest record and changes cannot silently replay old details',()=>{
  const withGuest=prepareIntent({...multiBody,guest:{...body.guest,email:'guest@example.test',age:'44',requests:'Quiet room',arrival:'Flight A',departure:'Flight B'}},'2026-12-28');
  assert.deepEqual(packageGuestDetails(withGuest.guest),{name:'Testing Guest',salutation:'Mr',contactNo:'9999999999',emailId:'guest@example.test',age:'44',nationality:'IN',specialRequests:'Quiet room',arrivalFlightDetails:'Flight A',departureFlightDetails:'Flight B'});
  assert.equal(withGuest.hash,multi.hash);
  assert.notEqual(withGuest.guestFingerprint,multi.guestFingerprint);
});
