import { completeExistingAirportFitTimeline, loadExistingAirportFitContext } from '../utils/departure-fit-here-policy.util';

export function buildManualFitAttemptLogImpl(this: any, previewResult: any): any[] {
  const validation = previewResult?.validation || {};
  const resolution = previewResult?.resolution || {};
  const manualFit = previewResult?.manualInsertionFit || resolution?.manualInsertionFit || {};
  const chosenSlot = manualFit?.chosenSlot || manualFit?.bestSlot || null;

  const removedOptional = Array.isArray(resolution?.removedOptionalHotspots)
    ? resolution.removedOptionalHotspots
    : [];

  const removedTopPriority = Array.isArray(resolution?.removedTopPriorityHotspots)
    ? resolution.removedTopPriorityHotspots
    : [];

  const shiftedHotspots = Array.isArray(resolution?.shiftedHotspots)
    ? resolution.shiftedHotspots
    : [];

  const affectedPriority = Array.isArray(resolution?.topPriorityAffected)
    ? resolution.topPriorityAffected
    : [];

  const p3ToRemove = Array.isArray(resolution?.p3HotspotsToRemove)
    ? resolution.p3HotspotsToRemove
    : [];

  const canApply = validation?.readyToApply === true;

  const logs: any[] = [
    {
      id: 'timeline_loaded',
      label: 'Current timeline loaded',
      status: 'passed',
      message: 'Existing itinerary rows were loaded for this route.',
    },
    {
      id: 'anchor_resolved',
      label: 'Insertion position resolved',
      status: chosenSlot || validation ? 'passed' : 'warning',
      message: chosenSlot
        ? 'The selected Fit Here position was resolved against the route timeline.'
        : 'The selected position was evaluated, but no exact route-fit slot was selected.',
      details: chosenSlot
        ? {
            fromHotspotId: chosenSlot.fromHotspotId || null,
            toHotspotId: chosenSlot.toHotspotId || null,
            slotIndex: chosenSlot.slotIndex ?? null,
          }
        : undefined,
    },
    {
      id: 'travel_checked',
      label: 'Travel time checked',
      status: chosenSlot ? 'passed' : 'warning',
      message: chosenSlot
        ? 'Travel time before and after the selected hotspot was evaluated.'
        : 'Travel timing could not produce a clean feasible slot.',
    },
    {
      id: 'opening_hours_checked',
      label: 'Opening and closing hours checked',
      status: canApply ? 'passed' : 'warning',
      message: String(
        validation?.reason ||
          previewResult?.message ||
          'Opening, closing, visit duration, and arrival feasibility were evaluated.',
      ),
    },
    {
      id: 'priority_protection',
      label: 'Priority protection checked',
      status: affectedPriority.length > 0 ? 'failed' : (removedTopPriority.length > 0 ? 'warning' : 'passed'),
      message:
        affectedPriority.length > 0
          ? 'One or more protected high work-priority hotspots would be removed or become invalid.'
          : removedTopPriority.length > 0
            ? 'One or more high work-priority hotspots would be removed only with explicit confirmation.'
            : 'No high work-priority hotspot is removed or invalidated by this insertion.',
      details: {
        affectedPriorityCount: affectedPriority.length,
        removedTopPriorityCount: removedTopPriority.length,
      },
    },
    {
      id: 'shifted_hotspots',
      label: 'Shifted hotspots checked',
      status: shiftedHotspots.length > 0 ? 'warning' : 'passed',
      message:
        shiftedHotspots.length > 0
          ? `${shiftedHotspots.length} hotspot(s) may be shifted later but remain part of the proposed timeline.`
          : 'No existing hotspot needs to be shifted.',
      details: {
        shiftedCount: shiftedHotspots.length,
      },
    },
    {
      id: 'optional_removal',
      label: 'Optional hotspot removal checked',
      status: removedOptional.length > 0 || p3ToRemove.length > 0 ? 'warning' : 'passed',
      message:
        removedOptional.length > 0 || p3ToRemove.length > 0
          ? 'One or more optional or lower-priority hotspots may need removal to keep the route feasible.'
          : 'No optional hotspot removal is required.',
      details: {
        removedOptionalCount: removedOptional.length,
        p3ToRemoveCount: p3ToRemove.length,
      },
    },
    {
      id: 'route_end_validation',
      label: 'Route end and hotel timing checked',
      status: canApply ? 'passed' : 'warning',
      message: canApply
        ? 'The proposed route can be applied within the validated timing rules.'
        : 'The proposed route could not be safely confirmed with the current timing rules.',
    },
    {
      id: 'final_preview',
      label: 'Final preview prepared',
      status: canApply ? 'passed' : 'failed',
      message: canApply
        ? 'A confirmable Fit Here preview was prepared.'
        : 'A non-confirmable preview was prepared with rejection details.',
    },
  ];

  const selectedStrategyKey = String(resolution?.manualOptimizer?.selectedStrategyKey || '');
  const attemptRowsRaw = Array.isArray(resolution?.manualOptimizer?.attempts)
    ? resolution.manualOptimizer.attempts
    : [];
  const attemptRows = attemptRowsRaw.map((row: any) => {
    if (
      selectedStrategyKey === 'exact_anchor_sequential_rebuild' &&
      String(row?.strategyKey || '') === 'exact_anchor_sequential_rebuild'
    ) {
      return {
        ...row,
        source: 'REAL_CLUSTER_SIMULATION',
        readyToApply: canApply,
        requiresConfirmation: false,
        summary: canApply
          ? 'Exact-anchor sequential rebuild preserved the selected insertion order and produced the final preview timeline.'
          : String(validation?.reason || row?.summary || row?.reason || 'Exact-anchor sequential rebuild could not be confirmed.'),
        reason: canApply
          ? 'Exact-anchor sequential rebuild matched the authoritative final preview timeline.'
          : String(validation?.reason || row?.reason || 'Exact-anchor sequential rebuild could not be confirmed.'),
      };
    }

    return row;
  });

  const attemptLogs: any[] = attemptRows.slice(0, 6).map((row: any, index: number) => ({
    id: `optimizer_attempt_${index + 1}`,
    label: String(row?.strategyLabel || row?.strategyKey || `Optimizer attempt ${index + 1}`),
    status: row?.readyToApply === true
      ? 'passed'
      : row?.requiresConfirmation === true
        ? 'warning'
        : 'failed',
    message: String(row?.summary || row?.reason || 'Schedule attempt evaluated.'),
    details: {
      readyToApply: row?.readyToApply === true,
      requiresConfirmation: row?.requiresConfirmation === true,
    },
  }));

  return [...logs, ...attemptLogs];
}

