import { createHash } from 'node:crypto';
import { BadRequestException, ConflictException, ServiceUnavailableException } from '@nestjs/common';
export const fail = (message: string): never => { throw new BadRequestException(message); };
const str = (v: unknown, max = 300): string => typeof v === 'string' && v.trim().length <= max ? v.trim() : '';
const upper = (v: unknown) => str(v).toUpperCase();
const day = (v: unknown) => {
  const s = str(v, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || !Number.isFinite(Date.parse(s)) || new Date(s).toISOString().slice(0,10)!==s) fail('Choose valid dates.');
  return s;
};
const plus=(s:string,n:number)=>new Date(Date.parse(s)+n*86400000).toISOString().slice(0,10);
// The package planner has one occupancy/meal preference per itinerary and
// groups consecutive nights by overnight destination. Do not silently alter
// a customer's selections to fit those existing contracts.
function parseStay(r: any, today: string) {
  const checkIn = day(r?.checkIn), checkOut = day(r?.checkOut);
  const nights = (Date.parse(checkOut) - Date.parse(checkIn)) / 86400000;
  const city = str(r.city), hotelCode = str(r.hotelCode, 100);
  const roomType = str(r.roomType), meal = upper(r.mealPlan), adults = Number(r.adults);
  if (checkIn < today || nights < 1 || nights > 31) fail('Choose a current or future stay of 1–31 nights.');
  if (!['TBO', 'VSR'].includes(upper(r.provider)) || !city || !hotelCode || !roomType || !['EP','CP','MAP','AP'].includes(meal)) fail('Choose a VSR room with a known supplier meal plan.');
  if (Number(r.roomCount) !== 1 || ![1,2].includes(adults) || Number(r.children) !== 0 || Number(r.infants) !== 0 || Number(r.extraBeds) !== 0) fail('Online checkout currently supports one room, one or two adults, without children or extra beds.');
  const categoryIds = [...new Set<number>((Array.isArray(r.categoryIds) ? r.categoryIds : []).map(Number).filter((n:number) => Number.isSafeInteger(n) && n > 0))].sort((a,b)=>a-b);
  return {city, hotelCode, roomType, meal, checkIn, checkOut, adults, nights, roomCount:1, categoryIds, refundable:typeof r.refundable === 'boolean' ? r.refundable : null};
}
export function prepareIntent(body:any,today:string) {
  const agentId = Number(body?.agentId);
  if (!Number.isSafeInteger(agentId) || agentId < 1) fail('Select the booking agent first.');
  if (!Array.isArray(body?.stays) || body.stays.length < 1 || body.stays.length > 10) fail('Choose between one and ten hotel stays.');
  const stays: ReturnType<typeof parseStay>[] = body.stays.map((r:any) => parseStay(r, today));
  // Do not sort silently: order must match the selected search sections.
  for (let j = 1; j < stays.length; j++) {
    const previous = stays[j-1], current = stays[j];
    if (previous.checkOut > current.checkIn) fail('Hotel stays must be in chronological order without overlapping dates.');
    if (previous.checkOut === current.checkIn && upper(previous.city) === upper(current.city)) fail('Combine consecutive nights in the same city into one hotel search.');
    if (current.adults !== stays[0].adults || current.meal !== stays[0].meal) fail('Use the same adult occupancy and meal plan for all stays in this hotel-only itinerary.');
  }
  const nights = stays.reduce((sum,s) => sum + s.nights, 0);
  if (nights > 31) fail('A hotel-only itinerary may include at most 31 nights.');
  // New clients create a verified quotation first; guest details are entered
  // and autosaved by the existing package confirmation dialog. Old clients
  // may still submit the guest as before.
  const draftId = body.draftId === undefined ? null : str(body.draftId, 36);
  if (draftId !== null && (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(draftId) || body.guest != null)) fail('Invalid hotel quotation request.');
  const g=draftId ? { nationality:'IN' } : body.guest||{},guest={title:str(g.title,10),name:str(g.name,150),mobile:str(g.mobile,24),email:str(g.email,150),age:str(g.age,3),nationality:upper(g.nationality),requests:str(g.requests,500),arrival:str(g.arrival,500),departure:str(g.departure,500)};
  if (!draftId && (!['Mr','Mrs','Ms','Miss','Dr'].includes(guest.title)||!guest.name||!/^\+?[0-9 ()-]{7,20}$/.test(guest.mobile)||(guest.email&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(guest.email))||(guest.age&&(!/^\d+$/.test(guest.age)||Number(guest.age)<1||Number(guest.age)>120))||guest.nationality!=='IN')) fail('Check lead guest details. Initial checkout requires Indian nationality.');
  const hash=createHash('sha256').update(JSON.stringify(draftId ? ['package-draft-v1',agentId,stays,draftId.toLowerCase()] : [agentId,stays.length===1?stays[0]:stays,guest.name.toUpperCase(),guest.mobile.replace(/\D/g,'')])).digest('hex');
  const guestFingerprint=createHash("sha256").update(JSON.stringify(guest)).digest("hex");
  return {agentId,stays,guest,hash,nights,guestFingerprint,draftId};
}
export type Intent = ReturnType<typeof prepareIntent>;
export type CheckoutStay = Intent['stays'][number];
export type SavedStay = CheckoutStay & { routeIds: number[] };
// Match the existing Hotel Blocking guest record used by Book Total Package.
export function packageGuestDetails(g: Intent['guest']) {
  return { name:g.name, salutation:g.title, contactNo:g.mobile, emailId:g.email,
    age:g.age, nationality:g.nationality, specialRequests:g.requests,
    arrivalFlightDetails:g.arrival, departureFlightDetails:g.departure };
}
export function planPayload(i:Intent,nationality:number) {
  const first=i.stays[0], last=i.stays[i.stays.length-1], g=i.guest;
  const categoryIds = [...new Set(i.stays.flatMap(s => s.categoryIds))];
  // Each overnight route belongs to its selected destination. The final
  // departure route is not an accommodation night.
  const overnight = i.stays.flatMap(s => Array.from({length:s.nights},(_,j)=>({city:s.city,date:plus(s.checkIn,j)})));
  const routes = [...overnight,{city:last.city,date:last.checkOut}].map(({city,date},j)=>({
    location_name: j === 0 ? first.city : overnight[j-1].city, next_visiting_location:city,
    itinerary_route_date:date+'T00:00:00.000Z',no_of_days:j+1,no_of_km:'',direct_to_next_visiting_place:1,via_route:'',route_start_time:'09:00:00',route_end_time:'18:00:00'
  }));
  return {plan:{agent_id:i.agentId,staff_id:0,location_id:0,arrival_point:first.city,departure_point:last.city,itinerary_preference:1,itinerary_type:2,preferred_hotel_category:categoryIds,hotel_facilities:[],trip_start_date:first.checkIn+'T14:00:00+05:30',trip_end_date:last.checkOut+'T11:00:00+05:30',pick_up_date_and_time:first.checkIn+'T14:00:00+05:30',arrival_type:0,departure_type:0,no_of_nights:i.nights,no_of_days:i.nights+1,budget:0,entry_ticket_required:0,guide_for_itinerary:0,nationality,food_type:0,meal_plan_code:first.meal,meal_plan_breakfast:first.meal==='EP'?0:1,meal_plan_lunch:first.meal==='AP'?1:0,meal_plan_dinner:['MAP','AP'].includes(first.meal)?1:0,adult_count:first.adults,child_count:0,infant_count:0,total_extra_bed:0,special_instructions:g.requests},
    routes,vehicles:[],travellers:Array.from({length:first.adults},()=>({room_id:1,traveller_type:1,traveller_age:'',child_bed_type:0}))};
}
export function mapStayRoutes(stays: CheckoutStay[], routes: {itinerary_route_ID:number; itinerary_route_date:Date|null}[]): SavedStay[] {
  const allIds = new Set<number>();
  return stays.map(s => {
    const routeIds = Array.from({length:s.nights},(_,j) => {
      const matches=routes.filter(r=>r.itinerary_route_date?.toISOString().slice(0,10)===plus(s.checkIn,j));
      if(matches.length!==1 || allIds.has(matches[0].itinerary_route_ID)) fail('Hotel stay dates do not match the created itinerary.');
      const id=matches[0].itinerary_route_ID; allIds.add(id); return id;
    });
    return {...s,routeIds};
  });
}
export function verifiedSelection(result:any,s:CheckoutStay,routeIds:number[]) {
  const rows=result?.selections;

  if(result?.status!=='AVAILABLE'||result?.success!==true||!Array.isArray(rows)||rows.length!==s.nights||result.logicalStay?.checkInDate!==s.checkIn||result.logicalStay?.checkOutDate!==s.checkOut||new Set(rows.map((x:any)=>Number(x.routeId))).size!==routeIds.length||rows.some((x:any)=>!routeIds.includes(Number(x.routeId))||upper(x.provider)!=='TBO'||String(x.providerHotelCode||x.hotelCode)!==s.hotelCode||upper(x.roomType)!==upper(s.roomType)||upper(x.supplierMealPlan||x.mealPlan)!==s.meal||upper(x.currency)!=='INR'||(s.refundable!==null&&(x.isRefundable??x.IsRefundable)!==s.refundable)||!Number.isFinite(Number(x.totalPrice))||Number(x.totalPrice)<=0||!(String(x.bookingCode||x.supplierBookingCode||'').includes('!TB!')||(Array.isArray(x.tboMultiBatchStay?.batches)&&x.tboMultiBatchStay.batches.length>0&&x.tboMultiBatchStay.batches.every((b:any)=>String(b.bookingCode||b.supplierBookingCode||'').includes('!TB!')))))) fail('Exact selected supplier room or rate could not be verified for the complete stay. Search again.');
}
export async function selectVerifiedStays(
  stays: SavedStay[], planId: number, actor: number,
  preview: (selection:any)=>Promise<any>, select: (selection:any)=>Promise<any>
) {
  const selections = stays.map(s=>({
    planId,routeId:s.routeIds[0],routeDate:s.checkIn,groupType:1,selectionIntent:'HOTEL',
    provider:'tbo',hotelCode:s.hotelCode,providerHotelCode:s.hotelCode,roomType:s.roomType,
    mealPlanCode:s.meal,...(s.refundable===null?{}:{isRefundable:s.refundable}),requestedBy:actor
  }));
  // Verify every stay before changing selected hotel rows. A stale/missing
  // rate never creates a payable checkout.
  for (let j=0;j<stays.length;j++) verifiedSelection(await preview(selections[j]),stays[j],stays[j].routeIds);
  for (let j=0;j<stays.length;j++) verifiedSelection(await select({...selections[j],reusePreviewSnapshot:true}),stays[j],stays[j].routeIds);
}
export function assertConfirmation(dto:any,stays:SavedStay[]) {
  const rows=dto.hotel_bookings;
  if(Number(dto.selectedGroupType||dto.hotel_group_type)!==1||dto.manualHotelHoldWorkflow||!Array.isArray(rows)||rows.length!==stays.length||!stays.length) fail('Use the verified online hotel checkout.');
  const matched = new Set<number>();
  for (const b of rows) {
    const index=stays.findIndex(s=>s.checkIn===b.checkInDate&&s.checkOut===b.checkOutDate&&s.hotelCode===String(b.hotelCode));
    if(index<0||matched.has(index)) fail('Confirmation contains missing, duplicate or changed hotel stays.');
    const s=stays[index]; matched.add(index);
    if(!['TBO','VSR'].includes(upper(b.provider))||!String(b.bookingCode).includes('!TB!')||b.isVoucherBooking===false) fail('Confirmation must use the verified VSR voucher booking.');
    if(upper(b.roomType)!==upper(s.roomType)||upper(b.mealPlan)!==s.meal) fail('Confirmation room type or meal plan differs from the verified hotel selection.');
    if(!s.routeIds.includes(Number(b.routeId))||upper(b.guestNationality)!=='IN') fail('Confirmation route or nationality differs from the verified hotel stay.');
    if(Number(b.numberOfRooms)!==s.roomCount) fail('Confirmation room count differs from the verified hotel stay.');
    // The shared package form sends named travellers independently of occupancy.
    // For this supported one-room adult-only checkout, the existing single-room
    // TBO mapper accepts a lead guest and uses the explicit searched occupancy.
    // Require that occupancy here rather than comparing it to named-row count.
    const occupancy=Array.isArray(b.occupancies)&&b.occupancies.length===1 ? b.occupancies[0] : null;
    if(!occupancy||Number(occupancy.adults)!==s.adults||Number(occupancy.children)!==0||
      (occupancy.childrenAges!=null&&(!Array.isArray(occupancy.childrenAges)||occupancy.childrenAges.length!==0))) {
      fail('Confirmation occupancy differs from the verified hotel stay. Refresh and review rooming.');
    }
    const passengers=b.passengers;
    if(!Array.isArray(passengers)||passengers.length<1||passengers.length>s.adults||
      passengers.some((p:any)=>Number(p?.paxType)!==1)||
      passengers.filter((p:any)=>p?.leadPassenger===true).length!==1||
      passengers.some((p:any)=>!str(p?.firstName,25)||!str(p?.lastName,25))) {
      fail('Enter a valid lead adult guest and review the named passengers for this stay.');
    }
    if(Array.isArray(b.routeIds)&&(b.routeIds.length!==s.routeIds.length||new Set(b.routeIds.map(Number)).size!==s.routeIds.length||b.routeIds.some((id:any)=>!s.routeIds.includes(Number(id))))) fail('Confirmation does not cover the exact verified hotel nights.');
  }
}
export function payableHotelTotal(cost:any): number {
  const total=Number(cost?.netPayable);
  if(!Number.isFinite(total)||total<=0||!(Number(cost?.totalHotelAmount)>0)) fail('A verified payable hotel amount is unavailable.');
  if(['totalVehicleAmount','totalVehicleCost','totalGuideCost','totalHotspotCost','totalActivityCost'].some(key=>Number(cost?.[key]||0)>0)) fail('Hotel-only quotation contains non-hotel charges.');
  return total;
}
export async function claimOnlineHold<T>(repo:any,row:any,enabled:boolean,action:()=>Promise<T>,preflight?:()=>Promise<unknown>):Promise<T> {
  if (!enabled) throw new ServiceUnavailableException('Online supplier holds are disabled in this environment.');
  const claim=await repo.updateMany({where:{id:row.id,state:'READY'},data:{state:'HOLDING'}});
  if (claim.count!==1) throw new ConflictException('Hotel checkout is processing or requires reconciliation.');
  if (preflight) {
    try { await preflight(); } catch(error) {
      await repo.update({where:{id:row.id},data:{state:'READY'}});
      throw error;
    }
  }
  try {
    const result=await action();
    // The existing hold workflow returns individual errors instead of throwing.
    // A generic FAILED outcome may hide an unknown supplier reservation.
    const outcomes=(result as any)?.outcomes;
    const eligibilityErrors=new Set(['HOTEL_HOLD_NOT_ALLOWED','HOTEL_HOLD_PAYMENT_REQUIRED','HOTEL_HOLD_NOT_ELIGIBLE']);
    const unknown=Array.isArray(outcomes)&&outcomes.some((o:any)=>o?.status==='FAILED'&&!eligibilityErrors.has(o?.errorCode));
    await repo.update({where:{id:row.id},data:{state:unknown?'RECONCILE':'READY'}});
    return result;
  } catch(error) {
    // A supplier request may already have been sent. Never retry an unknown outcome.
    await repo.update({where:{id:row.id},data:{state:'RECONCILE'}});
    throw error;
  }
}
export function checkoutStays(row:any):SavedStay[] {
  const stays:SavedStay[]=Array.isArray(row.stay_payload?.stays) ? row.stay_payload.stays : [row.stay_payload];
  if(!stays.length || stays.some(s=>!Array.isArray(s?.routeIds)||s.routeIds.length!==s.nights)) fail('Hotel checkout requires verification.');
  return stays;
}
export async function assertSavedHotelOnlyPlan(prisma:any,row:any,stays:SavedStay[]) {
  const plan=await prisma.dvi_itinerary_plan_details.findUnique({where:{itinerary_plan_ID:row.plan_id}});
  if(!plan||plan.itinerary_preference!==1||plan.agent_id!==row.agent_id) fail('Hotel-only quote has changed.');
  const nights=stays.reduce((sum,s)=>sum+s.nights,0);
  if(plan.total_adult!==stays[0].adults||plan.total_children!==0||plan.total_infants!==0||Number(plan.preferred_room_count)!==1||plan.no_of_nights!==nights||plan.selected_hotel_group_type!==1) fail('Hotel-only quote rooming or recommendation has changed.');
  const selected:any[]=await prisma.dvi_itinerary_plan_hotel_details.findMany({where:{itinerary_plan_id:row.plan_id,group_type:1,status:1,deleted:0,hotel_required:1}});
  if(selected.length!==nights||new Set(selected.map(h=>h.itinerary_route_id)).size!==nights||selected.some(h=>!stays.some(s=>s.routeIds.includes(h.itinerary_route_id)&&String(h.hotel_code)===s.hotelCode)||String(h.hotel_provider).toLowerCase()!=='tbo'||Number(h.total_hotel_cost)<=0)) fail('Hotel selection has changed. Payment was not started.');
  for (const hotel of selected) {
    const stay=stays.find(s=>s.routeIds.includes(hotel.itinerary_route_id))!;
    let snapshot:any;
    try { snapshot=typeof hotel.selected_price_snapshot==='string'?JSON.parse(hotel.selected_price_snapshot):hotel.selected_price_snapshot; }
    catch { fail('Saved hotel rate must be verified again.'); }
    if (!snapshot || upper(snapshot.roomType)!==upper(stay.roomType) || upper(snapshot.mealPlan)!==stay.meal) fail('Saved hotel room or meal plan has changed.');
  }
  return selected;
}
export async function claimConfirmation(repo:any,row:any,enabled:boolean,action:()=>Promise<any>,preflight?:()=>Promise<unknown>) {
  if(!enabled) throw new ServiceUnavailableException('Online supplier payment is disabled in this environment.');
  if(row.state==='CONFIRMED'&&row.confirmed_plan_id) return {success:true,itinerary_plan_ID:row.plan_id,confirmed_itinerary_plan_ID:row.confirmed_plan_id};
  if(row.state!=='READY') throw new ConflictException('Booking is processing or requires reconciliation. Do not retry payment.');
  const claim=await repo.updateMany({where:{id:row.id,state:'READY'},data:{state:'CONFIRMING'}});
  if(claim.count!==1) throw new ConflictException('Booking already processing.');
  // Preflight cannot book or debit. Release the claim if it rejects before the action.
  if (preflight) {
    try { await preflight(); } catch(error) {
      await repo.update({where:{id:row.id},data:{state:'READY'}});
      throw error;
    }
  }
  try { const result=await action(), id=Number(result?.confirmed_itinerary_plan_ID);
    if(result?.success===false||!Number.isSafeInteger(id)||id<=0) throw new ConflictException('Booking outcome requires reconciliation.');
    await repo.update({where:{id:row.id},data:{state:'CONFIRMED',confirmed_plan_id:id}}); return result;
  }catch(error){await repo.update({where:{id:row.id},data:{state:'RECONCILE'}});throw error;}
}
