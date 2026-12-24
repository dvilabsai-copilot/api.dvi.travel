// FILE: src/modules/agent/agent.service.ts
import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { isAgentMappingQuarantined } from '../auth/agent-mapping.policy';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../../prisma.service';
import { getRoleId, SystemRole } from '../auth/constants/system-role.constants';
import { ListAgentQueryDto } from './dto/list-agent.dto';
import { CreateAgentDto } from './dto/create-agent.dto';
import { UpdateAgentDto } from './dto/update-agent.dto';
import { AgentPreviewDto } from './dto/agent-preview.dto';
import { mapAgentToListRow } from './agent.mapper';
import { UpdateAgentConfigDto } from './dto/update-agent-config.dto';
import { UpdateAgentSelfProfileDto } from './dto/update-agent-self-profile.dto';
import {
  generateUniqueAgentCode,
  withAgentCodeGenerationLock,
} from '../../common/utils/agent-code.util';

type WalletActor = {
  userId?: number | string;
  role?: number | string;
  roleID?: number | string;
  isImpersonating?: boolean;
};

type SubRow = {
  id: number;
  subscription_title: string;
  amount: string;
  validity_start: string;
  validity_end: string;
  transaction_id: string;
  payment_status: string;
};

@Injectable()
export class AgentService {
  constructor(private readonly prisma: PrismaService) {}

   private buildAgentCompanyLocationDisplayName(agent: any, cityName?: string | null): string {
    const companyName = String(agent?.company_name || '')
      .replace(/\s+/g, ' ')
      .trim();

    const fallbackName = String(agent?.agent_name || '')
      .replace(/\s+/g, ' ')
      .trim();

    const location = String(cityName || '')
      .replace(/\s+/g, ' ')
      .trim();

    const baseName = companyName || fallbackName || 'Agent';

    return location ? `${baseName} - ${location}` : baseName;
  }

  private async getAgentCompanyNameMap(agentIds: number[]) {
    if (!agentIds.length) return new Map<number, string>();

    const placeholders = agentIds.map(() => '?').join(',');

    const rows = await this.prisma.$queryRawUnsafe<
      Array<{ agent_id: number; company_name: string | null }>
    >(
      `
        SELECT agent_id, company_name
        FROM dvi_agent_configuration
        WHERE deleted = 0
          AND status = 1
          AND agent_id IN (${placeholders})
      `,
      ...agentIds,
    );

    const map = new Map<number, string>();

    for (const row of rows) {
      const companyName = String(row.company_name || '')
        .replace(/\s+/g, ' ')
        .trim();

      if (companyName && !map.has(Number(row.agent_id))) {
        map.set(Number(row.agent_id), companyName);
      }
    }

    return map;
  }

 /** ---------- Helpers: user & geo label maps ---------- */
   private async getUsersMapByAgentIds(agentIds: number[]) {
    if (agentIds.length === 0) return new Map<number, any>();
    const users = await this.prisma.dvi_users.findMany({
      where: { deleted: 0, agent_id: { in: agentIds } },
      orderBy: { userID: 'desc' },
    });
    const map = new Map<number, any>();
    for (const u of users) {
      const k = u.agent_id;
      if (k == null) continue;
      if (!map.has(k)) map.set(k, u);
    }
    return map;
  }

  private async getEnabledAgentIds(agentIds: number[]): Promise<Set<number>> {
    if (!agentIds.length) return new Set<number>();
    const users = await this.prisma.dvi_users.findMany({
      where: {
        agent_id: { in: agentIds },
        roleID: { in: [SystemRole.AGENT, SystemRole.VEHICLE_AGENT] },
        deleted: 0, status: 1, userapproved: 1, userbanned: 0,
      },
      select: { agent_id: true },
    });
    return new Set(users.map((user) => user.agent_id));
  }

  private async getCompanyNameMapByAgentIds(agentIds: number[]) {
  if (agentIds.length === 0) return new Map<number, string>();

  const rows = await this.prisma.$queryRawUnsafe<
    Array<{ agent_id: number; company_name: string | null }>
  >(
    `
      SELECT agent_id, company_name
      FROM dvi_agent_configuration
      WHERE deleted = 0
        AND agent_id IN (${agentIds.map(() => '?').join(',')})
      ORDER BY agent_config_id DESC
    `,
    ...agentIds,
  );

  const map = new Map<number, string>();

  for (const row of rows) {
    const agentId = Number(row.agent_id || 0);
    const companyName = String(row.company_name || '')
      .replace(/\s+/g, ' ')
      .trim();

    if (agentId > 0 && companyName && !map.has(agentId)) {
      map.set(agentId, companyName);
    }
  }

  return map;
}


private async getAgentCodeMapByAgentIds(
  agentIds: number[],
): Promise<Map<number, string>> {
  const ids =
    Array.from(
      new Set(
        agentIds
          .map(Number)
          .filter(
            (id) =>
              Number.isFinite(id) &&
              id > 0,
          ),
      ),
    );

  if (!ids.length) {
    return new Map<
      number,
      string
    >();
  }

  const placeholders =
    ids
      .map(() => '?')
      .join(',');

  const rows =
    await this.prisma
      .$queryRawUnsafe<
        Array<{
          agent_ID: number;
          agent_code:
            string | null;
        }>
      >(
        `
          SELECT
            agent_ID,
            agent_code
          FROM dvi_agent
          WHERE agent_ID IN (${placeholders})
        `,
        ...ids,
      );

  const map =
    new Map<
      number,
      string
    >();

  for (const row of rows) {
    const id =
      Number(
        row.agent_ID,
      );

    const code =
      String(
        row.agent_code ??
          '',
      ).trim();

    if (
      id > 0 &&
      code
    ) {
      map.set(
        id,
        code,
      );
    }
  }

  return map;
}


private async getTravelExpertNameMap(
  staffIds: number[],
): Promise<Map<number, string>> {
  const ids = Array.from(
    new Set(
      staffIds
        .map((id) => Number(id))
        .filter((id) => Number.isFinite(id) && id > 0),
    ),
  );

  if (!ids.length) {
    return new Map<number, string>();
  }

  const rows = await this.prisma.dvi_staff_details.findMany({
    where: {
      staff_id: {
        in: ids,
      },
      deleted: 0,
    },
    select: {
      staff_id: true,
      staff_name: true,
    },
  });

  const map = new Map<number, string>();

  for (const row of rows) {
    const staffId = Number(row.staff_id);
    const staffName = String(row.staff_name ?? "").trim();

    if (staffId > 0 && staffName) {
      map.set(staffId, staffName);
    }
  }

  return map;
}

private async getGeoNameMaps(opts: {
    countryIds: number[];
    stateIds: number[];
    cityIds: number[];
  }) {
    const unique = <T extends number>(arr: T[]) =>
      Array.from(new Set(arr.filter((x): x is T => typeof x === 'number')));

    const [countries, states, cities] = await this.prisma.$transaction([
      this.prisma.dvi_countries.findMany({
        where: { id: { in: unique(opts.countryIds) } },
        select: { id: true, name: true },
      }),
      this.prisma.dvi_states.findMany({
        where: { id: { in: unique(opts.stateIds) } },
        select: { id: true, name: true },
      }),
      this.prisma.dvi_cities.findMany({
        where: { id: { in: unique(opts.cityIds) } },
        select: { id: true, name: true },
      }),
    ]);

    const countryMap = new Map<number, string>();
    for (const c of countries) countryMap.set(c.id, c.name ?? '');

    const stateMap = new Map<number, string>();
    for (const s of states) stateMap.set(s.id, s.name ?? '');

    const cityMap = new Map<number, string>();
    for (const c of cities) cityMap.set(c.id, c.name ?? '');

    return { countryMap, stateMap, cityMap };
  }

