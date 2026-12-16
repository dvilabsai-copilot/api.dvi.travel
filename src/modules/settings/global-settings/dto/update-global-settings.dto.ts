// FILE: src/modules/global-settings/dto/update-global-settings.dto.ts

import { PartialType } from "@nestjs/swagger";
import { Type } from "class-transformer";
import {
  Allow,
  ArrayNotEmpty,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  Max,
  Min,
  ValidateIf,
} from "class-validator";


export class UpdateGlobalSettingsDto {
  // Validated strictly by the service; preserve raw JSON for validation.
  @Allow()
  dvi_service_margin_config?: unknown;

  // Keep false as a JSON boolean when the global validation pipe enables coercion.
@Type(() => Object)
@ValidateIf((_dto, value) => value !== undefined)
@IsBoolean()
automatic_hotspot_ai_enabled?: boolean;

@Type(() => Object)
@ValidateIf((_dto, value) => value !== undefined)
@IsBoolean()
block_oyo_hotels?: boolean;

@IsOptional()
@IsArray()
@ArrayUnique()
@IsInt({ each: true })
@Min(1, { each: true })
houseboat_only_city_ids?: number[];

  // The application uses a global whitelist ValidationPipe. Keep every
  // legacy PHP setting explicitly allowed so the update payload is not
  // silently reduced to an empty object.
  @Allow()
  eligibile_country_code?: string | null;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  vsr_hotel_card_limit?: number;

  @Type(() => Number)
  @IsInt()
  @IsIn([0, 1])
  tbo_map_fallback_enabled?: number;

