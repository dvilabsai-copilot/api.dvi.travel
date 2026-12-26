// FILE: src/modules/staff/staff.controller.ts
import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Query,
  UseGuards,
  Req,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { StaffService } from './staff.service';
import { JwtAuthGuard } from '../../auth/jwt-auth.guard';
import { AllowOperation } from '../../auth/roles.decorator';
import { getRoleId, LegacyPermissionRole, SystemRole } from '../auth/constants/system-role.constants';

@ApiTags('staff')
@ApiBearerAuth()
@Controller('staff')
export class StaffController {
  constructor(private readonly staffService: StaffService) {}

  private assertStaffManagementAccess(user: any) {
    if (
      getRoleId(user) === SystemRole.STAFF &&
      Number(user?.permissionRoleId) === LegacyPermissionRole.STAFF &&
      Number(user?.agentId ?? user?.agent_id) > 0
    ) {
      throw new ForbiddenException('Agent staff cannot manage staff accounts');
    }
  }

 // LIST (kept first)
  @UseGuards(JwtAuthGuard)
  @Get()
  async list(
    @Req() req: any,
    @Query('agentId') agentId?: string,
    @Query('search') search?: string,
    @Query('status') status?: string,
    @Query('page') page = '1',
    @Query('pageSize') pageSize = '50',
  ) {
    const user = req.user;
    let finalAgentId = agentId ? Number(agentId) : undefined;
    let agentIds: number[] | undefined = undefined;

 // Role 4 is Agent
    if (user.role === 4) {
      finalAgentId = Number(user.agentId);
    } else if (user.role === 6) {
 // Accounts role - see everything
    } else if (user.role === 3 || user.role === 8 || (user.staffId && user.staffId > 0)) {
 // Travel Expert logic: get agents managed by this staff
      const managedAgents = await this.staffService.getManagedAgentIds(Number(user.staffId));
      if (managedAgents.length > 0) {
        agentIds = managedAgents;
      } else {
        agentIds = [-1];
      }
    }

    return this.staffService.list({
      agentId: finalAgentId,
      agentIds: agentIds,
      search: search || undefined,
      status: status !== undefined ? Number(status) : undefined,
      page: Number(page) || 1,
      pageSize: Number(pageSize) || 50,
    });
  }

  // STATIC ROUTE MUST COME BEFORE :id 
  @UseGuards(JwtAuthGuard)
  @Get('roles')
  async listRoleOptions(@Req() req: any) {
    if (Number(req.user?.role ?? req.user?.roleID ?? 0) !== 1) {
      throw new ForbiddenException('Only Super Admin can choose staff roles');
    }

    return this.staffService.listRoleOptions(); 
  }

  @UseGuards(JwtAuthGuard)
  @Get('check-duplicate')
  async checkDuplicate(
    @Req() req: any,
    @Query('email') email?: string,
    @Query('mobile') mobile?: string,
    @Query('ignoreStaffId') ignoreStaffId?: string,
  ) {
    const user = req.user;

    let finalAgentId = 0;

    if (user.role === 4) {
      finalAgentId = Number(user.agentId);
    }

    return this.staffService.checkDuplicate(
      finalAgentId,
      email?.trim(),
      mobile?.trim(),
      ignoreStaffId ? Number(ignoreStaffId) : undefined,
    );
  }
 
 // GET ONE 
  @AllowOperation()
  @Get(':id') 
  async getOne(@Param('id', new ParseIntPipe()) id: number, @Req() req: any) {
    if (Number(req.user?.roleID ?? req.user?.role) === SystemRole.OPERATION &&
        id !== Number(req.user?.staffId ?? req.user?.staff_id)) {
      throw new ForbiddenException('Operation staff can view only their own profile');
    }
    return this.staffService.getOne(id); 
  }

 // PREVIEW (if you have it; still after :id static roles)
  @Get(':id/preview')
  async preview(@Param('id', new ParseIntPipe()) id: number) {
    return this.staffService.preview(id);
  }

 // CREATE
  @UseGuards(JwtAuthGuard)
  @Post()
  async create(@Req() req: any, @Body() body: any) {
    const user = req.user;
    this.assertStaffManagementAccess(user);
    const userRole = Number(user.role ?? user.roleID ?? 0);
    const requestedRole = Number(body.roleId ?? 0);
    let finalAgentId = Number(body.agentId ?? 0);

    if (requestedRole === SystemRole.OPERATION && userRole !== SystemRole.ADMIN) {
      throw new ForbiddenException('Only Super Admin can assign the Operation role');
    }

 // Agents may create staff only for their own agent account.
    if (userRole === SystemRole.AGENT) {
      finalAgentId = Number(user.agentId);
    }

    return this.staffService.create({
      agentId: finalAgentId,
      staffName: body.staffName,
      staffMobile: body.staffMobile,
      staffEmail: body.staffEmail,
      // A staff login must remain a staff login.  Using the Agent role here
      // gives the new account access to the parent agent's profile endpoints.
      roleId: userRole === SystemRole.AGENT
        ? SystemRole.STAFF
        : requestedRole,
      status: Number(body.status ?? 1),
      loginEmail: body.loginEmail,
      password: body.password,
      createdBy: Number(user.userId),
    });
  }

 // UPDATE
  @UseGuards(JwtAuthGuard)
  @Put(':id')
  async update(@Req() req: any, @Param('id', new ParseIntPipe()) id: number, @Body() body: any) {
    const user = req.user;
    this.assertStaffManagementAccess(user);
    let finalAgentId = body.agentId !== undefined ? Number(body.agentId) : undefined;

    if (user.role === 2 || user.role === 6) {
      finalAgentId = Number(user.agentId);
    }

    return this.staffService.update(id, Number(user.role ?? user.roleID ?? 0), {
      agentId: finalAgentId,
      staffName: body.staffName,
      staffMobile: body.staffMobile,
      staffEmail: body.staffEmail,
      roleId: body.roleId !== undefined ? Number(body.roleId) : undefined,
      status: body.status !== undefined ? Number(body.status) : undefined,
      loginEmail: body.loginEmail,
      password: body.password,
      updatedBy: Number(user.userId),
    });
  }

 // DELETE (soft)
  @Delete(':id')
  async softDelete(@Req() req: any, @Param('id', new ParseIntPipe()) id: number) {
    this.assertStaffManagementAccess(req.user);
    return this.staffService.softDelete(id, Number(req.user?.role ?? req.user?.roleID ?? 0));
  }
}
