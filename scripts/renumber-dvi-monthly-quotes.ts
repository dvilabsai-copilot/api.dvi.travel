import { PrismaClient } from '@prisma/client';
import { writeFile } from 'node:fs/promises';
import {
  formatVsrQuoteId,
  MAX_VSR_MONTHLY_QUOTE_SEQUENCE,
  parseMonthlyQuoteId,
} from '../src/modules/itineraries/utils/vsr-quote-id.util';

async function main() {
  const [month, mode, backupFile, ...extra] = process.argv.slice(2);
  const apply = mode === '--apply';
  if (!month || !/^\d{4}(0[1-9]|1[0-2])$/.test(month) ||
    extra.length || (mode && (!apply || !backupFile))) {
    throw new Error('Usage: renumber-dvi-monthly-quotes YYYYMM [--apply /path/to/backup.json]');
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
      const plans = apply
        ? await tx.$queryRaw<Array<{ itinerary_plan_ID: number; itinerary_quote_ID: string }>>`
            SELECT itinerary_plan_ID, itinerary_quote_ID FROM dvi_itinerary_plan_details
            WHERE itinerary_quote_ID LIKE ${`${legacyPrefix}%`} FOR UPDATE
          `
        : await tx.dvi_itinerary_plan_details.findMany({
            where: { itinerary_quote_ID: { startsWith: legacyPrefix } },
            select: { itinerary_plan_ID: true, itinerary_quote_ID: true },
          });
      let highestSequence = 0;
      const renames = plans.map((plan) => {
        const original = plan.itinerary_quote_ID ?? '';
        const parsed = parseMonthlyQuoteId(original);
        if (parsed?.prefix !== 'DVI' || parsed.month !== month ||
          parsed.sequence < 1 || parsed.sequence > MAX_VSR_MONTHLY_QUOTE_SEQUENCE) {
          throw new Error(`Invalid legacy quote ID: ${original}`);
        }
        highestSequence = Math.max(highestSequence, parsed.sequence);
        return {
          planId: plan.itinerary_plan_ID,
          original,
          replacement: formatVsrQuoteId(month, parsed.sequence, parsed.suffix),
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
      const report = { month, highestSequence, renames, references };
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
