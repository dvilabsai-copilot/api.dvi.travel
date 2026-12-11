import { BadRequestException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { arrivalMarginMinutes, bufferedRoadMinutes } from '../../services/arrival-time-policy';
import { matchingHotelPoint } from '../../services/matching-hotel-point';
import { tripAdvisorRoadTable, tripPoint } from '../../services/trip-advisor-road';
import { secondsToTime } from './time.helper';
import { TimeConverter } from './time-converter';
import type { HotspotDetailRow } from './types';
import { airportTransferSlot } from './airport-departure-window.helper';
import { resolveStoredAirportPair } from './airport-supplier-pickup.helper';

export async function buildDirectAirportTransfer(
  tx: Prisma.TransactionClient,
  input: {
    planId: number;
    routeId: number;
    locationId: number | null;
    hotelId: number | null;
    /** Only a transport-only route may use its exact stored source endpoint. */
    allowStoredSource?: boolean;
    reserveLeisure?: boolean;
    minimumReportingMarginSeconds?: number;
    verifiedSupplierPickup?: { lat: number; lon: number } | null;
    source: string;
    destination: string;
    pickupSeconds: number;
    reportDeadlineSeconds: number;
    order: number;
    userId: number;
  },
  readRoads = tripAdvisorRoadTable,
): Promise<HotspotDetailRow> {
  const { planId, routeId, locationId, hotelId, source, destination, pickupSeconds, reportDeadlineSeconds, order, userId } = input;
  const [hotelPickup, stored] = await Promise.all([
    hotelId ? matchingHotelPoint(tx, hotelId, source) : Promise.resolve(null),
    locationId ? tx.dvi_stored_locations.findFirst({
      where: { location_ID: BigInt(locationId), status: 1, deleted: 0 },
      select: { source_location: true, source_location_lattitude: true, source_location_longitude: true, destination_location: true, destination_location_lattitude: true, destination_location_longitude: true },
    }) : null,
  ]);
  const supplierPoint = !hotelId && input.verifiedSupplierPickup ? tripPoint(input.verifiedSupplierPickup.lat, input.verifiedSupplierPickup.lon) : null;
  const plannedPair = !hotelId && !supplierPoint && input.allowStoredSource === true
    ? await resolveStoredAirportPair(tx, stored, source, destination) : null;
  const terminal = plannedPair?.to ?? (stored?.destination_location?.trim().toLowerCase() === destination.trim().toLowerCase()
    ? tripPoint(stored?.destination_location_lattitude, stored?.destination_location_longitude) : null);
  const pickup = hotelPickup ?? supplierPoint ?? plannedPair?.from ?? null;
  const roads = pickup && terminal ? await readRoads([pickup, terminal], undefined, 2000, true) : null;
  const leg = roads?.[0]?.[1];
  if (!leg || leg[0] <= 0 || leg[1] <= 0) {
    throw new BadRequestException('Cannot verify the road transfer from the selected hotel to ' + destination + '. Check the hotel and airport route coordinates.');
  }

  const [roadMinutes, km] = leg;
  const tripMinutes = bufferedRoadMinutes(roadMinutes, true);
  const arrivalSeconds = pickupSeconds + tripMinutes * 60;
  const margin = Math.max(arrivalMarginMinutes(/\bdomestic\b/i.test(destination) ? 'domestic' : 'international'),
    Math.ceil((input.minimumReportingMarginSeconds ?? 0) / 60));
  const arrivalTarget = reportDeadlineSeconds - margin * 60;
  const slot = airportTransferSlot({ pickup: pickupSeconds, deadline: reportDeadlineSeconds,
    travel: roadMinutes * 60, buffer: (tripMinutes - roadMinutes) * 60, margin: margin * 60,
    reserveLeisure: input.reserveLeisure === true });
  if (!slot) {
    const latestPickup = arrivalTarget - tripMinutes * 60;
    throw new BadRequestException(
      'The saved pickup at ' + secondsToTime(pickupSeconds).slice(0, 5) + ' reaches ' + destination + ' at ' +
      secondsToTime(arrivalSeconds).slice(0, 5) + ' and misses the required ' + margin + '-minute reporting margin.' +
      (latestPickup >= 0 ? ' Pick up by ' + secondsToTime(latestPickup).slice(0, 5) + '.' : ''),
    );
  }

  return {
    itinerary_plan_ID: planId,
    itinerary_route_ID: routeId,
    item_type: 7,
    hotspot_order: order,
    hotspot_start_time: TimeConverter.toDate(secondsToTime(slot.start)),
    hotspot_end_time: TimeConverter.toDate(secondsToTime(slot.end)),
    hotspot_traveling_time: TimeConverter.toDate(secondsToTime(roadMinutes * 60)),
    itinerary_travel_type_buffer_time: TimeConverter.toDate(secondsToTime((tripMinutes - roadMinutes) * 60)),
    hotspot_travelling_distance: String(km),
    createdby: userId,
    status: 1,
    deleted: 0,
  };
}
