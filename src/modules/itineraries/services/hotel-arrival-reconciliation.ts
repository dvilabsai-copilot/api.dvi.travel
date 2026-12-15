import { BadRequestException } from '@nestjs/common';
import type { Prisma, dvi_itinerary_route_details } from '@prisma/client';
import { resolveSupplierAirportPickup } from '../engines/helpers/airport-supplier-pickup.helper';
import { DistanceHelper, MIN_TRAVEL_MINUTES } from '../engines/helpers/distance.helper';
import { dailyKmLimit, dailyLimitMessage, dailyViolations } from '../engines/helpers/strict-daily-km.helper';
import { minutesToDurationTime, secondsToTime, timeToSeconds } from '../engines/helpers/time.helper';
import { TimeConverter } from '../engines/helpers/time-converter';
import { TimelineTravelDataService } from '../engines/helpers/timeline-travel-data.service';
import { normaliseViaSelectedHotspotIds } from '../utils/via-selected-hotspot-mode';
import { loadMandatoryRoadMetric } from './itinerary-route-road-matrix.service';
import { matchingHotelPoint } from './matching-hotel-point';
import { tripPoint } from './trip-advisor-road';

type Night = Pick<dvi_itinerary_route_details, 'itinerary_route_ID' | 'vehicle_usage' | 'no_of_days' |
  'next_visiting_location' | 'route_end_time' | 'via_selected_hotspot_ids'>;

// Replace only the generated drive and its check-in marker. Rebuilding the
// whole day would reselect visits and could move lunch or manual stops.
export async function refreshFinalHotelArrival(
  tx: Prisma.TransactionClient, planId: number, night: Night, readRoad = loadMandatoryRoadMetric,
) {
  if (night.vehicle_usage !== 'ACTIVE' || normaliseViaSelectedHotspotIds(night.via_selected_hotspot_ids).length) return;
  const routeId = night.itinerary_route_ID;
  const where = { itinerary_plan_ID: planId, itinerary_route_ID: routeId, status: 1, deleted: 0 };
  const rows = await tx.dvi_itinerary_route_hotspot_details.findMany({
    where, orderBy: [{ hotspot_start_time: 'asc' }, { route_hotspot_ID: 'asc' }],
    select: { route_hotspot_ID: true, itinerary_route_ID: true, item_type: true, hotspot_ID: true,
      hotspot_start_time: true, hotspot_end_time: true, hotspot_travelling_distance: true, hotspot_traveling_time: true,
      allow_via_route: true, allow_break_hours: true, hotspot_plan_own_way: true, is_conflict: true },
  });
  const checkin = rows[rows.length - 1], drive = rows[rows.length - 2];
  if (drive?.item_type !== 5 || checkin.item_type !== 6 || drive.is_conflict || checkin.is_conflict ||
      drive.hotspot_plan_own_way || checkin.hotspot_plan_own_way || rows.some(r => r.allow_via_route) ||
      timeToSeconds(checkin.hotspot_start_time) !== timeToSeconds(drive.hotspot_end_time) ||
      timeToSeconds(checkin.hotspot_end_time) !== timeToSeconds(checkin.hotspot_start_time)) return;

  // A break does not change the departure point. Never treat a split transfer
  // or another movement after the visit as a direct drive from that visit.
  const visit = rows.slice(0, -2).reverse().find(r => !(r.item_type === 3 && r.allow_break_hours));
  if (visit?.item_type !== 4 || !visit.hotspot_ID || await tx.dvi_itinerary_via_route_details.count({ where })) return;
  const stop = await tx.dvi_hotspot_place.findUnique({
    where: { hotspot_ID: visit.hotspot_ID }, select: { hotspot_latitude: true, hotspot_longitude: true },
  });
  const origin = tripPoint(stop?.hotspot_latitude, stop?.hotspot_longitude);
  const local = await new TimelineTravelDataService().getHotelDetailsForRoute(tx, planId, routeId);
  if (local?.isHouseboat) return;
  const destination = local?.hotelId
    ? await matchingHotelPoint(tx, local.hotelId, night.next_visiting_location ?? '')
    : (await resolveSupplierAirportPickup(tx, planId, routeId)).point;
  const road = origin && destination && await readRoad(origin, destination);
  if (!road) throw new BadRequestException(`Day ${night.no_of_days}. Cannot verify the drive from the last visit to the selected hotel.`);

  const distance = road.distanceKm.toFixed(2);
  const duration = minutesToDurationTime(Math.max(MIN_TRAVEL_MINUTES, Math.ceil(road.durationMinutes)));
  const buffer = await new DistanceHelper().getBufferTime(tx, 2);
  const arrival = timeToSeconds(drive.hotspot_start_time) + timeToSeconds(duration) + timeToSeconds(buffer);
  if (arrival >= 86400 || (night.route_end_time && arrival > timeToSeconds(night.route_end_time))) {
    throw new BadRequestException(`Day ${night.no_of_days}. The selected hotel cannot be reached before the scheduled end of the day.`);
  }
  const settings = await tx.dvi_global_settings.findFirst({
    where: { status: 1, deleted: 0 }, select: { itinerary_distance_limit: true },
  });
  const violations = dailyViolations([night], rows.map(row => row === drive
    ? { ...row, hotspot_travelling_distance: distance } : row), dailyKmLimit(settings?.itinerary_distance_limit));
  if (violations.length) throw new BadRequestException(dailyLimitMessage(violations));

  const end = TimeConverter.toDate(secondsToTime(arrival));
  await tx.dvi_itinerary_route_hotspot_details.update({
    where: { route_hotspot_ID: drive.route_hotspot_ID },
    data: { hotspot_travelling_distance: distance, hotspot_traveling_time: TimeConverter.toDate(duration),
      itinerary_travel_type_buffer_time: TimeConverter.toDate(buffer), hotspot_end_time: end, updatedon: new Date() },
  });
  await tx.dvi_itinerary_route_hotspot_details.update({
    where: { route_hotspot_ID: checkin.route_hotspot_ID },
    data: { hotspot_start_time: end, hotspot_end_time: end, updatedon: new Date() },
  });
}
