import { IsArray, IsOptional, IsString, IsNumber, Matches, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';

export class VehicleEligibilityRouteDto {
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  date!: string;

  @IsString()
  source!: string;

  @IsString()
  destination!: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  via?: string[];
}

/**
 * DTO for requesting eligible vehicle types
 * Mirrors PHP parameters: itinerary_plan_ID, source_location[], next_visiting_location[]
 */
export class EligibleVehicleTypesDto {
 /**
   * Itinerary Plan ID (optional)
   * If provided, also return selectedVehicleIds from dvi_itinerary_plan_vehicle_details
 */
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  itineraryPlanId?: string | number;

 /**
   * Source locations (e.g., ["Chennai Domestic Airport"])
   * Array of location names
 */
  @IsArray()
  @IsString({ each: true })
  sourceLocation: string[];

 /**
   * Next visiting locations (e.g., ["Pondicherry"])
   * Array of location names
 */
  @IsArray()
  @IsString({ each: true })
  nextVisitingLocation: string[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => VehicleEligibilityRouteDto)
  routes?: VehicleEligibilityRouteDto[];
}

/**
 * Response DTO for eligible vehicle types
 */
export class EligibleVehicleTypesResponseDto {
 /**
   * List of eligible vehicle types
 */
  vehicleTypes: Array<{
  id: string;
  label: string;
  capacity?: number;
  calculatedCost?: number | null;
}>;

 /**
   * Selected vehicle IDs for the itinerary plan (if itineraryPlanId was provided)
 */
  selectedVehicleIds: string[];
}
