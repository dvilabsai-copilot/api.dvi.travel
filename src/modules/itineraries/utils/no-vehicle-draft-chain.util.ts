import type { Prisma } from '@prisma/client';
import { BadRequestException } from '@nestjs/common';

type ChainReader = Pick<Prisma.TransactionClient, 'dvi_itinerary_plan_details' | 'dvi_itinerary_route_details'>;
const chainSelect = { itinerary_plan_ID: true, itinerary_quote_ID: true,
  continued_from_plan_ID: true, continuation_root_quote_ID: true, agent_id: true,
  quotation_status: true, status: true, deleted: true } as const;
type ChainPlan = Prisma.dvi_itinerary_plan_detailsGetPayload<{ select: typeof chainSelect }>;

/** The root is included even though only child plans have continuation_root_quote_ID. */
async function relatedPlans(tx: ChainReader, anchor: ChainPlan): Promise<ChainPlan[]> {
  const root = anchor.continuation_root_quote_ID || anchor.itinerary_quote_ID;
  if (!root) return [anchor];
  const rows = await tx.dvi_itinerary_plan_details.findMany({
    where: { deleted: 0, OR: [ { itinerary_quote_ID: root }, { continuation_root_quote_ID: root } ] },
    select: chainSelect,
  });
  return [...new Map([anchor, ...rows].map(row => [row.itinerary_plan_ID, row])).values()];
}

/** Permit only a complete, linear, unconfirmed draft chain with no booking dependencies.
 * No Vehicle remains a gated draft feature, never a booking-confirmation feature. */
export async function assertNoVehicleDraftChainEligible(tx: Prisma.TransactionClient, anchorId: number, agentId: number, expectedRoot?: string) {
  const anchor = await tx.dvi_itinerary_plan_details.findUnique({ where: { itinerary_plan_ID: anchorId }, select: chainSelect });
  const reject = () => { throw new BadRequestException('No Vehicle requires an unconfirmed, editable itinerary draft without booking, finance or published records.'); };
  if (!anchor) return reject();
  const root = anchor.continuation_root_quote_ID || anchor.itinerary_quote_ID;
  if (!root || (expectedRoot && expectedRoot !== root)) return reject();
  const plans = await relatedPlans(tx, anchor);
  if (plans.some(p => p.deleted !== 0 || p.status !== 1 || p.quotation_status !== 0 || p.agent_id !== agentId || /-R\d+$/i.test(p.itinerary_quote_ID || ''))) return reject();
  const roots = plans.filter(p => !p.continued_from_plan_ID && p.itinerary_quote_ID === root);
  if (roots.length !== 1) return reject();
  const seen = new Set<number>();
  let current: ChainPlan | undefined = roots[0];
  while (current) {
    if (seen.has(current.itinerary_plan_ID)) return reject();
    seen.add(current.itinerary_plan_ID);
    const children: ChainPlan[] = plans.filter(p => p.continued_from_plan_ID === current!.itinerary_plan_ID);
    if (children.length > 1) return reject();
    current = children[0];
  }
  if (seen.size !== plans.length || !seen.has(anchorId)) return reject();
  // Appending a new leg must extend the tail, never fork an existing journey.
  if (expectedRoot && plans.some(p => p.continued_from_plan_ID === anchorId)) return reject();
  const ids = [...seen];
  const counts = await Promise.all([
    tx.dvi_itinerary_plan_details.count({ where: { continued_from_plan_ID: { in: ids }, itinerary_plan_ID: { notIn: ids }, deleted: 0 } }),
    tx.dvi_confirmed_itinerary_plan_details.count({ where: { itinerary_plan_ID: { in: ids } } }),
    tx.dvi_hotel_block_request.count({ where: { itinerary_plan_id: { in: ids } } }),
    tx.dvi_itinerary_offline_hotel_booking.count({ where: { itinerary_plan_id: { in: ids } } }),
    tx.tbo_hotel_booking_attempt.count({ where: { itinerary_plan_ID: { in: ids } } }),
    tx.dvi_accounts_itinerary_details.count({ where: { itinerary_plan_ID: { in: ids } } }),
    tx.public_itinerary_links.count({ where: { itineraryPlanId: { in: ids } } }),
  ]);
  if (counts.some(count => count > 0)) return reject();
  return ids;
}

/** Protect even an Active sibling from starting confirmation/payment while a linked
 * draft still contains a No Vehicle day. Check the current plan first. */
export async function hasNoVehicleInDraftChain(tx: ChainReader, planId: number): Promise<boolean> {
  if (await tx.dvi_itinerary_route_details.count({ where: { itinerary_plan_ID: planId, deleted: 0, vehicle_usage: 'STANDBY' } })) return true;
  const anchor = await tx.dvi_itinerary_plan_details.findUnique({ where: { itinerary_plan_ID: planId }, select: chainSelect });
  if (!anchor) return false; // Existing missing-plan validation remains authoritative.
  const ids = (await relatedPlans(tx, anchor)).map(p => p.itinerary_plan_ID).filter(id => id !== planId);
  if (!ids.length) return false;
  return (await tx.dvi_itinerary_route_details.count({ where: { itinerary_plan_ID: { in: ids }, deleted: 0, vehicle_usage: 'STANDBY' } })) > 0;
}
