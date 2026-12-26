// FILE: src/modules/staff/staff.service.ts

import { Injectable, BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma.service';
import * as bcrypt from 'bcrypt';
import { LegacyPermissionRole, SystemRole } from '../auth/constants/system-role.constants';

type Tx = Prisma.TransactionClient;
const operationRoleOption = { id: SystemRole.OPERATION, label: 'Operation' };

/** --------- Strong output types --------- */
export interface StaffLogin {
  userId: number;
  userEmail: string;
  lastLoggedOn: Date | null;
  status: number;
}

export interface StaffView {
  staffId: number;
  agentId: number;
  staffName: string;
  staffMobile: string;
  staffEmail: string;
  roleId: number;
  status: number;
  deleted: number;
  createdOn: Date | null;
  updatedOn: Date | null;
  login: StaffLogin | null;
 /** Enriched from dvi_rolemenu.role_name */
  roleName?: string;
 /** Enriched from dvi_agent.agent_name + agent_lastname */
  agentName?: string;
}

@Injectable()
export class StaffService {
  constructor(private readonly prisma: PrismaService) {}

 /** Map DB row API shape (supports optional roleName/agentName passthrough) */
  private mapStaff(row: any): StaffView {
    if (!row) {
      return {
        staffId: 0,
        agentId: 0,
        staffName: '',
        staffMobile: '',
        staffEmail: '',
        roleId: 0,
        status: 0,
        deleted: 0,
        createdOn: null,
        updatedOn: null,
        login: null,
        roleName: undefined,
        agentName: undefined,
      };
    }

    const login: StaffLogin | null = row.login
      ? {
          userId: Number(row.login.userID),
          userEmail: row.login.useremail,
          lastLoggedOn: row.login.last_loggedon ?? null,
          status: Number(row.login.status ?? 0),
        }
      : null;

    const roleId = Number(row.roleID ?? row.roleId ?? 0);
    return {
      staffId: Number(row.staff_id ?? row.staffId ?? 0),
      agentId: Number(row.agent_id ?? row.agentId ?? 0),
      staffName: row.staff_name ?? row.staffName ?? '',
      staffMobile: row.staff_mobile ?? row.staffMobile ?? '',
      staffEmail: row.staff_email ?? row.staffEmail ?? '',
      roleId,
      status: Number(row.status ?? 0),
      deleted: Number(row.deleted ?? 0),
      createdOn: row.createdon ?? row.createdOn ?? null,
      updatedOn: row.updatedon ?? row.updatedOn ?? null,
      login,
      roleName: roleId === SystemRole.OPERATION ? operationRoleOption.label : row.roleName ?? row.role_name ?? undefined,
      agentName: row.agentName ?? row.agent_name ?? undefined,
    };
  }

 /** Batch: roleId[] -> Map(roleId -> role_name) */
  private async getRoleMap(roleIds: number[]): Promise<Map<number, string>> {
    const ids = Array.from(
      new Set(roleIds.filter((x) => typeof x === 'number' && !Number.isNaN(x))),
    );
    if (ids.length === 0) return new Map<number, string>();

    const roles = await this.prisma.dvi_rolemenu.findMany({
      where: { role_ID: { in: ids } },
      select: { role_ID: true, role_name: true },
    });

    return new Map<number, string>(roles.map((r) => [Number(r.role_ID), String(r.role_name)]));
  }

 /** Single: roleId -> role_name */
  private async getRoleName(roleId?: number): Promise<string | undefined> {
    if (typeof roleId !== 'number' || Number.isNaN(roleId)) return undefined;
    const role = await this.prisma.dvi_rolemenu.findFirst({
      where: { role_ID: roleId },
      select: { role_name: true },
    });
    return role?.role_name ?? undefined;
  }

 /** Batch: agentIds -> Map(agentId -> "First Last") using dvi_agent */
  private async getAgentMap(agentIds: number[]): Promise<Map<number, string>> {
    const ids = Array.from(new Set(agentIds.filter((x) => typeof x === 'number' && !Number.isNaN(x))));
    if (!ids.length) return new Map<number, string>();

    const agents = await this.prisma.dvi_agent.findMany({
      where: { agent_ID: { in: ids }, deleted: 0 as any },
      select: { agent_ID: true, agent_name: true, agent_lastname: true },
    });

    const m = new Map<number, string>();
    for (const a of agents) {
      const full = [a.agent_name, a.agent_lastname].filter(Boolean).join(' ').trim();
      m.set(Number(a.agent_ID), full || `Agent ${a.agent_ID}`);
    }
    return m;
  }

 /** Single: agentId -> "First Last" */
  private async getAgentFullName(agentId?: number): Promise<string | undefined> {
    if (typeof agentId !== 'number' || Number.isNaN(agentId)) return undefined;
    const a = await this.prisma.dvi_agent.findFirst({
      where: { agent_ID: agentId, deleted: 0 as any },
      select: { agent_name: true, agent_lastname: true },
    });
    if (!a) return undefined;
    const full = [a.agent_name, a.agent_lastname].filter(Boolean).join(' ').trim();
    return full || undefined;
  }

  async getManagedAgentIds(staffId: number): Promise<number[]> {
    const agents = await this.prisma.dvi_agent.findMany({
      where: { travel_expert_id: staffId, deleted: 0 },
      select: { agent_ID: true },
    });
    return agents.map((a) => Number(a.agent_ID));
  }

  async list(params: {
    agentId?: number;
    agentIds?: number[];
    search?: string;
    status?: number;
    page: number;
    pageSize: number;
  }): Promise<{ total: number; page: number; pageSize: number; data: StaffView[] }> {
    const { agentId, agentIds, search, status, page, pageSize } = params;

    const where: Prisma.dvi_staff_detailsWhereInput = {
      deleted: 0,
      ...(typeof agentId === 'number' ? { agent_id: agentId } : {}),
      ...(agentIds && agentIds.length > 0 ? { agent_id: { in: agentIds } } : {}),
      ...(typeof status === 'number' ? { status } : {}),
      ...(search
        ? {
            OR: [
              { staff_name: { contains: search } },
              { staff_email: { contains: search } },
              { staff_mobile: { contains: search } },
            ],
          }
        : {}),
    };

    const [total, rows]: [number, any[]] = await this.prisma.$transaction([
      this.prisma.dvi_staff_details.count({ where }),
      this.prisma.dvi_staff_details.findMany({
        where,
        orderBy: { staff_id: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
    ]);

 // Attach one login record per staff (if present)
    const staffIds = rows.map((r) => Number(r.staff_id));
    const logins = staffIds.length
      ? await this.prisma.dvi_users.findMany({
          where: { deleted: 0, staff_id: { in: staffIds } },
          select: { userID: true, staff_id: true, useremail: true, last_loggedon: true, status: true },
        })
      : [];

    const loginByStaffId = new Map<number, any>();
    logins.forEach((l) => {
      const sid = Number(l.staff_id);
      if (!loginByStaffId.has(sid)) loginByStaffId.set(sid, l);
    });

 // Batch fetch role names & agent names for all rows
    const roleIds = rows.map((r) => Number(r.roleID)).filter((x) => !Number.isNaN(x));
    const roleMap = await this.getRoleMap(roleIds);

    const rowAgentIds = rows.map((r) => Number(r.agent_id)).filter((x) => !Number.isNaN(x));
    const agentMap = await this.getAgentMap(rowAgentIds);

    const data: StaffView[] = rows.map((r) =>
      this.mapStaff({
        ...r,
        login: loginByStaffId.get(Number(r.staff_id)) || null,
        roleName: roleMap.get(Number(r.roleID)),
        agentName: agentMap.get(Number(r.agent_id)),
      }),
    );

    return { total, page, pageSize, data };
  }

  async getOne(staffId: number): Promise<StaffView> {
    const row = await this.prisma.dvi_staff_details.findFirst({
      where: { staff_id: staffId, deleted: 0 },
    });
    if (!row) throw new NotFoundException('Staff not found');

    const [login, roleName, agentName] = await Promise.all([
      this.prisma.dvi_users.findFirst({
        where: { deleted: 0, staff_id: staffId },
        select: { userID: true, useremail: true, last_loggedon: true, status: true },
      }),
      this.getRoleName(Number(row.roleID)),
      this.getAgentFullName(Number(row.agent_id)),
    ]);

    return this.mapStaff({ ...row, login, roleName, agentName });
  }

  async preview(staffId: number): Promise<{
    staff: StaffView;
    loginSummary: { email: string; lastLoggedOn: Date | null } | null;
    stats: Record<string, unknown>;
  }> {
    const staff: StaffView = await this.getOne(staffId);

 // Extend with more stats once branches/vehicles tables are added
    const otherStats = {
 // example: branchCount: await this.prisma.dvi_staff_branches.count({ where: { staff_id: staffId, deleted: 0 } })
    };

    return {
      staff,
      loginSummary: staff.login
        ? { email: staff.login.userEmail, lastLoggedOn: staff.login.lastLoggedOn }
        : null,
      stats: otherStats,
    };
  }

  private async assertUniqueEmailMobile(
    agentId: number,
    staffEmail?: string,
    staffMobile?: string,
    ignoreStaffId?: number,
    db: Tx = this.prisma,
  ) {
    if (!staffEmail && !staffMobile) return;
    const dup = await db.dvi_staff_details.findFirst({
      where: {
        deleted: 0,
        agent_id: agentId,
        OR: [
          ...(staffEmail ? [{ staff_email: staffEmail }] as Prisma.dvi_staff_detailsWhereInput[] : []),
          ...(staffMobile ? [{ staff_mobile: staffMobile }] as Prisma.dvi_staff_detailsWhereInput[] : []),
        ],
        ...(ignoreStaffId ? { staff_id: { not: ignoreStaffId } } : {}),
      },
      select: { staff_id: true, staff_email: true, staff_mobile: true },
    });
    if (dup) {
      if (staffEmail && dup.staff_email === staffEmail) throw new BadRequestException('Staff email already exists');
      if (staffMobile && dup.staff_mobile === staffMobile) throw new BadRequestException('Staff mobile already exists');
    }
  }

   async checkDuplicate(
    agentId: number,
    staffEmail?: string,
    staffMobile?: string,
    ignoreStaffId?: number,
  ): Promise<{ emailExists: boolean; mobileExists: boolean }> {
    let emailExists = false;
    let mobileExists = false;

    if (staffEmail) {
      const staffEmailDup = await this.prisma.dvi_staff_details.findFirst({
        where: {
          deleted: 0,
          agent_id: agentId,
          staff_email: staffEmail,
          ...(ignoreStaffId ? { staff_id: { not: ignoreStaffId } } : {}),
        },
        select: { staff_id: true },
      });

      const loginEmailDup = await this.prisma.dvi_users.findFirst({
        where: {
          deleted: 0,
          useremail: staffEmail,
          ...(ignoreStaffId ? { staff_id: { not: ignoreStaffId } } : {}),
        },
        select: { userID: true },
      });

      emailExists = Boolean(staffEmailDup || loginEmailDup);
    }

    if (staffMobile) {
      const staffMobileDup = await this.prisma.dvi_staff_details.findFirst({
        where: {
          deleted: 0,
          agent_id: agentId,
          staff_mobile: staffMobile,
          ...(ignoreStaffId ? { staff_id: { not: ignoreStaffId } } : {}),
        },
        select: { staff_id: true },
      });

      mobileExists = Boolean(staffMobileDup);
    }

    return { emailExists, mobileExists };
  }

  private async assertUniqueLoginEmail(loginEmail: string, ignoreUserId?: bigint, db: Tx = this.prisma) {
    if (!loginEmail) return;
    const dup = await db.dvi_users.findFirst({
      where: {
        deleted: 0,
        useremail: loginEmail,
        ...(ignoreUserId ? { userID: { not: ignoreUserId } } : {}),
      },
      select: { userID: true },
    });
    if (dup) throw new BadRequestException('Login email already exists');
  }
  async create(input: {
  agentId: number;
  staffName: string;
  staffMobile: string;
  staffEmail: string;
  roleId: number;
  status?: number;
  loginEmail?: string;
  password?: string;
  createdBy?: number;
}): Promise<StaffView> {
  const {
    agentId,
    staffName,
    staffMobile,
    staffEmail,
    roleId,
    status = 1,
    loginEmail,
    password,
    createdBy = 1,
  } = input;

  if (roleId === SystemRole.OPERATION && (agentId !== 0 || !loginEmail || !password)) {
    throw new BadRequestException('Operation staff must have an internal staff login');
  }

  await this.assertUniqueEmailMobile(agentId, staffEmail, staffMobile);

  if (loginEmail || password) {
    if (!loginEmail) throw new BadRequestException('loginEmail required when creating a login');
    if (!password) throw new BadRequestException('password required when creating a login');
    await this.assertUniqueLoginEmail(loginEmail);
  }

  const now = new Date();

  const { staff, login } = await this.prisma.$transaction(async (tx: Tx) => {
 // Do NOT set updatedon here (omit the field) so it becomes NULL
    const staff = await tx.dvi_staff_details.create({
      data: {
        agent_id: agentId,
        staff_name: staffName,
        staff_mobile: staffMobile,
        staff_email: staffEmail,
        roleID: roleId,
        status,
        deleted: 0,
        createdby: createdBy || 1,
        createdon: now as any,
 // updatedon: null removed to satisfy TS and let DB store NULL
      },
    });

    let login: any = null;
    if (loginEmail && password) {
      const hash = await bcrypt.hash(password, 10);
 // Same: omit updatedon on create so its NULL
      login = await tx.dvi_users.create({
        data: {
          staff_id: staff.staff_id,
          agent_id: agentId,
          useremail: loginEmail,
          password: hash,
          roleID: roleId,
          status,
          deleted: 0,
          createdby: BigInt(createdBy || 1),
          createdon: now as any,
 // updatedon: null removed
        },
      });
    }

    return { staff, login };
  });

  const [roleName, agentName] = await Promise.all([
    this.getRoleName(Number(staff.roleID)),
    this.getAgentFullName(Number(staff.agent_id)),
  ]);
  return this.mapStaff({ ...staff, login, roleName, agentName });
}

  async update(
    staffId: number,
    actorRole: number,
    input: {
      agentId?: number;
      staffName?: string;
      staffMobile?: string;
      staffEmail?: string;
      roleId?: number;
      status?: number;
      loginEmail?: string;
      password?: string;
      updatedBy?: number;
    },
  ): Promise<StaffView> {
    const normalizeEmail = (email?: string | null) => (email ?? '').trim().toLowerCase();
    const now = new Date();
    const { staff: updated, login: loginOut } = await this.prisma.$transaction(async (tx: Tx) => {
      const existing = await tx.dvi_staff_details.findFirst({
        where: { staff_id: staffId, deleted: 0 },
      });
      if (!existing) throw new NotFoundException('Staff not found');

      const agentId = input.agentId ?? existing.agent_id;
      const staffEmail = input.staffEmail ?? existing.staff_email ?? '';
      const staffMobile = input.staffMobile ?? existing.staff_mobile ?? '';
      const staffName = input.staffName ?? existing.staff_name;
      const roleId = input.roleId ?? existing.roleID;
      const status = typeof input.status === 'number' ? input.status : existing.status;
      const operationAccount = roleId === SystemRole.OPERATION || existing.roleID === SystemRole.OPERATION;
      if (operationAccount && actorRole !== SystemRole.ADMIN) {
        throw new ForbiddenException('Only Super Admin can manage Operation staff');
      }
      if (roleId === SystemRole.OPERATION && agentId !== 0) {
        throw new BadRequestException('Operation staff must have an internal staff login');
      }
      await this.assertUniqueEmailMobile(agentId, staffEmail, staffMobile, staffId, tx);

      const linked = await tx.dvi_users.findMany({
        where: { staff_id: staffId, deleted: 0 },
        select: { userID: true, useremail: true, agent_id: true, roleID: true, status: true },
      });
      const storedEmail = normalizeEmail(existing.staff_email);
      let login = linked[0];
      if (linked.length > 1) {
        // A legacy duplicate staff mapping must never choose a credential by row order
        // or by an email supplied in the request. Only the persisted identity qualifies.
        const matching = linked.filter(row => storedEmail && normalizeEmail(row.useremail) === storedEmail);
        if (matching.length !== 1) {
          throw new BadRequestException('Conflicting staff login records. Contact Admin to verify account ownership.');
        }
        login = matching[0];
        // Permit only a password reset for the uniquely matched, unchanged identity.
        // Access/identity edits require the conflicting mapping to be reconciled first.
        if (!input.password || agentId !== existing.agent_id || roleId !== existing.roleID ||
            status !== existing.status || normalizeEmail(staffEmail) !== storedEmail ||
            staffMobile !== (existing.staff_mobile ?? '') || staffName !== existing.staff_name ||
            (input.loginEmail !== undefined && normalizeEmail(input.loginEmail) !== storedEmail) ||
            login.agent_id !== existing.agent_id || login.roleID !== existing.roleID || login.status !== existing.status) {
          throw new BadRequestException('Conflicting staff login records. Only a password reset for the matching account is allowed until Admin resolves the mapping.');
        }
      }
      // A single mismatched linked login is not enough evidence for a password reset
      // using the staff contact email. Do not silently rename or reset that account.
      if (linked.length === 1 && input.password && storedEmail &&
          normalizeEmail(login.useremail) !== storedEmail) {
        throw new BadRequestException('Staff and login email do not match. Contact Admin to verify account ownership.');
      }

      const wantsLogin = Boolean(input.loginEmail || input.password);
      if (roleId === SystemRole.OPERATION && !login && !wantsLogin) {
        throw new BadRequestException('Operation staff must have an internal staff login');
      }
      const emailChanged = Boolean(login && input.loginEmail !== undefined &&
        normalizeEmail(input.loginEmail) !== normalizeEmail(login.useremail));
      if (!login && wantsLogin) {
        if (!input.loginEmail || !input.password) {
          throw new BadRequestException('Both loginEmail and password are required to create a login');
        }
        await this.assertUniqueLoginEmail(input.loginEmail.trim(), undefined, tx);
      } else if (login && (emailChanged || input.password)) {
        // Reject a genuine duplicate even during a reset of an unchanged email.
        await this.assertUniqueLoginEmail(emailChanged ? input.loginEmail!.trim() : (login.useremail ?? ''), login.userID, tx);
      }
      const hash = input.password ? await bcrypt.hash(input.password, 10) : undefined;
      const staff = await tx.dvi_staff_details.update({
        where: { staff_id: staffId },
        data: { agent_id: agentId, staff_name: staffName, staff_mobile: staffMobile,
          staff_email: staffEmail, roleID: roleId, status, updatedon: now },
      });
      const loginSelect = { userID: true, useremail: true, last_loggedon: true, status: true } as const;
      let savedLogin = null;
      if (login) {
        const agentStaffLogin =
          existing.agent_id > 0 &&
          login.agent_id === existing.agent_id &&
          login.roleID === SystemRole.STAFF &&
          existing.roleID === LegacyPermissionRole.STAFF;
        // The legacy Staff permission ID is also the application Travel Expert role ID.
        const loginRoleId = agentStaffLogin && roleId === LegacyPermissionRole.STAFF
          ? SystemRole.STAFF
          : staff.roleID;
        const invalidateSession =
          (operationAccount && (roleId !== existing.roleID || status !== existing.status || Boolean(hash))) ||
          (agentStaffLogin && (loginRoleId !== login.roleID || agentId !== login.agent_id ||
            status !== login.status || emailChanged || Boolean(hash)));
        // Update the resolved user only. Never synchronize all rows sharing staff_id.
        savedLogin = await tx.dvi_users.update({
          where: { userID: login.userID },
          data: { agent_id: agentId, roleID: loginRoleId, status: staff.status,
            ...(emailChanged ? { useremail: input.loginEmail!.trim() } : {}),
            ...(hash ? { password: hash } : {}),
            ...(invalidateSession ? { login_session_version: { increment: 1 } } : {}),
            updatedon: now },
          select: loginSelect,
        });
      } else if (wantsLogin) {
        savedLogin = await tx.dvi_users.create({
          data: { staff_id: staffId, agent_id: agentId, useremail: input.loginEmail!.trim(),
            password: hash!, roleID: staff.roleID, status: staff.status, deleted: 0,
            createdby: BigInt(input.updatedBy ?? 1), createdon: now, updatedon: now },
          select: loginSelect,
        });
      }
      return { staff, login: savedLogin };
    });
    const [roleName, agentName] = await Promise.all([
      this.getRoleName(Number(updated.roleID)),
      this.getAgentFullName(Number(updated.agent_id)),
    ]);
    return this.mapStaff({ ...updated, login: loginOut, roleName, agentName });
  }

  async softDelete(staffId: number, actorRole: number): Promise<{ success: true }> {
    const existing = await this.prisma.dvi_staff_details.findFirst({
      where: { staff_id: staffId, deleted: 0 },
    });
    if (!existing) throw new NotFoundException('Staff not found');
    if (existing.roleID === SystemRole.OPERATION && actorRole !== SystemRole.ADMIN) {
      throw new ForbiddenException('Only Super Admin can manage Operation staff');
    }

    const now = new Date() as any;

    await this.prisma.$transaction([
      this.prisma.dvi_staff_details.update({
        where: { staff_id: staffId },
        data: { deleted: 1, status: 0, updatedon: now },
      }),
      this.prisma.dvi_users.updateMany({
        where: { staff_id: staffId, deleted: 0 },
        data: { deleted: 1, status: 0, updatedon: now },
      }),
    ]);

    return { success: true };
  }

 /** For dynamic Role dropdown */
  async listRoleOptions(): Promise<Array<{ id: number; label: string }>> {
    const rows = await this.prisma.dvi_rolemenu.findMany({
 where: { deleted: 0 }, // relax/remove if you don't have this column
      select: { role_ID: true, role_name: true },
      orderBy: { role_name: 'asc' },
    });
    return [
      ...rows.map((r) => ({ id: Number(r.role_ID), label: String(r.role_name) })),
      operationRoleOption,
    ].sort((left, right) => left.label.localeCompare(right.label));
  }
}
