// FILE: src/modules/global-settings/global-settings.controller.ts

import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  ForbiddenException,
  Body,
  Query,
  Param,
  ParseIntPipe,
  Req,
} from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiTags } from "@nestjs/swagger";
import { GlobalSettingsService } from "./global-settings.service";
import {
  CreateExtraMarginRuleDto,
  UpdateExtraMarginRuleDto,
  UpdateGlobalSettingsDto,
} from "./dto/update-global-settings.dto";
import { StateConfigUpdateDto } from "./dto/state-config.dto";
import { getRoleId, SystemRole } from "../../auth/constants/system-role.constants";

@ApiTags("global-settings")
@ApiBearerAuth()
@Controller("global-settings")
export class GlobalSettingsController {
  constructor(private readonly service: GlobalSettingsService) {}

 /**
   * GET /global-settings
   * Returns the single global settings row (like global_settings.php initial load).
 */
  @Get()
  getGlobalSettings() {
    return this.service.getGlobalSettings();
  }

 /**
   * PUT /global-settings
   * Body = all fields from the React GlobalSettings form.
   * Mirrors __ajax_manage_global_setting.php for saving config.
 */
@Put()
updateGlobalSettings(
  @Body() dto: UpdateGlobalSettingsDto,
  @Req() req: { user?: { roleID?: number; role?: number; isImpersonating?: boolean } },
) {
  if (
    dto.automatic_hotspot_ai_enabled !== undefined &&
    (
      getRoleId(req.user) !== SystemRole.ADMIN ||
      req.user?.isImpersonating
    )
  ) {
    throw new ForbiddenException(
      "Only an administrator can change automatic hotspot AI improvement."
    );
  }

  if (
    dto.block_oyo_hotels !== undefined &&
    (
      getRoleId(req.user) !== SystemRole.ADMIN ||
      req.user?.isImpersonating
    )
  ) {
    throw new ForbiddenException(
      "Only an administrator can change OYO hotel blocking."
    );
  }

  if (dto.dvi_service_margin_config !== undefined &&
      (getRoleId(req.user) !== SystemRole.ADMIN || req.user?.isImpersonating)) {
    throw new ForbiddenException("Only an administrator can change date-wise DVI margin configuration.");
  }

  return this.service.updateGlobalSettings(dto);
}

 /**
   * GET /global-settings/state-config?stateId=XX
   * Fetches on-ground & escalation numbers for a given state.
   * Mirrors __ajax_fetch_state_config.php.
 */
  @Get("state-config")
  getStateConfig(
    @Query("stateId", ParseIntPipe) stateId: number,
  ) {
    return this.service.getStateConfig(stateId);
  }

 /**
   * PUT /global-settings/state-config
   * Body: { stateId, vehicleOngroundSupportNumber?, vehicleEscalationCallNumber? }
   * Mirrors __ajax_manage_global_setting.php (state config update branch).
 */
  @Put("state-config")
  updateStateConfig(
    @Body() dto: StateConfigUpdateDto,
  ) {
    return this.service.updateStateConfig(dto);
  }

 /**
   * GET /global-settings/states?countryId=101
   * Convenience endpoint for Global Settings screen to populate State dropdown.
   * If countryId is missing/invalid, service will default to India (country_id = 101).
 */
  @Get("states")
  listStates(@Query("countryId") countryId?: string) {
    const cid = countryId ? parseInt(countryId, 10) : undefined;
    const normalized =
      cid !== undefined && !Number.isNaN(cid) ? cid : undefined;

    return this.service.listStatesByCountry(normalized);
  }

@Get("countries")
listCountries() {
  return this.service.listCountries();
}

@Get("extra-margin-vendors")
listExtraMarginVendors() {
  return this.service.listExtraMarginVendors();
}

@Get("extra-margin-rules")
listExtraMarginRules() {
  return this.service.listExtraMarginRules();
}

  @Post("extra-margin-rules")
  createExtraMarginRule(
    @Body() dto: CreateExtraMarginRuleDto,
  ) {
    return this.service.createExtraMarginRule(dto);
  }

  @Put("extra-margin-rules/:id")
  updateExtraMarginRule(
    @Param("id", ParseIntPipe) id: number,
    @Body() dto: UpdateExtraMarginRuleDto,
  ) {
    return this.service.updateExtraMarginRule(id, dto);
  }

  @Delete("extra-margin-rules/:id")
  deleteExtraMarginRule(
    @Param("id", ParseIntPipe) id: number,
  ) {
    return this.service.deleteExtraMarginRule(id);
  }
}

