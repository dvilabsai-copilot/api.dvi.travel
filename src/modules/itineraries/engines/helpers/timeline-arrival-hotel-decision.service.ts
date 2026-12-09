import { Prisma } from '@prisma/client';
import { DistanceHelper } from './distance.helper';
import { resolveHouseboatSightseeingDay } from './timeline-travel-data.service';
import { secondsToTime, timeToSeconds, wrapToDay } from './time.helper';
import {
  ArrivalWindow,
  HotelFlowAction,
  HotelSearchMode,
  PolicyResolutionStatus,
  evaluateArrivalHotelPolicy,
  isIntercityHotelArrival,
} from '../../services/arrival-hotel-policy.service';

type Tx = Prisma.TransactionClient;

/** Strict business-local wall-clock values. Missing or overnight inputs do not
 * opt into the morning-airport policy. */
export function readMorningRouteClock(value: unknown): number | null {
  if (value instanceof Date && Number.isFinite(value.getTime())) {
    return value.getUTCHours() * 3600 + value.getUTCMinutes() * 60 + value.getUTCSeconds();
  }
  if (typeof value !== 'string') return null;
  const match = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim());
  if (!match) return null;
  const [hour, minute, second] = [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
  return hour < 24 && minute < 60 && second < 60
    ? hour * 3600 + minute * 60 + second : null;
}

export function isPlanAirportDepartureRoute(route: any, plan: any): boolean {
  const firstLocation = (value: unknown) => String(value ?? '').split('|')[0].trim().toLowerCase();
  const terminal = firstLocation(plan?.departure_location);
  return Number(plan?.departure_type) === 1 && terminal !== '' &&
    terminal === firstLocation(route?.next_visiting_location);
}

/** Identify a short morning reporting window, not actual sightseeing capacity. */
export function isMorningAirportReportWindow(
  start: number | null, deadline: number | null, departure: number | null,
): boolean {
  if (start === null || deadline === null || departure === null ||
      ![start, deadline, departure].every(Number.isSafeInteger)) return false;
  return start >= 0 && departure < 86400 && departure > start &&
    deadline >= start && deadline <= 12 * 3600 &&
    deadline <= Math.max(start, departure - 2 * 3600);
}

/** Match the existing airport-report deadline calculation without changing it. */
export function shouldKeepDestinationCandidatesBeforeMorningAirport(input: {
  enabled: boolean;
  eligibleForReservation: boolean;
  movementFirst: boolean;
  nextRouteIsLast: boolean;
  nextRoute: any;
  plan: any;
  departureSeconds: number | null;
  nextRouteEndBufferSeconds: number;
}): boolean {
  if (!input.enabled || !input.eligibleForReservation || input.movementFirst ||
      !input.nextRouteIsLast || !isPlanAirportDepartureRoute(input.nextRoute, input.plan)) return false;
  const start = readMorningRouteClock(input.nextRoute?.route_start_time);
  const end = readMorningRouteClock(input.nextRoute?.route_end_time);
  const departure = input.departureSeconds;
  const buffer = input.nextRouteEndBufferSeconds;
  if (start === null || end === null || departure === null || end < start ||
      !Number.isSafeInteger(buffer) || buffer < 0) return false;
  const deadline = Math.min(end + buffer, Math.max(start, departure - 2 * 3600));
  return isMorningAirportReportWindow(start, deadline, departure);
}

export interface TimelineArrivalHotelDecisionCallbacks {
  getHotelDetailsForRoute: (...args: any[]) => Promise<any>;
  canonicalCityKey: (...args: any[]) => any;
  toDateOnly: (...args: any[]) => Date;
  getArrivalPolicyDecisionStateForRoute: (...args: any[]) => Promise<any>;
  extractPlanTimeOfDaySeconds: (...args: any[]) => number | null;
  logBookingRule: (...args: any[]) => void;
  logTimeline: (...args: any[]) => void;
  getCurrentQuoteId: () => string | null;
}

export interface TimelineArrivalHotelDecisionInput {
  tx: Tx;
  planId: number;
  route: any;
  plan: any;
  isFirstRoute: boolean;
  isLastRoute: boolean;
  sourceCity: string;
  destinationCity: string;
  arrivalPoint: string;
  currentCoords?: { lat: number; lon: number };
  destCityCoords?: { lat: number; lon: number };
  routeStartTime: string;
  routeEndTime: string;
  effectiveRouteStartTime: string;
  currentTime: string;
  routeStartSeconds: number;
  routeEndSeconds: number;
  lastRouteArrivalDeadlineSeconds: number;
  computeRouteEndSeconds: (startSeconds: number) => number;
  allowMorningAirportSightseeing?: boolean;
}

