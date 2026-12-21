import 'reflect-metadata';
import assert from 'node:assert/strict';
import test from 'node:test';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { UpdateGlobalSettingsDto } from '../src/modules/settings/global-settings/dto/update-global-settings.dto';
import { GlobalSettingsController } from '../src/modules/settings/global-settings/global-settings.controller';
import { GlobalSettingsService } from '../src/modules/settings/global-settings/global-settings.service';
const config = { transportDefault:{percentage:0,gstIncluded:false,gstPercentage:5},hotelRules:[],transportRules:[] };
function setup(){
  let row:any={global_settings_ID:1, dvi_service_margin_config:null};
  let writes=0;
  const service:any=Object.create(GlobalSettingsService.prototype);
  service.prisma={dvi_global_settings:{findFirst:async()=>row,update:async({data}:any)=>{writes++;row={...row,...data};return row;}}};
  service.getGlobalSettings=async()=>row;
  return {service,controller:new GlobalSettingsController(service),writes:()=>writes};
}
test('raw JSON survives whitelist and administrator-only writes',async()=>{
  const dto=plainToInstance(UpdateGlobalSettingsDto,{dvi_service_margin_config:config},{enableImplicitConversion:true});
  await validate(dto,{whitelist:true,skipMissingProperties:true});
  assert.deepEqual(dto.dvi_service_margin_config,config);
  const s=setup(); assert.throws(()=>s.controller.updateGlobalSettings(dto,{user:{roleID:4}}),/Only an administrator/); assert.throws(()=>s.controller.updateGlobalSettings(dto,{user:{roleID:1,isImpersonating:true}}),/Only an administrator/);
  const saved=await s.controller.updateGlobalSettings(dto,{user:{roleID:1}}); assert.deepEqual(saved.dvi_service_margin_config,config); assert.equal(s.writes(),1);
  await s.controller.updateGlobalSettings(dto,{user:{roleID:1}}); assert.equal(s.writes(),1);
});
test('invalid config rejected without database write',async()=>{
  const s=setup(); await assert.rejects(()=>s.service.updateGlobalSettings({dvi_service_margin_config:{...config,transportDefault:{...config.transportDefault,percentage:-1}}}),/Margin percentage/); assert.equal(s.writes(),0);
});