 /** Latest subscription title for a single agent (used in preview) */
  private async getLatestSubscriptionTitle(agentId: number): Promise<string | null> {
    const row = await this.prisma.dvi_agent_subscribed_plans.findFirst({
      where: { agent_ID: agentId, deleted: 0 },
      orderBy: [{ createdon: 'desc' }, { agent_subscribed_plan_ID: 'desc' }],
      select: { subscription_plan_title: true },
    });
    const title = row?.subscription_plan_title?.toString().trim();
    return title && title.length > 0 ? title : null;
  }

 /** Batch: latest subscription title per agent (fast) */
  private async getLatestSubscriptionTitleMap(agentIds: number[]): Promise<Map<number, string>> {
    const out = new Map<number, string>();
    if (!agentIds.length) return out;

 // Newest-first per agent; first seen wins
    const rows = await this.prisma.dvi_agent_subscribed_plans.findMany({
      where: { deleted: 0, agent_ID: { in: agentIds } },
      orderBy: [{ agent_ID: 'asc' }, { createdon: 'desc' }, { agent_subscribed_plan_ID: 'desc' }],
      select: { agent_ID: true, subscription_plan_title: true },
    });

    for (const r of rows) {
      const aId = r.agent_ID;
      if (!out.has(aId)) {
        const t = r.subscription_plan_title?.toString().trim();
        if (t) out.set(aId, t);
      }
    }
    return out;
  }

 /** ---------- LIST (legacy -> keeps your old table mapper) ---------- */
  async list(query: ListAgentQueryDto) {
    const isDT = typeof query.start === 'number' && typeof query.length === 'number';
    const take = isDT ? query.length! : query.limit!;
    const skip = isDT ? query.start! : query.page! * query.limit!;
    const q = (query.q ?? '').trim();

    const where: any = {
      deleted: 0,
      ...(query.travelExpertId ? { travel_expert_id: query.travelExpertId } : {}),
      ...(q
        ? {
            OR: [
              { agent_name: { contains: q } },
              { agent_lastname: { contains: q } },
              { agent_email_id: { contains: q } },
              { agent_primary_mobile_number: { contains: q } },
            ],
          }
        : {}),
    };

    const [rows, total, filtered] = await this.prisma.$transaction([
      this.prisma.dvi_agent.findMany({
        where,
        skip,
        take,
        orderBy: { agent_ID: 'desc' },
      }),
      this.prisma.dvi_agent.count({ where: { deleted: 0 } }),
      this.prisma.dvi_agent.count({ where }),
    ]);

       const agentIds = rows.map((r) => r.agent_ID);

    const [usersMap, companyNameMap, enabledAgentIds] = await Promise.all([
      this.getUsersMapByAgentIds(agentIds),
      this.getCompanyNameMapByAgentIds(agentIds),
      this.getEnabledAgentIds(agentIds),
    ]);

    const countryIds = rows.map((r) => r.agent_country ?? 0).filter(Boolean) as number[];
    const stateIds = rows.map((r) => r.agent_state ?? 0).filter(Boolean) as number[];
    const cityIds = rows.map((r) => r.agent_city ?? 0).filter(Boolean) as number[];

    const { countryMap, stateMap, cityMap } = await this.getGeoNameMaps({
      countryIds,
      stateIds,
      cityIds,
    });

 // legacy list uses your mapper, but agent dropdown/table name should show name with city
    const data = rows.map((a, idx) => {
           const cityLabel = a.agent_city ? cityMap.get(a.agent_city) ?? null : null;
      const companyName = companyNameMap.get(a.agent_ID) ?? null;
      const displayName = this.buildAgentCompanyLocationDisplayName(
        {
          ...a,
          company_name: companyName,
        },
        cityLabel,
      );

      const mapped = mapAgentToListRow(
        {
          ...a,
          agent_name: displayName,
          agent_lastname: null,
          user: usersMap.get(a.agent_ID) ?? null,
          country_label: a.agent_country ? countryMap.get(a.agent_country) ?? null : null,
          state_label: a.agent_state ? stateMap.get(a.agent_state) ?? null : null,
          city_label: cityLabel,
        },
        skip + idx,
      );

      return {
        ...mapped,
        status: enabledAgentIds.has(a.agent_ID) ? '1' : '0',
        id: a.agent_ID,
        name: displayName,
        agent_name: displayName,
        agent_lastname: null,
        city_label: cityLabel,
      };
    });

    if (isDT) {
      return {
        draw: query.draw ?? '1',
        recordsTotal: total,
        recordsFiltered: filtered,
        data,
      };
    }

    return {
      total,
      filtered,
      page: isDT ? Math.floor(skip / take) : query.page,
      limit: take,
      data,
    };
  }

