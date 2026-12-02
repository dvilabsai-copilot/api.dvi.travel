import { Prisma, PrismaClient } from '@prisma/client';
import { writeFile } from 'node:fs/promises';
import {
  formatVsrQuoteId,
  MAX_VSR_MONTHLY_QUOTE_SEQUENCE,
  parseMonthlyQuoteId,
} from '../src/modules/itineraries/utils/vsr-quote-id.util';

async function main() {
  const [month, ...options] = process.argv.slice(2);
  const consolidate = options[0] === '--consolidate';
  const [mode, backupFile, ...extra] = consolidate ? options.slice(1) : options;
  const apply = mode === '--apply';
  if (!month || !/^\d{4}(0[1-9]|1[0-2])$/.test(month) ||
    extra.length || (mode && (!apply || !backupFile))) {
    throw new Error('Usage: renumber-dvi-monthly-quotes YYYYMM [--consolidate] [--apply /path/to/backup.json]');
  }

  const prisma = new PrismaClient();
  try {
    const result = await prisma.$transaction(async (tx) => {
      const legacyPrefix = `DVI${month}`;
      if (apply) {
        await tx.$executeRaw`
          INSERT INTO dvi_itinerary_vsr_quote_sequence (quote_month, last_sequence)
          VALUES (${month}, 0)
          ON DUPLICATE KEY UPDATE quote_month = quote_month
        `;
      }
      const monthPrefix = new RegExp(`^[A-Z]{3,6}${month}`, 'i');
      const discovered = (await tx.dvi_itinerary_plan_details.findMany({
        where: { itinerary_quote_ID: consolidate ? { contains: month } : { startsWith: legacyPrefix } },
        select: { itinerary_plan_ID: true, itinerary_quote_ID: true, createdon: true },
      })).filter(plan => !consolidate || monthPrefix.test(plan.itinerary_quote_ID ?? ''));
      const prefixes = [...new Set(discovered.map(plan =>
        (plan.itinerary_quote_ID ?? '').match(monthPrefix)?.[0]?.toUpperCase() ?? legacyPrefix,
      ))];
      const plans = apply && prefixes.length
        ? await tx.$queryRaw<typeof discovered>`
            SELECT itinerary_plan_ID, itinerary_quote_ID, createdon FROM dvi_itinerary_plan_details
            WHERE ${Prisma.join(prefixes.map(prefix =>
              Prisma.sql`itinerary_quote_ID LIKE ${`${prefix}%`}`,
            ), ' OR ')}
            FOR UPDATE
          `
        : discovered;
      const entries = plans.map(plan => {
        const original = plan.itinerary_quote_ID ?? '';
        const parsed = parseMonthlyQuoteId(original);
        if (!parsed || (!consolidate && parsed.prefix !== 'DVI') || parsed.month !== month ||
          !Number.isSafeInteger(parsed.sequence) || parsed.sequence < 1) {
          throw new Error(`Invalid monthly quote ID: ${original}`);
        }
        return { plan, original, parsed };
      });
      const [counter] = consolidate
        ? await tx.$queryRaw<Array<{ last_sequence: number }>>`
            SELECT last_sequence FROM dvi_itinerary_vsr_quote_sequence
            WHERE quote_month = ${month} ${apply ? Prisma.sql`FOR UPDATE` : Prisma.empty}
          `
        : [];
      let highestSequence = counter?.last_sequence ?? 0;
      for (const { parsed } of entries) {
        if (parsed.prefix === 'VSR') highestSequence = Math.max(highestSequence, parsed.sequence);
      }
      const families = new Map<string, number>();
      const renames = entries
        .filter(({ parsed }) => parsed.prefix !== 'VSR')
        .sort((a, b) => (a.plan.createdon?.getTime() ?? Number.MAX_SAFE_INTEGER) -
          (b.plan.createdon?.getTime() ?? Number.MAX_SAFE_INTEGER) ||
          a.plan.itinerary_plan_ID - b.plan.itinerary_plan_ID)
        .map(({ plan, original, parsed }) => {
          let sequence = parsed.sequence;
          if (consolidate) {
            const family = `${parsed.prefix}${parsed.sequence}`;
            const existing = families.get(family);
            if (existing === undefined) {
              sequence = highestSequence + 1;
              families.set(family, sequence);
            } else {
              sequence = existing;
            }
          }
          if (sequence > MAX_VSR_MONTHLY_QUOTE_SEQUENCE) {
            throw new Error(`The VSR monthly limit of ${MAX_VSR_MONTHLY_QUOTE_SEQUENCE} would be exceeded for ${month}`);
          }
          highestSequence = Math.max(highestSequence, sequence);
          return {
            planId: plan.itinerary_plan_ID,
            original,
            replacement: formatVsrQuoteId(month, sequence, parsed.suffix),
          };
        });
      const replacements = renames.map(({ replacement }) => replacement);
      if (new Set(replacements.map(value => value.toUpperCase())).size !== replacements.length) {
        throw new Error('Multiple legacy quotes would receive the same VSR ID');
      }
      const collision = await tx.dvi_itinerary_plan_details.findFirst({
        where: { itinerary_quote_ID: { in: replacements } },
        select: { itinerary_quote_ID: true },
      });
      if (collision) throw new Error(`Target quote already exists: ${collision.itinerary_quote_ID}`);

      const originals = renames.map(({ original }) => original);
      const references = {
        confirmed: await tx.dvi_confirmed_itinerary_plan_details.count({ where: { itinerary_quote_ID: { in: originals } } }),
        accounts: await tx.dvi_accounts_itinerary_details.count({ where: { itinerary_quote_ID: { in: originals } } }),
        continuations: await tx.dvi_itinerary_plan_details.count({ where: { continuation_root_quote_ID: { in: originals } } }),
        revisions: await tx.dvi_itinerary_quote_revision.count({ where: { quote_id: { in: originals } } }),
        hotelCache: await tx.dvi_itinerary_hotel_search_cache.count({ where: { quote_id: { in: originals } } }),
        hotelPreviews: await tx.dvi_itinerary_hotel_availability_preview.count({ where: { quote_id: { in: originals } } }),
      };
      const report = { month, highestSequence, renames, references, ...(consolidate ? { families: families.size } : {}) };
      if (!apply || !renames.length) return report;

      await writeFile(backupFile, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      for (const { planId, original, replacement } of renames) {
        const before = JSON.stringify(original);
        const after = JSON.stringify(replacement);
        await tx.dvi_itinerary_plan_details.update({
          where: { itinerary_plan_ID: planId },
          data: { itinerary_quote_ID: replacement },
        });
        await tx.dvi_itinerary_plan_details.updateMany({
          where: { continuation_root_quote_ID: original },
          data: { continuation_root_quote_ID: replacement },
        });
        await tx.dvi_confirmed_itinerary_plan_details.updateMany({
          where: { itinerary_quote_ID: original },
          data: { itinerary_quote_ID: replacement },
        });
        await tx.dvi_accounts_itinerary_details.updateMany({
          where: { itinerary_quote_ID: original },
          data: { itinerary_quote_ID: replacement },
        });
        await tx.$executeRaw`
          UPDATE dvi_itinerary_quote_revision
          SET quote_id = ${replacement},
            frozen_cost_breakdown = REPLACE(frozen_cost_breakdown, ${before}, ${after}),
            frozen_hotels = REPLACE(frozen_hotels, ${before}, ${after})
          WHERE quote_id = ${original}
        `;
        await tx.$executeRaw`
          UPDATE dvi_itinerary_hotel_search_cache
          SET quote_id = ${replacement}, full_payload = REPLACE(full_payload, ${before}, ${after})
          WHERE quote_id = ${original}
        `;
        await tx.$executeRaw`
          UPDATE dvi_itinerary_hotel_availability_preview
          SET quote_id = ${replacement}, payload_json = REPLACE(payload_json, ${before}, ${after})
          WHERE quote_id = ${original}
        `;
      }
      await tx.$executeRaw`
        UPDATE dvi_itinerary_vsr_quote_sequence
        SET last_sequence = GREATEST(last_sequence, ${highestSequence})
        WHERE quote_month = ${month}
      `;
      return report;
    }, { timeout: 60000 });
    process.stdout.write(JSON.stringify({ applied: apply, ...result }) + '\n');
  } finally {
    await prisma.$disconnect();
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
