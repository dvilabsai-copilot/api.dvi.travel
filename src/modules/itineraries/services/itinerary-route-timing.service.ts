// FILE: src/modules/itineraries/services/itinerary-route-timing.service.ts

import { Injectable, BadRequestException, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../../prisma.service';
import { HotspotEngineService } from '../engines/hotspot-engine.service';
import { TimeConverter } from '../engines/helpers/time-converter';
import {
  TransportEarlyArrivalOption,
  isTransportIntercityTransfer,
  transportEarlyArrivalCutoffMinutes,
} from '../transport-early-arrival';
import { RouteVehicleRestrictionService } from '../../route-vehicle-restrictions/route-vehicle-restriction.service';
import { isIntercityHotelArrival } from './arrival-hotel-policy.service';
import { lockItineraryForRebuild, withRebuildTransactionRetry } from '../utils/rebuild-transaction.util';

type RouteTimingCallbacks = Record<string, (...args: any[]) => any>;

@Injectable()
export class ItineraryRouteTimingService {
  private callbacks: RouteTimingCallbacks = {};

  constructor(
    private readonly prisma: PrismaService,
    private readonly hotspotEngine: HotspotEngineService,
    private readonly routeVehicleRestrictions: RouteVehicleRestrictionService,
  ) {}

  setCallbacks(callbacks: RouteTimingCallbacks): void {
    this.callbacks = { ...this.callbacks, ...callbacks };
  }

  public async updateRouteTimes(
    planId: number,
    routeId: number,
    startTime: string,
    endTime: string,
    previousDayBillingDecisionProvided?: boolean,
    previousDayBillingConfirmed?: boolean,
    transportEarlyArrivalOption?: TransportEarlyArrivalOption | null,
    transportEarlyArrivalHotelName?: string | null,
transportEarlyArrivalLocationName?: string | null,
    transportEarlyArrivalRestMinutes?: number | null,
    changeType?: 'ROUTE_START' | 'ROUTE_END' | 'FINAL_DAY_DEPARTURE',
    userId: number = 1,
  ) {
 console.log(`[updateRouteTimes] planId=${planId}, routeId=${routeId}, startTime=${startTime}, endTime=${endTime}, changeType=${changeType}`);

    const normalizedPlanId = Number(planId || 0);
    const normalizedRouteId = Number(routeId || 0);
    let normalizedStartTime = String(startTime || '').trim();
    let normalizedEndTime = String(endTime || '').trim();
    const normalizedDecisionProvided = Boolean(previousDayBillingDecisionProvided);
    const normalizedDecisionConfirmed = Boolean(previousDayBillingConfirmed);
    const hhmmss = /^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/;

    if (!normalizedPlanId || !normalizedRouteId) {
      throw new BadRequestException('planId and routeId are required');
    }

    if (!hhmmss.test(normalizedStartTime) || !hhmmss.test(normalizedEndTime)) {
      throw new BadRequestException('startTime and endTime must be in HH:MM:SS format');
    }

    const toTimeString = (value: unknown): string => {
      if (typeof value === 'string' && value.trim()) {
        return TimeConverter.toTimeString(value.trim());
      }
      return TimeConverter.toTimeString(value as any);
    };

    const combineDateAndTimeUtc = (routeDateValue: unknown, hhmmssTime: string): Date => {
      const routeDate = routeDateValue instanceof Date ? routeDateValue : new Date(routeDateValue as any);
      if (!Number.isFinite(routeDate.getTime())) {
        throw new BadRequestException('Invalid itinerary_route_date while computing itinerary boundary');
      }
      const [h, m, s] = hhmmssTime.split(':').map((v) => Number(v || 0));
      return new Date(
        Date.UTC(
          routeDate.getUTCFullYear(),
          routeDate.getUTCMonth(),
          routeDate.getUTCDate(),
          h,
          m,
          s,
        ),
      );
    };

    const subtractOneUtcDay = (value: Date): Date => {
      const d = new Date(value);
      d.setUTCDate(d.getUTCDate() - 1);
      return d;
    };

    const startTimeSeconds = (() => {
      const [h, m, s] = normalizedStartTime.split(':').map((v) => Number(v || 0));
      return (h * 3600) + (m * 60) + s;
    })();
 const isEarlyArrivalWindow = startTimeSeconds >= 3600 && startTimeSeconds < 28800; // 01:00:0007:59:59

    const isTransportEarlyArrival = startTimeSeconds < transportEarlyArrivalCutoffMinutes() * 60;

    const transactionResult = await withRebuildTransactionRetry(() => this.prisma.$transaction(async (tx) => {
      await lockItineraryForRebuild(tx, normalizedPlanId);
 // 1) Verify target route belongs to this plan
      const targetRoute = await (tx as any).dvi_itinerary_route_details.findFirst({
        where: {
          itinerary_route_ID: normalizedRouteId,
          itinerary_plan_ID: normalizedPlanId,
          deleted: 0,
        },
        select: {
          itinerary_route_ID: true,
          itinerary_route_date: true,
          no_of_days: true,
          next_visiting_location: true,
          location_name: true,
          vehicle_usage: true,
        },
      });

      if (!targetRoute) {
        const otherRecord = await (tx as any).dvi_itinerary_route_details.findUnique({
          where: { itinerary_route_ID: normalizedRouteId },
          select: { itinerary_plan_ID: true, deleted: true },
        });
        if (otherRecord) {
          throw new BadRequestException(
            `Route ${normalizedRouteId} belongs to plan ${otherRecord.itinerary_plan_ID}, not ${normalizedPlanId}`,
          );
        }
        throw new BadRequestException(`Route ${normalizedRouteId} not found`);
      }

      const plan = await (tx as any).dvi_itinerary_plan_details.findFirst({
        where: { itinerary_plan_ID: normalizedPlanId, deleted: 0 },
        select: {
          itinerary_preference: true,
          arrival_location: true,
          trip_end_date_and_time: true,
          departure_type: true,
          transport_early_arrival_option: true,
          transport_early_arrival_hotel_name: true,
          transport_early_arrival_location_name: true,
          transport_early_arrival_rest_minutes: true,
        },
      });

      if (!plan) {
        throw new NotFoundException(`Itinerary plan ${normalizedPlanId} not found`);
      }

      const lastActiveRoute = await (tx as any).dvi_itinerary_route_details.findFirst({
        where: {
          itinerary_plan_ID: normalizedPlanId,
          deleted: 0,
          status: 1,
        },
        orderBy: [
          { no_of_days: 'desc' },
          { itinerary_route_date: 'desc' },
          { itinerary_route_ID: 'desc' },
        ],
        select: {
          itinerary_route_ID: true,
          route_end_time: true,
        },
      });

      const isLastRouteUpdated =
        Number(lastActiveRoute?.itinerary_route_ID || 0) === normalizedRouteId;

      if (changeType === 'FINAL_DAY_DEPARTURE' && !isLastRouteUpdated) {
        throw new BadRequestException('Final departure can only be updated on the last route');
      }

      const currentPlanDepartureTime = plan.trip_end_date_and_time
        ? toTimeString(plan.trip_end_date_and_time)
        : '';

      const currentLastRouteEndTime = lastActiveRoute?.route_end_time
        ? toTimeString(lastActiveRoute.route_end_time)
        : '';

      const departureType = Number(plan.departure_type || 0);

 // Earlier route-time updates could incorrectly copy the buffered last-route
 // end into trip_end_date_and_time. Treat that known flight/train state as
 // equivalent to the untouched default so existing affected plans self-heal.
      const hasLegacyBufferedDepartureCorruption =
        (departureType === 1 || departureType === 2) &&
        currentPlanDepartureTime !== '' &&
        currentPlanDepartureTime === currentLastRouteEndTime;

      const shouldAutoExpandFinalDay =
        departureType !== 1 &&
        changeType === 'ROUTE_START' &&
        isLastRouteUpdated &&
        (
          currentPlanDepartureTime === '12:00:00' ||
          hasLegacyBufferedDepartureCorruption
        );

 // The actual departure and the route scheduling cutoff are different values.
 // A final-day start edit expands an untouched/default departure to 23:00.
      let effectiveEndTime = normalizedEndTime;
      // A pickup-only edit must not rewrite the saved flight time or expand the reporting cutoff.
      if (departureType === 1 && isLastRouteUpdated && changeType === 'ROUTE_START') {
        if (!hhmmss.test(currentPlanDepartureTime) || !hhmmss.test(currentLastRouteEndTime)) throw new BadRequestException('Set a valid final flight departure before editing pickup.');
        const sec = (s: string) => s.split(':').reduce((a, b) => a * 60 + Number(b), 0);
        const cutoff = Math.min(sec(currentLastRouteEndTime), sec(currentPlanDepartureTime) - 7200);
        if (cutoff <= startTimeSeconds) throw new BadRequestException('Pickup must be before the airport reporting deadline.');
        effectiveEndTime = [Math.floor(cutoff / 3600), Math.floor(cutoff / 60) % 60, cutoff % 60].map(n => String(n).padStart(2, '0')).join(':');
      }
      let departureTimeForPlan: string | null = null;
      let autoExpandedFinalDayDeparture = false;

      if (changeType === 'FINAL_DAY_DEPARTURE' || shouldAutoExpandFinalDay) {
        departureTimeForPlan = shouldAutoExpandFinalDay
          ? '23:00:00'
          : normalizedEndTime;
        autoExpandedFinalDayDeparture = shouldAutoExpandFinalDay;

        const bufferSeconds = (() => {
          switch (departureType) {
 case 1: return 2 * 3600; // flight
 case 2: return 1 * 3600; // train
 default: return 0; // road
          }
        })();

        const [h, m, s] = departureTimeForPlan.split(':').map(Number);
        const totalSec = h * 3600 + m * 60 + s - bufferSeconds;

        if (totalSec < 0) {
          throw new BadRequestException(
            `Departure time ${departureTimeForPlan} is too early for the selected departure type (buffer ${bufferSeconds}s)`,
          );
        }

        const newH = Math.floor(totalSec / 3600);
        const newM = Math.floor((totalSec % 3600) / 60);
        const newS = totalSec % 60;
        effectiveEndTime =
          String(newH).padStart(2, '0') + ':' +
          String(newM).padStart(2, '0') + ':' +
          String(newS).padStart(2, '0');
      }

       // Reject invalid ordinary day windows before persisting.
      // Earlier flight departure retains its verified pickup adjustment.
      if (
        changeType !== 'FINAL_DAY_DEPARTURE' &&
        effectiveEndTime <= normalizedStartTime
      ) {
        throw new BadRequestException(
          'Day End Time must be later than Day Start Time.',
        );
      }

// 2) Persist requested route start/end times
      await (tx as any).dvi_itinerary_route_details.update({
        where: { itinerary_route_ID: normalizedRouteId },
        data: {
          route_start_time: TimeConverter.toDate(normalizedStartTime),
          route_end_time: TimeConverter.toDate(effectiveEndTime),
          updatedon: new Date(),
        },
      });

 // 3) Recompute itinerary-level trip boundaries from route rows.
 // If Day-1 route time changed, itinerary start/pickup must follow route day-1 start.
      const commonRouteWhere = {
        itinerary_plan_ID: normalizedPlanId,
        deleted: 0,
        status: 1,
      };

      const routeBoundarySelect = {
        itinerary_route_ID: true,
        itinerary_route_date: true,
        no_of_days: true,
        next_visiting_location: true,
        location_name: true,
        route_start_time: true,
        route_end_time: true,
      };

      const [firstRoute, lastRoute] = await Promise.all([
        (tx as any).dvi_itinerary_route_details.findFirst({
          where: commonRouteWhere,
          orderBy: [
            { no_of_days: 'asc' },
            { itinerary_route_date: 'asc' },
            { itinerary_route_ID: 'asc' },
          ],
          select: routeBoundarySelect,
        }),
        (tx as any).dvi_itinerary_route_details.findFirst({
          where: commonRouteWhere,
          orderBy: [
            { no_of_days: 'desc' },
            { itinerary_route_date: 'desc' },
            { itinerary_route_ID: 'desc' },
          ],
          select: routeBoundarySelect,
        }),
      ]);

      if (!firstRoute || !lastRoute) {
        throw new BadRequestException(`No active routes found for plan ${normalizedPlanId}`);
      }

      const firstRouteStartTime = toTimeString(firstRoute.route_start_time);
      const lastRouteStartTime = toTimeString(lastRoute.route_start_time);
      const lastRouteEndTime = toTimeString(lastRoute.route_end_time);

      const itineraryStartDateTime = combineDateAndTimeUtc(
        firstRoute.itinerary_route_date,
        firstRouteStartTime,
      );

      const lastRouteStartDateTime = combineDateAndTimeUtc(
        lastRoute.itinerary_route_date,
        lastRouteStartTime,
      );
      const itineraryEndDateTime = combineDateAndTimeUtc(
        lastRoute.itinerary_route_date,
        lastRouteEndTime,
      );
      if (itineraryEndDateTime.getTime() < lastRouteStartDateTime.getTime()) {
        itineraryEndDateTime.setUTCDate(itineraryEndDateTime.getUTCDate() + 1);
      }

      const isDay1RouteUpdated = Number(firstRoute.itinerary_route_ID) === normalizedRouteId &&
        changeType !== 'FINAL_DAY_DEPARTURE';
      const shouldApplyPreviousDayBilling = isDay1RouteUpdated &&
        normalizedDecisionProvided && normalizedDecisionConfirmed && isEarlyArrivalWindow &&
        !isIntercityHotelArrival({
          cityNameA: plan.arrival_location || firstRoute.location_name,
          cityNameB: firstRoute.next_visiting_location,
        });

 // Persist previous-day billing decision as marker rows for hotel-details rendering.
      if (isDay1RouteUpdated) {
        const existingMarkerRows = await (tx as any).dvi_itinerary_plan_hotel_details.findMany({
          where: {
            itinerary_plan_id: normalizedPlanId,
            itinerary_route_id: normalizedRouteId,
            hotel_required: 2,
            hotel_id: 0,
            deleted: 0,
          },
          select: {
            group_type: true,
            itinerary_route_date: true,
            itinerary_route_location: true,
          },
        });

        if (shouldApplyPreviousDayBilling) {
          const firstRouteDate = new Date(firstRoute.itinerary_route_date as any);
          if (!Number.isNaN(firstRouteDate.getTime())) {
            const previousDayDate = subtractOneUtcDay(
              new Date(Date.UTC(
                firstRouteDate.getUTCFullYear(),
                firstRouteDate.getUTCMonth(),
                firstRouteDate.getUTCDate(),
                0,
                0,
                0,
              )),
            );
            const routeLocation = String(
              (firstRoute as any).next_visiting_location ||
              (firstRoute as any).location_name ||
              '',
            ).trim();

            const expectedDateIso = previousDayDate.toISOString().slice(0, 10);
            const expectedGroups = new Set([1, 2, 3, 4]);

            const markersAlreadyUpToDate =
              existingMarkerRows.length === 4 &&
              existingMarkerRows.every((row: any) => {
                const rowDateIso = new Date(row.itinerary_route_date as any).toISOString().slice(0, 10);
                const rowGroup = Number(row.group_type || 0);
                const rowLocation = String(row.itinerary_route_location || '').trim();
                return (
                  expectedGroups.has(rowGroup) &&
                  rowDateIso === expectedDateIso &&
                  rowLocation === (routeLocation || '')
                );
              });

            if (!markersAlreadyUpToDate) {
              if (existingMarkerRows.length > 0) {
                await (tx as any).dvi_itinerary_plan_hotel_details.deleteMany({
                  where: {
                    itinerary_plan_id: normalizedPlanId,
                    itinerary_route_id: normalizedRouteId,
                    hotel_required: 2,
                    hotel_id: 0,
                    deleted: 0,
                  },
                });
              }

              const markerRows = [1, 2, 3, 4].map((groupType) => ({
                group_type: groupType,
                itinerary_plan_id: normalizedPlanId,
                itinerary_route_id: normalizedRouteId,
                itinerary_route_date: previousDayDate,
                itinerary_route_location: routeLocation || null,
                hotel_required: 2,
                hotel_id: 0,
                total_no_of_rooms: 0,
                total_hotel_cost: 0,
                total_hotel_tax_amount: 0,
                createdby: 1,
                createdon: new Date(),
                status: 1,
                deleted: 0,
              }));

              await (tx as any).dvi_itinerary_plan_hotel_details.createMany({
                data: markerRows,
              });
            }

            const hotelCheckOutDate = new Date(Date.UTC(
              firstRouteDate.getUTCFullYear(),
              firstRouteDate.getUTCMonth(),
              firstRouteDate.getUTCDate(),
              0,
              0,
              0,
            ));
            hotelCheckOutDate.setUTCDate(hotelCheckOutDate.getUTCDate() + 1);
            const actualArrivalDateIso = itineraryStartDateTime.toISOString().slice(0, 10);
            const earlyCheckInNote =
              `Guest has opted for early morning check-in with extra payment. ` +
              `Room to be blocked from ${expectedDateIso}, with actual guest arrival/check-in ` +
              `on ${actualArrivalDateIso} at ${firstRouteStartTime}.`;

            await (tx as any).dvi_itinerary_plan_hotel_details.updateMany({
              where: {
                itinerary_plan_id: normalizedPlanId,
                itinerary_route_id: normalizedRouteId,
                hotel_required: 1,
                hotel_id: { gt: 0 },
                deleted: 0,
              },
              data: {
                hotel_check_in_date: previousDayDate,
                actual_guest_arrival_at: itineraryStartDateTime,
                hotel_check_out_date: hotelCheckOutDate,
                early_checkin: 1,
                early_checkin_extra_payment_applicable: 1,
                early_checkin_payment_status: 'EXTRA_PAYMENT_APPLICABLE',
                early_checkin_note: earlyCheckInNote,
                updatedon: new Date(),
              },
            });
          }
        } else {
          if (existingMarkerRows.length > 0) {
            await (tx as any).dvi_itinerary_plan_hotel_details.deleteMany({
              where: {
                itinerary_plan_id: normalizedPlanId,
                itinerary_route_id: normalizedRouteId,
                hotel_required: 2,
                hotel_id: 0,
                deleted: 0,
              },
            });
          }

          await (tx as any).dvi_itinerary_plan_hotel_details.updateMany({
            where: {
              itinerary_plan_id: normalizedPlanId,
              itinerary_route_id: normalizedRouteId,
              hotel_required: 1,
              hotel_id: { gt: 0 },
              deleted: 0,
            },
            data: {
              hotel_check_in_date: null,
              actual_guest_arrival_at: null,
              hotel_check_out_date: null,
              early_checkin: 0,
              early_checkin_extra_payment_applicable: 0,
              early_checkin_payment_status: null,
              early_checkin_note: null,
              updatedon: new Date(),
            },
          });
        }
      }

      const planUpdateData: any = {
        updatedon: new Date(),
      };

      if (departureTimeForPlan) {
        planUpdateData.trip_end_date_and_time = combineDateAndTimeUtc(
          lastRoute.itinerary_route_date,
          departureTimeForPlan,
        );
      }

      if (isDay1RouteUpdated) {
        planUpdateData.trip_start_date_and_time = itineraryStartDateTime;
        planUpdateData.pick_up_date_and_time = itineraryStartDateTime;

        const isTransportOnly = Number(plan.itinerary_preference) === 2;
        const requiresTransportPreference = isTransportEarlyArrival && !isTransportIntercityTransfer(
          firstRoute.location_name,
          firstRoute.next_visiting_location,
        );
        if (isTransportOnly && requiresTransportPreference) {
          const nextOption = transportEarlyArrivalOption ?? plan.transport_early_arrival_option;
          if (!Object.values(TransportEarlyArrivalOption).includes(nextOption)) {
            throw new BadRequestException({
              code: 'TRANSPORT_EARLY_ARRIVAL_PREFERENCE_REQUIRED',
              message: 'Select an early-arrival preference before updating Day 1.',
            });
          }

          planUpdateData.transport_early_arrival_option = nextOption;

          planUpdateData.transport_early_arrival_hotel_name =
            nextOption === TransportEarlyArrivalOption.HOTEL_REST
              ? String(
                  transportEarlyArrivalHotelName ??
                  (nextOption === plan.transport_early_arrival_option
                    ? plan.transport_early_arrival_hotel_name
                    : '') ??
                  '',
                ).trim() || null
              : null;

planUpdateData.transport_early_arrival_location_name =
  nextOption === TransportEarlyArrivalOption.AIRPORT_LOUNGE ||
  nextOption === TransportEarlyArrivalOption.RESTAURANT_REST ||
  nextOption === TransportEarlyArrivalOption.OTHER_LOCATION
    ? String(
        transportEarlyArrivalLocationName ??
          (nextOption === plan.transport_early_arrival_option
            ? plan.transport_early_arrival_location_name
            : '') ??
          '',
      ).trim() || null
    : null;

          planUpdateData.transport_early_arrival_rest_minutes =
            nextOption === TransportEarlyArrivalOption.HOTEL_REST
              ? Number(
                  transportEarlyArrivalRestMinutes ??
                  (nextOption === plan.transport_early_arrival_option
                    ? plan.transport_early_arrival_rest_minutes
                    : null) ??
                  180,
                )
              : nextOption === TransportEarlyArrivalOption.REFRESHMENT_BEFORE_SIGHTSEEING
                ? 60
                : Number(
                    transportEarlyArrivalRestMinutes ??
                    (nextOption === plan.transport_early_arrival_option
                      ? plan.transport_early_arrival_rest_minutes
                      : null) ??
                    60,
                  );
      } else if (isTransportOnly) {
  planUpdateData.transport_early_arrival_option = null;
  planUpdateData.transport_early_arrival_hotel_name = null;
  planUpdateData.transport_early_arrival_location_name = null;
  planUpdateData.transport_early_arrival_rest_minutes = null;
}
      }

      await (tx as any).dvi_itinerary_plan_details.updateMany({
        where: {
          itinerary_plan_ID: normalizedPlanId,
          deleted: 0,
        },
        data: planUpdateData,
      });

 // 4) Rebuild itinerary timeline rows (same core build as createPlan hotspot stage)
      const rerunDepartureAutoAdd = departureTimeForPlan !== null && departureTimeForPlan !== currentPlanDepartureTime;
      const adjustEarlierAirportPickup = changeType === 'FINAL_DAY_DEPARTURE' &&
        isLastRouteUpdated && departureType === 1 && departureTimeForPlan !== null &&
        hhmmss.test(currentPlanDepartureTime) && departureTimeForPlan < currentPlanDepartureTime &&
        Number(firstRoute.itinerary_route_ID) !== normalizedRouteId;
      let effectiveStartTime = normalizedStartTime;
      const rebuildResult = isDay1RouteUpdated
        ? await this.hotspotEngine.rebuildRouteHotspots(tx, normalizedPlanId)
        : await this.hotspotEngine.rebuildRouteHotspots(tx, normalizedPlanId, undefined, {
          scopeToRouteId: normalizedRouteId,
          ...(rerunDepartureAutoAdd ? { preserveExistingHotspots: false, allowScopedSameCityFallback: true } : {}),
          prepareAirportSightseeingWindow: isLastRouteUpdated && departureType === 1 &&
            (changeType === 'ROUTE_START' || changeType === 'FINAL_DAY_DEPARTURE' || changeType === 'ROUTE_END'),
          ...(adjustEarlierAirportPickup ? { adjustLateAirportPickup: true } : {}),
        });
      // The engine only adjusts the pickup after measuring a feasible airport
      // transfer. Use that persisted clock for validation and the API response.
      if (rebuildResult.adjustedAirportPickupRouteId === normalizedRouteId) {
        const updatedRoute = await tx.dvi_itinerary_route_details.findFirst({
          where: { itinerary_route_ID: normalizedRouteId, itinerary_plan_ID: normalizedPlanId, deleted: 0, status: 1 },
          select: { route_start_time: true },
        });
        const adjustedStart = updatedRoute?.route_start_time == null ? '' : toTimeString(updatedRoute.route_start_time);
        if (!adjustEarlierAirportPickup || !hhmmss.test(adjustedStart) ||
            adjustedStart >= normalizedStartTime || adjustedStart >= effectiveEndTime) {
          throw new BadRequestException('The earlier airport pickup could not be verified. No timing change was saved.');
        }
        effectiveStartTime = adjustedStart;
      }
      if (isLastRouteUpdated && departureType === 1 && String(targetRoute.vehicle_usage || '') !== 'STANDBY' && /\bairport\b/i.test(String(targetRoute.next_visiting_location || ''))) {
        const terminalRows = await tx.dvi_itinerary_route_hotspot_details.findMany({ where: {
          itinerary_plan_ID: normalizedPlanId, itinerary_route_ID: normalizedRouteId, item_type: 7, status: 1, deleted: 0,
        }});
        const flight = departureTimeForPlan || currentPlanDepartureTime;
        const seconds = (value: unknown) => {
          if (value == null || (value instanceof Date && !Number.isFinite(value.getTime()))) return NaN;
          const time = toTimeString(value);
          return hhmmss.test(time) ? time.split(':').reduce((a, b) => a * 60 + Number(b), 0) : NaN;
        };
        const deadline = Math.min(seconds(effectiveEndTime), seconds(flight) - 7200);
        const terminal = terminalRows[0];
        const start = seconds(terminal?.hotspot_start_time), end = seconds(terminal?.hotspot_end_time);
        const travel = seconds(terminal?.hotspot_traveling_time);
        const buffer = terminal?.itinerary_travel_type_buffer_time == null ? 0 : seconds(terminal.itinerary_travel_type_buffer_time);
        if (terminalRows.length !== 1 || ![deadline,start,end,travel,buffer].every(Number.isFinite) ||
            start < seconds(effectiveStartTime) || travel <= 0 || buffer < 0 || end - start < travel + buffer || end > deadline) {
          throw new BadRequestException('The airport transfer cannot be verified within the reporting deadline. Adjust the pickup or remove sightseeing. No timing change was saved.');
        }
      }
      await this.routeVehicleRestrictions.assertPersistedPlan(
        normalizedPlanId,
        `route-time:${normalizedPlanId}:${normalizedRouteId}`,
        tx,
      );

      return {
        success: true,
        planId: normalizedPlanId,
        routeId: normalizedRouteId,
        routeTimes: {
          startTime: effectiveStartTime,
          endTime: effectiveEndTime,
          departureTime: departureTimeForPlan,
        },
        itineraryBoundaries: {
          tripStartDateTime: isDay1RouteUpdated ? itineraryStartDateTime.toISOString() : null,
          tripEndDateTime: departureTimeForPlan
            ? combineDateAndTimeUtc(lastRoute.itinerary_route_date, departureTimeForPlan).toISOString()
            : plan.trip_end_date_and_time
              ? new Date(plan.trip_end_date_and_time).toISOString()
              : itineraryEndDateTime.toISOString(),
          day1RouteUpdated: isDay1RouteUpdated,
        },
        finalDayDeparture: {
          autoExpanded: autoExpandedFinalDayDeparture,
          pickupAdjusted: effectiveStartTime !== normalizedStartTime,
          pickupTime: effectiveStartTime,
          departureTime: departureTimeForPlan,
          routeEndTime: effectiveEndTime,
        },
        rebuildSummary: rebuildResult.rebuildSummary,
        warnings: rebuildResult.warnings,
        previousDayBillingDecision: {
          decisionProvided: normalizedDecisionProvided,
          confirmed: normalizedDecisionConfirmed,
          markerCreated: shouldApplyPreviousDayBilling,
        },
      };
    }, { timeout: 180000, maxWait: 20000 }));

 // Route time changes can change active hotspot segments, sightseeing KM,
 // travel KM, running time, extra KM, and vehicle pricing.
 // Therefore vehicle pricing must be rebuilt after the timeline rebuild.
    await this.hotspotEngine.rebuildParkingCharges(normalizedPlanId, Number(userId || 1));

    await this.callbacks.forceRebuildVehiclePricingAfterHotspotChange(
      normalizedPlanId,
      normalizedRouteId,
    );

    return {
      ...transactionResult,
      parkingChargesRebuilt: true,
      vehiclePricingRebuilt: true,
      pricePreserved: false,
    };
  }

 /**
   * Get confirmed itinerary data with hotels for cancellation page
 */
}

