// FILE: src/modules/itineraries/services/itinerary-manual-hotspot-preview.service.ts

import { Injectable, BadRequestException, ConflictException } from '@nestjs/common';
import { createHash } from 'crypto';
import { PrismaService } from '../../../prisma.service';
import { airportClockMinutes, airportFitError, assertSingleAirportVisit, assertVerifiedAirportTerminalLeg, loadTransferOnlyAirportFitContext, resolveAirportLeisureWindow } from '../utils/departure-fit-here-policy.util';
import {
  getRouteHotspotOperatingStatus,
  RouteHotspotOperatingStatus,
} from '../utils/route-hotspot-operating-hours.util';
import {
  applyManualFitAttemptWithinTransactionImpl,
  assertConfirmedManualHotspotPersistedImpl,
  confirmManualHotspotFitHereImpl,
  extractManualFitPreferredSlotImpl,
  preflightManualFitAttemptConfirmationImpl,
  previewManualHotspotAutoFitHereImpl,
  previewManualHotspotFitHereImpl,
  resolveManualFitHereAnchorImpl,
} from '../helpers/manual-fit-here.helper';
import {
  buildManualFitAttemptLogImpl,
  buildManualFitPreviewEnvelopeImpl,
} from '../helpers/manual-fit-here-preview.helper';

type ManualHotspotPreviewCallbacks = Partial<Record<
  | 'ensureManualFitAttemptStoreTable'
  | 'normalizeManualHotspotIds'
  | 'buildMissingManualHotspotMatrix'
  | 'isRetryableManualPreviewTransactionError'
  | 'runManualHotspotBatchWithinTransaction'
  | 'activateManualHotspotRowWithTimes'
  | 'applyMatrixSafeManualHotspotInsertionInTx'
  | 'buildManualFitTravelReplicaDisplayFields'
  | 'cleanupStaleManualHotspotRows'
  | 'deleteManualFitAttemptEntry'
  | 'getActiveRouteManualFitRemovalEvidence'
  | 'getPreviewRowDurationMinutes'
  | 'getRouteTimelineForScoring'
  | 'loadManualFitAttemptEntry'
  | 'manualFitTimelinePreservesSelectedAnchor'
  | 'buildExactAnchorSequentialTimelineAfterRemoval'
  | 'buildManualFitChangesRequiredDisplay'
  | 'buildManualFitFinalizedPreviewTimeline'
  | 'buildRemovedPrioritySummary'
  | 'enrichManualFitPreviewTimelineWithOperatingHours'
  | 'formatManualDurationMinutes'
  | 'formatTime'
  | 'getManualFitRemovalHotspotId'
  | 'markSelectedManualOperatingHourConflicts'
  | 'minutesToUtcTimeDate'
  | 'normalizeExactAnchorManualInsertionFit'
  | 'parseManualHotspotLatestClosingMinute'
  | 'parsePreviewTimeToMinutes'
  | 'parsePreviewTimeRangeToUtcDates'
  | 'sanitizeUserFacingManualFitRemovals'
  | 'saveManualFitAttemptEntry',
  (...args: any[]) => any
>>;

type ManualFitHereAnchorIntent = 'AFTER_START' | 'AFTER_ATTRACTION';
type ResolvedManualFitHereAnchor = any;
type FitHereAttemptLogItem = any;
type ManualFitAttemptCacheEntry = any;


@Injectable()
export class ItineraryManualHotspotPreviewService {
  private readonly exactAnchorSequentialTimelineCache = new Map<string, any[]>();
  private readonly manualFitAttemptCache = new Map<string, any>();
 /**
   * Preview transactions temporarily rewrite the same route and then restore
   * its snapshot. Keep previews for one route serialized across requests too;
   * serializing anchors inside a single request is not enough when the UI
   * submits a duplicate preview before the first one has finished restoring.
 */
  private readonly routePreviewLocks = new Map<string, Promise<void>>();
  private callbacks: ManualHotspotPreviewCallbacks = {};

  constructor(private readonly prisma: PrismaService) {}

  setCallbacks(callbacks: ManualHotspotPreviewCallbacks) {
    this.callbacks = { ...this.callbacks, ...callbacks };
  }

  private call(name: keyof ManualHotspotPreviewCallbacks, ...args: any[]) {
    const callback = this.callbacks[name];
    if (!callback) {
      throw new Error(`Manual hotspot preview callback is not configured: ${String(name)}`);
    }
    return callback(...args);
  }

