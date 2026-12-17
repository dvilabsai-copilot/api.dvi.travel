import { Injectable, BadRequestException, NotFoundException, ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma.service';
import { validateOneWayTariff } from './one-way-tariff.policy';

@Injectable()
export class OneWayTariffService {
  constructor(private readonly prisma: PrismaService) {}
  async list(vendorId: number) {
    return this.prisma.dvi_vehicle_one_way_tariff.findMany({ where: { vendor_id: vendorId, deleted: 0 }, orderBy: [{pickup_city_id:'asc'}, {drop_city_id:'asc'}, {valid_from:'desc'}] });
  }
  async options(vendorId: number) {
    const [branches, vehicles, cities] = await Promise.all([
      this.prisma.dvi_vendor_branches.findMany({where:{vendor_id:vendorId,deleted:0,status:1},select:{vendor_branch_id:true,vendor_branch_name:true}}),
      this.prisma.dvi_vendor_vehicle_types.findMany({where:{vendor_id:vendorId,deleted:0,status:1},select:{vendor_vehicle_type_ID:true,vehicle_type_id:true}}),
      this.prisma.dvi_cities.findMany({where:{deleted:0,status:1},select:{id:true,name:true,state_id:true},orderBy:{name:'asc'}})
    ]);
    const types = await this.prisma.dvi_vehicle_type.findMany({where:{vehicle_type_id:{in:vehicles.map(v=>v.vehicle_type_id)}},select:{vehicle_type_id:true,vehicle_type_title:true}});
    return {branches:branches.map(b=>({id:b.vendor_branch_id,label:b.vendor_branch_name})), vehicles:vehicles.map(v=>({id:v.vendor_vehicle_type_ID,label:types.find(t=>t.vehicle_type_id===v.vehicle_type_id)?.vehicle_type_title ?? String(v.vehicle_type_id)})), cities:cities.map(c=>({id:c.id,label:`${c.name} (state ${c.state_id})`}))};
  }
  async save(vendorId:number, body:Record<string,unknown>, rowId?:number) {
    let data: ReturnType<typeof validateOneWayTariff>;
    try { data=validateOneWayTariff(body); } catch(e) { throw new BadRequestException(e instanceof Error ? e.message : 'Invalid tariff'); }
    try {
      return await this.prisma.$transaction(async tx=>{
        const vendor=await tx.dvi_vendor_details.findFirst({where:{vendor_id:vendorId,deleted:0,status:1}});
        const branch=await tx.dvi_vendor_branches.findFirst({where:{vendor_id:vendorId,vendor_branch_id:data.vendor_branch_id,deleted:0,status:1}});
        const vehicle=await tx.dvi_vendor_vehicle_types.findFirst({where:{vendor_id:vendorId,vendor_vehicle_type_ID:data.vendor_vehicle_type_id,deleted:0,status:1}});
        const cities=await tx.dvi_cities.count({where:{id:{in:[data.pickup_city_id,data.drop_city_id]},deleted:0,status:1}});
        if(!vendor || !branch || !vehicle || cities!==2) throw new BadRequestException('Invalid vendor, branch, vehicle or city.');
        if(rowId!==undefined && !await tx.dvi_vehicle_one_way_tariff.findFirst({where:{one_way_tariff_id:rowId,vendor_id:vendorId,deleted:0}})) throw new NotFoundException('Tariff not found');
        const overlap=await tx.dvi_vehicle_one_way_tariff.findFirst({where:{vendor_id:vendorId,vendor_branch_id:data.vendor_branch_id,vendor_vehicle_type_id:data.vendor_vehicle_type_id,pickup_city_id:data.pickup_city_id,drop_city_id:data.drop_city_id,status:1,deleted:0,valid_from:{lte:data.valid_to},valid_to:{gte:data.valid_from},...(rowId===undefined?{}:{one_way_tariff_id:{not:rowId}})}});
        if(overlap) throw new ConflictException('An active tariff overlaps these dates.');
        if(rowId===undefined) return tx.dvi_vehicle_one_way_tariff.create({data:{...data,vendor_id:vendorId,status:1}});
        const result=await tx.dvi_vehicle_one_way_tariff.updateMany({where:{one_way_tariff_id:rowId,vendor_id:vendorId,deleted:0},data:{...data,status:1,updatedon:new Date()}});
        if(result.count!==1) throw new NotFoundException('Tariff not found');
        return {success:true};
      },{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});
    } catch(e) { if(e instanceof Prisma.PrismaClientKnownRequestError && e.code==='P2034') throw new ConflictException('Concurrent tariff change. Please retry.'); throw e; }
  }
  async remove(vendorId:number,rowId:number) {
    const result=await this.prisma.dvi_vehicle_one_way_tariff.updateMany({where:{vendor_id:vendorId,one_way_tariff_id:rowId,deleted:0},data:{deleted:1,status:0,updatedon:new Date()}});
    if(result.count!==1) throw new NotFoundException('Tariff not found');
    return {success:true};
  }
}