 /** ---------- LIST FULL (detailed preview-style rows for every agent) ---------- */
  async listFull(query: ListAgentQueryDto, includeWallet = false) {
    const isDT = typeof query.start === 'number' && typeof query.length === 'number';
    const take = isDT ? query.length! : query.limit!;
    const skip = isDT ? query.start! : query.page! * query.limit!;
    const q = (query.q ?? '').trim();

    const where: any = {
      deleted: 0,
      ...(q
        ? {
            OR: [
              { agent_name: { contains: q } },
              { agent_lastname: { contains: q } },
              { agent_email_id: { contains: q } },
              { agent_primary_mobile_number: { contains: q } },
            ],
          }
        : {}),
    };

    const [rows, total, filtered] = await this.prisma.$transaction([
      this.prisma.dvi_agent.findMany({
        where,
        skip,
        take,
        orderBy: { agent_ID: 'desc' },
      }),
      this.prisma.dvi_agent.count({ where: { deleted: 0 } }),
      this.prisma.dvi_agent.count({ where }),
    ]);

    const agentIds = rows.map((r) => r.agent_ID);

 // Batch helpers
const travelExpertIds =
  rows
    .map((row) =>
      Number(
        row.travel_expert_id ||
          0,
      ),
    )
    .filter(
      (id) => id > 0,
    );

const [
  usersMap,
  geoMaps,
  subsMap,
  companyNameMap,
  travelExpertNameMap,
  agentCodeMap,
  enabledAgentIds,
] = await Promise.all([
  this.getUsersMapByAgentIds(
    agentIds,
  ),

  this.getGeoNameMaps({
    countryIds:
      rows
        .map(
          (r) =>
            r.agent_country ??
            0,
        )
        .filter(
          Boolean,
        ) as number[],

    stateIds:
      rows
        .map(
          (r) =>
            r.agent_state ??
            0,
        )
        .filter(
          Boolean,
        ) as number[],

    cityIds:
      rows
        .map(
          (r) =>
            r.agent_city ??
            0,
        )
        .filter(
          Boolean,
        ) as number[],
  }),

  this.getLatestSubscriptionTitleMap(
    agentIds,
  ),

  this.getCompanyNameMapByAgentIds(
    agentIds,
  ),

  this.getTravelExpertNameMap(
    travelExpertIds,
  ),

  this.getAgentCodeMapByAgentIds(
    agentIds,
  ),
  this.getEnabledAgentIds(agentIds),
]);
    const { countryMap, stateMap, cityMap } = geoMaps;

 // Build the EXACT object you requested per agent
    const data = rows.map((a) => {
      const user = usersMap.get(a.agent_ID) ?? null;
      const login_enabled = enabledAgentIds.has(a.agent_ID);

              const cityLabel = a.agent_city ? cityMap.get(a.agent_city) ?? null : null;
      const companyName = companyNameMap.get(a.agent_ID) ?? null;
      const displayName = this.buildAgentCompanyLocationDisplayName(
        {
          ...a,
          company_name: companyName,
        },
        cityLabel,
      );

const obj: AgentPreviewDto = {
  agent_ID:
    a.agent_ID,

  agent_code:
    agentCodeMap.get(
      a.agent_ID,
    ) ?? null,

  agent_name:
    displayName,

  agent_person_name:
    a.agent_name ?? null,

  company_name:
    companyName,

  agent_lastname: null,
  agent_email_id: a.agent_email_id ?? null,
        agent_primary_mobile_number: a.agent_primary_mobile_number ?? null,
        agent_alternative_mobile_number: a.agent_alternative_mobile_number ?? null,
        agent_country: a.agent_country ?? null,
        agent_state: a.agent_state ?? null,
        agent_city: a.agent_city ?? null,
        agent_gst_number: a.agent_gst_number ?? null,
        agent_gst_attachment: a.agent_gst_attachment ?? null,
        subscription_plan_id: a.subscription_plan_id ?? null,
        travel_expert_id: a.travel_expert_id ?? null,
        roleID: user?.roleID ?? null,
        login_enabled,

        country_label: a.agent_country ? countryMap.get(a.agent_country) ?? null : null,
        state_label: a.agent_state ? stateMap.get(a.agent_state) ?? null : null,
        city_label: cityLabel,

 // Latest title, fallback "Free" to mirror your single-agent preview
        subscription_title: subsMap.get(a.agent_ID) ?? 'Free',
 // Until you wire experts table, keep null (matches your preview response)
        travel_expert_label:
  a.travel_expert_id
    ? travelExpertNameMap.get(
        Number(
          a.travel_expert_id,
        ),
      ) ?? null
    : null,
      };

      if (!includeWallet) return obj;
      const raw = a.total_cash_wallet;
      const balance = raw == null || String(raw).trim() === '' ? null : Number(raw);
      return { ...obj, cash_wallet_balance: balance !== null && Number.isFinite(balance) ? balance : null };
    });

    if (isDT) {
      return {
        draw: query.draw ?? '1',
        recordsTotal: total,
        recordsFiltered: filtered,
        data,
      };
    }

    return {
      total,
      filtered,
      page: isDT ? Math.floor(skip / take) : query.page,
      limit: take,
      data,
    };
  }