export async function buildManualFitPreviewEnvelopeImpl(this: any, params: any) {
  const resolution = params.previewResult?.resolution || {};
  const validation = params.previewResult?.validation || resolution?.validation || {};
  const removedOptional = Array.isArray(resolution?.removedOptionalHotspots)
    ? resolution.removedOptionalHotspots
    : [];
  const removedTopPriority = Array.isArray(resolution?.removedTopPriorityHotspots)
    ? resolution.removedTopPriorityHotspots
    : [];
  const p3Hotspots = Array.isArray(resolution?.p3HotspotsToRemove)
    ? resolution.p3HotspotsToRemove
    : [];
  const topPriorityAffected = Array.isArray(resolution?.topPriorityAffected)
    ? resolution.topPriorityAffected
    : [];
  const removedHotspotsRaw = Array.isArray(resolution?.removedHotspots)
    ? resolution.removedHotspots
    : [];
  const selectedAnchor = params.selectedAnchor || null;
  const manualInsertionFit =
    selectedAnchor?.exactSelectedGap === true && params.previewResult?.manualInsertionFit
      ? this.normalizeExactAnchorManualInsertionFit({
          manualInsertionFit: params.previewResult.manualInsertionFit,
          anchorIntent: selectedAnchor?.anchorIntent,
          afterHotspotId: selectedAnchor?.afterHotspotId ?? null,
          beforeHotspotId: selectedAnchor?.beforeHotspotId ?? null,
          anchorLabel: params.anchorLabel || selectedAnchor?.anchorLabel || null,
        })
      : (params.previewResult?.manualInsertionFit || resolution?.manualInsertionFit || null);
  const dayEndPlan = manualInsertionFit?.lowPriorityRemovalPlanPreview || null;
  const openingHoursPlan = manualInsertionFit?.lowPriorityOpeningHoursRemovalPlanPreview || null;
  const resolvedLowPriorityRemovedHotspots = Array.isArray(manualInsertionFit?.removedLowPriorityHotspots)
    ? manualInsertionFit.removedLowPriorityHotspots
    : [];

  const plannedSequentialRemovals = [
    ...resolvedLowPriorityRemovedHotspots,
    ...(dayEndPlan?.resolved === true && Array.isArray(dayEndPlan?.plannedRemovals)
      ? dayEndPlan.plannedRemovals
      : []),
    ...(openingHoursPlan?.resolved === true && Array.isArray(openingHoursPlan?.plannedRemovals)
      ? openingHoursPlan.plannedRemovals
      : []),
  ];

  const unsafeMergedRemovalRows = [
    ...removedHotspotsRaw,
    ...removedOptional,
    ...p3Hotspots,
    ...removedTopPriority,
    ...resolvedLowPriorityRemovedHotspots,
    ...plannedSequentialRemovals,
  ];
  let removedHotspots = this.sanitizeUserFacingManualFitRemovals(unsafeMergedRemovalRows, {
    routeId: params.routeId,
    selectedHotspotId: params.selectedHotspotId,
    activeRemovalEvidence: params.activeRemovalEvidence,
  });
  const safeRemovedOptional = this.sanitizeUserFacingManualFitRemovals(removedOptional, {
    routeId: params.routeId,
    selectedHotspotId: params.selectedHotspotId,
    activeRemovalEvidence: params.activeRemovalEvidence,
  });
  const safeRemovedTopPriority = this.sanitizeUserFacingManualFitRemovals(removedTopPriority, {
    routeId: params.routeId,
    selectedHotspotId: params.selectedHotspotId,
    activeRemovalEvidence: params.activeRemovalEvidence,
  });
  const safeP3Hotspots = this.sanitizeUserFacingManualFitRemovals(p3Hotspots, {
    routeId: params.routeId,
    selectedHotspotId: params.selectedHotspotId,
    activeRemovalEvidence: params.activeRemovalEvidence,
  });
  const safeSequentialRemovals = this.sanitizeUserFacingManualFitRemovals(plannedSequentialRemovals, {
    routeId: params.routeId,
    selectedHotspotId: params.selectedHotspotId,
    activeRemovalEvidence: params.activeRemovalEvidence,
  });
  const affectedPriorityHotspots = this.sanitizeUserFacingManualFitRemovals([
    ...topPriorityAffected,
    ...removedTopPriority,
  ], {
    routeId: params.routeId,
    selectedHotspotId: params.selectedHotspotId,
    activeRemovalEvidence: params.activeRemovalEvidence,
  }).filter((row: any, index: number, list: any[]) => {
    const priority = Number(row?.priority || row?.hotspot_priority || row?.rawPriority || 0);
    const id = this.getManualFitRemovalHotspotId(row);

    if (priority > 2 && safeRemovedTopPriority.length === 0) {
      return false;
    }

    if (!id) return true;

    return list.findIndex((candidate: any) => (
      Number(candidate?.id || candidate?.hotspotId || candidate?.hotspot_ID || 0) === id
    )) === index;
  });
  let timingRisk = resolution?.timingRisk || params.previewResult?.timingRisk || null;
  let removedPrioritySummary = this.buildRemovedPrioritySummary(removedHotspots);
  let changesRequiredDisplay = this.buildManualFitChangesRequiredDisplay({
    removedHotspots,
    affectedPriorityHotspots,
    removedPrioritySummary,
  });
  const highestSequentialRemovedPriority = safeSequentialRemovals.reduce((highest: number, row: any) => {
    const priority = Number(row?.priority || row?.hotspotPriority || row?.hotspot_priority || 0);
    if (!priority) return highest;
    return highest === 0 ? priority : Math.min(highest, priority);
  }, 0);
  const hasSequentialP1P2Removal =
    safeSequentialRemovals.some((row: any) => [1, 2].includes(Number(row?.priority || row?.hotspotPriority || row?.hotspot_priority || 0)));
  if (safeSequentialRemovals.length > 0) {
    removedPrioritySummary.removalOrder = safeSequentialRemovals
      .map((row: any) => Number(row?.priority || row?.hotspotPriority || row?.hotspot_priority || 0))
      .filter((priority: number) => priority > 0);

    removedPrioritySummary.requiresPriorityRemovalConfirmation = true;
    removedPrioritySummary.severity = hasSequentialP1P2Removal ? 'danger' : 'warning';
    removedPrioritySummary.message = hasSequentialP1P2Removal
      ? 'This Fit Here requires removing high work-priority hotspot(s). Review carefully before confirming.'
      : 'This Fit Here requires removing Priority 3 hotspot(s). Please confirm before applying.';

    if (highestSequentialRemovedPriority > 0) {
      removedPrioritySummary.highestRemovedPriority = highestSequentialRemovedPriority;
    }
  }

  let resultType:
    | 'FITS_DIRECTLY'
    | 'FITS_WITH_OPTIONAL_REMOVAL'
    | 'REQUIRES_P3_CONFIRMATION'
    | 'PRIORITY_CONFLICT'
    | 'CANNOT_FIT'
    | 'CONFLICT_ONLY'
    | 'SELECTED_HOTSPOT_CLOSED_AT_ATTEMPTED_TIME' = 'CANNOT_FIT';
  let canConfirm = false;

  const readyToApply =
    validation?.readyToApply === true ||
    resolution?.validation?.readyToApply === true ||
    params.previewResult?.readyToApply === true ||
    params.previewResult?.success === true ||
    params.previewResult?.inserted === true;

  const hasPriorityConflict =
    affectedPriorityHotspots.length > 0 ||
    safeRemovedTopPriority.length > 0;

  const hasOptionalRemoval =
    safeRemovedOptional.length > 0 ||
    safeP3Hotspots.length > 0 ||
    removedHotspots.some((row: any) => {
      const priority = Number(row?.priority || row?.hotspot_priority || row?.rawPriority || 0);
      return priority >= 3 || priority === 0;
    });
  const hasRemovalChanges =
    removedHotspots.length > 0 ||
    safeSequentialRemovals.length > 0;

let requiresTimingRiskConfirmation =
  resolution?.requiresTimingRiskConfirmation === true
  || params.previewResult?.requiresTimingRiskConfirmation === true
  || !!timingRisk;
  const requiresPriorityRemovalConfirmation =
    removedPrioritySummary.requiresPriorityRemovalConfirmation === true;
  const allowClosedHotspotForceConflict = true;
  let selectedOpeningConflict =
    validation?.selectedOpeningConflict ||
    resolution?.validation?.selectedOpeningConflict ||
    manualInsertionFit?.selectedOpeningConflict ||
    null;
  let hasSelectedOpeningConflict =
    !!selectedOpeningConflict ||
    (
      !readyToApply &&
      String(manualInsertionFit?.previewBlockReason || '').toUpperCase() === 'SELECTED_HOTSPOT_CLOSED_AT_ATTEMPTED_TIME'
    );

  if (hasSelectedOpeningConflict) {
    resultType = 'SELECTED_HOTSPOT_CLOSED_AT_ATTEMPTED_TIME';
    canConfirm = false;
  } else if (hasPriorityConflict) {
    resultType = 'PRIORITY_CONFLICT';
    canConfirm = false;
  } else if (readyToApply && (hasOptionalRemoval || hasRemovalChanges || requiresPriorityRemovalConfirmation || requiresTimingRiskConfirmation)) {
    resultType = 'FITS_WITH_OPTIONAL_REMOVAL';
    canConfirm = true;
  } else if (readyToApply) {
    resultType = 'FITS_DIRECTLY';
    canConfirm = true;
  } else if (resolution?.canForceConflict === true || validation?.requiresForceConfirmation === true) {
    resultType = 'CONFLICT_ONLY';
    canConfirm = false;
  } else {
    resultType = 'CANNOT_FIT';
    canConfirm = false;
  }
  const proposedTimelineBase = Array.isArray(params.previewResult?.routeTimeline)
    && params.previewResult.routeTimeline.length > 0
    ? params.previewResult.routeTimeline
    : (Array.isArray(params.previewResult?.fullTimeline)
      ? params.previewResult.fullTimeline
      : []);
  const exactOptimizerAttempts = Array.isArray(resolution?.manualOptimizer?.attempts)
    ? resolution.manualOptimizer.attempts
    : [];
  const exactResolvedAttemptTimeline = (() => {
    if (selectedAnchor?.exactSelectedGap !== true) return [] as any[];

    const pickAttemptTimeline = (attempt: any): any[] => {
      if (Array.isArray(attempt?.previewTimelineDisplay) && attempt.previewTimelineDisplay.length > 0) {
        return attempt.previewTimelineDisplay;
      }
      if (Array.isArray(attempt?.displayTimeline) && attempt.displayTimeline.length > 0) {
        return attempt.displayTimeline;
      }
      if (Array.isArray(attempt?.previewTimeline) && attempt.previewTimeline.length > 0) {
        return attempt.previewTimeline;
      }
      if (Array.isArray(attempt?.computedTimelineDebug) && attempt.computedTimelineDebug.length > 0) {
        return attempt.computedTimelineDebug;
      }
      return [];
    };

    const planCandidates = [
      manualInsertionFit?.lowPriorityOpeningHoursRemovalPlanPreview,
      manualInsertionFit?.lowPriorityRemovalPlanPreview,
    ].filter((plan: any) => plan?.resolved === true);

    for (const plan of planCandidates) {
      const planRemovalIds = new Set<number>(
        (Array.isArray(plan?.plannedRemovals) ? plan.plannedRemovals : [])
          .map((row: any) => Number(row?.id || row?.hotspotId || row?.hotspot_ID || row?.locationId || 0))
          .filter((id: number) => Number.isFinite(id) && id > 0),
      );
      const attempts = Array.isArray(plan?.simulationAttempts) ? plan.simulationAttempts : [];

      const resolvedAttempt =
        attempts.find((attempt: any) => {
          const removedIds = new Set<number>(
            (Array.isArray(attempt?.removedHotspotIds) ? attempt.removedHotspotIds : [])
              .map((id: any) => Number(id || 0))
              .filter((id: number) => Number.isFinite(id) && id > 0),
          );
          const sameRemovalSet =
            removedIds.size === planRemovalIds.size &&
            Array.from(planRemovalIds).every((id: number) => removedIds.has(id));

          return (
            sameRemovalSet &&
            attempt?.resolved === true &&
            !attempt?.selectedOpeningConflict &&
            Number(attempt?.selectedClosingOverflowMinutes || 0) <= 0 &&
            pickAttemptTimeline(attempt).length > 0
          );
        })
        ;

      const resolvedTimeline = pickAttemptTimeline(resolvedAttempt);
      if (resolvedTimeline.length > 0) {
        return resolvedTimeline;
      }
    }

    return [] as any[];
  })();
  const proposedTimelinePreservesAnchor =
    selectedAnchor
      ? this.manualFitTimelinePreservesSelectedAnchor({
          timeline: proposedTimelineBase,
          selectedHotspotId: params.selectedHotspotId,
          afterHotspotId: selectedAnchor?.afterHotspotId ?? null,
          beforeHotspotId: selectedAnchor?.beforeHotspotId ?? null,
          anchorIntent: selectedAnchor?.anchorIntent,
        })
      : true;
  const exactAnchorAttempt = selectedAnchor
    ? (
        exactOptimizerAttempts.find((attempt: any) => (
          String(attempt?.strategyKey || '').trim().toLowerCase() === 'exact_anchor_sequential_rebuild'
          && Array.isArray(attempt?.previewTimeline)
          && this.manualFitTimelinePreservesSelectedAnchor({
            timeline: attempt.previewTimeline,
            selectedHotspotId: params.selectedHotspotId,
            afterHotspotId: selectedAnchor?.afterHotspotId ?? null,
            beforeHotspotId: selectedAnchor?.beforeHotspotId ?? null,
            anchorIntent: selectedAnchor?.anchorIntent,
          })
        ))
        || exactOptimizerAttempts.find((attempt: any) => (
          String(attempt?.strategyKey || '').trim().toLowerCase().startsWith('exact_anchor_')
          && Array.isArray(attempt?.previewTimeline)
          && this.manualFitTimelinePreservesSelectedAnchor({
            timeline: attempt.previewTimeline,
            selectedHotspotId: params.selectedHotspotId,
            afterHotspotId: selectedAnchor?.afterHotspotId ?? null,
            beforeHotspotId: selectedAnchor?.beforeHotspotId ?? null,
            anchorIntent: selectedAnchor?.anchorIntent,
          })
        ))
      )
    : null;
  const timelineBaseForEnvelope =
    Array.isArray(exactResolvedAttemptTimeline)
    && exactResolvedAttemptTimeline.length > 0
      ? exactResolvedAttemptTimeline
      : !proposedTimelinePreservesAnchor
    && Array.isArray(exactAnchorAttempt?.previewTimeline)
    && exactAnchorAttempt.previewTimeline.length > 0
      ? exactAnchorAttempt.previewTimeline
      : proposedTimelineBase;

const proposedTimelineRaw = await this.enrichManualFitPreviewTimelineWithOperatingHours(
  params.planId,
  params.routeId,
  timelineBaseForEnvelope,
);
let finalizedTimeline = this.buildManualFitFinalizedPreviewTimeline(
  proposedTimelineRaw,
  removedHotspots,
);

const selectedHotspotIdNum = Number(params.selectedHotspotId || 0);

// Transport Only, Day 1, before-first-attraction manual insertion.
// Rebuild the full existing route to prevent stale matrix travel/wait rows.
if (
  selectedAnchor?.exactSelectedGap === true &&
  selectedAnchor?.anchorIntent === 'AFTER_START' &&
  removedHotspots.length === 0 &&
  selectedHotspotIdNum > 0
) {
  const day1Plan = await this.prisma.dvi_itinerary_plan_details.findFirst({
    where: {
      itinerary_plan_ID: Number(params.planId),
      deleted: 0,
    },
    select: {
      itinerary_preference: true,
    },
  });

  if (Number(day1Plan?.itinerary_preference) === 2) {
    const firstRoute = await this.prisma.dvi_itinerary_route_details.findFirst({
      where: {
        itinerary_plan_ID: Number(params.planId),
        deleted: 0,
        status: 1,
      },
      orderBy: [
        { itinerary_route_date: 'asc' },
        { itinerary_route_ID: 'asc' },
      ],
      select: {
        itinerary_route_ID: true,
      },
    });

    if (
      Number(firstRoute?.itinerary_route_ID) ===
      Number(params.routeId)
    ) {
      try {
        const baseline = await this.getRouteTimelineForScoring(
          this.prisma,
          Number(params.planId),
          Number(params.routeId),
        );

        const getAttractionIds = (rows: any[]): number[] =>
          (Array.isArray(rows) ? rows : [])
            .filter((row: any) =>
              String(row?.type || '').toLowerCase() === 'attraction' ||
              Number(row?.item_type || 0) === 4
            )
            .map((row: any) =>
              Number(
                row?.hotspotId ??
                row?.hotspot_ID ??
                row?.locationId ??
                row?.hotspot_id ??
                0
              )
            )
            .filter((id: number) => id > 0);

        const originalIds = getAttractionIds(baseline);

        if (originalIds.length > 0) {
          const rebuilt = await this.buildExactAnchorSequentialTimelineAfterRemoval(
            this.prisma,
            baseline,
            {
              removedHotspotIds: [],
              targetHotspotId: selectedHotspotIdNum,
              routeId: Number(params.routeId),
              planId: Number(params.planId),
              anchorIntent: selectedAnchor.anchorIntent,
              afterHotspotId: selectedAnchor.afterHotspotId,
              beforeHotspotId: selectedAnchor.beforeHotspotId,
            },
          );

          const enriched = await this.enrichManualFitPreviewTimelineWithOperatingHours(
            params.planId,
            params.routeId,
            rebuilt,
          );

          const candidate = Array.isArray(enriched) ? enriched : [];
          const rebuiltIds = getAttractionIds(candidate);

          const expectedIds = [
            selectedHotspotIdNum,
            ...originalIds,
          ];

          const preservesAllAttractions =
            rebuiltIds.length === expectedIds.length &&
            rebuiltIds.every(
              (id: number, index: number) => id === expectedIds[index],
            );

          const preservesAnchor =
            this.manualFitTimelinePreservesSelectedAnchor({
              timeline: candidate,
              selectedHotspotId: selectedHotspotIdNum,
              afterHotspotId: selectedAnchor.afterHotspotId ?? null,
              beforeHotspotId: selectedAnchor.beforeHotspotId ?? null,
              anchorIntent: selectedAnchor.anchorIntent,
            });

          const validChronology = candidate.length > 0 &&
            candidate.every((row: any, index: number) => {
              const range = String(row?.timeRange || '');
              const parts = range.split(/\s+-\s+/);

              if (parts.length !== 2) return false;

              const start = this.parsePreviewTimeToMinutes(parts[0]);
              const end = this.parsePreviewTimeToMinutes(parts[1]);

              if (
                start == null ||
                end == null ||
                end < start
              ) {
                return false;
              }

              if (index === 0) return true;

              const previousRange = String(
                candidate[index - 1]?.timeRange || '',
              ).split(/\s+-\s+/);

              const previousEnd =
                previousRange.length === 2
                  ? this.parsePreviewTimeToMinutes(previousRange[1])
                  : null;

              return previousEnd != null && start >= previousEnd;
            });

          if (
            preservesAllAttractions &&
            preservesAnchor &&
            validChronology
          ) {
            // Preserve genuine waiting rows produced by the rebuild.
            finalizedTimeline = candidate;

            console.log('[DAY1_MANUAL_EXACT_REBUILD_ACCEPTED]', {
              planId: params.planId,
              routeId: params.routeId,
              selectedHotspotId: selectedHotspotIdNum,
              attractionIds: rebuiltIds,
              rows: candidate.map((row: any) => ({
                type: row?.type,
                text: row?.text || row?.name,
                timeRange: row?.timeRange,
              })),
            });
          } else {
            // Do not approve a malformed or incomplete preview.
            resultType = 'CANNOT_FIT';
            canConfirm = false;

            console.warn('[DAY1_MANUAL_EXACT_REBUILD_REJECTED]', {
              planId: params.planId,
              routeId: params.routeId,
              preservesAllAttractions,
              preservesAnchor,
              validChronology,
              originalIds,
              rebuiltIds,
            });
          }
        }
      } catch (error) {
        resultType = 'CANNOT_FIT';
        canConfirm = false;

        console.warn('[DAY1_MANUAL_EXACT_REBUILD_FAILED]', {
          planId: params.planId,
          routeId: params.routeId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
}

// Preference 2 / Day 1:
// Rebuild an empty route sequentially instead of displaying
// overlapping travel rows from the matrix preview.
if (
  selectedAnchor?.exactSelectedGap === true &&
  selectedAnchor?.anchorIntent === 'AFTER_START' &&
  removedHotspots.length === 0 &&
  selectedHotspotIdNum > 0
) {
  try {
    const plan = await this.prisma.dvi_itinerary_plan_details.findFirst({
      where: {
        itinerary_plan_ID: Number(params.planId),
        deleted: 0,
      },
      select: {
        itinerary_preference: true,
      },
    });

    if (Number(plan?.itinerary_preference) === 2) {
      const firstRoute = await this.prisma.dvi_itinerary_route_details.findFirst({
        where: {
          itinerary_plan_ID: Number(params.planId),
          deleted: 0,
        },
        orderBy: [
          { itinerary_route_date: 'asc' },
          { itinerary_route_ID: 'asc' },
        ],
        select: {
          itinerary_route_ID: true,
        },
      });

      if (
        Number(firstRoute?.itinerary_route_ID) ===
        Number(params.routeId)
      ) {
        const baselineTimeline = await this.getRouteTimelineForScoring(
          this.prisma,
          Number(params.planId),
          Number(params.routeId),
        );

        const baselineHasAttractions = (
          Array.isArray(baselineTimeline) ? baselineTimeline : []
        ).some((row: any) =>
          String(row?.type || '').toLowerCase() === 'attraction' ||
          Number(row?.item_type || 0) === 4
        );

        if (!baselineHasAttractions) {
          const rebuiltTimeline =
            await this.buildExactAnchorSequentialTimelineAfterRemoval(
              this.prisma,
              baselineTimeline,
              {
                removedHotspotIds: [],
                targetHotspotId: selectedHotspotIdNum,
                routeId: Number(params.routeId),
                planId: Number(params.planId),
                anchorIntent: selectedAnchor.anchorIntent,
                afterHotspotId: selectedAnchor.afterHotspotId,
                beforeHotspotId: selectedAnchor.beforeHotspotId,
              },
            );

          const enrichedTimeline =
            await this.enrichManualFitPreviewTimelineWithOperatingHours(
              params.planId,
              params.routeId,
              rebuiltTimeline,
            );

          const rows = Array.isArray(enrichedTimeline)
            ? enrichedTimeline
            : [];

          const selectedVisits = rows.filter((row: any) =>
            (
              String(row?.type || '').toLowerCase() === 'attraction' ||
              Number(row?.item_type || 0) === 4
            ) &&
            Number(
              row?.hotspotId ||
              row?.hotspot_ID ||
              row?.locationId ||
              0
            ) === selectedHotspotIdNum
          );

const parsePreviewRange = (
  row: any,
): { start: number; end: number } | null => {
  const value = String(row?.timeRange || '').trim();

  const match = value.match(
    /^(\d{1,2}):(\d{2})\s*(AM|PM)\s*-\s*(\d{1,2}):(\d{2})\s*(AM|PM)$/i,
  );

  if (!match) return null;

  const toMinutes = (
    hourValue: string,
    minuteValue: string,
    period: string,
  ): number => {
    let hour = Number(hourValue) % 12;
    if (period.toUpperCase() === 'PM') hour += 12;
    return hour * 60 + Number(minuteValue);
  };

  return {
    start: toMinutes(match[1], match[2], match[3]),
    end: toMinutes(match[4], match[5], match[6]),
  };
};

const timesAreSequential = rows.every(
  (row: any, index: number) => {
    const current = parsePreviewRange(row);

    if (!current || current.end < current.start) {
      return false;
    }

    if (index === 0) return true;

    const previous = parsePreviewRange(rows[index - 1]);

    return previous !== null &&
      current.start >= previous.end;
  },
);

const attractionStartsAfterNine = selectedVisits.every(
  (row: any) => {
    const range = parsePreviewRange(row);
    return range !== null && range.start >= 9 * 60;
  },
);

          if (
            selectedVisits.length === 1 &&
            timesAreSequential &&
            attractionStartsAfterNine
          ) {
            // No removals are allowed in this special case.
            // Keep genuine waiting/refreshment rows instead of
            // passing them through the global waiting-row filter.
            finalizedTimeline = rows;

            console.log('[DAY1_TRANSPORT_PREVIEW_REBUILT]', {
              planId: params.planId,
              routeId: params.routeId,
              selectedHotspotId: selectedHotspotIdNum,
              rows: rows.map((row: any) => ({
                type: row?.type,
                text: row?.text || row?.name,
                timeRange: row?.timeRange,
              })),
            });
          } else {
            // Never approve the original overlapping timeline
            // just because the manual insertion itself succeeded.
            canConfirm = false;
            resultType = 'CANNOT_FIT';

            console.warn('[DAY1_TRANSPORT_PREVIEW_INVALID]', {
              planId: params.planId,
              routeId: params.routeId,
              selectedVisits: selectedVisits.length,
              timesAreSequential,
              attractionStartsAfterNine,
            });
          }
        }
      }
    }
  } catch (error) {
    canConfirm = false;
    resultType = 'CANNOT_FIT';

  console.warn('[DAY1_TRANSPORT_PREVIEW_REBUILD_FAILED]', {
  planId: params.planId,
  routeId: params.routeId,
  error: error instanceof Error ? error.message : String(error),
});
  }
}
// Never allow a rejected preview to remain confirmable.
if (resultType === 'CANNOT_FIT') {
  canConfirm = false;
}

const finalizedAttractionRows = (Array.isArray(finalizedTimeline) ? finalizedTimeline : []).filter((row: any) => (
    String(row?.type || '').toLowerCase() === 'attraction'
    || Number(row?.item_type || 0) === 4
  ));
  const finalizedTravelRows = (Array.isArray(finalizedTimeline) ? finalizedTimeline : []).filter((row: any) => (
    String(row?.type || '').toLowerCase() === 'travel'
    || Number(row?.item_type || 0) === 3
    || Number(row?.item_type || 0) === 5
  ));
  const selectedExistsInFinalizedTimeline = finalizedAttractionRows.some((row: any) => (
    Number(row?.hotspotId || row?.hotspot_ID || row?.locationId || row?.hotspot_id || 0) === selectedHotspotIdNum
  ));
  const likelyMissingTravelLegs =
    selectedAnchor?.exactSelectedGap === true
    && selectedExistsInFinalizedTimeline
    && finalizedTravelRows.length === 0
    && finalizedAttractionRows.length <= 1;

  if (likelyMissingTravelLegs) {
    try {
      const baselineTimeline = await this.getRouteTimelineForScoring(
        this.prisma,
        Number(params.planId),
        Number(params.routeId),
      );
      const rebuiltExactTimeline = await this.buildExactAnchorSequentialTimelineAfterRemoval(
        this.prisma,
        baselineTimeline,
        {
          removedHotspotIds: removedHotspots
            .map((row: any) => this.getManualFitRemovalHotspotId(row))
            .filter((id: number) => Number.isFinite(id) && id > 0),
          targetHotspotId: selectedHotspotIdNum,
          routeId: Number(params.routeId),
          planId: Number(params.planId),
          anchorIntent: selectedAnchor?.anchorIntent,
          afterHotspotId: selectedAnchor?.afterHotspotId,
          beforeHotspotId: selectedAnchor?.beforeHotspotId,
        },
      );

      const enrichedRebuiltExactTimeline = await this.enrichManualFitPreviewTimelineWithOperatingHours(
        params.planId,
        params.routeId,
        rebuiltExactTimeline,
      );
      const rebuiltFinalizedTimeline = this.buildManualFitFinalizedPreviewTimeline(
        enrichedRebuiltExactTimeline,
        removedHotspots,
      );

      if (Array.isArray(rebuiltFinalizedTimeline) && rebuiltFinalizedTimeline.length > finalizedTimeline.length) {
        finalizedTimeline = rebuiltFinalizedTimeline;
      }
    } catch (error) {
 console.warn('[FitHere][preview_envelope_rebuild_failed]', {
        planId: Number(params.planId),
        routeId: Number(params.routeId),
        selectedHotspotId: selectedHotspotIdNum,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  try {
    const finalizedAttractionIds = new Set<number>(
      (Array.isArray(finalizedTimeline) ? finalizedTimeline : [])
        .filter((row: any) => (
          String(row?.type || '').toLowerCase() === 'attraction'
          || Number(row?.item_type || 0) === 4
        ))
        .map((row: any) => Number(row?.hotspotId || row?.hotspot_ID || row?.locationId || row?.hotspot_id || 0))
        .filter((id: number) => Number.isFinite(id) && id > 0),
    );

    const baselineAttractionRows = await this.prisma.dvi_itinerary_route_hotspot_details.findMany({
      where: {
        itinerary_plan_ID: Number(params.planId),
        itinerary_route_ID: Number(params.routeId),
        item_type: 4,
        deleted: 0,
        status: 1,
      },
      orderBy: [{ hotspot_order: 'asc' }, { route_hotspot_ID: 'asc' }],
      select: {
        hotspot_ID: true,
        hotspot_plan_own_way: true,
      },
    });

    const inferredRemovedIds = Array.from(new Set(
      (baselineAttractionRows || [])
        .filter((row: any) => Number(row?.hotspot_plan_own_way || 0) !== 1)
        .map((row: any) => Number(row?.hotspot_ID || 0))
        .filter((id: number) => Number.isFinite(id) && id > 0 && id !== selectedHotspotIdNum && !finalizedAttractionIds.has(id)),
    ));

    if (inferredRemovedIds.length > 0) {
      const existingRemovedIds = new Set<number>(
        removedHotspots
          .map((row: any) => this.getManualFitRemovalHotspotId(row))
          .filter((id: number) => Number.isFinite(id) && id > 0),
      );
      const missingRemovedIds = inferredRemovedIds.filter((id: number) => !existingRemovedIds.has(id));

      if (missingRemovedIds.length > 0) {
        const masters = await this.prisma.dvi_hotspot_place.findMany({
          where: {
            hotspot_ID: { in: missingRemovedIds },
            deleted: 0,
          },
          select: {
            hotspot_ID: true,
            hotspot_name: true,
            hotspot_priority: true,
          },
        });
        const masterById = new Map<number, any>(
          (masters || []).map((row: any) => [Number(row?.hotspot_ID || 0), row]),
        );

        removedHotspots = [
          ...removedHotspots,
          ...missingRemovedIds.map((hotspotId: number) => {
            const master = masterById.get(hotspotId);
            return {
              id: hotspotId,
              hotspotId,
              name: String(master?.hotspot_name || `Hotspot #${hotspotId}`),
              priority: Number(master?.hotspot_priority || 0) || 0,
              reason: 'Removed from the original route in the finalized sequence.',
              removalReasonCode: 'FINALIZED_TIMELINE_DIFF_REMOVAL',
            };
          }),
        ];

        removedPrioritySummary = this.buildRemovedPrioritySummary(removedHotspots);
        changesRequiredDisplay = this.buildManualFitChangesRequiredDisplay({
          removedHotspots,
          affectedPriorityHotspots,
          removedPrioritySummary,
        });

        if (readyToApply && resultType === 'FITS_DIRECTLY') {
          resultType = 'FITS_WITH_OPTIONAL_REMOVAL';
          canConfirm = true;
        }
      }
    }
  } catch (error) {
 console.warn('[FitHere][preview_removed_diff_inference_failed]', {
      planId: Number(params.planId),
      routeId: Number(params.routeId),
      selectedHotspotId: selectedHotspotIdNum,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  const finalizedSelectedValidation = this.markSelectedManualOperatingHourConflicts(
    finalizedTimeline,
    [selectedHotspotIdNum],
  );
  finalizedTimeline = Array.isArray(finalizedSelectedValidation?.timeline)
    ? finalizedSelectedValidation.timeline
    : finalizedTimeline;
  if (finalizedSelectedValidation?.selectedOpeningConflict) {
    selectedOpeningConflict = finalizedSelectedValidation.selectedOpeningConflict;
    hasSelectedOpeningConflict = true;
    resultType = 'SELECTED_HOTSPOT_CLOSED_AT_ATTEMPTED_TIME';
    canConfirm = false;
  }
  const finalizedSelectedHotspotIds = new Set<number>(
    (finalizedTimeline || [])
      .filter((row: any) => String(row?.type || '').toLowerCase() === 'attraction')
      .map((row: any) => Number(row?.hotspotId || row?.hotspot_ID || row?.locationId || 0))
      .filter((id: number) => Number.isFinite(id) && id > 0),
  );
  const hasUnprovenProtectedRemoval = removedHotspots.some((row: any) => {
    const priority = Number(row?.priority || row?.hotspot_priority || row?.rawPriority || 0);
    const reasonCode = String(row?.removalReasonCode || '').toUpperCase();
    return (priority === 1 || priority === 2) && reasonCode === 'UNPROVEN_REMOVAL';
  });

  if (hasUnprovenProtectedRemoval) {
    resultType = 'PRIORITY_CONFLICT';
    canConfirm = false;
  }

// Final timeline guard for Transportation Only, Day 1.
// Do not change the original scheduler or remove travel rows here.
let finalizedDay1TimingError: string | null = null;

const previewPlan = await this.prisma.dvi_itinerary_plan_details.findFirst({
  where: {
    itinerary_plan_ID: Number(params.planId),
    deleted: 0,
  },
  select: {
    itinerary_preference: true,
  },
});

if (Number(previewPlan?.itinerary_preference) === 2) {
  const firstRoute = await this.prisma.dvi_itinerary_route_details.findFirst({
    where: {
      itinerary_plan_ID: Number(params.planId),
      deleted: 0,
      status: 1,
    },
    orderBy: [
      { itinerary_route_date: 'asc' },
      { itinerary_route_ID: 'asc' },
    ],
    select: {
      itinerary_route_ID: true,
    },
  });

  if (Number(firstRoute?.itinerary_route_ID) === Number(params.routeId)) {
    const parseTime = (value: string): number | null => {
      const match = String(value || '').match(
        /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i,
      );

      if (!match) return null;

      const hour = Number(match[1]);
      const minute = Number(match[2]);

      if (hour < 1 || hour > 12 || minute > 59) return null;

      return (
        (hour % 12) * 60 +
        minute +
        (match[3].toUpperCase() === 'PM' ? 720 : 0)
      );
    };

    const rows = Array.isArray(finalizedTimeline)
      ? finalizedTimeline
      : [];

    let previousEnd: number | null = null;

    for (const row of rows) {
      const range = String(row?.timeRange || '').split(/\s+-\s+/);

      if (range.length !== 2) {
        finalizedDay1TimingError =
          'The finalized timeline contains an unreadable time range.';
        break;
      }

      const start = parseTime(range[0]);
      const end = parseTime(range[1]);

      if (start === null || end === null || end < start) {
        finalizedDay1TimingError =
          'The finalized timeline contains an invalid time range.';
        break;
      }

      if (previousEnd !== null && start < previousEnd) {
        finalizedDay1TimingError =
          'The finalized timeline contains overlapping travel or sightseeing.';
        break;
      }

      previousEnd = end;
    }

    if (finalizedDay1TimingError) {
      resultType = 'CANNOT_FIT';
      canConfirm = false;

      console.warn('[TRANSPORT_DAY1_FINAL_TIMELINE_INVALID]', {
        planId: params.planId,
        routeId: params.routeId,
        reason: finalizedDay1TimingError,
      });
    }
  }
}

// Transport Only / Day 1: manual sightseeing may continue
// beyond 5 PM, but it requires explicit timing-risk approval.
// This does not change attraction times or the automatic cutoff.
if (
  Number(previewPlan?.itinerary_preference) === 2 &&
  Number(params.selectedHotspotId || 0) > 0 &&
  selectedExistsInFinalizedTimeline
) {
  const firstRoute = await this.prisma.dvi_itinerary_route_details.findFirst({
    where: {
      itinerary_plan_ID: Number(params.planId),
      deleted: 0,
      status: 1,
    },
    orderBy: [
      { itinerary_route_date: 'asc' },
      { itinerary_route_ID: 'asc' },
    ],
    select: {
      itinerary_route_ID: true,
    },
  });

  if (Number(firstRoute?.itinerary_route_ID) === Number(params.routeId)) {
    const sightseeingEndMinutes = (finalizedTimeline || [])
      .filter((row: any) =>
        String(row?.type || '').toLowerCase() === 'attraction' ||
        Number(row?.item_type || 0) === 4
      )
      .map((row: any) => {
        const parts = String(row?.timeRange || '').split(/\s+-\s+/);
        return parts.length === 2
          ? this.parsePreviewTimeToMinutes(parts[1])
          : null;
      })
      .filter((minutes: number | null): minutes is number =>
        minutes !== null && Number.isFinite(minutes)
      );

    if (sightseeingEndMinutes.length > 0) {
      const lastSightseeingEnd = Math.max(...sightseeingEndMinutes);
      const cutoffMinutes = 17 * 60;

      if (lastSightseeingEnd > cutoffMinutes) {
        const extraMinutes = lastSightseeingEnd - cutoffMinutes;

        const afterFiveRisk = {
          type: 'MANUAL_SIGHTSEEING_AFTER_5PM',
          severity: 'warning',
          selectedHotspotId: Number(params.selectedHotspotId),
          cutoffTime: '5:00 PM',
          overflowMinutes: extraMinutes,
          message:
            `This manual insertion extends Day 1 sightseeing ` +
            `${extraMinutes} minute(s) beyond 5:00 PM. ` +
            `Review attraction operating hours, travel feasibility ` +
            `and hotel arrival time before confirming.`,
          canForceConfirm: true,
        };

        // Preserve any existing closing-hours conflict instead
        // of replacing it with the less severe 5 PM warning.
        timingRisk = timingRisk || afterFiveRisk;
        requiresTimingRiskConfirmation = true;

        if (resultType === 'FITS_DIRECTLY') {
          resultType = 'FITS_WITH_OPTIONAL_REMOVAL';
        }
      }
    }
  }
}

// The general exact-anchor scheduler can omit the departure terminal.
// Finalize the real terminal before producing the trusted preview fingerprint.
let airportRouteError: string | null = null;
if (canConfirm && Number(params.planId)>0 && Number(params.routeId)>0) {
  try {
    const saved = await this.prisma.dvi_itinerary_route_hotspot_details.findMany({
      where: { itinerary_plan_ID: Number(params.planId), itinerary_route_ID: Number(params.routeId), deleted: 0, status: 1 },
      orderBy: [{hotspot_order:'asc'}, {route_hotspot_ID:'asc'}],
    });
    const ctx = await loadExistingAirportFitContext(this.prisma, Number(params.planId), Number(params.routeId), saved);
    if (ctx) finalizedTimeline = await completeExistingAirportFitTimeline(this.prisma, Number(params.planId), Number(params.routeId), finalizedTimeline, ctx, Number(params.selectedHotspotId));
  } catch (error: any) {
    const response = error?.getResponse?.();
    if (response?.code !== 'AIRPORT_FIT_HERE_INVALID') throw error;
    airportRouteError = String(response.message || 'Airport travel cannot be verified.');
    canConfirm = false;
    resultType = 'CANNOT_FIT';
  }
}

const rejectedReasons = canConfirm
  ? []
  : [
        hasSelectedOpeningConflict
          ? String(
              selectedOpeningConflict?.reason ||
              `${selectedOpeningConflict?.hotspotName || 'Selected hotspot'} cannot be inserted here because attempted visit time is ${selectedOpeningConflict?.attemptedVisitTime || 'outside operating hours'}, but operating hours are ${selectedOpeningConflict?.operatingHours || 'not available'}.`,
            )
          : String(
    airportRouteError ||
    finalizedDay1TimingError ||
    validation?.reason ||
    params.previewResult?.message ||
    'Selected hotspot cannot fit at this anchor.',
  ),
      ];

  if (hasUnprovenProtectedRemoval) {
    rejectedReasons.splice(
      0,
      rejectedReasons.length,
      'This preview removed a protected hotspot without proven operating-hours conflict, route-end overflow, or downstream route-feasibility evidence. Please treat this preview as invalid.',
    );
  }

  return {
    attemptId: params.attemptId,
    planId: params.planId,
    routeId: params.routeId,
    selectedHotspotId: params.selectedHotspotId,
    resultType,
    canConfirm,
    airportRouteError,
    canForceConflict: !airportRouteError && (
      resolution?.canForceConflict === true ||
      (hasSelectedOpeningConflict && allowClosedHotspotForceConflict)),
    selectedOpeningConflict,
    requiresP3Confirmation: canConfirm ? false : safeP3Hotspots.length > 0,
    requiresP1P2Override: affectedPriorityHotspots.some((row: any) => Number(row?.priority || 0) > 0 && Number(row?.priority || 0) <= 2),
    requiresTimingRiskConfirmation,
    requiresPriorityRemovalConfirmation,
    timingRisk,
    removedPrioritySummary,
    changesRequiredDisplay,
    confirmButtonVariant: (requiresTimingRiskConfirmation || requiresPriorityRemovalConfirmation) ? 'danger' : 'default',
    acceptedReason: canConfirm ? String(params.previewResult?.message || validation?.reason || '').trim() || null : null,
    rejectedReasons,
    proposedTimeline: finalizedTimeline,
    finalizedTimeline,
    authoritativeTimelineSource: 'BACKEND_FINALIZED_PATCHED_TIMELINE',
    authoritativeRemovedHotspotIds: removedHotspots
      .map((row: any) => this.getManualFitRemovalHotspotId(row))
      .filter((id: number) => Number.isFinite(id) && id > 0),
    requiresRemovalAcknowledgementHotspotIds: changesRequiredDisplay.removedItems
      .map((row: any) => Number(row?.hotspotId || 0))
      .filter((id: number) => Number.isFinite(id) && id > 0),
    removedHotspots,
    shiftedHotspots: Array.isArray(resolution?.shiftedHotspots) ? resolution.shiftedHotspots : [],
    affectedPriorityHotspots,
    suggestedAlternativePositions: Array.isArray(manualInsertionFit?.allSlotResults)
      ? manualInsertionFit.allSlotResults
          .filter((slot: any) => slot?.selectedAsBest === true || slot?.routePossible === true)
          .slice(0, 3)
          .map((slot: any) => ({
            label: String(slot?.displayLabel || slot?.label || '').trim(),
            fromHotspotId: Number(slot?.fromHotspotId || 0) || null,
            toHotspotId: Number(slot?.toHotspotId || 0) || null,
            slotIndex: Number.isInteger(Number(slot?.slotIndex)) ? Number(slot.slotIndex) : null,
          }))
      : [],
    anchorLabel: params.anchorLabel,
    manualInsertionFit,
    resolution: {
      ...(resolution || {}),
      manualInsertionFit,
      lowPriorityOpeningHoursRemovalPlanPreview:
        manualInsertionFit?.lowPriorityOpeningHoursRemovalPlanPreview ||
        resolution?.lowPriorityOpeningHoursRemovalPlanPreview ||
        null,
      removedOptionalHotspots: safeRemovedOptional,
      removedTopPriorityHotspots: safeRemovedTopPriority,
      p3HotspotsToRemove: safeP3Hotspots,
      topPriorityAffected: affectedPriorityHotspots,
      removedHotspots,
      changesRequiredDisplay,
      unscheduledManualHotspots: Array.isArray(resolution?.unscheduledManualHotspots)
        ? resolution.unscheduledManualHotspots.filter((row: any) => {
            const hotspotId = Number(row?.id || row?.hotspotId || row?.hotspot_ID || 0);
            return !(hotspotId > 0 && finalizedSelectedHotspotIds.has(hotspotId));
          })
        : [],
    },
    selectedAnchor: params.selectedAnchor
      ? {
          anchorType: params.selectedAnchor.anchorType,
          anchorIntent: params.selectedAnchor.anchorIntent,
          anchorIndex: params.selectedAnchor.anchorIndex,
          anchorFrom: params.selectedAnchor.anchorFrom ?? null,
          anchorTo: params.selectedAnchor.anchorTo ?? null,
          anchorLabel: params.selectedAnchor.anchorLabel,
          afterRouteHotspotId: params.selectedAnchor.afterRouteHotspotId ?? null,
          afterHotspotId: params.selectedAnchor.afterHotspotId ?? null,
          beforeRouteHotspotId: params.selectedAnchor.beforeRouteHotspotId ?? null,
          beforeHotspotId: params.selectedAnchor.beforeHotspotId ?? null,
        }
      : null,
    sourceFingerprint: params.sourceFingerprint,
    expiresAt: params.expiresAt,
    attemptLog: this.buildManualFitAttemptLog(params.previewResult),
    proposedTimelineFingerprint: this.buildManualFitTimelineFingerprint(finalizedTimeline),
  };
}

export function removeManualFitDroppedRowsFromTimelineImpl(this: any, timeline: any[], removedRows: any[]): any[] {
  const removedIds = new Set<number>();
  const removedNames = new Set<string>();

  const normalizeName = (value: any): string =>
    String(value || '')
      .trim()
      .toLowerCase()
      .replace(/\s+/g, ' ');

  for (const row of removedRows || []) {
    const id = Number(row?.id || row?.hotspotId || row?.hotspot_ID || row?.locationId || 0);
    if (id > 0) removedIds.add(id);

    const name = normalizeName(row?.name || row?.title || row?.hotspot_name || row?.text);
    if (name) removedNames.add(name);
  }

  if (removedIds.size === 0 && removedNames.size === 0) return timeline;

  return (timeline || []).filter((row: any) => {
    const rowHotspotId = Number(row?.hotspotId || row?.hotspot_ID || row?.id || row?.locationId || row?.hotspot_id || 0);
    if (rowHotspotId > 0 && removedIds.has(rowHotspotId)) return false;

    const rowName = normalizeName(row?.name || row?.title || row?.hotspot_name || row?.text);
    if (rowName && removedNames.has(rowName)) return false;

    const type = String(row?.type || '').toLowerCase();
    const text = normalizeName([
      row?.text,
      row?.name,
      row?.title,
      row?.from,
      row?.to,
      row?.fromName,
      row?.toName,
    ].filter(Boolean).join(' '));

    if (type === 'travel' || Number(row?.item_type || 0) === 3 || Number(row?.item_type || 0) === 5) {
      for (const removedName of removedNames) {
        if (
          text.includes(`travel to ${removedName}`) ||
          text.includes(`to ${removedName}`) ||
          text.includes(`from ${removedName}`) ||
          text.includes(removedName)
        ) {
          return false;
        }
      }
    }

    return true;
  });
}

export function manualFitTimelinePreservesSelectedAnchorImpl(this: any, params: any): boolean {
  const timeline = Array.isArray(params.timeline) ? params.timeline : [];
  const selectedId = Number(params.selectedHotspotId || 0);
  const afterId = Number(params.afterHotspotId || 0);
  const beforeId = Number(params.beforeHotspotId || 0);
  const allowBoundaryRescuePlacement = params?.allowBoundaryRescuePlacement === true;

  if (!selectedId) return false;

  const getRowHotspotId = (row: any): number =>
    Number(row?.hotspotId || row?.hotspot_ID || row?.id || row?.locationId || row?.hotspot_id || 0);

  const attractionRows = timeline.filter((row: any) => {
    const type = String(row?.type || '').toLowerCase();
    const itemType = Number(row?.item_type || 0);
    return type === 'attraction' || itemType === 4;
  });

  const selectedIndex = attractionRows.findIndex((row: any) => {
    const rowId = getRowHotspotId(row);
    return (
      rowId === selectedId ||
      Number(row?.insertedHotspotId || 0) === selectedId ||
      (row?.isInserted === true && rowId === selectedId) ||
      (row?.isManual === true && rowId === selectedId)
    );
  });

  if (selectedIndex < 0) return false;

  if (params.anchorIntent === 'AFTER_START') {
    if (selectedIndex !== 0) return false;

    if (beforeId > 0) {
      const beforeIndex = attractionRows.findIndex((row: any) => getRowHotspotId(row) === beforeId);
      return beforeIndex < 0 || beforeIndex === selectedIndex + 1;
    }

    return true;
  }

  if (params.anchorIntent === 'AFTER_ATTRACTION') {
    const afterIndex = attractionRows.findIndex((row: any) => getRowHotspotId(row) === afterId);
    if (afterIndex < 0) {
      if (!allowBoundaryRescuePlacement) return false;

      if (beforeId > 0) {
        const beforeIndex = attractionRows.findIndex((row: any) => getRowHotspotId(row) === beforeId);
        if (beforeIndex < 0) return false;
        return selectedIndex === beforeIndex - 1;
      }

      return selectedIndex === attractionRows.length - 1;
    }

    if (selectedIndex !== afterIndex + 1) return false;

    if (beforeId > 0) {
      const beforeIndex = attractionRows.findIndex((row: any) => getRowHotspotId(row) === beforeId);
      if (beforeIndex >= 0 && beforeIndex <= selectedIndex) {
        return false;
      }
    }

    return true;
  }

  return true;
}

export function buildManualFitFinalizedPreviewTimelineImpl(this: any, timeline: any[], removedRows: any[]): any[] {
  const removedHotspotIds = new Set(
    (Array.isArray(removedRows) ? removedRows : [])
      .map((row: any) => this.getManualFitRemovalHotspotId(row))
      .filter((id: number) => Number.isFinite(id) && id > 0),
  );
  const removedNames = new Set(
    (Array.isArray(removedRows) ? removedRows : [])
      .map((row: any) => String(row?.name || row?.hotspotName || row?.hotspot_name || '').trim().toLowerCase())
      .filter(Boolean),
  );

  const rowMentionsRemovedHotspot = (row: any): boolean => {
    const rowHotspotId = Number(
      row?.locationId ||
      row?.hotspotId ||
      row?.hotspot_ID ||
      row?.hotspot_id ||
      row?.id ||
      0,
    );
    if (rowHotspotId > 0 && removedHotspotIds.has(rowHotspotId)) {
      return true;
    }

    const rowParts = [
      row?.text,
      row?.name,
      row?.title,
      row?.from,
      row?.fromName,
      row?.to,
      row?.toName,
      row?.displayFromName,
      row?.displayToName,
    ]
      .map((value: any) => String(value || '').trim().toLowerCase())
      .filter(Boolean);

    for (const removedName of removedNames) {
      if (!removedName) continue;
      if (rowParts.some((value: string) => value.includes(removedName))) {
        return true;
      }
    }

    return false;
  };

  return (Array.isArray(timeline) ? timeline : []).filter((row: any) => {
    if (!row || typeof row !== 'object') return false;

    const rowType = String(row?.type || '').toLowerCase();
    if (rowType === 'waiting') return false;

    const isAttraction =
      rowType === 'attraction' ||
      Number(row?.item_type || 0) === 4;
    const isTravelLike =
      rowType === 'travel' ||
      Number(row?.item_type || 0) === 3 ||
      Number(row?.item_type || 0) === 5 ||
      Number(row?.item_type || 0) === 7;

    if (isAttraction && rowMentionsRemovedHotspot(row)) {
      return false;
    }

    if (isTravelLike && rowMentionsRemovedHotspot(row)) {
      return false;
    }

    return true;
  });
}

// Preserve authoritative measured road metadata across rescue/display snapshots.
// The preview envelope also consumes these snapshots; labels alone are not a schedule.
function manualFitRoadSnapshotFields(row: any): Record<string, any> {
  const fields = [
    'item_type', 'itemType', 'allow_break_hours', 'allow_via_route', 'via_location_name',
    'fromName', 'toName', 'from', 'to', 'displayFromName', 'displayToName',
    'fromHotspotId', 'toHotspotId', 'from_hotspot_id', 'to_hotspot_id',
    'matrixDistanceKm', 'distanceKm', 'travelDistanceKm', 'distance',
    'hotspot_travelling_distance', 'hotspot_traveling_distance',
    'matrixDurationMin', 'durationMinutes', 'duration', 'travelDuration',
    'hotspot_travelling_time', 'hotspot_traveling_time',
    'hotspot_start_time', 'hotspot_end_time', 'isEstimatedTravel',
    'isDepartureTerminalTransfer', 'isMatrixReconnectedTravel',
    'isMainTimelineTravelReplica', 'isSyntheticWaiting', 'gapMinutes',
  ];
  const result: Record<string, any> = {};
  for (const key of fields) {
    if (row?.[key] !== undefined) result[key] = row[key];
  }
  // Preserve the original row kind even when the source is a display snapshot.
  const itemType = Number(row?.item_type ?? row?.itemType ?? 0);
  if (itemType > 0) result.item_type = itemType;
  return result;
}

export function buildManualFitAttemptTimelineSnapshotImpl(this: any, timeline: any[], params: any = {}): any[] {
  const removedSet = new Set(
    (params.removedHotspotIds || [])
      .map((id: any) => Number(id))
      .filter((id: number) => Number.isFinite(id) && id > 0),
  );
  const selectedHotspotId = Number(params.selectedHotspotId || 0);

  const getHotspotId = (row: any): number =>
    Number(
      row?.locationId ||
      row?.hotspotId ||
      row?.hotspot_ID ||
      row?.hotspot_id ||
      row?.id ||
      0,
    );

  const getRouteHotspotId = (row: any): number =>
    Number(
      row?.routeHotspotId ||
      row?.route_hotspot_ID ||
      row?.route_hotspot_id ||
      0,
    );

  const getName = (row: any): string =>
    String(
      row?.name ||
      row?.title ||
      row?.hotspotName ||
      row?.hotspot_name ||
      row?.text ||
      row?.to ||
      row?.type ||
      'Row',
    );

  return (Array.isArray(timeline) ? timeline : []).map((row: any, index: number) => {
    const hotspotId = getHotspotId(row);
    const isAttraction =
      String(row?.type || '').toLowerCase() === 'attraction' ||
      Number(row?.item_type || 0) === 4;
    const isActionableAttraction = isAttraction && hotspotId > 0;
    const isRemoved = isActionableAttraction && removedSet.has(hotspotId);
    const isSelected = isActionableAttraction && selectedHotspotId > 0 && hotspotId === selectedHotspotId;
    const selectedOpeningConflict =
      row?.selectedOpeningConflict ||
      row?.openingConflict ||
      null;

    return {
      ...manualFitRoadSnapshotFields(row),
      index,
      type: row?.type || null,
      itemType: Number(row?.item_type ?? row?.itemType ?? 0) || null,
      hotspotId: hotspotId || null,
      routeHotspotId: getRouteHotspotId(row) || null,
      name: getName(row),
      title: row?.title || row?.name || row?.text || null,
      timeRange:
        row?.timeRange ||
        row?.visitTime ||
        row?.startTime ||
        row?.hotspot_start_time ||
        null,
      operatingHours: row?.operatingHours || row?.timings || row?.hotspot_timings || null,
      openingTime: row?.openingTime || null,
      closingTime: row?.closingTime || null,
      priority: Number(row?.priority || row?.hotspot_priority || row?.rawPriority || 0) || null,
      isAttraction,
      isInserted:
        row?.isInserted === true ||
        row?.inserted === true ||
        row?.source === 'MANUAL_INSERTION',
      isManual:
        row?.isManual === true ||
        row?.mustInclude === true ||
        Number(row?.hotspot_plan_own_way || 0) === 1,
      isRemoved,
      isSelected,
      hasConflict: isSelected && !!selectedOpeningConflict,
      selectedOpeningConflict,
      status: isRemoved
        ? 'REMOVED'
        : isSelected && selectedOpeningConflict
          ? 'CONFLICT'
          : row?.status || null,
    };
  });
}

export function buildManualFitAttemptDisplayTimelineSnapshotImpl(this: any, displaySourceTimeline: any[], params: any = {}): any[] {
  const removedSet = new Set(
    (params.removedHotspotIds || [])
      .map((id: any) => Number(id))
      .filter((id: number) => Number.isFinite(id) && id > 0),
  );

  const protectedSet = new Set(
    (params.protectedHotspotIds || [])
      .map((id: any) => Number(id))
      .filter((id: number) => Number.isFinite(id) && id > 0),
  );

  const selectedHotspotId = Number(params.selectedHotspotId || 0);

  const getHotspotId = (row: any): number =>
    Number(
      row?.locationId ||
      row?.hotspotId ||
      row?.hotspot_ID ||
      row?.hotspot_id ||
      row?.id ||
      0,
    );

  const getRouteHotspotId = (row: any): number =>
    Number(
      row?.routeHotspotId ||
      row?.route_hotspot_ID ||
      row?.route_hotspot_id ||
      0,
    );

  const getName = (row: any): string =>
    String(
      row?.name ||
      row?.title ||
      row?.hotspotName ||
      row?.hotspot_name ||
      row?.text ||
      row?.to ||
      row?.type ||
      'Row',
    );

  return (Array.isArray(displaySourceTimeline) ? displaySourceTimeline : []).map((row: any, index: number) => {
    const hotspotId = getHotspotId(row);
    const isAttraction =
      String(row?.type || '').toLowerCase() === 'attraction' ||
      Number(row?.item_type || 0) === 4;
    const isActionableAttraction = isAttraction && hotspotId > 0;

    const isRemoved = isActionableAttraction && removedSet.has(hotspotId);
    const isSelected = isActionableAttraction && selectedHotspotId > 0 && hotspotId === selectedHotspotId;
    const isProtected = isActionableAttraction && protectedSet.has(hotspotId);

    const selectedOpeningConflict =
      isSelected
        ? (params.selectedConflict || row?.selectedOpeningConflict || row?.openingConflict || null)
        : null;

    return {
      ...manualFitRoadSnapshotFields(row),
      index,
      originalIndex: index,
      type: row?.type || null,
      itemType: Number(row?.item_type ?? row?.itemType ?? 0) || null,
      hotspotId: hotspotId || null,
      routeHotspotId: getRouteHotspotId(row) || null,
      name: getName(row),
      title: row?.title || row?.name || row?.text || null,
      timeRange:
        row?.timeRange ||
        row?.visitTime ||
        row?.startTime ||
        row?.hotspot_start_time ||
        null,
      operatingHours: row?.operatingHours || row?.timings || row?.hotspot_timings || null,
      openingTime: row?.openingTime || null,
      closingTime: row?.closingTime || null,
      priority: Number(row?.priority || row?.hotspot_priority || row?.rawPriority || 0) || null,
      isAttraction,
      isInserted:
        row?.isInserted === true ||
        row?.inserted === true ||
        row?.source === 'MANUAL_INSERTION',
      isManual:
        row?.isManual === true ||
        row?.mustInclude === true ||
        Number(row?.hotspot_plan_own_way || 0) === 1,
      isRemoved,
      isSelected,
      isProtected,
      hasConflict: isSelected && !!selectedOpeningConflict,
      selectedOpeningConflict,
      status: isRemoved
        ? 'REMOVED'
        : isSelected && selectedOpeningConflict
          ? 'CONFLICT'
          : isProtected
            ? 'PROTECTED'
            : row?.status || null,
    };
  });
}

export function buildManualFitAttemptComputedDisplayTimelineSnapshotImpl(
  this: any,
  originalDisplayTimeline: any[],
  recalculatedTimeline: any[],
  params: any = {},
): any[] {
  const removedSet = new Set(
    (params.removedHotspotIds || [])
      .map((id: any) => Number(id))
      .filter((id: number) => Number.isFinite(id) && id > 0),
  );

  const protectedSet = new Set(
    (params.protectedHotspotIds || [])
      .map((id: any) => Number(id))
      .filter((id: number) => Number.isFinite(id) && id > 0),
  );

  const selectedHotspotId = Number(params.selectedHotspotId || 0);

  const getHotspotId = (row: any): number =>
    Number(row?.locationId || row?.hotspotId || row?.hotspot_ID || row?.hotspot_id || row?.id || 0);

  const getName = (row: any): string =>
    String(row?.name || row?.title || row?.hotspotName || row?.hotspot_name || row?.text || row?.to || row?.type || 'Row');

  const isAttractionRow = (row: any): boolean =>
    String(row?.type || '').toLowerCase() === 'attraction' || Number(row?.item_type || 0) === 4;

  const isTravelRow = (row: any): boolean =>
    String(row?.type || '').toLowerCase() === 'travel' || Number(row?.item_type || 0) === 3 || Number(row?.item_type || 0) === 5;

  const computedRows = (Array.isArray(recalculatedTimeline) ? recalculatedTimeline : [])
    .filter((row: any) => {
      const hotspotId = getHotspotId(row);

      if (hotspotId > 0 && removedSet.has(hotspotId) && isAttractionRow(row)) {
        return false;
      }

      if (isTravelRow(row)) {
        const fromHotspotId = Number(row?.fromHotspotId || row?.from_hotspot_ID || row?.fromHotspot_ID || 0);
        const toHotspotId = Number(row?.toHotspotId || row?.to_hotspot_ID || row?.toHotspot_ID || 0);

        if (fromHotspotId > 0 && removedSet.has(fromHotspotId)) return false;
        if (toHotspotId > 0 && removedSet.has(toHotspotId)) return false;
      }

      return true;
    })
    .map((row: any, index: number) => {
      const hotspotId = getHotspotId(row);
      const isSelected = selectedHotspotId > 0 && hotspotId === selectedHotspotId;
      const isProtected = hotspotId > 0 && protectedSet.has(hotspotId);
      const selectedOpeningConflict =
        isSelected
          ? (params.selectedConflict || row?.selectedOpeningConflict || row?.openingConflict || null)
          : null;

      return {
        ...manualFitRoadSnapshotFields(row),
        index,
        originalIndex: index,
        type: row?.type || null,
        itemType: Number(row?.item_type ?? row?.itemType ?? 0) || null,
        hotspotId: hotspotId || null,
        routeHotspotId: Number(row?.routeHotspotId || row?.route_hotspot_ID || row?.route_hotspot_id || 0) || null,
        fromHotspotId: Number(row?.fromHotspotId || row?.from_hotspot_ID || row?.fromHotspot_ID || 0) || null,
        toHotspotId: Number(row?.toHotspotId || row?.to_hotspot_ID || row?.toHotspot_ID || 0) || null,
        name: getName(row),
        text: row?.text || row?.name || null,
        title: row?.title || row?.name || row?.text || null,
        timeRange: row?.timeRange || row?.visitTime || row?.startTime || row?.hotspot_start_time || null,
        operatingHours: row?.operatingHours || row?.timings || row?.hotspot_timings || null,
        openingTime: row?.openingTime || null,
        closingTime: row?.closingTime || null,
        priority: Number(row?.priority || row?.hotspot_priority || row?.rawPriority || 0) || null,
        isAttraction: isAttractionRow(row),
        isInserted: row?.isInserted === true || row?.inserted === true || row?.source === 'MANUAL_INSERTION',
        isManual: row?.isManual === true || row?.mustInclude === true || Number(row?.hotspot_plan_own_way || 0) === 1,
        isRemoved: false,
        isSelected,
        isProtected,
        hasConflict: isSelected && !!selectedOpeningConflict,
        selectedOpeningConflict,
        status: isSelected && selectedOpeningConflict
          ? 'CONFLICT'
          : isProtected
            ? 'PROTECTED'
            : row?.status || null,
      };
    });
  return computedRows.map((row: any, index: number) => ({
    ...row,
    index,
    originalIndex: index,
  }));
}

export function validateManualFitAttemptDisplayTimelineImpl(this: any, rows: any[], params: any): string[] {
  const errors: string[] = [];
  const removedSet = new Set(
    (params.removedHotspotIds || []).map(Number).filter((id: number) => Number.isFinite(id) && id > 0),
  );

  const getHotspotId = (row: any): number =>
    Number(row?.hotspotId || row?.locationId || row?.hotspot_ID || row?.hotspot_id || row?.id || 0);

  const parseStartMinutes = (value: any): number | null => {
    const raw = String(value || '');
    const plusDayMatch = raw.match(/\+(\d+)d/);
    const dayOffset = plusDayMatch ? Number(plusDayMatch[1] || 0) : 0;
    const match = raw.match(/(\d{1,2}):(\d{2})\s*(AM|PM)/i);
    if (!match) return null;
    let hour = Number(match[1]);
    const minute = Number(match[2]);
    const ap = String(match[3]).toUpperCase();
    if (ap === 'AM' && hour === 12) hour = 0;
    if (ap === 'PM' && hour !== 12) hour += 12;
    return hour * 60 + minute + dayOffset * 24 * 60;
  };

  let lastStart: number | null = null;

  for (const row of Array.isArray(rows) ? rows : []) {
    const hotspotId = getHotspotId(row);
    const type = String(row?.type || '').toLowerCase();
    const itemType = Number(row?.itemType || row?.item_type || 0);
    const isTravel = type === 'travel' || itemType === 3 || itemType === 5;
    const isRemoved = row?.isRemoved === true || String(row?.status || '').toUpperCase() === 'REMOVED';

    if (isTravel) {
      const fromHotspotId = Number(row?.fromHotspotId || row?.from_hotspot_ID || row?.fromHotspot_ID || 0);
      const toHotspotId = Number(row?.toHotspotId || row?.to_hotspot_ID || row?.toHotspot_ID || 0);
      if (fromHotspotId > 0 && removedSet.has(fromHotspotId)) {
        errors.push(`Display timeline contains travel from removed hotspot ${fromHotspotId}.`);
      }
      if (toHotspotId > 0 && removedSet.has(toHotspotId)) {
        errors.push(`Display timeline contains travel to removed hotspot ${toHotspotId}.`);
      }
    }

    if (hotspotId > 0 && removedSet.has(hotspotId) && !isRemoved) {
      errors.push(`Removed hotspot ${hotspotId} appears as active row.`);
    }

    if (!isRemoved) {
      const start = parseStartMinutes(row?.timeRange || row?.visitTime);
      if (start !== null) {
        if (lastStart !== null && start + 60 < lastStart) {
          errors.push(`Display timeline is non-monotonic around ${row?.name || row?.title || row?.text || hotspotId}.`);
        }
        lastStart = start;
      }
    }
  }

  return errors;
}

export function detectManualFitTimingRiskImpl(this: any, params: any): any | null {
  const timeline = Array.isArray(params.timeline) ? params.timeline : [];
  const selectedHotspotId = Number(params.selectedHotspotId || 0);
  if (!(selectedHotspotId > 0)) return null;

  const selectedRow = timeline.find((row: any) => {
    const isAttraction = String(row?.type || '').toLowerCase() === 'attraction' || Number(row?.item_type || 0) === 4;
    if (!isAttraction) return false;
    const hotspotId = Number(row?.locationId || row?.hotspot_ID || row?.hotspotId || row?.hotspot_id || 0);
    return hotspotId === selectedHotspotId;
  });

  if (!selectedRow) return null;

  const timeRange = String(selectedRow?.timeRange || selectedRow?.visitTime || '').trim();
  if (!timeRange.includes('-')) return null;

  const startPart = timeRange.split('-')[0]?.trim() || '';
  const endPart = timeRange.split('-')[1]?.trim() || '';
  const startMin = this.parsePreviewTimeToMinutes(startPart);
  const endMin = this.parsePreviewTimeToMinutes(endPart);
  const closingMinute = this.parseManualHotspotLatestClosingMinute(selectedRow?.timings);

  if (startMin === null || endMin === null) return null;
  if (!(closingMinute > 0) || closingMinute >= 24 * 60) return null;
  if (startMin >= closingMinute || endMin <= closingMinute || endMin <= startMin) return null;

  const requestedDurationMinutes = Math.max(0, endMin - startMin);
  const usableDurationMinutes = Math.max(0, closingMinute - startMin);
  const overflowMinutes = Math.max(0, endMin - closingMinute);
  if (requestedDurationMinutes <= 0 || usableDurationMinutes <= 0 || overflowMinutes <= 0) return null;

  const severity: 'warning' | 'danger' =
    overflowMinutes >= 30 || usableDurationMinutes < Math.ceil(requestedDurationMinutes * 0.6)
      ? 'danger'
      : 'warning';

  const hotspotName = String(
    selectedRow?.name ||
    selectedRow?.hotspot_name ||
    selectedRow?.text ||
    `Hotspot #${selectedHotspotId}`,
  ).trim();
  const closingTime = this.formatTime(this.minutesToUtcTimeDate(closingMinute) as any);

  return {
    type: 'PARTIAL_STAY_AFTER_CLOSING',
    severity,
    hotspotId: selectedHotspotId,
    hotspotName,
    proposedVisitStart: startPart,
    proposedVisitEnd: endPart,
    closingTime,
    requestedDurationMinutes,
    usableDurationMinutes,
    overflowMinutes,
    message: `${hotspotName} closes at ${closingTime}. Your planned stay continues until ${endPart}, so you will have only about ${this.formatManualDurationMinutes(usableDurationMinutes)} of usable time instead of ${this.formatManualDurationMinutes(requestedDurationMinutes)}.`,
    canForceConfirm: true,
  };
}

export function buildRemovedPrioritySummaryImpl(this: any, removedRows: any[]) {
  const rows = Array.isArray(removedRows) ? removedRows : [];
  const removedP4 = rows.filter((row: any) => Number(row?.priority || 0) >= 4).length;
  const removedP3 = rows.filter((row: any) => Number(row?.priority || 0) === 3).length;
  const removedP2 = rows.filter((row: any) => Number(row?.priority || 0) === 2).length;
  const removedP1 = rows.filter((row: any) => Number(row?.priority || 0) === 1).length;
  const highestRemovedPriority = removedP1 > 0 ? 1 : removedP2 > 0 ? 2 : removedP3 > 0 ? 3 : removedP4 > 0 ? 4 : null;
  const requiresPriorityRemovalConfirmation = rows.length > 0;
  const severity: 'none' | 'warning' | 'danger' =
    highestRemovedPriority === null
      ? 'none'
      : highestRemovedPriority <= 2
        ? 'danger'
        : 'warning';
  const message =
    highestRemovedPriority === null
      ? 'No existing route hotspot removal is required.'
      : highestRemovedPriority === 4
        ? 'This manual insertion will remove non-manual / optional hotspots first before checking Priority 3 -> Priority 2 -> Priority 1.'
      : highestRemovedPriority === 3
        ? 'This manual insertion will remove existing hotspots. Removal order used: Non-manual / Priority 4 -> Priority 3 -> Priority 2 -> Priority 1.'
        : 'This manual insertion will remove existing priority hotspots. Removal order used: Non-manual / Priority 4 -> Priority 3 -> Priority 2 -> Priority 1.';

  return {
    removedP4,
    removedP3,
    removedP2,
    removedP1,
    highestRemovedPriority,
    removalOrder: [4, 3, 2, 1],
    requiresPriorityRemovalConfirmation,
    severity,
    message,
  };
}

export function buildManualFitChangesRequiredDisplayImpl(this: any, params: any) {
  const getHotspotId = (row: any): number =>
    Number(row?.id || row?.hotspotId || row?.hotspot_ID || row?.hotspot_id || row?.locationId || 0);

  const getRouteHotspotId = (row: any): number | null => {
    const value = Number(row?.routeHotspotId || row?.route_hotspot_ID || row?.route_hotspot_id || 0);
    return Number.isFinite(value) && value > 0 ? value : null;
  };

  const getName = (row: any): string =>
    String(row?.name || row?.hotspotName || row?.hotspot_name || row?.title || row?.text || `Hotspot #${getHotspotId(row)}`);

  const getPriority = (row: any): number | null => {
    const value = Number(row?.priority || row?.hotspotPriority || row?.hotspot_priority || row?.rawPriority || 0);
    return Number.isFinite(value) && value > 0 ? value : null;
  };

  const seen = new Set<number>();

  const removedItems = (Array.isArray(params.removedHotspots) ? params.removedHotspots : [])
    .map((row: any) => {
      const hotspotId = getHotspotId(row);
      const workPriority = getPriority(row);

      return {
        hotspotId,
        routeHotspotId: getRouteHotspotId(row),
        name: getName(row),
        workPriority,
        workPriorityLabel: workPriority ? `Priority ${workPriority}` : 'Priority not set',
        reason: row?.reason || row?.message || null,
        removalReasonCode: row?.removalReasonCode || null,
        fitFailureExplanation: row?.fitFailureExplanation || null,
      };
    })
    .filter((row: any) => {
      if (!(row.hotspotId > 0)) return false;
      if (seen.has(row.hotspotId)) return false;
      seen.add(row.hotspotId);
      return true;
    })
    .sort((a: any, b: any) => {
      const ap = Number(a.workPriority || 99);
      const bp = Number(b.workPriority || 99);
      if (ap !== bp) return bp - ap;
      return String(a.name).localeCompare(String(b.name));
    });

  return {
    hasRemovals: removedItems.length > 0,
    title: 'Changes Required',
    removalOrderLabel: 'Removal order checked: Non-manual / Priority 4 -> Priority 3 -> Priority 2 -> Priority 1',
    removedItems,
    noRemovalText: 'No hotspot removed',
  };
}


