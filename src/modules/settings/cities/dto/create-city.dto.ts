import {
  IsInt,
  IsNotEmpty,
  IsString,
  Min,
  IsBoolean,
  IsOptional,
} from "class-validator";
import { Type } from "class-transformer";

export class CreateCityDto {
  @IsNotEmpty()
  @IsString()
  city_name!: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  state_id!: number;

  @IsOptional()
  @IsBoolean()
  is_hill_station?: boolean;
}
