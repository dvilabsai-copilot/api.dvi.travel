import assert from "node:assert/strict";
import {
  buildSameCityCapacityAllocation,
  buildSameCityPoolDiagnostics,
  buildSameCityRoutePolicyContexts,
  calculateSameCityPriorityLimit,
  findIneligibleSameCityGapFillCandidates,
  findSameCityPolicyViolations,
  filterSameCityAutomaticCandidates,
  shouldDeferSameCityAutomaticCandidate,
} from "../src/modules/itineraries/engines/helpers/same-city-hotspot-priority-policy";
import { TimelineRoutePolicyService } from "../src/modules/itineraries/engines/helpers/timeline-route-policy.service";

const cityKey = (value: string): string => String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const matchesCity = (location: string, city: string): boolean => cityKey(location).includes(cityKey(city));

const main = (): void => {
  const expected = [
    [10, 3, 6, 10],
    [15, 5, 10, 15],
    [20, 6, 12, 20],
    [25, 8, 16, 25],
    [30, 10, 20, 30],
    [40, 10, 20, 30],
  ] as const;

  for (const [poolCount, day1, day2, day3] of expected) {
    assert.equal(calculateSameCityPriorityLimit(poolCount, 30, 10, 1).limit, day1);
    assert.equal(calculateSameCityPriorityLimit(poolCount, 30, 10, 2).limit, day2);
    assert.equal(calculateSameCityPriorityLimit(poolCount, 30, 10, 3).limit, day3);
  }

  assert.equal(calculateSameCityPriorityLimit(0, 30, 10, 1).limit, 0);
  assert.equal(calculateSameCityPriorityLimit(1, 30, 10, 1).limit, 1);
  assert.equal(calculateSameCityPriorityLimit(2, 30, 10, 1).limit, 1);

  assert.deepEqual(
    buildSameCityCapacityAllocation({
      candidateCount: 12,
      effectiveCount: 15,
      estimatedCapacity: 3,
      currentDayLimit: 5,
    }),
    { estimatedCapacity: 3, softTarget: 3, reserveForFutureDays: 12 },
    "capacity reduces the soft daily target without changing the unlocked priority ceiling",
  );
  assert.deepEqual(
    buildSameCityCapacityAllocation({
      candidateCount: 15,
      effectiveCount: 15,
      estimatedCapacity: 8,
      currentDayLimit: 10,
      futureCapacity: 10,
    }),
    { estimatedCapacity: 8, softTarget: 5, reserveForFutureDays: 10 },
    "future route capacity reserves feasible attractions instead of exhausting the current day",
  );
  assert.deepEqual(
    buildSameCityCapacityAllocation({
      candidateCount: 15,
      effectiveCount: 15,
      estimatedCapacity: 8,
      currentDayLimit: 10,
      futureCapacity: 0,
    }),
    { estimatedCapacity: 8, softTarget: 8, reserveForFutureDays: 7 },
    "when future capacity is unavailable, the current day can use its own feasible capacity",
  );

  const contexts = buildSameCityRoutePolicyContexts(
    [
      { itinerary_route_ID: 1, itinerary_route_date: "2026-10-25", location_name: "Cochin International Airport", next_visiting_location: "Munnar" },
      { itinerary_route_ID: 2, itinerary_route_date: "2026-10-26", location_name: "Munnar", next_visiting_location: "Munnar" },
      { itinerary_route_ID: 3, itinerary_route_date: "2026-10-27", location_name: "Munnar", next_visiting_location: "Munnar" },
      { itinerary_route_ID: 4, itinerary_route_date: "2026-10-28", location_name: "Munnar", next_visiting_location: "Thekkady" },
      { itinerary_route_ID: 5, itinerary_route_date: "2026-10-29", location_name: "Thekkady", next_visiting_location: "Thekkady" },
    ],
    cityKey,
  );

  assert.equal(contexts.get(1)?.cityDay, 1, "arrival route starts the continuous city stay at day 1");
  assert.equal(contexts.get(2)?.cityDay, 2, "same-city route increments city day");
  assert.equal(contexts.get(3)?.cityDay, 3, "same-city route increments city day");
  assert.equal(contexts.get(1)?.eligible, true, "arrival route is eligible when the city stay spans multiple days");
  assert.equal(contexts.get(2)?.eligible, true);
  assert.equal(contexts.get(4)?.eligible, false, "intercity movement is not a same-city sightseeing route");
  assert.equal(contexts.get(5)?.eligible, false, "single-day city group remains outside the policy");

  const sameDateContexts = buildSameCityRoutePolicyContexts(
    [
      { itinerary_route_ID: 10, itinerary_route_date: "2026-10-25", location_name: "Cochin International Airport", next_visiting_location: "Munnar" },
      { itinerary_route_ID: 11, itinerary_route_date: "2026-10-25", location_name: "Munnar", next_visiting_location: "Munnar" },
      { itinerary_route_ID: 12, itinerary_route_date: "2026-10-26", location_name: "Munnar", next_visiting_location: "Munnar" },
    ],
    cityKey,
  );
  assert.equal(sameDateContexts.get(10)?.cityDay, 1);
  assert.equal(sameDateContexts.get(11)?.cityDay, 1, "multiple route rows on one date share city day");
  assert.equal(sameDateContexts.get(12)?.cityDay, 2);

  const returnAfterCityContexts = buildSameCityRoutePolicyContexts(
    [
      { itinerary_route_ID: 20, itinerary_route_date: "2026-10-25", location_name: "Cochin International Airport", next_visiting_location: "Munnar" },
      { itinerary_route_ID: 21, itinerary_route_date: "2026-10-26", location_name: "Munnar", next_visiting_location: "Thekkady" },
      { itinerary_route_ID: 22, itinerary_route_date: "2026-10-27", location_name: "Thekkady", next_visiting_location: "Munnar" },
      { itinerary_route_ID: 23, itinerary_route_date: "2026-10-28", location_name: "Munnar", next_visiting_location: "Munnar" },
      { itinerary_route_ID: 24, itinerary_route_date: "2026-10-29", location_name: "Munnar", next_visiting_location: "Munnar" },
    ],
    cityKey,
  );
  assert.equal(returnAfterCityContexts.get(22)?.eligible, false, "intercity movement remains outside the same-city policy");
  assert.equal(returnAfterCityContexts.get(23)?.cityDay, 1, "the first local route after returning starts a fresh city stay");
  assert.equal(returnAfterCityContexts.get(23)?.eligible, true);

  const pool = Array.from({ length: 5 }, (_, index) => ({
    hotspot_ID: index + 1,
    hotspot_location: "Munnar",
    hotspot_to_location: "Munnar",
    hotspot_priority: index + 1,
    status: 1,
    deleted: 0,
  }));
  const diagnostics = buildSameCityPoolDiagnostics("munnar", [...pool, { ...pool[0], hotspot_ID: 6 }], 5);
  assert.deepEqual(diagnostics.duplicatePriorities, [1]);
  assert.deepEqual(diagnostics.missingPriorities, []);
  const invalidPriorityDiagnostics = buildSameCityPoolDiagnostics(
    "munnar",
    [...pool, { ...pool[0], hotspot_ID: 7, hotspot_priority: 16 }],
    5,
  );
  assert.deepEqual(invalidPriorityDiagnostics.invalidPriorityIds, [7], "priority 16 is invalid in a five-record effective pool");
  const context = contexts.get(1)!;

  const routeOnlyPoolDiagnostics = filterSameCityAutomaticCandidates({
    candidates: [],
    allHotspots: [
      ...pool,
      { ...pool[0], hotspot_ID: 8, hotspot_priority: 6 },
    ],
    context,
    config: { enabled: true, maxPriority: 5, baseIncrement: 2, distributionMode: "BALANCED" },
    estimatedCapacity: 5,
    routeOnlyHotspotIds: new Set([8]),
    hotspotLocationMatchesCity: matchesCity,
  });
  assert.equal(routeOnlyPoolDiagnostics.diagnostics.poolCount, 5, "via-only records do not inflate the local city pool");

  assert.equal(
    shouldDeferSameCityAutomaticCandidate({
      candidate: pool[0],
      context,
      config: { enabled: true, maxPriority: 5, baseIncrement: 2, distributionMode: "BALANCED" },
      scheduledCount: 2,
      softTarget: 2,
      isLocalCandidate: true,
    }),
    true,
    "same-city automatic scheduling stops at the computed soft target",
  );
  assert.equal(
    shouldDeferSameCityAutomaticCandidate({
      candidate: { ...pool[0], isManualSelection: true },
      context,
      config: { enabled: true, maxPriority: 5, baseIncrement: 2, distributionMode: "BALANCED" },
      scheduledCount: 2,
      softTarget: 2,
      isLocalCandidate: true,
    }),
    false,
    "manual hotspots bypass the automatic capacity target",
  );

  const result = filterSameCityAutomaticCandidates({
    candidates: [
      { ...pool[0], matched_bucket: "destination" },
      { ...pool[4], matched_bucket: "destination" },
      { ...pool[0], hotspot_ID: 99, hotspot_priority: 99, isManualSelection: true, matched_bucket: "destination" },
      { ...pool[4], hotspot_ID: 100, hotspot_priority: 5, matched_bucket: "en_route" },
    ],
    allHotspots: pool,
    context,
    config: { enabled: true, maxPriority: 5, baseIncrement: 2, distributionMode: "BALANCED" },
    estimatedCapacity: 5,
    hotspotLocationMatchesCity: matchesCity,
  });

  assert.deepEqual(result.candidates.map((candidate) => Number(candidate.hotspot_ID)), [1, 99, 100]);
  assert.deepEqual(result.removed.map((candidate) => Number(candidate.hotspot_ID)), [5]);

  const disabled = filterSameCityAutomaticCandidates({
    candidates: [{ ...pool[4], matched_bucket: "destination" }],
    allHotspots: pool,
    context,
    config: { enabled: false, maxPriority: 5, baseIncrement: 2, distributionMode: "BALANCED" },
    hotspotLocationMatchesCity: matchesCity,
  });
  assert.equal(disabled.candidates.length, 1, "disabled policy preserves legacy selection");

  const violations = findSameCityPolicyViolations({
    rows: [
      { item_type: 4, itinerary_route_ID: 1, hotspot_ID: 5, hotspot_priority: 5, hotspot_plan_own_way: 0 },
      { item_type: 4, itinerary_route_ID: 1, hotspot_ID: 99, hotspot_priority: 99, hotspot_plan_own_way: 1 },
    ],
    allHotspots: pool,
    contexts,
    config: { enabled: true, maxPriority: 5, baseIncrement: 2, distributionMode: "BALANCED" },
    hotspotLocationMatchesCity: matchesCity,
  });
  assert.deepEqual(
    violations.map((violation) => violation.hotspotId),
    [5],
    "final validation rejects automatic rows but preserves manual rows",
  );

  const routeOnlyValidation = findSameCityPolicyViolations({
    rows: [
      { item_type: 4, itinerary_route_ID: 1, hotspot_ID: 8, hotspot_priority: 5, matched_bucket: "corridor", hotspot_plan_own_way: 0 },
    ],
    allHotspots: [
      ...pool,
      { ...pool[0], hotspot_ID: 8, hotspot_priority: 5 },
    ],
    contexts,
    config: { enabled: true, maxPriority: 5, baseIncrement: 2, distributionMode: "BALANCED" },
    routeOnlyHotspotIdsByRoute: new Map([[1, new Set([8])]]),
    hotspotLocationMatchesCity: matchesCity,
  });
  assert.deepEqual(
    routeOnlyValidation,
    [],
    "final validation ignores explicitly route-only hotspots",
  );

  const hyderabadRoutes = [1, 2, 3].map((day) => ({
    itinerary_route_ID: day,
    itinerary_route_date: `2026-12-${13 + day}`,
    location_name: "Hyderabad",
    next_visiting_location: "Hyderabad",
  }));
  const hyderabadPool = Array.from({ length: 22 }, (_, index) => ({
    hotspot_ID: index + 1,
    hotspot_location: "Hyderabad",
    hotspot_to_location: "Hyderabad",
    hotspot_priority: index + 1,
  }));
  const boundary = hyderabadPool[13];
  const locked = { ...hyderabadPool[14], matched_bucket: "source" };
  const manual = { ...locked, isManualSelection: true };
  const protectedVisit = hyderabadPool[16];
  const routeOnly = hyderabadPool[17];
  const gapFill = {
    routeId: 2,
    candidates: [boundary, locked, manual, protectedVisit, routeOnly],
    allHotspots: hyderabadPool,
    contexts: buildSameCityRoutePolicyContexts(hyderabadRoutes, cityKey),
    config: { enabled: true, maxPriority: 30, baseIncrement: 10, distributionMode: "BALANCED" },
    hotspotLocationMatchesCity: matchesCity,
    protectedHotspotIds: new Set([protectedVisit.hotspot_ID]),
    routeOnlyHotspotIdsByRoute: new Map([[2, new Set([routeOnly.hotspot_ID])]]),
  };
  assert.deepEqual(
    [...findIneligibleSameCityGapFillCandidates(gapFill)],
    [locked],
    "Day 2 gap fill skips priority 15 while admitting priority 14 and preserving manual and exempt visits",
  );
  assert.equal(findIneligibleSameCityGapFillCandidates({ ...gapFill, routeId: 3 }).size, 0);
  assert.equal(findIneligibleSameCityGapFillCandidates({ ...gapFill, candidates: [] }).size, 0);
  assert.equal(findIneligibleSameCityGapFillCandidates({
    ...gapFill,
    config: { ...gapFill.config, enabled: false },
  }).size, 0);

  const crossRoutePolicy = {
    ...gapFill,
    candidates: [locked],
    allHotspots: [...hyderabadPool, ...[23, 24].map((id) => ({
      ...boundary, hotspot_ID: id, hotspot_priority: id,
    }))],
    routeOnlyHotspotIdsByRoute: new Map([[3, new Set([23, 24])]]),
  };
  const day2Row = { item_type: 4, itinerary_route_ID: 2, hotspot_ID: locked.hotspot_ID };
  assert.equal(findIneligibleSameCityGapFillCandidates(crossRoutePolicy).size, 0);
  assert.deepEqual(
    findSameCityPolicyViolations({ ...crossRoutePolicy, rows: [day2Row] }),
    [],
    "Day 3 corridor classifications do not reduce Day 2's already scheduled priority range",
  );
  const sameRoutePolicy = {
    ...crossRoutePolicy,
    routeOnlyHotspotIdsByRoute: new Map([[2, new Set([23, 24])]]),
  };
  assert.deepEqual([...findIneligibleSameCityGapFillCandidates(sameRoutePolicy)], [locked]);
  assert.equal(findSameCityPolicyViolations({ ...sameRoutePolicy, rows: [day2Row] })[0]?.limit, 14);

  const capacityLimited = filterSameCityAutomaticCandidates({
    candidates: [
      { ...pool[0], matched_bucket: "destination" },
      { ...pool[1], matched_bucket: "destination" },
      { ...pool[2], matched_bucket: "destination" },
      { ...pool[3], matched_bucket: "destination" },
      { ...pool[4], matched_bucket: "destination" },
      { ...pool[4], hotspot_ID: 100, hotspot_priority: 25, isManualSelection: true, matched_bucket: "destination" },
      { ...pool[4], hotspot_ID: 101, hotspot_priority: 5, matched_bucket: "en_route" },
    ],
    allHotspots: pool,
    context,
    config: { enabled: true, maxPriority: 5, baseIncrement: 2, distributionMode: "BALANCED" },
    estimatedCapacity: 2,
    hotspotLocationMatchesCity: matchesCity,
  });
  assert.deepEqual(
    capacityLimited.candidates.map((candidate) => Number(candidate.hotspot_ID)),
    [1, 2, 100, 101],
    "capacity remains a soft target so the real feasibility scheduler can fall through to the next unlocked candidate",
  );
  assert.deepEqual(
    capacityLimited.removed.map((candidate) => Number(candidate.hotspot_ID)),
    [3, 4, 5],
    "only candidates outside the unlocked priority range are removed",
  );

  const localDay = { ...context, isArrivalRoute: false, isLocalSameCityRoute: true };
  const localPool = Array.from({ length: 8 }, (_, index) => ({
    ...pool[0], hotspot_ID: index + 1, hotspot_priority: index + 1,
  }));
  const localConfig = { enabled: true, maxPriority: 30, baseIncrement: 10, distributionMode: "BALANCED" };
  const allocation = filterSameCityAutomaticCandidates({
    candidates: localPool,
    allHotspots: localPool,
    context: localDay,
    config: localConfig,
    estimatedCapacity: 5,
    unavailableHotspotIds: new Set([1, 2, 4]),
    hotspotLocationMatchesCity: matchesCity,
  });
  assert.equal(allocation.limit, 5);
  assert.equal(allocation.capacity.softTarget, 2);
  assert.deepEqual(allocation.candidates.filter(({ hotspot_ID }) => ![1, 2, 4].includes(hotspot_ID))
    .map(({ hotspot_ID }) => hotspot_ID), [3, 5]);

  const adjustedViolations = findSameCityPolicyViolations({
    rows: [3, 5, 6].map((hotspot_ID) => ({
      item_type: 4, itinerary_route_ID: localDay.routeId, hotspot_ID,
    })),
    allHotspots: localPool,
    contexts: new Map([[localDay.routeId, localDay]]),
    config: localConfig,
    priorityLimitsByRoute: new Map([[localDay.routeId, allocation.limit]]),
    hotspotLocationMatchesCity: matchesCity,
  });
  assert.deepEqual(adjustedViolations.map(({ hotspotId }) => hotspotId), [6]);

  const sparsePriorityPool = [1, 16, 17, 18, 19, 98, 0].map((hotspot_priority, index) => ({
    hotspot_ID: index + 1, hotspot_priority, hotspot_location: "Tirupati", hotspot_to_location: "Tirupati",
  }));
  const sparseContext = { ...localDay, cityKey: "tirupati", cityDay: 1 };
  const sparsePolicy = {
    allHotspots: sparsePriorityPool,
    config: localConfig,
    hotspotLocationMatchesCity: matchesCity,
  };
  const sparse = filterSameCityAutomaticCandidates({
    ...sparsePolicy, candidates: sparsePriorityPool, context: sparseContext,
    unavailableHotspotIds: new Set([2]),
    findBlockedVenueAlias: id => id === 4 ? 2 : undefined,
  });
  assert.deepEqual(sparse.candidates.map(({ hotspot_priority }) => hotspot_priority), [1]);
  assert.deepEqual(sparse.fallback.map(({ hotspot_priority }) => hotspot_priority), [17, 19],
    "sparse master ranks remain available for fallback within the configured maximum, excluding reserved visits and aliases");
  const sparseRows = [3, 5].map(hotspot_ID => ({ hotspot_ID, item_type: 4, itinerary_route_ID: sparseContext.routeId }));
  const validation = { ...sparsePolicy, rows: sparseRows, contexts: new Map([[sparseContext.routeId, sparseContext]]) };
  assert.deepEqual(findSameCityPolicyViolations(validation).map(({ hotspotId }) => hotspotId), [3, 5]);
  assert.deepEqual(findSameCityPolicyViolations({
    ...validation, fallbackHotspotByRoute: new Map([[sparseContext.routeId, 3]]),
  }).map(({ hotspotId }) => hotspotId), [5], "only the scheduler-admitted fallback may exceed the original day band");
  assert.deepEqual(findSameCityPolicyViolations({
    ...validation, verifiedGapHotspotsByRoute: new Map([[sparseContext.routeId, new Set([3])]]),
  }).map(({ hotspotId }) => hotspotId), [5], "the exact road-verified additions may exceed the original day band");

  const maduraiPool = [
    [934, 1], [26, 1], [27, 2], [31, 3], [30, 4], [28, 5],
    [34, 6], [32, 9], [53, 10], [894, 0], [99, 11],
  ].map(([hotspot_ID, hotspot_priority]) => ({
    hotspot_ID, hotspot_priority, hotspot_location: "Madurai", hotspot_to_location: "Madurai",
  }));
  const occupied = new Set([934, 27, 31]);
  const maduraiDay = {
    candidates: maduraiPool,
    allHotspots: maduraiPool,
    context: { ...localDay, cityKey: "madurai", cityDay: 2 },
    config: localConfig,
    unavailableHotspotIds: occupied,
    hotspotLocationMatchesCity: matchesCity,
  };
  const beforeAliases = filterSameCityAutomaticCandidates(maduraiDay);
  assert.equal(beforeAliases.limit, 8);
  assert.equal(beforeAliases.candidates.some(candidate => candidate.hotspot_ID === 32), false);

  const findBlockedVenueAlias = (id: number) => id === 26 ? 934 : undefined;
  const afterAliases = filterSameCityAutomaticCandidates({ ...maduraiDay, findBlockedVenueAlias });
  assert.equal(afterAliases.limit, 9);
  assert.equal(afterAliases.candidates.some(candidate => candidate.hotspot_ID === 32), true);
  assert.equal(afterAliases.candidates.some(candidate => candidate.hotspot_ID === 53), false);
  assert.deepEqual(afterAliases.priorityDecision, {
    limitBeforeAliases: 8,
    limit: 9,
    blockedAliases: [{ hotspotId: 26, matchingHotspotId: 934 }],
    newlyEligible: [{ hotspotId: 32, priority: 9 }],
  });

  const withUnrelatedPriorityOne = maduraiPool.map(candidate => candidate.hotspot_ID === 99
    ? { ...candidate, hotspot_priority: 1 }
    : candidate);
  const withAvailablePeer = filterSameCityAutomaticCandidates({
    ...maduraiDay,
    allHotspots: withUnrelatedPriorityOne,
    candidates: withUnrelatedPriorityOne,
    findBlockedVenueAlias,
  });
  assert.equal(withAvailablePeer.limit, 8, "an available distinct priority-1 attraction still holds the cutoff");
  assert.equal(withAvailablePeer.priorityDecision, undefined);

  const routePolicy = new TimelineRoutePolicyService();
  assert.equal(
    routePolicy.estimateRouteHotspotCapacity({
      capacity_start_seconds: 9 * 3600,
      capacity_end_seconds: 18 * 3600,
      capacity_busy_intervals: [
        { start_seconds: 9 * 3600, end_seconds: 10 * 3600 },
        { start_seconds: 13 * 3600, end_seconds: 14 * 3600 },
      ],
      capacity_candidate_durations_seconds: [3600, 3600],
      capacity_travel_buffer_seconds: 1800,
    }),
    4,
    "capacity uses the effective sightseeing window, fixed timeline rows and candidate duration/travel inputs",
  );
  assert.equal(
    routePolicy.estimateRouteHotspotCapacity({
      capacity_start_seconds: 9 * 3600,
      capacity_end_seconds: 18 * 3600,
      capacity_suppressed: true,
    }),
    0,
    "late-arrival suppression leaves no automatic capacity",
  );
};

main();
console.log("same-city hotspot priority policy tests passed");
