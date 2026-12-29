import { Injectable, BadRequestException, ConflictException, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '../../../prisma.service';
import { ItinerariesService } from '../itineraries.service';
import { ItineraryDetailsService } from '../itinerary-details.service';
import { ItineraryAccessService } from './itinerary-access.service';
import { HotelBlockingService } from './hotel-blocking.service';
import { authorizeWalletActor } from '../../auth/booking-wallet.policy';
import { getRoleId } from '../../auth/constants/system-role.constants';
import { prepareIntent, planPayload, packageGuestDetails, mapStayRoutes, selectVerifiedStays, payableHotelTotal, assertConfirmation, claimConfirmation, fail, checkoutStays, assertSavedHotelOnlyPlan } from './online-hotel-checkout-core';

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
  async capabilities(planId:number) {
    if (!Number.isSafeInteger(planId) || planId <= 0) return null;
    let row:any;
    try { row = await this.findByPlan(planId); } catch (e:any) { if (e?.code === 'P2021') return null; throw e; }
    return row ? { paymentEnabled: this.paymentEnabled && row.state === 'READY', holdEnabled: this.paymentEnabled && row.state === 'READY', state: String(row.state) } : null;
  }
  async prepare(body:any,req:any){
    if(!this.enabled) throw new ServiceUnavailableException('Online hotel checkout is not enabled.');
    const u=req.user||{};
    if(u.isImpersonating||u.impersonation) throw new ForbiddenException('Online checkout is not available during impersonation.');
    this.access.assertVehicleAgentHotelMutation(u);
    const input=prepareIntent(body,new Date(Date.now()+19800000).toISOString().slice(0,10));
    const actor=authorizeWalletActor(u,input.agentId,0);
    const agent=await this.prisma.dvi_agent.findFirst({where:{agent_ID:input.agentId,deleted:0}});
    const country=await this.prisma.dvi_countries.findFirst({where:{shortname:'IN',status:1,deleted:0}});
    if(!agent) fail('The selected booking partner was not found or has been deleted.');
    if(!country) fail('The selected nationality is unavailable.');
    let row:any;
    try{row=await this.repo.create({data:{agent_id:input.agentId,intent_hash:input.hash,state:'PREPARING',stay_payload:{stays:input.stays,guestFingerprint:input.guestFingerprint}}});}
    catch(e:any){if(e.code!=='P2002')throw e;row=await this.repo.findUnique({where:{agent_id_intent_hash:{agent_id:input.agentId,intent_hash:input.hash}}});if(row?.state==='READY'){
        await this.access.authorizeBooking(row.plan_id,u,'confirm',input.agentId);
        if(row.stay_payload?.guestFingerprint!==input.guestFingerprint) throw new ConflictException('A checkout for this guest and hotel selection already exists. Update guest information in the saved quote.');
        return this.summary(row,u,!input.draftId);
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
        selection=>this.svc.previewHotelIntent(selection, true),
        selection=>this.svc.selectHotelIntent(selection, true));
      await this.svc.saveHotelRecommendation(planId,1);
      if (!input.draftId) await this.blocking.saveGuestDetails(planId,packageGuestDetails(input.guest),{id:actor,type:'STAFF'});
      const summary=await this.summary(row,u,!input.draftId);
      await this.repo.update({where:{id:row.id},data:{state:'READY',stay_payload:{stays,guestFingerprint:input.guestFingerprint}}});
      return summary;
    }catch(e){await this.repo.update({where:{id:row.id},data:{state:'RECONCILE'}});throw e;}
  }
  private async summary(row:any,u:any,includeWallet=true){
    await this.access.authorizeBooking(row.plan_id,u,'confirm',row.agent_id);
    const details=await this.details.getItineraryDetails(row.quote_id,1,getRoleId(u));
    const total=payableHotelTotal(details.costBreakdown);
    return {quoteId:row.quote_id,planId:row.plan_id,total,currency:'INR',...(includeWallet ? {wallet:await this.svc.checkWalletBalance(row.agent_id)} : {}),paymentEnabled:this.paymentEnabled};
  }
  async confirm(row:any,dto:any,action:()=>Promise<any>,held=false){
    const stays=checkoutStays(row);
    if (held) {
      if (Number(dto.selectedGroupType||dto.hotel_group_type)!==1 || (dto.hotel_bookings||[]).length || (dto.tbo_hotels||[]).length) fail('Use the selected held hotel group.');
    } else {
      assertConfirmation(dto,stays);
    }
    const result=await claimConfirmation(this.repo,row,this.paymentEnabled,action,async()=>{
      await assertSavedHotelOnlyPlan(this.prisma,row,stays);
      const total=payableHotelTotal((await this.details.getItineraryDetails(row.quote_id,1)).costBreakdown);
      const wallet=await this.svc.checkWalletBalance(row.agent_id);
      const available=Number(wallet?.balance);
      if (!Number.isFinite(available)) fail('Unable to verify the booking wallet.');
      if (available<total) throw new BadRequestException({code:'VSR_WALLET_INSUFFICIENT', message:'Insufficient booking wallet balance.',required:total,available});
      if (held) await this.blocking.assertPlanReady(row.plan_id,1);
      else await this.blocking.assertSplitVsrStayCanBook(row.plan_id,1);
    });
    if(row.state==='CONFIRMED')return {...result,confirmedHotelDetails:await this.svc.getConfirmedItineraryDetails(result.confirmed_itinerary_plan_ID)};
    return result;
  }
}