 /** ---------- PREVIEW / EDIT PREFILL (single) ---------- */
  async getById(id: number): Promise<AgentPreviewDto> {
    const a =
  await this.prisma
    .dvi_agent
    .findFirst({
      where: {
        agent_ID: id,
        deleted: 0,
      },

      select: {
        agent_ID: true,
        agent_name: true,
        agent_lastname: true,
        agent_email_id: true,
        agent_primary_mobile_number: true,
        agent_alternative_mobile_number: true,
        agent_country: true,
        agent_state: true,
        agent_city: true,
        agent_gst_number: true,
        agent_gst_attachment: true,
        subscription_plan_id: true,
        travel_expert_id: true,
        total_cash_wallet: true,
        total_coupon_wallet: true,
      },
    });

if (!a) {
  throw new NotFoundException(
    'Agent not found',
  );
}

const agentCodeMap =
  await this
    .getAgentCodeMapByAgentIds(
      [id],
    );

const agentCode =
  agentCodeMap.get(id) ??
  null;

    const user = await this.prisma.dvi_users.findFirst({
      where: { deleted: 0, agent_id: id },
      orderBy: { userID: 'desc' },
    });
    const login_enabled = (await this.getEnabledAgentIds([id])).has(id);

    const { countryMap, stateMap, cityMap } = await this.getGeoNameMaps({
      countryIds: a.agent_country ? [a.agent_country] : [],
      stateIds: a.agent_state ? [a.agent_state] : [],
      cityIds: a.agent_city ? [a.agent_city] : [],
    });

    const latestTitle = await this.getLatestSubscriptionTitle(a.agent_ID);

    const resolveCashWalletBalanceFromHistory = async (): Promise<number> => {
      const cashRows = await this.prisma.dvi_cash_wallet.findMany({
        where: {
          agent_id: id,
          deleted: 0,
        },
        select: {
          transaction_amount: true,
          transaction_type: true,
        },
      });

      return cashRows.reduce((sum, row) => {
        const amount = Number(row.transaction_amount || 0);
        const rawType = String(row.transaction_type ?? '').trim().toLowerCase();
        const numericType = Number(row.transaction_type ?? 0);
        const isDebit = rawType === 'debit' || numericType === 2;
        const isCredit = rawType === 'credit' || numericType === 1 || numericType === 0;

        if (isDebit) {
          return sum - Math.abs(amount);
        }

        if (isCredit) {
          return sum + Math.abs(amount);
        }

        return sum + amount;
      }, 0);
    };

    const resolveCouponWalletBalanceFromHistory = async (): Promise<number> => {
      const couponRows = await this.prisma.dvi_coupon_wallet.findMany({
        where: {
          agent_id: id,
          deleted: 0,
        },
        select: {
          transaction_amount: true,
          transaction_type: true,
        },
      });

      return couponRows.reduce((sum, row) => {
        const amount = Number(row.transaction_amount || 0);
        const rawType = String(row.transaction_type ?? '').trim().toLowerCase();
        const numericType = Number(row.transaction_type ?? 0);
        const isDebit = rawType === 'debit' || numericType === 2;
        const isCredit = rawType === 'credit' || numericType === 1 || numericType === 0;

        if (isDebit) {
          return sum - Math.abs(amount);
        }

        if (isCredit) {
          return sum + Math.abs(amount);
        }

        return sum + amount;
      }, 0);
    };

    const totalCashWallet =
      Number(a.total_cash_wallet ?? 0) > 0
        ? Number(a.total_cash_wallet ?? 0)
        : await resolveCashWalletBalanceFromHistory();

    const totalCouponWallet =
      Number(a.total_coupon_wallet ?? 0) > 0
        ? Number(a.total_coupon_wallet ?? 0)
        : await resolveCouponWalletBalanceFromHistory();

const dto:
  AgentPreviewDto = {
  agent_ID:
    a.agent_ID,

  agent_code:
    agentCode,

  agent_name:
    a.agent_name ??
    null,
      agent_lastname: a.agent_lastname ?? null,
      agent_email_id: a.agent_email_id ?? null,
      agent_primary_mobile_number: a.agent_primary_mobile_number ?? null,
      agent_alternative_mobile_number: a.agent_alternative_mobile_number ?? null,
      agent_country: a.agent_country ?? null,
      agent_state: a.agent_state ?? null,
      agent_city: a.agent_city ?? null,
      agent_gst_number: a.agent_gst_number ?? null,
      agent_gst_attachment: a.agent_gst_attachment ?? null,
      subscription_plan_id: a.subscription_plan_id ?? null,
      travel_expert_id: a.travel_expert_id ?? null,
      roleID: user?.roleID ?? null,
      login_enabled,
      total_cash_wallet: totalCashWallet,
      total_coupon_wallet: totalCouponWallet,

      country_label: a.agent_country ? countryMap.get(a.agent_country) ?? null : null,
      state_label: a.agent_state ? stateMap.get(a.agent_state) ?? null : null,
      city_label: a.agent_city ? cityMap.get(a.agent_city) ?? null : null,

      subscription_title: latestTitle ?? 'Free',
      travel_expert_label: null,
    };

        return dto;
  }

