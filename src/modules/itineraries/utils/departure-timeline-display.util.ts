import { isEmptyDepartureLeisureTimeline, isStandaloneDirectAirportTransfer } from './departure-fit-here-policy.util';
import { normalizeHotelDisplayName } from './hotel-selection-identity.util';

/** A departure transfer is already visible; do not invent a breakfast gap. */
export function shouldOmitSyntheticDepartureStart(input: {
  routeIndex: number;
  routeCount: number;
  rows: Array<{ item_type?: number | string | null }>;
}): boolean {
  return input.routeIndex === input.routeCount - 1 &&
    input.rows.some(row => Number(row.item_type) === 7) &&
    !input.rows.some(row => [1, 4].includes(Number(row.item_type)));
}

type AirportPickupRow = {
  item_type?: number | string | null;
  hotspot_traveling_time?: Date | string | null;
  itinerary_travel_type_buffer_time?: Date | string | null;
};

/** Recognize both saved direct-transfer shapes emitted by the airport scheduler. */
export function resolveDirectAirportHotelPickup(
  rows: AirportPickupRow[],
  hotelName: string | null | undefined,
  isEstimatedPickup: boolean,
): string | null {
  const pickup = normalizeHotelDisplayName(hotelName);
  if (isEstimatedPickup || !pickup) return null;
  return isEmptyDepartureLeisureTimeline(rows) || isStandaloneDirectAirportTransfer(rows) ? pickup : null;
}