  private async withRoutePreviewLock<T>(
    planId: number,
    routeId: number,
    operation: () => Promise<T>,
  ): Promise<T> {
    const key = `${Number(planId)}:${Number(routeId)}`;
    const previous = this.routePreviewLocks.get(key) || Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.routePreviewLocks.set(key, tail);

    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.routePreviewLocks.get(key) === tail) {
        this.routePreviewLocks.delete(key);
      }
    }
  }

  private async getRouteHotspotOperatingStatus(
    planId: number,
    routeId: number,
    hotspotId: number,
  ): Promise<RouteHotspotOperatingStatus> {
    return getRouteHotspotOperatingStatus(this.prisma, planId, routeId, hotspotId);
  }

  private buildClosedPreviewResponse(
    planId: number,
    routeId: number,
    hotspotId: number,
    status: RouteHotspotOperatingStatus,
  ) {
    const dayLabel = status.routeDayLabel || 'this route date';
    const closureLabel = status.closedDaysLabel || dayLabel;
    const message = `The selected hotspot is closed on ${closureLabel}. No preview changes were made.`;
    const changesRequiredDisplay = {
      hasRemovals: false,
      title: 'No changes required',
      removalOrderLabel: '',
      removedItems: [],
      noRemovalText: message,
    };

    return {
      success: false,
      inserted: false,
      canConfirm: false,
      resultType: 'SELECTED_HOTSPOT_CLOSED_ON_ROUTE_DATE',
      code: 'MANUAL_HOTSPOT_CLOSED_ON_ROUTE_DATE',
      message,
      planId: Number(planId),
      routeId: Number(routeId),
      selectedHotspotId: Number(hotspotId),
      selectedHotspotPreserved: false,
      selectedAnchorPreserved: false,
      noChangesRequired: true,
      isClosedOnRouteDate: true,
      routeDate: status.routeDate?.toISOString() || null,
      routeDayLabel: status.routeDayLabel,
      closedDays: status.closedDays,
      closedDaysLabel: status.closedDaysLabel,
      operatingHours: 'Closed',
      selectedOpeningConflict: {
        hotspotId: Number(hotspotId),
        operatingHours: 'Closed',
        reason: `Selected hotspot is closed on ${closureLabel}.`,
      },
      removedHotspots: [],
      removedHotspotIds: [],
      changesRequiredDisplay,
      resolution: {
        removedHotspots: [],
        removedHotspotIds: [],
        changesRequiredDisplay,
      },
      proposedTimeline: [],
      finalizedTimeline: [],
    };
  }

  private ensureManualFitAttemptStoreTable(...args: any[]) { return this.call('ensureManualFitAttemptStoreTable', ...args); }
  private normalizeManualHotspotIds(...args: any[]) { return this.call('normalizeManualHotspotIds', ...args); }
  private isRetryableManualPreviewTransactionError(...args: any[]) { return this.call('isRetryableManualPreviewTransactionError', ...args); }
  private runManualHotspotBatchWithinTransaction(...args: any[]) { return this.call('runManualHotspotBatchWithinTransaction', ...args); }
  private activateManualHotspotRowWithTimes(...args: any[]) { return this.call('activateManualHotspotRowWithTimes', ...args); }
  private applyMatrixSafeManualHotspotInsertionInTx(...args: any[]) { return this.call('applyMatrixSafeManualHotspotInsertionInTx', ...args); }
  private buildManualFitTravelReplicaDisplayFields(...args: any[]) { return this.call('buildManualFitTravelReplicaDisplayFields', ...args); }
  private cleanupStaleManualHotspotRows(...args: any[]) { return this.call('cleanupStaleManualHotspotRows', ...args); }
  private deleteManualFitAttemptEntry(...args: any[]) { return this.call('deleteManualFitAttemptEntry', ...args); }
  private getActiveRouteManualFitRemovalEvidence(...args: any[]) { return this.call('getActiveRouteManualFitRemovalEvidence', ...args); }
  private getPreviewRowDurationMinutes(...args: any[]) { return this.call('getPreviewRowDurationMinutes', ...args); }
  private getRouteTimelineForScoring(...args: any[]) { return this.call('getRouteTimelineForScoring', ...args); }
  private loadManualFitAttemptEntry(...args: any[]) { return this.call('loadManualFitAttemptEntry', ...args); }
  private manualFitTimelinePreservesSelectedAnchor(...args: any[]) { return this.call('manualFitTimelinePreservesSelectedAnchor', ...args); }
  private buildExactAnchorSequentialTimelineAfterRemoval(...args: any[]) { return this.call('buildExactAnchorSequentialTimelineAfterRemoval', ...args); }
  private buildManualFitChangesRequiredDisplay(...args: any[]) { return this.call('buildManualFitChangesRequiredDisplay', ...args); }
  private buildManualFitFinalizedPreviewTimeline(...args: any[]) { return this.call('buildManualFitFinalizedPreviewTimeline', ...args); }
  private buildRemovedPrioritySummary(...args: any[]) { return this.call('buildRemovedPrioritySummary', ...args); }
  private enrichManualFitPreviewTimelineWithOperatingHours(...args: any[]) { return this.call('enrichManualFitPreviewTimelineWithOperatingHours', ...args); }
  private formatManualDurationMinutes(...args: any[]) { return this.call('formatManualDurationMinutes', ...args); }
  private formatTime(...args: any[]) { return this.call('formatTime', ...args); }
  private getManualFitRemovalHotspotId(...args: any[]) { return this.call('getManualFitRemovalHotspotId', ...args); }
  private markSelectedManualOperatingHourConflicts(...args: any[]) { return this.call('markSelectedManualOperatingHourConflicts', ...args); }
  private minutesToUtcTimeDate(...args: any[]) { return this.call('minutesToUtcTimeDate', ...args); }
  private normalizeExactAnchorManualInsertionFit(...args: any[]) { return this.call('normalizeExactAnchorManualInsertionFit', ...args); }
  private parseManualHotspotLatestClosingMinute(...args: any[]) { return this.call('parseManualHotspotLatestClosingMinute', ...args); }
 private parsePreviewTimeToMinutes(...args: any[]) {
  return this.call('parsePreviewTimeToMinutes', ...args);
}

