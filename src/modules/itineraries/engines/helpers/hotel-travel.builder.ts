// FILE: src/modules/itineraries/engines/helpers/hotel-travel.builder.ts

import { Prisma } from "@prisma/client";
import { HotspotDetailRow } from "./types";
import type { DistanceResult } from './distance.helper';
import { TravelSegmentBuilder } from "./travel-segment.builder";

type Tx = Prisma.TransactionClient;

type Point = { lat: number; lon: number };

// A hotel without usable coordinates leaves the transfer at the city endpoint.
// A pickup at a different point can still have the same city name.
export function isDirectCityTransfer(leg: {
  routeSource: string;
  source: string;
  destination: string;
  routeStart: Point | null;
  origin?: Point;
  hasHotelPoint: boolean;
  hasSightseeing: boolean;
  hasVia: boolean;
}): boolean {
  return !leg.hasHotelPoint && !leg.hasSightseeing && !leg.hasVia &&
    !!leg.source && !!leg.destination && leg.source === leg.routeSource &&
    leg.source.toLowerCase() !== leg.destination.toLowerCase() &&
    !!leg.routeStart && !!leg.origin &&
    leg.routeStart.lat === leg.origin.lat && leg.routeStart.lon === leg.origin.lon;
}

export class HotelTravelBuilder {
  private readonly travelBuilder = new TravelSegmentBuilder();

 /**
   * item_type = 5 → traveling to hotel location
 */
  async buildToHotel(
    tx: Tx,
    opts: {
      planId: number;
      routeId: number;
      order: number;
      startTime: string;
      travelLocationType: 1 | 2;
      userId: number;
 // You must pass either locationId or source/dest names.
      locationId?: number;
      sourceLocationName?: string;
      destinationLocationName?: string;
      transportMode?: 'road' | 'train' | 'flight';
 fromHotspotId?: number; // For cache-first
      sourceCoords?: { lat: number; lon: number };
      destCoords?: { lat: number; lon: number };
      preferStoredRouteDistance?: boolean;
      scheduledRoadLeg?: DistanceResult;
    },
  ): Promise<{ row: HotspotDetailRow; nextTime: string }> {
    return this.travelBuilder.buildTravelSegment(tx, {
      planId: opts.planId,
      routeId: opts.routeId,
      order: opts.order,
      item_type: 5,
      startTime: opts.startTime,
      travelLocationType: opts.travelLocationType,
      userId: opts.userId,
      locationId: opts.locationId,
      sourceLocationName: opts.sourceLocationName,
      destinationLocationName: opts.destinationLocationName,
      fromHotspotId: opts.fromHotspotId,
      sourceCoords: opts.sourceCoords,
      destCoords: opts.destCoords,
      preferStoredRouteDistance: opts.preferStoredRouteDistance,
      scheduledRoadLeg: opts.scheduledRoadLeg,
    });
  }

 /**
   * item_type = 6 → return to hotel (often zero-distance just to close the day)
 */
  async buildReturnToHotel(
    tx: Tx,
    opts: {
      planId: number;
      routeId: number;
      order: number;
      startTime: string;
      userId: number;
    },
  ): Promise<{ row: HotspotDetailRow; nextTime: string }> {
 // default 0 distance / 0 time
    return this.travelBuilder.buildTravelSegment(tx, {
      planId: opts.planId,
      routeId: opts.routeId,
      order: opts.order,
      item_type: 6,
      startTime: opts.startTime,
      travelLocationType: 1,
      userId: opts.userId,
    });
  }
}