export class TimelineArrivalHotelDecisionService {
  private callbacks!: TimelineArrivalHotelDecisionCallbacks;

  constructor(private readonly distanceHelper: DistanceHelper = new DistanceHelper()) {}

  setCallbacks(callbacks: TimelineArrivalHotelDecisionCallbacks): void {
    this.callbacks = callbacks;
  }

  async evaluate(input: TimelineArrivalHotelDecisionInput): Promise<any> {
    const {
      tx,
      planId,
      route,
      plan,
      isFirstRoute,
      isLastRoute,
      sourceCity,
      destinationCity,
      arrivalPoint,
      currentCoords,
      destCityCoords,
      routeStartTime,
      routeEndTime,
    } = input;
    let effectiveRouteStartTime = input.effectiveRouteStartTime;
    let currentTime = input.currentTime;
    let routeStartSeconds = input.routeStartSeconds;
    let routeEndSeconds = input.routeEndSeconds;
    let lastRouteArrivalDeadlineSeconds = input.lastRouteArrivalDeadlineSeconds;
    const computeRouteEndSeconds = input.computeRouteEndSeconds;

      const hotelInfoForRoute = await this.callbacks.getHotelDetailsForRoute(
        tx,
        planId,
        route.itinerary_route_ID,
      );

const normalizedArrivalCity =
  this.callbacks.canonicalCityKey(arrivalPoint);

const normalizedSourceCity =
  this.callbacks.canonicalCityKey(sourceCity);

const normalizedDestinationCity =
  this.callbacks.canonicalCityKey(destinationCity);

const isTransportOnly =
  Number(plan.itinerary_preference || 0) === 2;

const overnightLocationName = isTransportOnly
  ? String(
      (plan as any).transport_overnight_location_name ?? ""
    ).trim()
  : "";

const isCochinAirportArrival =
  /cochin international airport|koch[i]? international airport/i.test(
    String(arrivalPoint || "")
  );

const isCochinLocalDestination =
  /^(cochin|kochi)$/.test(normalizedDestinationCity);

// Preserve the existing classification for older itineraries.
const legacyArrivalCityStayRoute =
  (
    normalizedSourceCity === normalizedArrivalCity &&
    normalizedDestinationCity === normalizedArrivalCity
  ) ||
  (
    isTransportOnly &&
    isCochinAirportArrival &&
    isCochinLocalDestination
  );

// An explicitly saved overnight location takes precedence.
// Legacy Transport Only Cochin-local itineraries may have NULL overnight
// location even though their Day 1 route ends in Cochin. Permit a narrowly
// scoped CITY-LEVEL fallback, only with a verified stored road route.
// This is NOT proof of travel to a specific booked hotel.
const useVerifiedCochinCityFallback =
  isFirstRoute &&
  isTransportOnly &&
  !overnightLocationName &&
  isCochinAirportArrival &&
  isCochinLocalDestination &&
  this.callbacks.canonicalCityKey(String(sourceCity || "")) !== "";

const localStayLookupDestination = overnightLocationName ||
  (useVerifiedCochinCityFallback ? String(destinationCity || "").trim() : "");

let verifiedTransportLocalStay = false;

if (isFirstRoute && isTransportOnly && localStayLookupDestination) {
  const pickupName = String(arrivalPoint || "").trim();

  const storedRoute = pickupName
    ? await (tx as any).dvi_stored_locations.findFirst({
        where: {
          deleted: 0,
          source_location: pickupName,
          destination_location: localStayLookupDestination,
        },
        orderBy: {
          location_ID: "desc",
        },
        select: {
          distance: true,
          duration: true,
        },
      })
    : null;

  if (storedRoute) {
    const rawDistance = storedRoute.distance;

    const distanceKm =
      rawDistance !== null &&
      rawDistance !== undefined &&
      String(rawDistance).trim() !== "" &&
      Number.isFinite(Number(rawDistance)) &&
      Number(rawDistance) > 0
        ? Number(rawDistance)
        : null;

    const durationText = String(storedRoute.duration ?? "")
      .trim()
      .toLowerCase();

    const hoursMatch = durationText.match(
      /(\d+(?:\.\d+)?)\s*(?:hours?|hrs?)/,
    );

    const minutesMatch = durationText.match(
      /(\d+(?:\.\d+)?)\s*(?:minutes?|mins?)/,
    );

    const hasValidDuration =
      !/\bdays?\b/.test(durationText) &&
      (hoursMatch !== null || minutesMatch !== null);

    const drivingMinutes = hasValidDuration
      ? Number(hoursMatch?.[1] ?? 0) * 60 +
        Number(minutesMatch?.[1] ?? 0)
      : null;

    verifiedTransportLocalStay =
      (distanceKm !== null && distanceKm <= 75) ||
      (drivingMinutes !== null &&
        drivingMinutes > 0 &&
        drivingMinutes <= 120);
  }
}

const isArrivalCityStayRoute =
  isFirstRoute &&
  (
    isTransportOnly
      // A Transport Only local stay must be verified against the supplied
      // overnight destination; matching city labels alone do not prove
      // the document's 75 km OR 2-hour road-route condition.
      ? Boolean(localStayLookupDestination) && verifiedTransportLocalStay
      : legacyArrivalCityStayRoute
  );

      const routeDateForPolicy = route.itinerary_route_date
        ? this.callbacks.toDateOnly(new Date(route.itinerary_route_date))
        : this.callbacks.toDateOnly(new Date(plan.trip_start_date_and_time || plan.trip_start_date));

      const tripStartForPolicy =
        plan.trip_start_date_and_time instanceof Date
          ? plan.trip_start_date_and_time
          : null;

      const arrivalMinutesForPolicy = tripStartForPolicy
        ? tripStartForPolicy.getUTCHours() * 60 + tripStartForPolicy.getUTCMinutes()
        : 0;

      const arrivalDayForPolicy = tripStartForPolicy
        ? this.callbacks.toDateOnly(tripStartForPolicy).getTime() === routeDateForPolicy.getTime()
        : false;

      const decisionState =
        isFirstRoute
          ? await this.callbacks.getArrivalPolicyDecisionStateForRoute(
              tx,
              planId,
              route.itinerary_route_ID,
              routeDateForPolicy,
            )
          : {
              previousDayBillingDecisionProvided: false,
              previousDayBillingConfirmed: false,
            };

      const evaluatedArrivalPolicy =
        isFirstRoute && tripStartForPolicy
          ? evaluateArrivalHotelPolicy({
              isArrivalDay: arrivalDayForPolicy,
              arrivalMinutes: arrivalMinutesForPolicy,
              intercityArrival: !isTransportOnly && isIntercityHotelArrival({
                cityNameA: arrivalPoint || sourceCity,
                cityNameB: destinationCity,
              }),
              routeDate: routeDateForPolicy,
              previousDayBillingDecisionProvided:
                decisionState.previousDayBillingDecisionProvided,
              previousDayBillingConfirmed: decisionState.previousDayBillingConfirmed,
            })
          : null;

      const arrivalPolicyWantsHotelDeferredToEnd =
        !!evaluatedArrivalPolicy &&
        evaluatedArrivalPolicy.resolutionStatus ===
          PolicyResolutionStatus.RESOLVED &&
        evaluatedArrivalPolicy.hotelFlowAction ===
          HotelFlowAction.DIRECT_SIGHTSEEING &&
        evaluatedArrivalPolicy.deferHotelToEndOfDay === true &&
        evaluatedArrivalPolicy.goToHotelImmediately !== true &&
        evaluatedArrivalPolicy.hotelSearchMode === HotelSearchMode.SAME_DAY;

      const isEarlyArrivalAwaitingDecisionSameDayFlow =
        !!evaluatedArrivalPolicy &&
        evaluatedArrivalPolicy.arrivalWindow === ArrivalWindow.EARLY_01_TO_0759 &&
        evaluatedArrivalPolicy.resolutionStatus ===
          PolicyResolutionStatus.AWAITING_PREVIOUS_DAY_BILLING_CONFIRMATION &&
        evaluatedArrivalPolicy.deferHotelToEndOfDay &&
        evaluatedArrivalPolicy.hotelSearchMode === HotelSearchMode.SAME_DAY;

      const suppressHotelInsertionUntilEndOfDay =
        isFirstRoute &&
        (arrivalPolicyWantsHotelDeferredToEnd ||
          isEarlyArrivalAwaitingDecisionSameDayFlow);

      const isEarlyArrivalResolvedSameDayDeferredFlow =
        !!evaluatedArrivalPolicy &&
        evaluatedArrivalPolicy.arrivalWindow === ArrivalWindow.EARLY_01_TO_0759 &&
        evaluatedArrivalPolicy.resolutionStatus ===
          PolicyResolutionStatus.RESOLVED &&
        evaluatedArrivalPolicy.hotelFlowAction ===
          HotelFlowAction.DIRECT_SIGHTSEEING &&
        evaluatedArrivalPolicy.deferHotelToEndOfDay === true &&
        evaluatedArrivalPolicy.goToHotelImmediately !== true &&
        evaluatedArrivalPolicy.hotelSearchMode === HotelSearchMode.SAME_DAY;

      const arrivalPolicyAllowsHotelFirst =
        !evaluatedArrivalPolicy ||
        evaluatedArrivalPolicy.hotelFlowAction ===
          HotelFlowAction.DIRECT_HOTEL ||
        evaluatedArrivalPolicy.goToHotelImmediately === true ||
        evaluatedArrivalPolicy.deferHotelToEndOfDay !== true;

// Keep the legacy 08:00 AM -> 09:00 AM buffer only while the
// early-arrival hotel decision is still unresolved.
// Once the guest chooses same-day/direct sightseeing, respect the saved route start time.
const enforceStrictDay1EarlyArrivalDeferredFlow =
  isFirstRoute &&
  isEarlyArrivalAwaitingDecisionSameDayFlow;

const firstSightseeingMovementTime =
  enforceStrictDay1EarlyArrivalDeferredFlow ? '09:00:00' : null;

      const isEarlyArrivalPrevDayConfirmed =
        !!evaluatedArrivalPolicy &&
        evaluatedArrivalPolicy.arrivalWindow === ArrivalWindow.EARLY_01_TO_0759 &&
        evaluatedArrivalPolicy.resolutionStatus === PolicyResolutionStatus.RESOLVED &&
        evaluatedArrivalPolicy.hotelFlowAction === HotelFlowAction.DIRECT_HOTEL &&
        evaluatedArrivalPolicy.hotelSearchMode === HotelSearchMode.PREVIOUS_DAY;

      if (enforceStrictDay1EarlyArrivalDeferredFlow) {
 // Hard policy rule: Day-1 deferred hotel flow must begin with 08:00-09:00 buffer.
        effectiveRouteStartTime = '08:00:00';
        currentTime = effectiveRouteStartTime;
        routeStartSeconds = timeToSeconds(effectiveRouteStartTime);
        routeEndSeconds = computeRouteEndSeconds(routeStartSeconds);
        if (isLastRoute) {
          const departureSecondsRaw =
            this.callbacks.extractPlanTimeOfDaySeconds((plan as any).trip_end_date_and_time) ??
            this.callbacks.extractPlanTimeOfDaySeconds((plan as any).trip_end_date);
          if (departureSecondsRaw !== null) {
            let departureSeconds = departureSecondsRaw;

            if (departureSeconds < routeStartSeconds) {
              departureSeconds += 86400;
            }

            const departureBufferSeconds =
              Number((plan as any).departure_type || 0) === 1
                ? 2 * 3600
                : Number((plan as any).departure_type || 0) === 2
                  ? 1 * 3600
                  : 0;

            const reportDeadlineSeconds = Math.max(
              routeStartSeconds,
              departureSeconds - departureBufferSeconds,
            );

            lastRouteArrivalDeadlineSeconds = Math.min(routeEndSeconds, reportDeadlineSeconds);
          } else {
            lastRouteArrivalDeadlineSeconds = routeEndSeconds;
          }
        }
      }

      const arrivalHour =
        isFirstRoute && plan.trip_start_date_and_time instanceof Date
          ? plan.trip_start_date_and_time.getUTCHours()
          : null;
      const isArrivalAfterNoon =
        isFirstRoute && arrivalHour !== null && arrivalHour >= 12;
      const isSpecialDay1OnePmHotelFirstFlow =
        isFirstRoute &&
        isArrivalCityStayRoute &&
        arrivalHour === 13;

      const fullDayMarkerRaw =
        (route as any).is_full_day_trip ??
        (route as any).full_day_trip ??
        (route as any).day_trip ??
        (route as any).is_day_trip ??
        null;

      const hasReliableFullDayMarker =
        fullDayMarkerRaw !== null && fullDayMarkerRaw !== undefined;

      const isFullDayTrip = hasReliableFullDayMarker
        ? (typeof fullDayMarkerRaw === "boolean"
            ? fullDayMarkerRaw
            : Number(fullDayMarkerRaw) === 1)
        : false;

      const fallbackHotelCoords = hotelInfoForRoute?.coords || destCityCoords;

      let hotelDistanceFromArrivalKm: number | null = null;
      if (
        isFirstRoute &&
        isArrivalCityStayRoute &&
        currentCoords &&
        fallbackHotelCoords
      ) {
        hotelDistanceFromArrivalKm = this.distanceHelper.calculateHaversine(
          Number(currentCoords.lat || 0),
          Number(currentCoords.lon || 0),
          Number(fallbackHotelCoords.lat || 0),
          Number(fallbackHotelCoords.lon || 0),
        );
      }

      const shouldHotelFirstByDistance =
        isFirstRoute &&
        isArrivalCityStayRoute &&
        isArrivalAfterNoon &&
        arrivalPolicyAllowsHotelFirst &&
        hotelDistanceFromArrivalKm != null &&
        hotelDistanceFromArrivalKm <= 20;

      const shouldHotelLastByDistance =
        isFirstRoute &&
        isArrivalCityStayRoute &&
        hotelDistanceFromArrivalKm != null &&
        hotelDistanceFromArrivalKm > 20;

      this.callbacks.logBookingRule({
        rule: 'HOTEL_DISTANCE_BRANCH',
        quoteId:
          (plan as any).quote_id ??
          (plan as any).quoteId ??
          (plan as any).quote_ID ??
          null,
        planId,
        routeId: route.itinerary_route_ID,
        isFirstRoute,
        sameCityStay: isArrivalCityStayRoute,
        arrivalAfterNoon: isArrivalAfterNoon,
        hotelDistanceFromArrivalKm:
          hotelDistanceFromArrivalKm != null
            ? Number(hotelDistanceFromArrivalKm.toFixed(2))
            : null,
        shouldHotelFirstByDistance,
        shouldHotelLastByDistance,
      });

      const isHouseboatDay = resolveHouseboatSightseeingDay(
        route.prefer_houseboats,
        hotelInfoForRoute,
      );
      let forceNoSightseeingOnThisRoute = isHouseboatDay;

      const wrappedLastRouteArrivalDeadlineSeconds = wrapToDay(lastRouteArrivalDeadlineSeconds);
      const isTransferOnlyLastRouteByReportDeadline =
        isLastRoute &&
        wrappedLastRouteArrivalDeadlineSeconds <= 12 * 3600;

      if (isFirstRoute) {
        const lateArrivalHour = (plan.trip_start_date_and_time instanceof Date)
          ? plan.trip_start_date_and_time.getUTCHours()
          : parseInt(routeStartTime.split(':')[0], 10);
        const isLateOrNightArrival = lateArrivalHour >= 17 || lateArrivalHour === 0;
        if (isLateOrNightArrival) {
          forceNoSightseeingOnThisRoute = true;
          this.callbacks.logTimeline('[TIMELINE] LATE_ARRIVAL_SKIP_SIGHTSEEING', {
            quoteId: this.callbacks.getCurrentQuoteId(),
            routeId: route.itinerary_route_ID,
            lateArrivalHour,
            routeStartTime,
            message: 'Late arrival (5PM or later) - skipping Day 1 sightseeing, direct hotel check-in',
          });
        }
      }

      // Keep the existing short-window flag for refreshment handling. Only the
      // automatic sightseeing ban is relaxed, for a verified local airport route.
      const allowMorningAirportSightseeing =
        input.allowMorningAirportSightseeing === true &&
        isTransferOnlyLastRouteByReportDeadline && !isFirstRoute && !isHouseboatDay &&
        normalizedSourceCity !== '' && normalizedSourceCity === normalizedDestinationCity &&
        isPlanAirportDepartureRoute(route, plan) &&
        lastRouteArrivalDeadlineSeconds > routeStartSeconds &&
        isMorningAirportReportWindow(
          routeStartSeconds, lastRouteArrivalDeadlineSeconds,
          this.callbacks.extractPlanTimeOfDaySeconds(plan.trip_end_date_and_time) ??
          this.callbacks.extractPlanTimeOfDaySeconds(plan.trip_end_date),
        );

      if (allowMorningAirportSightseeing) {
        this.callbacks.logBookingRule({
          rule: 'MORNING_AIRPORT_SIGHTSEEING_EVALUATION_ENABLED', planId,
          routeId: route.itinerary_route_ID, routeStartSeconds,
          lastRouteArrivalDeadlineSeconds,
        });
      }

      if (isTransferOnlyLastRouteByReportDeadline && !allowMorningAirportSightseeing) {
        forceNoSightseeingOnThisRoute = true;
        this.callbacks.logTimeline('[TIMELINE] LAST_ROUTE_REPORT_CUTOFF_SKIP_SIGHTSEEING', {
          quoteId: this.callbacks.getCurrentQuoteId(),
          routeId: route.itinerary_route_ID,
          routeStartTime,
          routeEndTime,
          wrappedLastRouteArrivalDeadline: secondsToTime(wrappedLastRouteArrivalDeadlineSeconds),
          message: 'Last-route airport report deadline is 12:00 PM or earlier - transfer only, no sightseeing.',
        });
      }

     if (isHouseboatDay) {
        this.callbacks.logBookingRule({
          rule: 'HOUSEBOAT_SUPPRESSION',
          quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
          planId,
          routeId: route.itinerary_route_ID,
          triggered: true,
        });
      }

      if (hasReliableFullDayMarker) {
        this.callbacks.logBookingRule({
          rule: 'FULL_DAY_MARKER_DETECTED',
          quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
          planId,
          routeId: route.itinerary_route_ID,
          markerRaw: fullDayMarkerRaw,
          isFullDayTrip,
          suppressionTriggered: isFullDayTrip,
        });
      }

      this.callbacks.logBookingRule({
        rule: 'DAY1_BRANCH_SELECTED',
        quoteId: (plan as any).quote_id ?? (plan as any).quoteId ?? (plan as any).quote_ID ?? null,
        planId,
        routeId: route.itinerary_route_ID,
        isFirstRoute,
        arrivalHour,
        arrivalAfterNoon: isArrivalAfterNoon,
        sameCityStay: isArrivalCityStayRoute,
        forceNoSightseeingOnThisRoute,
        arrivalPolicyWantsHotelDeferredToEnd,
        earlyArrivalPrevDayConfirmed: isEarlyArrivalPrevDayConfirmed,
        specialDay1OnePmHotelFirstFlow: isSpecialDay1OnePmHotelFirstFlow,
      });

      const skipInitialRefreshmentForImmediateHotelCheckin =
        isEarlyArrivalPrevDayConfirmed || isSpecialDay1OnePmHotelFirstFlow;
    return {
      hotelInfoForRoute,
      normalizedArrivalCity,
      isArrivalCityStayRoute,
      routeDateForPolicy,
      tripStartForPolicy,
      arrivalMinutesForPolicy,
      arrivalDayForPolicy,
      decisionState,
      evaluatedArrivalPolicy,
      arrivalPolicyWantsHotelDeferredToEnd,
      isEarlyArrivalAwaitingDecisionSameDayFlow,
      suppressHotelInsertionUntilEndOfDay,
      isEarlyArrivalResolvedSameDayDeferredFlow,
      arrivalPolicyAllowsHotelFirst,
      enforceStrictDay1EarlyArrivalDeferredFlow,
      firstSightseeingMovementTime,
      isEarlyArrivalPrevDayConfirmed,
      arrivalHour,
      isArrivalAfterNoon,
      isSpecialDay1OnePmHotelFirstFlow,
      fullDayMarkerRaw,
      hasReliableFullDayMarker,
      isFullDayTrip,
      fallbackHotelCoords,
      hotelDistanceFromArrivalKm,
      shouldHotelFirstByDistance,
      shouldHotelLastByDistance,
isHouseboatDay,
forceNoSightseeingOnThisRoute,
      wrappedLastRouteArrivalDeadlineSeconds,
      isTransferOnlyLastRouteByReportDeadline,
      effectiveRouteStartTime,
      currentTime,
      routeStartSeconds,
      routeEndSeconds,
      lastRouteArrivalDeadlineSeconds,
      skipInitialRefreshmentForImmediateHotelCheckin,
    };
  }
}