private parsePreviewTimeRangeToUtcDates(...args: any[]) {
  return this.call('parsePreviewTimeRangeToUtcDates', ...args);
}

private sanitizeUserFacingManualFitRemovals(...args: any[]) {
  return this.call('sanitizeUserFacingManualFitRemovals', ...args);
}

private saveManualFitAttemptEntry(...args: any[]) {
  return this.call('saveManualFitAttemptEntry', ...args);
}

  async previewManualHotspot(
    planId: number,
    routeId: number,
    hotspotId: number,
    anchor?: {
      anchorType?: 'after_travel' | 'BETWEEN_ROWS';
      anchorIndex?: number;
      allowTopPriorityRemoval?: boolean;
      selectedHotspotIds?: number[];
      debug?: boolean;
    },
  ) {
    const hotspotIds = this.normalizeManualHotspotIds([
      hotspotId,
      ...((anchor?.selectedHotspotIds || []) as number[]),
    ]);

    return this.previewManualHotspotsBatch(planId, routeId, hotspotIds, {
      anchorType: anchor?.anchorType,
      anchorIndex: anchor?.anchorIndex,
      allowTopPriorityRemoval: anchor?.allowTopPriorityRemoval === true,
      debug: anchor?.debug === true,
      focusHotspotId: Number(hotspotId || 0) > 0 ? Number(hotspotId) : undefined,
    });
  }

  async previewManualHotspotsBatch(
    planId: number,
    routeId: number,
    hotspotIds: number[],
    options?: {
      anchorType?: 'after_travel' | 'BETWEEN_ROWS';
      anchorIntent?: ManualFitHereAnchorIntent;
      anchorIndex?: number;
      afterHotspotId?: number;
      beforeHotspotId?: number;
      afterRouteHotspotId?: number;
      beforeRouteHotspotId?: number;
      allowP3Removal?: boolean;
      allowP1P2Removal?: boolean;
      allowTopPriorityRemoval?: boolean;
      debug?: boolean;
      focusHotspotId?: number;
      previewOnly?: boolean;
      exactAnchorMode?: boolean;
      matrixPreferredSlot?: {
        fromHotspotId?: number;
        toHotspotId?: number;
        slotIndex?: number;
        source?: 'BEST_FIT' | 'EXACT_ANCHOR';
      };
    },
  ) {
    const normalizedRequestedHotspotIds = this.normalizeManualHotspotIds(hotspotIds);
    for (const requestedHotspotId of normalizedRequestedHotspotIds) {
      const status = await this.getRouteHotspotOperatingStatus(
        Number(planId),
        Number(routeId),
        Number(requestedHotspotId),
      );
      if (status.isClosedOnRouteDate) {
        return this.buildClosedPreviewResponse(
          Number(planId),
          Number(routeId),
          Number(requestedHotspotId),
          status,
        );
      }
    }

    // Prepare the first-hotspot matrix outside the preview transaction.
    // Otherwise a MySQL REPEATABLE READ snapshot may not see matrix
    // records created through the main Prisma connection.
    if (options?.previewOnly !== false) {
      const activeAttractionCount =
        await this.prisma.dvi_itinerary_route_hotspot_details.count({
          where: {
            itinerary_plan_ID: Number(planId),
            itinerary_route_ID: Number(routeId),
            item_type: 4,
            deleted: 0,
            status: 1,
          },
        });

      if (activeAttractionCount === 0) {
        for (const candidateHotspotId of normalizedRequestedHotspotIds) {
          const matrixResult = await this.call(
            'buildMissingManualHotspotMatrix',
            {
              planId: Number(planId),
              routeId: Number(routeId),
              candidateHotspotId: Number(candidateHotspotId),
            },
          );

          console.log('[ManualHotspotPreview] empty_route_matrix_preflight', {
            planId: Number(planId),
            routeId: Number(routeId),
            candidateHotspotId: Number(candidateHotspotId),
            success: matrixResult?.success === true,
            code: matrixResult?.code || null,
            message: matrixResult?.message || null,
            hasAnyMatrixData: matrixResult?.hasAnyMatrixData === true,
          });
        }
      }
    }

    const previewStateSnapshot = await this.captureManualPreviewRouteState(Number(planId), Number(routeId));
    const manualHotspotTxTimeoutMs = 180000;
    const previewRollbackError = new Error('__PREVIEW_MANUAL_HOTSPOT_BATCH_ROLLBACK__');
    let previewResult: any;
    let lastError: any = null;
    const maxPreviewAttempts = 3;

    for (let attempt = 1; attempt <= maxPreviewAttempts; attempt += 1) {
      try {
        await this.prisma.$transaction(async (tx) => {
          previewResult = await this.runManualHotspotBatchWithinTransaction(
            tx,
            Number(planId),
            Number(routeId),
            hotspotIds,
            1,
            {
              ...options,
              previewOnly: options?.previewOnly !== false,
            },
          );

          throw previewRollbackError;
        }, { timeout: manualHotspotTxTimeoutMs });
      } catch (error: any) {
        if (error === previewRollbackError) {
          lastError = null;
          break;
        }

        const errorMessage = String(error?.message || '');

        const transactionExpired =
          error?.code === 'P2028' ||
          /transaction already closed|expired transaction|transaction timeout|timeout for this transaction/i.test(
            errorMessage,
          );

        if (
          transactionExpired ||
          !this.isRetryableManualPreviewTransactionError(error) ||
          attempt >= maxPreviewAttempts
        ) {
          throw error;
        }

        lastError = error;

        console.warn('[ManualFit][preview_tx_retry]', {
          planId: Number(planId),
          routeId: Number(routeId),
          hotspotIds: this.normalizeManualHotspotIds(hotspotIds),
          attempt,
          maxPreviewAttempts,
          message: errorMessage,
        });

        await new Promise((resolve) =>
          setTimeout(resolve, attempt * 100),
        );
      }
    }

    if (lastError) {
      throw lastError;
    }

    const previewIsolationRecovered = await this.restoreManualPreviewRouteState(previewStateSnapshot);
    previewResult = {
      ...(previewResult || {}),
      previewIsolationRecovered,
    };

    return previewResult;
  }

  private async captureManualPreviewRouteState(planId: number, routeId: number): Promise<{
    planId: number;
    routeId: number;
    hotspotRows: any[];
    activityRows: any[];
    routeExcludedHotspotIds: any[];
    routeUpdatedAt: Date | null;
  }> {
    const hotspotRows = await (this.prisma as any).$queryRawUnsafe(`
      SELECT *
      FROM dvi_itinerary_route_hotspot_details
      WHERE itinerary_plan_ID = ?
        AND itinerary_route_ID = ?
      ORDER BY route_hotspot_ID ASC
    `, Number(planId), Number(routeId));

    const activityRows = await (this.prisma as any).$queryRawUnsafe(`
      SELECT *
      FROM dvi_itinerary_route_activity_details
      WHERE itinerary_plan_ID = ?
        AND itinerary_route_ID = ?
      ORDER BY route_activity_ID ASC
    `, Number(planId), Number(routeId));

    const routeRow = await (this.prisma as any).dvi_itinerary_route_details.findUnique({
      where: { itinerary_route_ID: Number(routeId) },
      select: { excluded_hotspot_ids: true, updatedon: true },
    });

    return {
      planId: Number(planId),
      routeId: Number(routeId),
      hotspotRows: Array.isArray(hotspotRows) ? hotspotRows : [],
      activityRows: Array.isArray(activityRows) ? activityRows : [],
      routeUpdatedAt: routeRow?.updatedon ?? null,
      routeExcludedHotspotIds: Array.isArray(routeRow?.excluded_hotspot_ids)
        ? routeRow.excluded_hotspot_ids
        : [],
    };
  }

  private async restoreManualPreviewRouteState(snapshot: {
    planId: number;
    routeId: number;
    hotspotRows: any[];
    activityRows: any[];
    routeExcludedHotspotIds: any[];
    routeUpdatedAt: Date | null;
  }): Promise<boolean> {
    try {
      await this.prisma.$transaction(async (tx) => {
        await (tx as any).dvi_itinerary_route_activity_details.deleteMany({
          where: {
            itinerary_plan_ID: Number(snapshot.planId),
            itinerary_route_ID: Number(snapshot.routeId),
          },
        });

        await (tx as any).dvi_itinerary_route_hotspot_details.deleteMany({
          where: {
            itinerary_plan_ID: Number(snapshot.planId),
            itinerary_route_ID: Number(snapshot.routeId),
          },
        });

        await this.bulkInsertSnapshotRows(tx, 'dvi_itinerary_route_hotspot_details', snapshot.hotspotRows || []);
        await this.bulkInsertSnapshotRows(tx, 'dvi_itinerary_route_activity_details', snapshot.activityRows || []);

        await (tx as any).dvi_itinerary_route_details.update({
          where: { itinerary_route_ID: Number(snapshot.routeId) },
          data: {
            excluded_hotspot_ids: Array.isArray(snapshot.routeExcludedHotspotIds)
              ? snapshot.routeExcludedHotspotIds
              : [],
            updatedon: snapshot.routeUpdatedAt,
          },
        });
      }, { timeout: 120000 });

      return true;
    } catch (error: any) {
 console.error('[ManualHotspotPreview] failed to restore preview snapshot state', {
        planId: Number(snapshot?.planId || 0),
        routeId: Number(snapshot?.routeId || 0),
        message: String(error?.message || error || 'unknown restore error'),
      });
      return false;
    }
  }

  private async bulkInsertSnapshotRows(tx: any, tableName: string, rows: any[]): Promise<void> {
    const safeRows = Array.isArray(rows) ? rows : [];
    if (safeRows.length === 0) return;

    const columns = Object.keys(safeRows[0] || {});
    if (columns.length === 0) return;

    const columnSql = columns.map((col) => `\`${String(col)}\``).join(', ');
    const valuePlaceholder = `(${columns.map(() => '?').join(', ')})`;
    const valuesSql = safeRows.map(() => valuePlaceholder).join(', ');
    const sql = `INSERT INTO \`${tableName}\` (${columnSql}) VALUES ${valuesSql}`;

    const params: any[] = [];
    for (const row of safeRows) {
      for (const col of columns) {
        const value = row?.[col];
        params.push(value === undefined ? null : value);
      }
    }

    await (tx as any).$executeRawUnsafe(sql, ...params);
  }

  private async purgeExpiredManualFitAttempts() {
    const now = Date.now();
    for (const [attemptId, entry] of this.manualFitAttemptCache.entries()) {
      if (new Date(entry.expiresAt).getTime() <= now) {
        this.manualFitAttemptCache.delete(attemptId);
      }
    }

    await this.ensureManualFitAttemptStoreTable();
    await this.prisma.$executeRawUnsafe(
      `DELETE FROM dvi_manual_fit_preview_attempts WHERE expires_at <= ?`,
      new Date(now),
    );
  }

  private extractManualFitErrorDetails(error: any): { message: string; body: any } {
    const body =
      typeof error?.getResponse === 'function'
        ? error.getResponse()
        : (error?.response ?? null);

    const message = String(
      typeof body === 'string'
        ? body
        : body?.message || error?.message || 'Could not confirm Fit Here insertion.',
    ).trim();

    return {
      message: message || 'Could not confirm Fit Here insertion.',
      body,
    };
  }

  private hashManualFitValue(value: unknown): string {
    return createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex');
  }

  buildManualFitAnchorLabel(anchor: any): string {
    const from = String(anchor?.anchorFrom || '').trim();
    const to = String(anchor?.anchorTo || '').trim();
    const timeRange = String(anchor?.anchorTimeRange || '').trim();

    if (from && to) {
      return timeRange ? `${from} -> ${to} (${timeRange})` : `${from} -> ${to}`;
    }
    if (to) {
      return timeRange ? `Before ${to} (${timeRange})` : `Before ${to}`;
    }
    if (from) {
      return timeRange ? `After ${from} (${timeRange})` : `After ${from}`;
    }
    return timeRange ? `Selected Fit Here position (${timeRange})` : 'Selected Fit Here position';
  }

  buildManualFitTimelineFingerprint(timeline: any[]): string {
    const normalized = (Array.isArray(timeline) ? timeline : []).map((row: any, index: number) => ({
      index,
      type: String(row?.type || row?.item_type || ''),
      label: String(row?.text || row?.name || row?.title || row?.hotspot_name || ''),
      timeRange: String(row?.timeRange || row?.visitTime || ''),
      hotspotId: Number(row?.locationId || row?.hotspot_ID || row?.hotspotId || row?.hotspot_id || 0) || null,
      isConflict: row?.isConflict === true || Number(row?.is_conflict || 0) === 1,
      isManual: row?.isManual === true || row?.manual === true || Number(row?.hotspot_plan_own_way || 0) === 1,
      removed: row?.removed === true || row?.isRemoved === true,
    }));

    return this.hashManualFitValue(normalized);
  }

  cloneTimelineRowsForPreview(timeline: any[]): any[] {
    return (Array.isArray(timeline) ? timeline : []).map((row: any) => (
      row && typeof row === 'object'
        ? { ...row }
        : row
    ));
  }

  buildExactAnchorSequentialTimelineCacheKey(
    timeline: any[],
    params: {
      removedHotspotIds: number[];
      targetHotspotId: number;
      routeId: number;
      planId: number;
      anchorIntent?: 'AFTER_START' | 'AFTER_ATTRACTION';
      afterHotspotId?: number;
      beforeHotspotId?: number;
    },
  ): string {
    return this.hashManualFitValue({
      routeId: Number(params.routeId || 0),
      planId: Number(params.planId || 0),
      targetHotspotId: Number(params.targetHotspotId || 0),
      anchorIntent: String(params.anchorIntent || ''),
      afterHotspotId: Number(params.afterHotspotId || 0),
      beforeHotspotId: Number(params.beforeHotspotId || 0),
      removedHotspotIds: (params.removedHotspotIds || [])
        .map((id: any) => Number(id || 0))
        .filter((id: number) => Number.isFinite(id) && id > 0)
        .sort((a: number, b: number) => a - b),
      timelineFingerprint: this.buildManualFitTimelineFingerprint(timeline),
    });
  }

  rememberExactAnchorSequentialTimeline(cacheKey: string, timeline: any[]): void {
    const normalizedKey = String(cacheKey || '').trim();
    if (!normalizedKey) return;

    this.exactAnchorSequentialTimelineCache.set(
      normalizedKey,
      this.cloneTimelineRowsForPreview(timeline),
    );

    const maxEntries = 200;
    while (this.exactAnchorSequentialTimelineCache.size > maxEntries) {
      const oldestKey = this.exactAnchorSequentialTimelineCache.keys().next().value;
      if (!oldestKey) break;
      this.exactAnchorSequentialTimelineCache.delete(oldestKey);
    }
  }

  private buildStableManualFitSourceSnapshot(snapshot: {
    hotspotRows?: any[];
    activityRows?: any[];
    routeExcludedHotspotIds?: any[];
  }) {
    const hotspotRows = Array.isArray(snapshot?.hotspotRows) ? snapshot.hotspotRows : [];
    const activityRows = Array.isArray(snapshot?.activityRows) ? snapshot.activityRows : [];
    const hotspotByRouteHotspotId = new Map<number, any>();

    for (const row of hotspotRows) {
      const routeHotspotId = Number(row?.route_hotspot_ID || 0);
      if (routeHotspotId > 0) {
        hotspotByRouteHotspotId.set(routeHotspotId, row);
      }
    }

    const normalizedHotspots = hotspotRows
      .filter((row: any) => Number(row?.item_type || 0) === 4 && Number(row?.deleted || 0) === 0)
      .map((row: any) => ({
        hotspotId: Number(row?.hotspot_ID || 0),
        hotspotOrder: Number(row?.hotspot_order || 0),
        start: row?.hotspot_start_time ? new Date(row.hotspot_start_time).toISOString() : null,
        end: row?.hotspot_end_time ? new Date(row.hotspot_end_time).toISOString() : null,
        manual: Number(row?.hotspot_plan_own_way || 0),
        status: Number(row?.status || 0),
        conflict: Number(row?.is_conflict || 0),
        itemType: Number(row?.item_type || 0),
      }))
      .sort((a, b) =>
        (a.hotspotOrder - b.hotspotOrder)
        || String(a.start || '').localeCompare(String(b.start || ''))
        || String(a.end || '').localeCompare(String(b.end || ''))
        || (a.hotspotId - b.hotspotId)
        || (a.manual - b.manual)
        || (a.status - b.status)
        || (a.conflict - b.conflict)
      );

    const normalizedActivities = activityRows
      .filter((row: any) => Number(row?.deleted || 0) === 0)
      .map((row: any) => {
        const parent = hotspotByRouteHotspotId.get(Number(row?.route_hotspot_ID || 0)) || null;
        return {
          parentHotspotId: Number(parent?.hotspot_ID || 0),
          parentHotspotOrder: Number(parent?.hotspot_order || 0),
          activityId: Number(row?.activity_ID || 0),
          order: Number(row?.activity_order || 0),
          start: row?.activity_start_time ? new Date(row.activity_start_time).toISOString() : null,
          end: row?.activity_end_time ? new Date(row.activity_end_time).toISOString() : null,
          status: Number(row?.status || 0),
        };
      })
      .sort((a, b) =>
        (a.parentHotspotOrder - b.parentHotspotOrder)
        || (a.parentHotspotId - b.parentHotspotId)
        || (a.order - b.order)
        || (a.activityId - b.activityId)
        || String(a.start || '').localeCompare(String(b.start || ''))
        || String(a.end || '').localeCompare(String(b.end || ''))
        || (a.status - b.status)
      );

    return {
      excludedHotspotIds: Array.isArray(snapshot?.routeExcludedHotspotIds)
        ? [...snapshot.routeExcludedHotspotIds].map((id: any) => Number(id || 0)).sort((a, b) => a - b)
        : [],
      hotspotRows: normalizedHotspots,
      activityRows: normalizedActivities,
    };
  }

  private async buildManualFitSourceFingerprint(planId: number, routeId: number): Promise<string> {
    const snapshot = await this.captureManualPreviewRouteState(Number(planId), Number(routeId));
    return this.hashManualFitValue({
      planId: Number(planId),
      routeId: Number(routeId),
      ...this.buildStableManualFitSourceSnapshot(snapshot),
    });
  }

  private async resolveManualFitHereAnchor(
    routeId: number,
    anchor: any,
    selectedHotspotId?: number,
  ): Promise<ResolvedManualFitHereAnchor> {
    return resolveManualFitHereAnchorImpl.call(this, routeId, anchor, selectedHotspotId);
  }

  private buildManualFitAttemptLog(previewResult: any): FitHereAttemptLogItem[] {
    return buildManualFitAttemptLogImpl.call(this, previewResult);
  }

  private async buildManualFitPreviewEnvelope(params: {
    attemptId: string;
    planId: number;
    routeId: number;
    selectedHotspotId: number;
    anchorLabel: string;
    selectedAnchor?: ResolvedManualFitHereAnchor;
    sourceFingerprint: string;
    expiresAt: string;
    previewResult: any;
    activeRemovalEvidence?: {
      activeHotspotIds: Set<number>;
      activeRouteHotspotIds: Set<number>;
    };
  }) {
    return buildManualFitPreviewEnvelopeImpl.call(this, params);
  }

  private extractManualFitPreferredSlot(previewResult: any): {
    fromHotspotId?: number;
    toHotspotId?: number;
    slotIndex?: number;
    source?: 'BEST_FIT' | 'EXACT_ANCHOR';
  } | null {
    return extractManualFitPreferredSlotImpl.call(this, previewResult);
  }

  async previewManualHotspotFitHere(
    planId: number,
    data: {
      routeId: number;
      selectedHotspotId: number;
      anchor: any;
      allowP3Removal?: boolean;
      allowP1P2Removal?: boolean;
    },
  ) {
    const status = await this.getRouteHotspotOperatingStatus(
      Number(planId),
      Number(data?.routeId),
      Number(data?.selectedHotspotId),
    );
    if (status.isClosedOnRouteDate) {
      return this.buildClosedPreviewResponse(
        Number(planId),
        Number(data?.routeId),
        Number(data?.selectedHotspotId),
        status,
      );
    }

    return this.withRoutePreviewLock(
      planId,
      Number(data?.routeId),
      () => previewManualHotspotFitHereImpl.call(this, planId, data),
    );
  }

  async previewManualHotspotAutoFitHere(
    planId: number,
    data: {
      routeId: number;
      selectedHotspotId: number;
      anchors: any[];
      allowP3Removal?: boolean;
      allowP1P2Removal?: boolean;
    },
  ) {
    const status = await this.getRouteHotspotOperatingStatus(
      Number(planId),
      Number(data?.routeId),
      Number(data?.selectedHotspotId),
    );
    if (status.isClosedOnRouteDate) {
      return {
        planId: Number(planId),
        routeId: Number(data?.routeId),
        selectedHotspotId: Number(data?.selectedHotspotId),
        totalPositions: 0,
        completedPositions: 0,
        failedPositions: 0,
        selectedBestAttemptId: null,
        bestAnchorKey: null,
        status: 'CLOSED_ON_ROUTE_DATE',
        code: 'MANUAL_HOTSPOT_CLOSED_ON_ROUTE_DATE',
        message: `The selected hotspot is closed on ${status.closedDaysLabel || status.routeDayLabel || 'this route date'}. No preview changes were made.`,
        noChangesRequired: true,
        isClosedOnRouteDate: true,
        routeDate: status.routeDate?.toISOString() || null,
        routeDayLabel: status.routeDayLabel,
        closedDays: status.closedDays,
        closedDaysLabel: status.closedDaysLabel,
        operatingHours: 'Closed',
        results: [],
      };
    }

    return this.withRoutePreviewLock(
      planId,
      Number(data?.routeId),
      () => previewManualHotspotAutoFitHereImpl.call(this, planId, data),
    );
  }

  private async applyManualFitAttemptWithinTransaction(
    tx: any,
    params: {
      planId: number;
      entry: ManualFitAttemptCacheEntry;
      userId: number;
      canForceClosedHotspotConflict: boolean;
      forceConflictPreferredTimesByHotspotId: Record<number, { start: Date; end: Date }>;
      trustedPreviewConfirmation?: boolean;
      trustedPreviewTimeline?: any[] | null;
      sourceFingerprintChanged?: boolean;
      enforceTrustedPreviewConfirmation?: boolean;
    },
  ) {
    const saved = await tx.dvi_itinerary_route_hotspot_details.findMany({
      where: { itinerary_plan_ID: Number(params.planId), itinerary_route_ID: Number(params.entry.routeId), deleted: 0, status: 1 },
      orderBy: [{ hotspot_order: 'asc' }, { route_hotspot_ID: 'asc' }],
    });
    const airport = await loadTransferOnlyAirportFitContext(tx, Number(params.planId), Number(params.entry.routeId), saved);
    if (airport) {
      const window = resolveAirportLeisureWindow(saved, airport);
      if (!window) airportFitError('This departure schedule needs a verified morning leisure window.');
      const context = { ...airport, deadline: window.deadline };
      const proposed = params.entry.proposedTimelineSnapshot || [];
      assertSingleAirportVisit(proposed, context, Number(params.entry.selectedHotspotId));
      await assertVerifiedAirportTerminalLeg(tx, Number(params.planId), Number(params.entry.routeId), Number(params.entry.selectedHotspotId), proposed, context);
      const result = await applyManualFitAttemptWithinTransactionImpl.call(this, tx, params);
      const after = await tx.dvi_itinerary_route_hotspot_details.findMany({
        where: { itinerary_plan_ID: Number(params.planId), itinerary_route_ID: Number(params.entry.routeId), deleted: 0, status: 1 },
        orderBy: [{ hotspot_order: 'asc' }, { route_hotspot_ID: 'asc' }],
      });
      if (after.length !== proposed.length || after.some((row: any, idx: number) => {
        const expected = proposed[idx];
        const times = this.parsePreviewTimeRangeToUtcDates(expected.timeRange);
        return Number(row.item_type) !== Number(expected.item_type) ||
          airportClockMinutes(row.hotspot_start_time) !== airportClockMinutes(times.start) ||
          airportClockMinutes(row.hotspot_end_time) !== airportClockMinutes(times.end);
      })) airportFitError('The confirmed airport schedule did not match the preview. Changes rolled back.');
      return result;
    }
    return applyManualFitAttemptWithinTransactionImpl.call(this, tx, params);
  }

  private async preflightManualFitAttemptConfirmation(
    entry: ManualFitAttemptCacheEntry,
    userId: number,
  ): Promise<{ canConfirm: true; body?: null; message?: null } | { canConfirm: false; message: string; body: any }> {
    return preflightManualFitAttemptConfirmationImpl.call(this, entry, userId);
  }

