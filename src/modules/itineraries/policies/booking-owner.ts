import { Prisma } from '@prisma/client';
import { denyBooking, requireOwner } from '../../auth/booking-wallet.policy';

// A draft can change between authorization and payment, including during supplier calls.
export async function lockBookingOwner(tx: Prisma.TransactionClient, planId: number,
                                       owner: number, quote: string, userId: number) {
  const [row] = await tx.$queryRaw<Array<{ agent_id: number; itinerary_quote_ID: string }>>`
    SELECT agent_id, itinerary_quote_ID FROM dvi_itinerary_plan_details
    WHERE itinerary_plan_ID = ${planId} AND deleted = 0 FOR UPDATE`;
  if (!row || !quote || row.itinerary_quote_ID !== quote) {
    denyBooking(userId, planId, 'missing or changed quote');
  }
  requireOwner(row.agent_id, owner, userId, planId);
}
