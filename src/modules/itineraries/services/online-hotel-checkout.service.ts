import { Injectable, ConflictException, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '../../../prisma.service';
import { ItinerariesService } from '../itineraries.service';
import { ItineraryDetailsService } from '../itinerary-details.service';
import { ItineraryAccessService } from './itinerary-access.service';
import { HotelBlockingService } from './hotel-blocking.service';
import { authorizeWalletActor } from '../../auth/booking-wallet.policy';
import { getRoleId, isLegacyTravelExpertUser, SystemRole } from '../../auth/constants/system-role.constants';
import { prepareIntent, planPayload, packageGuestDetails, mapStayRoutes, selectVerifiedStays, payableHotelTotal, assertConfirmation, claimConfirmation, fail, SavedStay } from './online-hotel-checkout-core';

@Injectable()
export class OnlineHotelCheckoutService {
  constructor(private readonly prisma:PrismaService,private readonly svc:ItinerariesService,private readonly details:ItineraryDetailsService,private readonly access:ItineraryAccessService,private readonly blocking:HotelBlockingService){}
  private get repo():any { return (this.prisma as any).dvi_online_hotel_checkout; }
  private get enabled(){return process.env.ONLINE_HOTEL_CHECKOUT_ENABLED==='true';}
  private get paymentEnabled(){return this.enabled&&process.env.ONLINE_HOTEL_CHECKOUT_PAYMENT_ENABLED==='true';}
  async findByPlan(planId:number) {
    if (!this.repo && !this.enabled) return null;
    try{return await this.repo.findUnique({where:{plan_id:planId}});}
    catch(e:any){if(!this.enabled&&e?.code==='P2021') return null;throw e;}
  }
  async prepare(body:any,req:any){
    if(!this.enabled) throw new ServiceUnavailableException('Online hotel checkout is not enabled.');
    const u=req.user||{},role=getRoleId(u);
    if(u.isImpersonating||u.impersonation||(!([SystemRole.ADMIN,SystemRole.TRAVEL_EXPERT,SystemRole.AGENT] as number[]).includes(role)&&!isLegacyTravelExpertUser(u))) throw new ForbiddenException('Online checkout is not available for this role.');
    const input=prepareIntent(body,new Date(Date.now()+19800000).toISOString().slice(0,10));
    const actor=authorizeWalletActor(u,input.agentId,0);
    if(Number(u.agentId||0)>0&&Number(u.agentId)!==input.agentId) throw new ForbiddenException('Selected agent differs from the authenticated booking agent.');
    const agent=await this.prisma.dvi_agent.findFirst({where:{agent_ID:input.agentId,deleted:0}});
    const country=await this.prisma.dvi_countries.findFirst({where:{shortname:'IN',status:1,deleted:0}});
    if(!agent) fail('The selected booking partner was not found or has been deleted.');
    if(!country) fail('The selected nationality is unavailable.');
    let row:any;
    try{row=await this.repo.create({data:{agent_id:input.agentId,intent_hash:input.hash,state:'PREPARING',stay_payload:{stays:input.stays,guestFingerprint:input.guestFingerprint}}});}
    catch(e:any){if(e.code!=='P2002')throw e;row=await this.repo.findUnique({where:{agent_id_intent_hash:{agent_id:input.agentId,intent_hash:input.hash}}});if(row?.state==='READY'){
        await this.access.authorizeBooking(row.plan_id,u,'confirm',input.agentId);
        if(row.stay_payload?.guestFingerprint!==input.guestFingerprint) throw new ConflictException('A checkout for this guest and hotel selection already exists. Update guest information in the saved quote.');
        return this.summary(row,u);
      }throw new ConflictException('This checkout already exists or needs review. Do not create a duplicate.');}
    try{
      const created=await this.svc.createPlan(planPayload(input,country!.id) as any,req,false,'itineary_basic_info');
      const planId=Number(created?.planId),quoteId=String(created?.quoteId||'');
      if(!Number.isSafeInteger(planId)||planId<=0||!quoteId) fail('Hotel itinerary could not be prepared.');
      row=await this.repo.update({where:{id:row.id},data:{plan_id:planId,quote_id:quoteId}});
      await this.access.authorizeBooking(planId,u,'confirm',input.agentId);
      const routes=await this.prisma.dvi_itinerary_route_details.findMany({where:{itinerary_plan_ID:planId,deleted:0,status:1},orderBy:{itinerary_route_date:'asc'}});
      const stays=mapStayRoutes(input.stays,routes);
      await selectVerifiedStays(stays,planId,actor,
        selection=>this.svc.previewHotelIntent(selection),
        selection=>this.svc.selectHotelIntent(selection));
      await this.svc.saveHotelRecommendation(planId,1);
      await this.blocking.saveGuestDetails(planId,packageGuestDetails(input.guest),{id:actor,type:'STAFF'});
      const summary=await this.summary(row,u);
      await this.repo.update({where:{id:row.id},data:{state:'READY',stay_payload:{stays,guestFingerprint:input.guestFingerprint}}});
      return summary;
    }catch(e){await this.repo.update({where:{id:row.id},data:{state:'RECONCILE'}});throw e;}
  }
  private async summary(row:any,u:any){
    await this.access.authorizeBooking(row.plan_id,u,'confirm',row.agent_id);
    const details=await this.details.getItineraryDetails(row.quote_id,1,getRoleId(u));
    const total=payableHotelTotal(details.costBreakdown);
    return {quoteId:row.quote_id,planId:row.plan_id,total,currency:'INR',wallet:await this.svc.checkWalletBalance(row.agent_id),paymentEnabled:this.paymentEnabled};
  }
  async confirm(row:any,dto:any,action:()=>Promise<any>){
    // Keep backward compatibility with a previously prepared single-stay row.
    const stays: SavedStay[]=Array.isArray(row.stay_payload?.stays) ? row.stay_payload.stays : [row.stay_payload];
    if(!stays.length || stays.some(s=>!Array.isArray(s?.routeIds)||s.routeIds.length!==s.nights)) fail('Hotel checkout requires verification.');
    assertConfirmation(dto,stays);
    const plan=await this.prisma.dvi_itinerary_plan_details.findUnique({where:{itinerary_plan_ID:row.plan_id}});
    if(!plan||plan.itinerary_preference!==1||plan.agent_id!==row.agent_id) fail('Hotel-only quote has changed.');
    const nights=stays.reduce((sum,s)=>sum+s.nights,0);
    if(plan.total_adult!==stays[0].adults||plan.total_children!==0||plan.total_infants!==0||Number(plan.preferred_room_count)!==1||plan.no_of_nights!==nights||plan.selected_hotel_group_type!==1) fail('Hotel-only quote rooming or recommendation has changed.');
    const selected=await this.prisma.dvi_itinerary_plan_hotel_details.findMany({where:{itinerary_plan_id:row.plan_id,group_type:1,status:1,deleted:0,hotel_required:1}});
    if(selected.length!==nights||new Set(selected.map(h=>h.itinerary_route_id)).size!==nights||selected.some(h=>!stays.some(s=>s.routeIds.includes(h.itinerary_route_id)&&String(h.hotel_code)===s.hotelCode)||String(h.hotel_provider).toLowerCase()!=='tbo'||Number(h.total_hotel_cost)<=0)) fail('Hotel selection has changed. Payment was not started.');
    // Confirm the current server-calculated hotel-only cost before delegating
    // to the same wallet, supplier booking and voucher workflow as packages.
    payableHotelTotal((await this.details.getItineraryDetails(row.quote_id,1)).costBreakdown);
    const result=await claimConfirmation(this.repo,row,this.paymentEnabled,action);
    if(row.state==='CONFIRMED')return {...result,confirmedHotelDetails:await this.svc.getConfirmedItineraryDetails(result.confirmed_itinerary_plan_ID)};
    return result;
  }
}