async confirmManualHotspotFitHere(planId: number, payload: {
  attemptId: string;
  allowTimingRisk?: boolean;
  allowPriorityRemoval?: boolean;
  allowClosedHotspotConflict?: boolean;
  acknowledgedRemovedHotspotIds?: number[];
}, userId: number) {
  const entry = await this.loadManualFitAttemptEntry(String(payload?.attemptId || '').trim());
  if (entry && Number(entry.planId) === Number(planId)) {
    const status = await this.getRouteHotspotOperatingStatus(
      Number(planId),
      Number(entry.routeId),
      Number(entry.selectedHotspotId),
    );
    if (status.isClosedOnRouteDate) {
      throw new ConflictException({
        ...this.buildClosedPreviewResponse(
          Number(planId),
          Number(entry.routeId),
          Number(entry.selectedHotspotId),
          status,
        ),
        code: 'MANUAL_HOTSPOT_CLOSED_ON_ROUTE_DATE',
      });
    }
  }

  // Fit-confirm persists the selected manual hotspot. The outer itinerary
  // service rebuilds parking and vehicle pricing; do not invoke the explicit
  // route-reset workflow here because it deletes manual hotspot rows.
  return confirmManualHotspotFitHereImpl.call(this, planId, payload, userId);
}

  private async assertConfirmedManualHotspotPersisted(params: {
    planId: number;
    routeId: number;
    hotspotId: number;
  }) {
    return assertConfirmedManualHotspotPersistedImpl.call(this, params);
  }

}