  @Type(() => Number)
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0)
  tbo_map_breakfast_rate?: number;

  @Type(() => Number)
  @IsInt()
  @IsIn([0, 1])
  hobse_search_enabled?: number;

  @Type(() => Number)
  @IsInt()
  @IsIn([0, 1])
  show_ep_hotels?: number;

  @Type(() => Number)
  @IsInt()
  @IsIn([0, 1])
  show_hobse_ep_hotels?: number;

  @Type(() => Number)
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0)
  tbo_map_dinner_rate_3_star?: number;

  @Type(() => Number)
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0)
  tbo_map_dinner_rate_4_star?: number;

  @Type(() => Number)
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0)
  tbo_map_dinner_rate_5_star?: number;

  @Type(() => Number)
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0)
  tbo_map_lunch_rate_3_star?: number;

  @Type(() => Number)
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0)
  tbo_map_lunch_rate_4_star?: number;

  @Type(() => Number)
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0)
  tbo_map_lunch_rate_5_star?: number;

  @Type(() => Number)
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0)
  hotel_blocked_cutoff_time?: number;

  @Type(() => Number)
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0)
  hotel_hold_no_block_before_hours?: number;

  @Type(() => Number)
  @IsInt()
  @Min(0)
  hotel_hold_min_lead_days?: number;

  @Type(() => Number)
  @IsInt()
  @Min(0)
  hotel_hold_short_lead_days?: number;

  @Type(() => Number)
  @IsInt()
  @Min(0)
  hotel_hold_medium_lead_days?: number;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  hotel_hold_long_lead_days?: number;

  @Type(() => Number)
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0)
  hotel_hold_short_duration_hours?: number;

  @Type(() => Number)
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0)
  hotel_hold_medium_duration_hours?: number;

  @Type(() => Number)
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0)
  hotel_hold_long_duration_hours?: number;

  @Type(() => Number)
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0.000001)
  hotel_hold_extended_duration_hours?: number;

  @Type(() => Number)
  @IsInt()
  @IsIn([0, 1])
  hotel_hold_reminders_enabled?: number;

  @Type(() => Number)
  @IsInt()
  @IsIn([0, 1])
  hotel_hold_reminder_email_enabled?: number;

  @Allow()
  hotel_hold_reminder_milestones?: string | null;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  hotel_hold_final_reminder_minutes?: number;

  @Type(() => Number)
  @IsInt()
  @Min(0)
  tbo_hold_lcd_buffer_days?: number;

  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(1440)
  hotel_choose_rate_reuse_minutes?: number;

  @Type(() => Number)
  @IsInt()
  @IsIn([0, 1])
  same_city_hotspot_rank_enabled?: number;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  same_city_hotspot_max_rank?: number;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  same_city_hotspot_base_increment?: number;

  @IsIn(["BALANCED"])
  same_city_hotspot_distribution_mode?: string;

  @Allow()
  extrabed_rate_percentage?: number;
  @Allow()
  childwithbed_rate_percentage?: number;
  @Allow()
  childnobed_rate_percentage?: number;

  @Type(() => Number)
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0)
  @Max(100)
  hotel_margin?: number;
  @Allow()
  hotel_margin_gst_type?: boolean;
  @Allow()
  hotel_margin_gst_percentage?: number;

  @Allow()
  itinerary_distance_limit?: number;
  @Allow()
  allowed_km_limit_per_day?: number;

  @Allow()
  itinerary_common_buffer_time?: string | null;
  @Allow()
  itinerary_travel_by_flight_buffer_time?: string | null;
  @Allow()
  itinerary_travel_by_train_buffer_time?: string | null;
  @Allow()
  itinerary_travel_by_road_buffer_time?: string | null;
  @Allow()
  itinerary_break_time?: string | null;

  @Allow()
  itinerary_hotel_start?: string | null;
  @Allow()
  itinerary_hotel_return?: string | null;
  @Allow()
  itinerary_additional_margin_percentage?: number;
  @Allow()
  itinerary_additional_margin_day_limit?: number;

  @Allow()
  custom_hotspot_or_activity?: string | null;
  @Allow()
  accommodation_return?: string | null;
  @Allow()
  vehicle_terms_condition?: string | null;

  @Allow()
  itinerary_local_speed_limit?: number;
  @Allow()
  itinerary_outstation_speed_limit?: number;

  @Allow()
  agent_referral_bonus_credit?: number;

  @Allow()
  hotel_terms_condition?: string | null;
  @Allow()
  hotel_voucher_terms_condition?: string | null;
  @Allow()
  vehicle_voucher_terms_condition?: string | null;

  @Allow()
  site_title?: string | null;

  @Allow()
  company_name?: string | null;
  @Allow()
  company_address?: string | null;
  @Allow()
  company_pincode?: string | null;
  @Allow()
  company_gstin_no?: string | null;
  @Allow()
  company_pan_no?: string | null;
  @Allow()
  company_contact_no?: string | null;
  @Allow()
  company_email_id?: string | null;
  @Allow()
  company_logo?: string | null;

  @Allow()
  hotel_hsn?: string | null;
  @Allow()
  vehicle_hsn?: string | null;
  @Allow()
  service_component_hsn?: string | null;

  @Allow()
  site_seeing_restriction_km_limit?: number;

  @Allow()
  youtube_link?: string | null;
  @Allow()
  facebook_link?: string | null;
  @Allow()
  instagram_link?: string | null;
  @Allow()
  linkedin_link?: string | null;

  @Allow()
  cc_email_id?: string | null;
  @Allow()
  default_hotel_voucher_email_id?: string | null;
  @Allow()
  default_vehicle_voucher_email_id?: string | null;
  @Allow()
  default_accounts_email_id?: string | null;

  @Allow()
  company_cin?: string | null;
  @Allow()
  bank_acc_holder_name?: string | null;
  @Allow()
  bank_acc_no?: string | null;
  @Allow()
  bank_ifsc_code?: string | null;
  @Allow()
  bank_name?: string | null;
  @Allow()
  branch_name?: string | null;
}

export class CreateExtraMarginRuleDto {
  @IsArray()
  @ArrayNotEmpty()
  @ArrayUnique()
  @Type(() => Number)
  @IsInt({ each: true })
  @Min(1, { each: true })
  vendor_ids!: number[];

  @Type(() => Number)
  @IsInt()
  @Min(1)
  min_nights!: number;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  max_nights!: number;

  @IsIn([
    "percentage",
    "fixed_amount",
  ])
  adjustment_type!:
    | "percentage"
    | "fixed_amount";

  @Type(() => Number)
  @IsNumber({
    allowNaN: false,
    allowInfinity: false,
  })
  @Min(0)
  adjustment_value!: number;

  @IsIn(["add", "override"])
  application_mode!: "add" | "override";

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  priority?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(1)
  status?: number;
}

export class UpdateExtraMarginRuleDto extends PartialType(
  CreateExtraMarginRuleDto,
) {}