  async listTravelExperts() {
  const travelExpertRoles =
    await this.prisma
      .dvi_rolemenu
      .findMany({
        where: {
          deleted: 0,
          role_name: {
            contains:
              'Travel Expert',
          },
        },
        select: {
          role_ID: true,
        },
      });

  const roleIds =
    travelExpertRoles
      .map((row) =>
        Number(row.role_ID),
      )
      .filter(
        (id) => id > 0,
      );

  let staffIds:
    | number[]
    | null = null;

  /*
   * Compatibility fallback for the
   * legacy B2B role model:
   *
   * B2B treats legacy role 3 as the
   * Travel Expert account, while the
   * newer system also contains role 8.
   */
  if (!roleIds.length) {
    const loginRows =
      await this.prisma
        .dvi_users
        .findMany({
          where: {
            deleted: 0,
            status: 1,
            userbanned: 0,
            roleID: {
              in: [3, 8],
            },
            staff_id: {
              not: null,
            },
          },
          select: {
            staff_id: true,
          },
        });

    staffIds = Array.from(
      new Set(
        loginRows
          .map((row) =>
            Number(
              row.staff_id ||
                0,
            ),
          )
          .filter(
            (id) => id > 0,
          ),
      ),
    );
  }

  const travelExperts =
    await this.prisma
      .dvi_staff_details
      .findMany({
        where: {
          deleted: 0,
          status: 1,

          ...(roleIds.length
            ? {
                roleID: {
                  in: roleIds,
                },
              }
            : {
                staff_id: {
                  in:
                    staffIds?.length
                      ? staffIds
                      : [-1],
                },
              }),
        },

        select: {
          staff_id: true,
          staff_name: true,
          staff_mobile: true,
          staff_email: true,
        },

        orderBy: {
          staff_name: 'asc',
        },
      });

  return travelExperts.map(
    (staff) => ({
      id: Number(
        staff.staff_id,
      ),

      name:
        String(
          staff.staff_name ??
            '',
        ).trim(),

      mobile:
        String(
          staff.staff_mobile ??
            '',
        ).trim(),

      email:
        String(
          staff.staff_email ??
            '',
        ).trim(),
    }),
  );
}

async assignTravelExpert(
  agentId: number,
  travelExpertId: number,
) {
  await this.ensureAgentExists(
    agentId,
  );

  if (
    travelExpertId > 0
  ) {
    const available =
      await this
        .listTravelExperts();

    const isValid =
      available.some(
        (expert) =>
          expert.id ===
          travelExpertId,
      );

    if (!isValid) {
      throw new BadRequestException(
        'Selected Travel Expert is not active or valid',
      );
    }
  }

  await this.prisma
    .dvi_agent
    .update({
      where: {
        agent_ID:
          agentId,
      },

      data: {
        travel_expert_id:
          travelExpertId,
        updatedon:
          new Date(),
      },
    });

  return {
    agent_ID: agentId,
    travel_expert_id:
      travelExpertId,
  };
}

async getProfile(
  id: number,
) {
  const profile =
    await this.getById(id);

  const travelExpertId =
    Number(
      profile.travel_expert_id ||
        0,
    );

  const [
    travelExpert,
    config,
  ] = await Promise.all([
    travelExpertId > 0
      ? this.prisma
          .dvi_staff_details
          .findFirst({
            where: {
              staff_id:
                travelExpertId,
              deleted: 0,
            },

            select: {
              staff_name: true,
              staff_mobile: true,
            },
          })
      : Promise.resolve(null),

    this.getConfig(id),
  ]);

  return {
    ...profile,

    travel_expert_label:
      travelExpert
        ?.staff_name
        ?.trim() ||
      null,

    travel_expert_mobile:
      travelExpert
        ?.staff_mobile
        ?.trim() ||
      null,

    config,
  };
}

async updateSelfProfile(
  agentId: number,
  payload:
    UpdateAgentSelfProfileDto,
  files: {
    siteLogo:
      string | null;
    invoiceLogo:
      string | null;
  },
) {
  await this.ensureAgentExists(
    agentId,
  );

  const now = new Date();

  await this.prisma
    .$transaction(
      async (tx) => {
        const agentData: any = {
          updatedon: now,
        };

        if (
          payload.firstName !==
          undefined
        ) {
          agentData.agent_name =
            payload.firstName.trim();
        }

        if (
          payload.lastName !==
          undefined
        ) {
          agentData.agent_lastname =
            payload.lastName.trim();
        }

        if (
          payload.primaryMobile !==
          undefined
        ) {
          agentData.agent_primary_mobile_number =
            payload.primaryMobile.trim();
        }

        if (
          payload.alternativeMobile !==
          undefined
        ) {
          agentData.agent_alternative_mobile_number =
            payload.alternativeMobile.trim();
        }

        if (
          payload.agentGstin !==
          undefined
        ) {
          agentData.agent_gst_number =
            payload.agentGstin.trim();
        }

        await tx.dvi_agent.update({
          where: {
            agent_ID:
              agentId,
          },

          data: agentData,
        });

        const existing =
          await tx
            .dvi_agent_configuration
            .findFirst({
              where: {
                agent_id:
                  agentId,
                deleted: 0,
              },

              orderBy: {
                agent_config_id:
                  'desc',
              },
            });

        const configData: any = {
          status: 1,
          deleted: 0,
          updatedon: now,
        };

        if (
          payload.companyName !==
          undefined
        ) {
          configData.company_name =
            payload.companyName.trim();
        }

        if (
          payload.address !==
          undefined
        ) {
          configData.site_address =
            payload.address.trim();
        }

        if (
          payload.termsAndCondition !==
          undefined
        ) {
          configData.terms_condition =
            payload.termsAndCondition;
        }

        if (
          payload.gstinNumber !==
          undefined
        ) {
          configData.invoice_gstin_no =
            payload.gstinNumber
              .trim()
              .toUpperCase();
        }

        if (
          payload.panNo !==
          undefined
        ) {
          configData.invoice_pan_no =
            payload.panNo
              .trim()
              .toUpperCase();
        }

        if (
          payload.invoiceAddress !==
          undefined
        ) {
          configData.invoice_address =
            payload.invoiceAddress
              .trim();
        }

        if (files.siteLogo) {
  configData.site_logo =
    files.siteLogo;
} else if (
  payload.removeSiteLogo ===
  'true'
) {
  configData.site_logo =
    null;
}

if (
  files.invoiceLogo
) {
  configData.invoice_logo =
    files.invoiceLogo;
} else if (
  payload.removeInvoiceLogo ===
  'true'
) {
  configData.invoice_logo =
    null;
}

        if (existing) {
          await tx
            .dvi_agent_configuration
            .update({
              where: {
                agent_config_id:
                  existing.agent_config_id,
              },

              data:
                configData,
            });
        } else {
          await tx
            .dvi_agent_configuration
            .create({
              data: {
                agent_id:
                  agentId,

                createdby: 0,
                createdon:
                  now,

                ...configData,
              },
            });
        }
      },
    );

  return this.getProfile(
    agentId,
  );
}
  async getEditPrefill(id: number) {
    return this.getById(id);
  }

