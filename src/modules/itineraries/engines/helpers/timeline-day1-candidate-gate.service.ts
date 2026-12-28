export interface TimelineDay1CandidateGateInput {
  route: any;
  hotspot: any;
  currentTime: string;
  isRouteSourceTerminal: boolean;
  hasLaterOvernightInSourceCity: boolean;
  isShoppingHotspot?: boolean;
  allowDestinationFallback?: boolean;
  orderedIntercitySightseeing?: boolean;
  isHotspotAlreadyPlanned: (hotspotId: number) => boolean;
  resolveTimelineBucket: (hotspot: any) => string;
  isRouteMovementBucket: (bucket: string) => boolean;
  isSourceBucket: (bucket: string) => boolean;
  logHotspotCandidateEvaluation: (...args: any[]) => void;
}

export class TimelineDay1CandidateGateService {
  private isDestinationFallback(hotspot: any, bucket: string, movement: boolean): boolean {
    const priority = Number(hotspot?.hotspot_priority ?? 0);
    return !movement && (bucket === 'destination' || bucket === 'dest') &&
      !hotspot?.isManualSelection && !hotspot?.isManual &&
      Number.isSafeInteger(priority) && (priority === 0 || priority > 3);
  }

  destinationFallbackCandidates<T>(candidates: readonly T[], resolveBucket: (h: T) => string,
    isMovement: (bucket: string) => boolean): T[] {
    const priorityRank = (h: any) => Number(h?.hotspot_priority ?? 0) || Number.MAX_SAFE_INTEGER;
    return candidates.filter(h => {
      const bucket = resolveBucket(h);
      return this.isDestinationFallback(h, bucket, isMovement(bucket));
    }).sort((a, b) => priorityRank(a) - priorityRank(b));
  }

  shouldSkip(input: TimelineDay1CandidateGateInput): boolean {
    const { route, hotspot, currentTime } = input;
    const bucket = input.resolveTimelineBucket(hotspot);
    const priority = Number(hotspot?.hotspot_priority ?? 0);
    const isManualSelection = Boolean(hotspot?.isManualSelection);
    const isRouteMovementBucket = input.isRouteMovementBucket(bucket);
    const isSourceBucket = input.isSourceBucket(bucket);
    const isShoppingHotspot = Boolean(input.isShoppingHotspot);
    const destinationFallback = input.allowDestinationFallback === true &&
      this.isDestinationFallback(hotspot, bucket, isRouteMovementBucket);

    if (
      !input.orderedIntercitySightseeing &&
      !isManualSelection &&
      !isShoppingHotspot &&
      !isRouteMovementBucket &&
      !destinationFallback &&
      priority === 0
    ) {
      this.logRejected(
        input,
        bucket,
        priority,
        currentTime,
        false,
        'Rejected: Day1 strict pass skips non-movement priority=0 fillers',
      );
      return true;
    }

    if (
      !input.orderedIntercitySightseeing &&
      !isManualSelection &&
      !isShoppingHotspot &&
      !isRouteMovementBucket &&
      !destinationFallback &&
      priority > 3
    ) {
      this.logRejected(
        input,
        bucket,
        priority,
        currentTime,
        false,
        'Rejected: Day1 strict pass skips non-movement priority>3',
      );
      return true;
    }

    if (
      !input.orderedIntercitySightseeing &&
      !isManualSelection &&
      input.isRouteSourceTerminal &&
      input.hasLaterOvernightInSourceCity &&
      isSourceBucket &&
      priority === 1
    ) {
      this.logRejected(
        input,
        bucket,
        priority,
        currentTime,
        true,
        'Rejected: Day1 terminal-arrival source-bucket priority1 suppression with later overnight return/stay',
      );
      return true;
    }

    if (input.isHotspotAlreadyPlanned(Number(hotspot?.hotspot_ID || 0))) {
      this.logRejected(
        input,
        input.hotspot?.matched_bucket ?? null,
        priority,
        currentTime,
        priority > 0,
        'Rejected: duplicate',
      );
      return true;
    }

    return false;
  }

  private logRejected(
    input: TimelineDay1CandidateGateInput,
    matchedBucket: string | null,
    priority: number,
    currentTime: string,
    isMustVisit: boolean,
    reason: string,
  ): void {
    const hotspotId = Number(input.hotspot?.hotspot_ID || 0);
    input.logHotspotCandidateEvaluation({
      routeId: input.route.itinerary_route_ID,
      hotspotId,
      name: `hotspot_${hotspotId}`,
      matchedBucket,
      priority,
      isMustVisit,
      distanceFromRoute: Number.isFinite(Number(input.hotspot?.hotspot_distance))
        ? Number(input.hotspot.hotspot_distance)
        : null,
      openingTime: null,
      closingTime: null,
      visitTime: `${currentTime} - ${currentTime}`,
      isOpenAtVisitTime: false,
      selected: false,
      rejectedReasons: [reason],
    });
  }
}
