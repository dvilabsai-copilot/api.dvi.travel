import { ForbiddenException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { elasticAiConfig } from './elastic-ai-provider';
import type { ElasticUsageResponse, ElasticUsageTotals } from './elastic-contract';
import { elasticRates, elasticRateVersion } from './elastic-cost';

type Usage = Pick<Prisma.dvi_elastic_ai_usageGetPayload<{}>, 'plan_id' | 'operation' | 'mode' | 'group_hash' | 'model' |
  'rate_version' | 'known_nano_usd' | 'reserved_nano_usd' | 'local_reuses' | 'adopted' | 'input_tokens' |
  'read_tokens' | 'write_tokens' | 'output_tokens'>;
export function tallyElasticUsage(rows: Usage[]): ElasticUsageTotals {
  let known = 0n, unresolved = 0n;
  const sum = { attempts: rows.length, localReuses: 0, adopted: 0, unknown: 0, input: 0, cachedRead: 0, cacheWrite: 0, output: 0 };
  for (const row of rows) {
    sum.localReuses += row.local_reuses;
    sum.adopted += Number(row.adopted);
    if (row.known_nano_usd === null) {
      sum.unknown++;
      unresolved += row.reserved_nano_usd;
    } else known += row.known_nano_usd;
    sum.input += row.input_tokens ?? 0;
    sum.cachedRead += row.read_tokens ?? 0;
    sum.cacheWrite += row.write_tokens ?? 0;
    sum.output += row.output_tokens ?? 0;
  }
  return { ...sum, knownNanoUsd: known.toString(), unresolvedNanoUsd: unresolved.toString() };
}

export async function readElasticUsage(db: Prisma.TransactionClient, planId: number, family: number,
  authorized: boolean): Promise<ElasticUsageResponse> {
  if (!authorized) throw new ForbiddenException();
  const rows = await db.dvi_elastic_ai_usage.findMany({ where: { family_plan_id: family },
    select: { plan_id: true, operation: true, mode: true, group_hash: true, model: true, rate_version: true,
      known_nano_usd: true, reserved_nano_usd: true, local_reuses: true, adopted: true, input_tokens: true,
      read_tokens: true, write_tokens: true, output_tokens: true },
    orderBy: { created_at: 'asc' },
  });
  const groups = new Map<string, Usage[]>();
  for (const row of rows) {
    const key = JSON.stringify([row.operation, row.mode, row.group_hash, row.model, row.rate_version, row.plan_id === planId]);
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  const config = elasticAiConfig();
  const fxValue = Number(process.env.ELASTIC_FX_INR_PER_USD);
  const date = process.env.ELASTIC_FX_DATE ?? '';
  const source = process.env.ELASTIC_FX_SOURCE?.trim().slice(0, 120);
  const fx = Number.isFinite(fxValue) && fxValue > 0 && /^\d{4}-\d{2}-\d{2}$/.test(date) && source
    ? { inrPerUsd: fxValue, source, date } : null;
  return {
    revision: tallyElasticUsage(rows.filter(row => row.plan_id === planId)), family: tallyElasticUsage(rows),
    budgetNanoUsd: String(config.budget), callLimit: config.callLimit, rateVersion: elasticRateVersion, fx,
    rates: Object.entries(elasticRates).map(([model, rate]) => ({
      model, input: Number(rate.input), read: Number(rate.read), write: Number(rate.write), output: Number(rate.output),
    })),
    breakdown: [...groups.values()].map(rows => {
      const row = rows[0];
      return { operation: row.operation, mode: row.mode, model: row.model, dayGroup: row.group_hash.slice(0, 12),
        rateVersion: row.rate_version, revision: row.plan_id === planId, ...tallyElasticUsage(rows) };
    }),
  };
}