 /** ---------- Subscriptions table for preview ---------- */
  async getSubscriptions(agentId: number) {
    const agent = await this.prisma.dvi_agent.findFirst({
      where: { agent_ID: agentId, deleted: 0 },
      select: { agent_ID: true },
    });
    if (!agent) throw new NotFoundException('Agent not found');

    const rows = await this.prisma.dvi_agent_subscribed_plans.findMany({
      where: { agent_ID: agentId, deleted: 0 },
      orderBy: [{ createdon: 'desc' }, { agent_subscribed_plan_ID: 'desc' }],
      select: {
        agent_subscribed_plan_ID: true,
        subscription_plan_title: true,
        subscription_amount: true,
        validity_start: true,
        validity_end: true,
        transaction_id: true,
        subscription_payment_status: true,
      },
    });

    const fmt = (d?: Date | null) =>
      d
        ? new Date(d).toLocaleDateString('en-GB', {
            day: '2-digit',
            month: 'short',
            year: 'numeric',
          })
        : '';

    const paymentLabel = (n?: number | null) => {
      if (n === 1) return 'Paid';
      if (n === 2) return 'Pending';
      if (n === 3) return 'Failed';
      return 'Free';
    };

    const data: SubRow[] = rows.map((r, i) => ({
      id: i + 1,
      subscription_title: (r.subscription_plan_title ?? 'Free').toString(),
      amount:
        typeof r.subscription_amount === 'number'
          ? `₹${r.subscription_amount.toFixed(2)}`
          : '₹0.00',
      validity_start: fmt(r.validity_start),
      validity_end: fmt(r.validity_end),
      transaction_id: r.transaction_id ?? '--',
      payment_status: paymentLabel(r.subscription_payment_status),
    }));

    return {
      data,
      total: data.length,
      page: 0,
      limit: data.length,
    };
  }
/** ---------- Agent config ---------- */
async getConfig(agentId: number) {
  const agent = await this.prisma.dvi_agent.findFirst({
    where: { agent_ID: agentId, deleted: 0 },
    select: {
      agent_ID: true,
      agent_name: true,
      agent_lastname: true,
      itinerary_margin_discount_percentage: true,
      agent_margin: true,
      agent_margin_gst_type: true,
      agent_margin_gst_percentage: true,
    },
  });

  if (!agent) throw new NotFoundException('Agent not found');

  let config = await this.prisma.dvi_agent_configuration.findFirst({
    where: { agent_id: agentId, deleted: 0, status: 1 },
    orderBy: { agent_config_id: 'desc' },
  });

  // Older agent configuration rows can be non-deleted but have status = 0.
  // They still contain the agent's saved company/invoice details, so use the
  // latest non-deleted row before falling back to the agent's personal name.
  if (!config) {
    config = await this.prisma.dvi_agent_configuration.findFirst({
      where: { agent_id: agentId, deleted: 0 },
      orderBy: { agent_config_id: 'desc' },
    });
  }

  const gstType = Number(agent.agent_margin_gst_type || 0);
  return {
  itineraryDiscountMargin:
    Number(
      agent.itinerary_margin_discount_percentage ||
        0,
    ),

  serviceCharge:
    Number(
      agent.agent_margin ||
        0,
    ),

  agentMarginGstType:
    gstType === 1
      ? 'Included'
      : gstType === 2
        ? 'Excluded'
        : 'Not Applicable',

  agentMarginGstPercentage:
    String(
      Number(
        agent.agent_margin_gst_percentage ||
          0,
      ),
    ),

  siteLogo:
    config?.site_logo ??
    '',

  companyName:
    config?.company_name ??
    [
      agent.agent_name ?? '',
      agent.agent_lastname ?? '',
    ]
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim(),

  address:
    config?.site_address ??
    '',

  termsAndCondition:
    config?.terms_condition ??
    '',

  invoiceLogo:
    config?.invoice_logo ??
    '',

  gstinNumber:
    config?.invoice_gstin_no ??
    '',

  panNo:
    config?.invoice_pan_no ??
    '',

  invoiceAddress:
    config?.invoice_address ??
    '',
};
}

async updateConfig(agentId: number, payload: UpdateAgentConfigDto) {
  await this.ensureAgentExists(agentId);

  const gstTypeValue = (() => {
    const value = String(payload.agentMarginGstType ?? '').trim().toLowerCase();
    if (value === 'included' || value === 'inclusive') return 1;
    if (value === 'excluded' || value === 'exclusive') return 2;
    return 0;
  })();
  const now = new Date();

  await this.prisma.$transaction(async (tx) => {
    await tx.dvi_agent.update({
      where: { agent_ID: agentId },
      data: {
        itinerary_margin_discount_percentage: Number(payload.itineraryDiscountMargin ?? 0),
        agent_margin: Number(payload.serviceCharge ?? 0),
        agent_margin_gst_type: gstTypeValue,
        agent_margin_gst_percentage: Number(payload.agentMarginGstPercentage ?? 0),
        updatedon: now,
      },
    });

    const existing = await tx.dvi_agent_configuration.findFirst({
      where: { agent_id: agentId, deleted: 0 },
      orderBy: { agent_config_id: 'desc' },
      select: { agent_config_id: true },
    });
    const configData = {
      company_name: payload.companyName ?? null,
      site_address: payload.address ?? null,
      terms_condition: payload.termsAndCondition ?? null,
      invoice_gstin_no: payload.gstinNumber ?? null,
      invoice_pan_no: payload.panNo ?? null,
      invoice_address: payload.invoiceAddress ?? null,
      status: 1,
      deleted: 0,
      updatedon: now,
    };
    if (existing) {
      await tx.dvi_agent_configuration.update({ where: { agent_config_id: existing.agent_config_id }, data: configData });
    } else {
      await tx.dvi_agent_configuration.create({ data: { agent_id: agentId, createdby: 0, createdon: now, ...configData } });
    }

 if (payload.password?.trim()) {
  const linkedUsers = await tx.dvi_users.findMany({
    where: { agent_id: agentId, roleID: SystemRole.AGENT, deleted: 0 },
    select: { userID: true },
  });
  if (linkedUsers.some(user => isAgentMappingQuarantined(user.userID))) {
    throw new BadRequestException('Conflicting agent account mapping. Verify ownership before changing passwords.');
  }
  const passwordHash =
    await bcrypt.hash(
      payload.password.trim(),
      10,
    );

  /*
   * Preserve the existing Agent-management rule:
   * the newest Agent login row is treated as current.
   *
   * Then synchronize only true duplicate rows having
   * the same Agent + same email.
   */
  const targetUser =
    await tx.dvi_users.findFirst({
      where: {
        agent_id: agentId,
        roleID: 4,
        deleted: 0,
      },
      orderBy: {
        userID: "desc",
      },
      select: {
        useremail: true,
      },
    });

  const normalizedEmail =
    String(
      targetUser?.useremail || "",
    )
      .trim()
      .toLowerCase();

  if (normalizedEmail) {
    await tx.$executeRaw`
      UPDATE dvi_users
      SET
        password = ${passwordHash},
        updatedon = ${now}
      WHERE agent_id = ${agentId}
        AND roleID = 4
        AND deleted = 0
        AND LOWER(TRIM(useremail)) =
          ${normalizedEmail}
    `;
  }
}
  });

  return this.getConfig(agentId);
}

/** ---------- Wallet helpers ---------- */
private validateWalletInput(body: { amount: number; remark: string }) {
  const amount = Number(body?.amount);
  const remark = String(body?.remark ?? '').trim();

  if (!Number.isFinite(amount) || amount <= 0) {
    throw new BadRequestException('Amount must be greater than 0');
  }

  if (!remark) {
    throw new BadRequestException('Remark is required');
  }

  return { amount, remark };
}

private async ensureAgentExists(agentId: number) {
  const agent = await this.prisma.dvi_agent.findFirst({
    where: { agent_ID: agentId, deleted: 0 },
    select: { agent_ID: true },
  });

  if (!agent) throw new NotFoundException('Agent not found');
}

private quoteIdent(name: string) {
  return `\`${name.replace(/`/g, '')}\``;
}

private async getTableColumns(tableName: string) {
  const rows = await this.prisma.$queryRawUnsafe<Array<{ COLUMN_NAME: string }>>(
    `
      SELECT COLUMN_NAME
      FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = ?
    `,
    tableName,
  );

  return new Set(rows.map((r) => r.COLUMN_NAME));
}

private pickColumn(
  columns: Set<string>,
  candidates: string[],
  requiredName?: string,
) {
  const found = candidates.find((c) => columns.has(c));

  if (!found && requiredName) {
    throw new BadRequestException(`${requiredName} column not found`);
  }

  return found ?? null;
}

private getWalletTable(type: 'cash' | 'coupon') {
  return type === 'cash' ? 'dvi_cash_wallet' : 'dvi_coupon_wallet';
}

