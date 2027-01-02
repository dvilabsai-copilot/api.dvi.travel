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
import { parseDurationToMinutes } from './distance.helper';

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
    allowAirportPickupWarnings?: boolean;
    /** Enable an earlier pickup while respecting any scheduled blocks before it. */
    earliestAdjustedPickupSeconds?: number;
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
): Promise<HotspotDetailRow & { adjustedAirportPickupTime?: Date }> {
  const { planId, routeId, locationId, hotelId, source, destination, pickupSeconds, reportDeadlineSeconds, order, userId } = input;
  const [hotelPickup, stored] = await Promise.all([
    hotelId ? matchingHotelPoint(tx, hotelId, source) : Promise.resolve(null),
    locationId ? tx.dvi_stored_locations.findFirst({
      where: { location_ID: BigInt(locationId), status: 1, deleted: 0 },
      select: { source_location: true, source_location_lattitude: true, source_location_longitude: true, destination_location: true, destination_location_lattitude: true, destination_location_longitude: true, distance: true, duration: true },
    }) : null,
  ]);
  const supplierPoint = !hotelId && input.verifiedSupplierPickup ? tripPoint(input.verifiedSupplierPickup.lat, input.verifiedSupplierPickup.lon) : null;
  const plannedPair = !hotelId && !supplierPoint && input.allowStoredSource === true
    ? await resolveStoredAirportPair(tx, stored, source, destination) : null;
  const terminal = plannedPair?.to ?? (stored?.destination_location?.trim().toLowerCase() === destination.trim().toLowerCase()
    ? tripPoint(stored?.destination_location_lattitude, stored?.destination_location_longitude) : null);
  const pickup = hotelPickup ?? supplierPoint ?? plannedPair?.from ?? null;
  const roads = pickup && terminal ? await readRoads([pickup, terminal], undefined, 2000, true) : null;
  const measuredLeg = roads?.[0]?.[1];
  const verifiedRoad = measuredLeg && measuredLeg.every(value => Number.isFinite(value) && value > 0);
  const sameDayPickup = Number.isSafeInteger(pickupSeconds) && pickupSeconds >= 0 && pickupSeconds < 86400;
  if (!verifiedRoad && !(input.allowAirportPickupWarnings && sameDayPickup)) {
    throw new BadRequestException('Cannot verify the road transfer from the selected hotel to ' + destination + '. Check the hotel and airport route coordinates.');
  }

  const storedMinutes = !verifiedRoad ? parseDurationToMinutes(stored?.duration) : null;
  const storedKm = stored?.distance ?? 0;
  const matchingStoredRoute = stored?.source_location?.trim().toLowerCase() === source.trim().toLowerCase() &&
    stored?.destination_location?.trim().toLowerCase() === destination.trim().toLowerCase();
  const canUseEstimate = !verifiedRoad && matchingStoredRoute && Number.isFinite(storedKm) && storedKm > 0 &&
    storedMinutes !== null && storedMinutes > 0 && (storedKm > 0.5 || storedMinutes <= 30) &&
    pickupSeconds + bufferedRoadMinutes(storedMinutes, true) * 60 < 86400;
  const [roadMinutes, km] = verifiedRoad ? measuredLeg : canUseEstimate ? [storedMinutes, storedKm] : [0, null];
  const tripMinutes = roadMinutes > 0 ? bufferedRoadMinutes(roadMinutes, true) : 0;
  const arrivalSeconds = pickupSeconds + tripMinutes * 60;
  const margin = Math.max(arrivalMarginMinutes(/\bdomestic\b/i.test(destination) ? 'domestic' : 'international'),
    Math.ceil((input.minimumReportingMarginSeconds ?? 0) / 60));
  const arrivalTarget = reportDeadlineSeconds - margin * 60;
  const window = { deadline: reportDeadlineSeconds,
    travel: roadMinutes * 60, buffer: (tripMinutes - roadMinutes) * 60, margin: margin * 60,
    reserveLeisure: input.reserveLeisure === true };
  let slot = verifiedRoad ? airportTransferSlot({ ...window, pickup: pickupSeconds }) : null;
  const latestPickup = arrivalTarget - tripMinutes * 60;
  let adjustedAirportPickupTime: Date | undefined;
  // An earlier flight can put the old pickup at or after the new reporting
  // deadline. Still calculate the latest verified same-day pickup when the
  // caller explicitly permits adjustment; never move an explicit pickup edit.
  if (verifiedRoad && !slot && sameDayPickup &&
      Number.isSafeInteger(reportDeadlineSeconds) && reportDeadlineSeconds > 0 && reportDeadlineSeconds < 86400 &&
      input.earliestAdjustedPickupSeconds !== undefined &&
      Number.isSafeInteger(input.earliestAdjustedPickupSeconds) && input.earliestAdjustedPickupSeconds >= 0 &&
      latestPickup >= input.earliestAdjustedPickupSeconds && latestPickup < pickupSeconds) {
    slot = airportTransferSlot({ ...window, pickup: latestPickup });
    if (slot) adjustedAirportPickupTime = TimeConverter.secondsToDate(latestPickup);
  }

  let airportPickupWarning: string | undefined;
  if (!verifiedRoad) {
    airportPickupWarning = 'The hotel pickup to ' + destination + ' could not be verified. ' +
      (canUseEstimate ? 'The timeline uses the saved city-to-airport estimate.' : 'The airport transfer is unscheduled.') +
      ' Review the pickup and transfer in Itinerary Details before travel.';
  } else if (!slot) {
    const clock = (seconds: number) => secondsToTime(seconds).slice(0, 5);
    const pickupAdvice = latestPickup >= 0 ? ' Pick up by ' + clock(latestPickup) + '.' : '';
    const canSaveLateTransfer = input.allowAirportPickupWarnings &&
      [pickupSeconds, reportDeadlineSeconds, roadMinutes, margin].every(Number.isSafeInteger) &&
      pickupSeconds >= 0 && reportDeadlineSeconds > pickupSeconds && reportDeadlineSeconds < 86400 &&
      margin >= 0 && arrivalTarget >= 0 && arrivalSeconds > arrivalTarget && arrivalSeconds < 86400;
    if (!canSaveLateTransfer) {
      throw new BadRequestException(
        'The saved pickup at ' + clock(pickupSeconds) + ' reaches ' + destination + ' at ' +
        clock(arrivalSeconds) + ' and misses the required ' + margin + '-minute reporting margin.' + pickupAdvice,
      );
    }
    airportPickupWarning = 'The ' + clock(pickupSeconds) + ' pickup is expected to reach ' + destination +
      ' at ' + clock(arrivalSeconds) + ', after the ' + clock(arrivalTarget) + ' reporting cutoff.' + pickupAdvice;
  }

  return {
    itinerary_plan_ID: planId,
    itinerary_route_ID: routeId,
    item_type: 7,
    hotspot_order: order,
    hotspot_start_time: TimeConverter.toDate(secondsToTime(slot?.start ?? pickupSeconds)),
    hotspot_end_time: TimeConverter.toDate(secondsToTime(slot?.end ?? arrivalSeconds)),
    hotspot_traveling_time: TimeConverter.toDate(secondsToTime(roadMinutes * 60)),
    itinerary_travel_type_buffer_time: TimeConverter.toDate(secondsToTime((tripMinutes - roadMinutes) * 60)),
    hotspot_travelling_distance: km === null ? null : String(km),
    ...(adjustedAirportPickupTime ? { adjustedAirportPickupTime } : {}),
    ...(airportPickupWarning ? { isConflict: true, conflictReason: airportPickupWarning, airportPickupWarning } : {}),
    createdby: userId,
    status: 1,
    deleted: 0,
  };
}
