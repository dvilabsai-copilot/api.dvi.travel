// FILE: src/modules/hotspots/dto/hotspot-update.dto.ts

import { OmitType, PartialType } from '@nestjs/mapped-types';
import { HotspotCreateDto, ParkingChargeDto } from './hotspot-create.dto';
import { IsArray, IsInt, IsObject, IsOptional, Min, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';

// Update = partial create + optional id (since your save uses body.id)
export class HotspotUpdateDto extends PartialType(HotspotCreateDto) {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1)
 id?: number; // hotspot_ID
}

export class HotspotFormPatchDto extends OmitType(HotspotUpdateDto, [
  'id', 'status', 'deleted', 'gallery', 'operatingHours', 'parkingCharges',
] as const) {
  @IsOptional() @IsObject()
  openingHours?: Record<string, unknown>;

  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => ParkingChargeDto)
  parkingCharges?: ParkingChargeDto[];
}