private async getWalletHistory(agentId: number, type: 'cash' | 'coupon') {
  const tableName = this.getWalletTable(type);
  const columns = await this.getTableColumns(tableName);

  if (!columns.size) {
    throw new BadRequestException(`${tableName} table not found`);
  }

  const idCol = this.pickColumn(columns, [
    `${type}_wallet_ID`,
    `${type}_wallet_id`,
    'wallet_ID',
    'wallet_id',
    'id',
  ]);

  const agentCol = this.pickColumn(
    columns,
    ['agent_ID', 'agent_id', 'agentId', 'agentID'],
    'agent',
  );

  const amountCol = this.pickColumn(
    columns,
    [
      `${type}_wallet_amount`,
      `${type}_wallet_amt`,
      'wallet_amount',
      'wallet_amt',
      'transaction_amount',
      'amount',
      'credit_amount',
      'value',
    ],
    'amount',
  );

  const remarkCol = this.pickColumn(columns, [
    `${type}_wallet_remark`,
    `${type}_wallet_remarks`,
    'remark',
    'remarks',
    'description',
    'note',
  ]);

  const typeCol = this.pickColumn(columns, [
    'transaction_type',
    'wallet_transaction_type',
    `${type}_wallet_transaction_type`,
    'type',
  ]);

  const createdCol = this.pickColumn(columns, [
    'createdon',
    'created_on',
    'createdAt',
    'created_at',
    'date',
  ]);

  const deletedCol = this.pickColumn(columns, ['deleted', 'is_deleted']);

  const selectParts = [
    idCol ? `${this.quoteIdent(idCol)} AS id` : `0 AS id`,
    createdCol
      ? `${this.quoteIdent(createdCol)} AS transaction_date`
      : `NULL AS transaction_date`,
    `${this.quoteIdent(amountCol!)} AS transaction_amount`,
    typeCol
      ? `${this.quoteIdent(typeCol)} AS transaction_type`
      : `'Credit' AS transaction_type`,
    remarkCol ? `${this.quoteIdent(remarkCol)} AS remark` : `'' AS remark`,
  ];

  const whereParts = [`${this.quoteIdent(agentCol!)} = ?`];

  if (deletedCol) {
    whereParts.push(`${this.quoteIdent(deletedCol)} = 0`);
  }

  const orderParts = [
    createdCol ? this.quoteIdent(createdCol) : null,
    idCol ? this.quoteIdent(idCol) : null,
  ].filter(Boolean);

  const rows = await this.prisma.$queryRawUnsafe<any[]>(
    `
      SELECT ${selectParts.join(', ')}
      FROM ${this.quoteIdent(tableName)}
      WHERE ${whereParts.join(' AND ')}
      ${
        orderParts.length
          ? `ORDER BY ${orderParts.join(' DESC, ')} DESC`
          : ''
      }
    `,
    agentId,
  );

  return {
    data: rows.map((r) => ({
      id: Number(r.id ?? 0),
      transaction_date: r.transaction_date,
      transaction_amount: Number(r.transaction_amount ?? 0),
      transaction_type: r.transaction_type ?? 'Credit',
      remark: r.remark ?? '',
    })),
  };
}

async getCashWalletHistory(agentId: number) {
  await this.ensureAgentExists(agentId);
  return this.getWalletHistory(agentId, 'cash');
}

async getCouponWalletHistory(agentId: number) {
  await this.ensureAgentExists(agentId);
  return this.getWalletHistory(agentId, 'coupon');
}

addCashWallet(agentId: number, body: { amount: number; remark: string }, actor: WalletActor) {
  return this.addWallet(agentId, 'cash', body, actor);
}

addCouponWallet(agentId: number, body: { amount: number; remark: string }, actor: WalletActor) {
  return this.addWallet(agentId, 'coupon', body, actor);
}

