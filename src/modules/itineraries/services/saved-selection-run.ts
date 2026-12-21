import type { Prisma } from '@prisma/client';

type Reader = Pick<Prisma.TransactionClient, 'dvi_destination_planning_runs'>;

// MySQL can exhaust its sort buffer on a single long trip's evidence JSON.
// Order only IDs, then fetch the pinned record under the same quote and plan.
export async function savedSelectionRun(db: Reader, quote: string, planId: number, runId?: number | null) {
  const where = { kind:'selection', scope:quote, request:{path:'$.planId',equals:planId} };
  const runs = db.dvi_destination_planning_runs;
  const id = runId ?? (await runs.findFirst({where,orderBy:{id:'desc'},select:{id:true}}))?.id;
  if (!id) return null;
  return runs.findFirst({where:{...where,id},select:{id:true,created_at:true,result:true}});
}
