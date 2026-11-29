import { PrismaService } from '../../../prisma.service';
import { hotelDateOnly } from './hotel-stay-pricing.util';

export function hotelDatesBetween(checkIn: string, checkOut: string): number {
  return (Date.parse(checkOut) - Date.parse(checkIn)) / 86_400_000;
}

/** Extend the hotel window without changing the itinerary's physical dates or route IDs. */
export async function withEarlyArrivalHotelCheckIn<T extends {
  itinerary_route_ID: number;
  itinerary_route_date: Date | string;
}>(prisma: PrismaService, planId: number, routes: T[]): Promise<Array<T & { hotelCheckInDate?: string }>> {
  const first = routes[0];
  if (!first) return routes;

  const date = hotelDateOnly(first.itinerary_route_date);
  const previous = new Date(`${date}T00:00:00.000Z`);
  if (!Number.isFinite(previous.getTime())) return routes;
  previous.setUTCDate(previous.getUTCDate() - 1);
  const marker = await prisma.dvi_itinerary_plan_hotel_details.findFirst({
    where: {
      itinerary_plan_id: planId,
      itinerary_route_id: first.itinerary_route_ID,
      itinerary_route_date: previous,
      hotel_required: 2,
      hotel_id: 0,
      status: 1,
      deleted: 0,
    },
    select: { itinerary_plan_hotel_details_ID: true },
  });
  return marker ? [{ ...first, hotelCheckInDate: previous.toISOString().slice(0, 10) }, ...routes.slice(1)] : routes;
}