private async addWallet(
  agentId: number,
  type: 'cash' | 'coupon',
  body: { amount: number; remark: string },
  actor: WalletActor,
) {
  const actorId = Number(actor?.userId);
  if (getRoleId(actor) !== SystemRole.ADMIN || actor?.isImpersonating || !Number.isSafeInteger(actorId) || actorId <= 0) {
    throw new ForbiddenException('Only Super Admin can add manual wallet credits.');
  }

  await this.ensureAgentExists(agentId);
  const input = this.validateWalletInput(body);
  const tableName = this.getWalletTable(type);
  const columns = await this.getTableColumns(tableName);

  if (!columns.size) {
    throw new BadRequestException(`${tableName} table not found`);
  }

  const agentCol = this.pickColumn(
    columns,
    ['agent_ID', 'agent_id', 'agentId', 'agentID'],
    'agent',
  );

  const amountCol = this.pickColumn(
    columns,
    [
      `${type}_wallet_amount`,
      `${type}_wallet_amt`,
      'wallet_amount',
      'wallet_amt',
      'transaction_amount',
      'amount',
      'credit_amount',
      'value',
    ],
    'amount',
  );

  const remarkCol = this.pickColumn(columns, [
    `${type}_wallet_remark`,
    `${type}_wallet_remarks`,
    'remark',
    'remarks',
    'description',
    'note',
  ]);

  const typeCol = this.pickColumn(columns, [
    'transaction_type',
    'wallet_transaction_type',
    `${type}_wallet_transaction_type`,
    'type',
  ]);

  const deletedCol = this.pickColumn(columns, ['deleted', 'is_deleted']);
  const statusCol = this.pickColumn(columns, ['status', 'is_active']);

  const createdCol = this.pickColumn(columns, [
    'createdon',
    'created_on',
    'createdAt',
    'created_at',
  ]);

  const updatedCol = this.pickColumn(columns, [
    'updatedon',
    'updated_on',
    'updatedAt',
    'updated_at',
  ]);

  const insertCols: string[] = [];
  const placeholders: string[] = [];
  const params: any[] = [];

  const addValue = (col: string | null, value: any) => {
    if (!col) return;
    insertCols.push(this.quoteIdent(col));
    placeholders.push('?');
    params.push(value);
  };

  const addNow = (col: string | null) => {
    if (!col) return;
    insertCols.push(this.quoteIdent(col));
    placeholders.push('NOW()');
  };

  addValue(agentCol, agentId);
  addValue(amountCol, input.amount);
  addValue(remarkCol, input.remark);
  addValue(typeCol, 1);
  addValue(this.pickColumn(columns, ['createdby', 'created_by', 'createdBy'], 'createdby'), actorId);
  addValue(deletedCol, 0);
  addValue(statusCol, 1);
  addNow(createdCol);
  addNow(updatedCol);

  await this.prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(
      `
        INSERT INTO ${this.quoteIdent(tableName)}
          (${insertCols.join(', ')})
        VALUES
          (${placeholders.join(', ')})
      `,
      ...params,
    );

    const walletField = type === 'cash' ? 'total_cash_wallet' : 'total_coupon_wallet';

    await tx.dvi_agent.update({
      where: { agent_ID: agentId },
      data: {
        [walletField]: {
          increment: input.amount,
        },
      } as any,
    });
  });

  return {
    ok: true,
    agent_ID: agentId,
    wallet_type: type,
    amount: input.amount,
    remark: input.remark,
  };
}


 /** ---------- LIGHTWEIGHT NAMES LIST ---------- */
  async listNames() {
    const agents = await this.prisma.dvi_agent.findMany({
      where: { deleted: 0, status: 1 },
      select: {
        agent_ID: true,
        agent_name: true,
        agent_lastname: true,
        agent_city: true,
      },
      orderBy: { agent_ID: 'desc' },
    });

    const { cityMap } = await this.getGeoNameMaps({
      countryIds: [],
      stateIds: [],
      cityIds: agents.map((a) => a.agent_city ?? 0).filter(Boolean) as number[],
    });

     const companyNameMap = await this.getCompanyNameMapByAgentIds(
      agents.map((a) => a.agent_ID),
    );

    return agents.map((a) => {
      const cityLabel = a.agent_city ? cityMap.get(a.agent_city) ?? null : null;
      const companyName = companyNameMap.get(a.agent_ID) ?? null;

      return {
        id: a.agent_ID,
        name: this.buildAgentCompanyLocationDisplayName(
          {
            ...a,
            company_name: companyName,
          },
          cityLabel,
        ),
      };
    });
  }

 /** ---------- MUTATIONS ---------- */
  async create(
  payload: CreateAgentDto,
) {
  const now =
    new Date();

  const created =
    await this.prisma
      .$transaction(
        async (tx) => {
          return withAgentCodeGenerationLock(
            tx as any,
            async () => {
              const companyName =
                String(
                  payload.agent_company_name ??
                    '',
                ).trim();

              const agentCode =
                await generateUniqueAgentCode(
                  tx as any,
                  companyName ||
                    payload.agent_name,
                );

              const {
                agent_code:
                  _ignoredAgentCode,

                agent_company_name:
                  _ignoredCompanyName,

                ...agentPayload
              } =
                payload as any;

              /*
               * Prisma's generated dvi_agent
               * model currently does not expose
               * agent_code.
               */
              const agent =
                await tx.dvi_agent
                  .create({
                    data: {
                      ...agentPayload,

                      deleted: 0,
                      status: 1,
                      createdon: now,
                      updatedon: now,
                    },
                  });

              /*
               * Preserve the generated Agent code
               * directly in the DB.
               */
              await tx.$executeRaw`
                UPDATE dvi_agent
                SET agent_code = ${agentCode}
                WHERE agent_ID = ${agent.agent_ID}
              `;

              return {
                agent_ID:
                  agent.agent_ID,

                agent_code:
                  agentCode,
              };
            },
          );
        },
      );

  return created;
}
  async update(id: number, payload: UpdateAgentDto) {
    const exists = await this.prisma.dvi_agent.findFirst({
      where: { agent_ID: id, deleted: 0 },
      select: { agent_ID: true },
    });
    if (!exists) throw new NotFoundException('Agent not found');

    const { agent_code: _ignoredAgentCode, ...agentPayload } = payload as any;
    await this.prisma.dvi_agent.update({
      where: { agent_ID: id },
      data: {
        ...agentPayload,
        updatedon: new Date(),
      },
    });
    return { agent_ID: id, updated: true };
  }

  async softDelete(id: number) {
    const exists = await this.prisma.dvi_agent.findFirst({
      where: { agent_ID: id, deleted: 0 },
      select: { agent_ID: true },
    });
    if (!exists) throw new NotFoundException('Agent not found');

    await this.prisma.dvi_agent.update({
      where: { agent_ID: id },
      data: { deleted: 1, updatedon: new Date() },
    });
    return { agent_ID: id, deleted: true };
  }

  /** Admin account-wide Agent login control; invalidate all previously issued sessions. */
  async toggleLogin(agentId: number, enable: boolean) {
    if (!Number.isSafeInteger(agentId) || agentId <= 0 || typeof enable !== 'boolean') {
      throw new BadRequestException('Invalid Agent login request');
    }
    return this.prisma.$transaction(async (tx) => {
      // Serialize competing ON/OFF operations for this Agent.
      const agents = await tx.$queryRaw<Array<{ agent_ID: number; agent_email_id: string | null; createdon: Date | null }>>`
        SELECT agent_ID, agent_email_id, createdon FROM dvi_agent
        WHERE agent_ID = ${agentId} AND deleted = 0
        FOR UPDATE
      `;
      if (!agents.length) throw new NotFoundException('Agent not found');
      const where = {
        agent_id: agentId,
        deleted: 0,
        roleID: { in: [SystemRole.AGENT, SystemRole.VEHICLE_AGENT] },
      };
      const users = await tx.dvi_users.findMany({
        where,
        orderBy: { userID: 'desc' },
        select: { userID: true, status: true, userapproved: true, userbanned: true, useremail: true, createdon: true, roleID: true },
      });
      if (!users.length) throw new NotFoundException('Agent login account not found');
      const now = new Date();
      if (!enable) {
        // Never short-circuit on the latest row: older rows may still be usable.
        const result = await tx.dvi_users.updateMany({
          where,
          data: {
            userapproved: 0, userbanned: 1, status: 0,
            login_session_version: { increment: 1 }, updatedon: now,
          },
        });
        return { agent_ID: agentId, login_enabled: false, changed: result.count > 0 };
      }
      if (users.some(u => u.roleID === SystemRole.AGENT && isAgentMappingQuarantined(u.userID))) {
        throw new BadRequestException('Conflicting agent account mapping. Verify ownership before enabling login.');
      }
      if (users.some(u => u.status === 1 && u.userapproved === 1 && u.userbanned === 0)) {
        return { agent_ID: agentId, login_enabled: true, changed: false };
      }
      // Re-enable only the latest linked login; older disabled duplicates stay disabled.
      // Increment again so even tokens issued before this patch cannot revive.
      await tx.dvi_users.update({
        where: { userID: users[0].userID },
        data: {
          userapproved: 1, userbanned: 0, status: 1,
          login_session_version: { increment: 1 }, updatedon: now,
        },
      });
      return { agent_ID: agentId, login_enabled: true, changed: true };
    });
  }
}
