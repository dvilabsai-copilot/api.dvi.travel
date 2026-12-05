import assert from 'node:assert/strict';
import test from 'node:test';
import { ItineraryExactAnchorRebuildService } from '../src/modules/itineraries/services/itinerary-exact-anchor-rebuild.service';
import { ItineraryMatrixRescheduledPreviewService } from '../src/modules/itineraries/services/itinerary-matrix-rescheduled-preview.service';

test('matrix-rescheduled preview preserves an empty no-op timeline', async () => {
  const service = new ItineraryMatrixRescheduledPreviewService();
  let finalized = false;

  service.setCallbacks({
    buildMatrixMergedPreviewTimeline: () => [],
    finalizeMatrixPreviewTimeline: (timeline: any[]) => {
      finalized = true;
      return timeline;
    },
  });

  const result = await service.buildMatrixRescheduledPreviewTimeline({
    baselineTimeline: [],
    enginePreviewTimeline: [],
    manualInsertionFit: null,
    selectedHotspotId: 42,
    hotspotMasters: [],
  });

  assert.equal(finalized, true);
  assert.deepEqual(result, []);
});

test('matrix preview merge preserves the engine timeline when no fit is available', () => {
  const service = new ItineraryMatrixRescheduledPreviewService();
  const engineTimeline = [{ type: 'attraction', locationId: 9 }];

  const result = service.buildMatrixMergedPreviewTimeline({
    baselineTimeline: [{ type: 'attraction', locationId: 1 }],
    enginePreviewTimeline: engineTimeline,
    manualInsertionFit: null,
    selectedHotspotId: 42,
    hotspotMasters: [],
  });

  assert.deepEqual(result, engineTimeline);
});

test('an empty hotel day uses leisure time for the first visit and recalculates its return', async () => {
  const matrix = new ItineraryMatrixRescheduledPreviewService();
  const sequential = new ItineraryExactAnchorRebuildService(null as any);
  const timeRange = (start: number, end: number) => `${start}-${end}`;
  sequential.setCallbacks({
    cloneTimelineRowsForPreview: (rows) => rows.map((row) => ({ ...row })),
    enrichManualFitPreviewTimelineWithOperatingHours: (_planId, _routeId, rows) => rows,
    normalizeTravelLabelsToNextStop: (rows) => rows,
    getHotspotDurationMinutes: (hotspot) => hotspot.hotspot_duration,
    getPreviewRowDurationMinutes: (row) => row?.durationMinutes,
    parseSegmentStartMinutes: (row) => row?.start,
    minutesRangeToFitPreviewLabel: timeRange,
    resolveSourceToHotspotLeg: async () => ({ sourceName: 'Star Palace Hotel', distanceKm: 31, durationMin: 45 }),
    resolveSavedRuleHotspotToRouteHotelLeg: async () => ({ durationMin: 50 }),
    chooseReliableTravelDistanceKm: (distance) => distance,
    buildManualFitTravelReplicaDisplayFields: (_row, durationMinutes) => ({ durationMinutes }),
    adjustManualFitVisitStartToOperatingWindow: (_row, startMinutes) => ({ valid: true, startMinutes, waitingMinutes: 0 }),
  });
  matrix.setCallbacks({
    buildExactAnchorSequentialTimelineAfterRemoval: (...args) =>
      sequential.buildExactAnchorSequentialTimelineAfterRemoval(args[0], args[1], args[2]),
  });
  const tx = {
    dvi_itinerary_route_details: { findFirst: async () => ({ itinerary_plan_ID: 12667 }) },
    dvi_itinerary_plan_details: { findFirst: async () => ({ itinerary_preference: 1 }) },
    dvi_itinerary_route_hotspot_details: { findMany: async () => [] },
    dvi_hotspot_place: {
      findFirst: async () => ({
        hotspot_ID: 42, hotspot_name: 'Dhanushkodi and Kothandarama Swamy Temple', hotspot_duration: 120,
      }),
      findMany: async () => [],
    },
  };
  const baselineTimeline = [
    { type: 'refreshment', item_type: 1, start: 480, durationMinutes: 60 },
    { type: 'break', item_type: 3, start: 540, durationMinutes: 595,
      allow_break_hours: 1, via_location_name: 'Leisure / Shopping Time' },
    { type: 'travel', text: 'Travel to Hotel', item_type: 5, durationMinutes: 65,
      hotspot_start_time: new Date('1970-01-01T18:55:00Z'), hotspot_end_time: new Date('1970-01-01T20:00:00Z') },
    { type: 'hotel', text: 'Check-in at Hotel', item_type: 6, start: 1200 },
  ];
  const options = {
    baselineTimeline,
    enginePreviewTimeline: [],
    manualInsertionFit: { bestSlot: { slotContext: 'CITY_TO_CITY' } },
    selectedHotspotId: 42,
    hotspotMasters: [],
    tx,
    routeId: 29362,
  };

  const result = await matrix.buildMatrixRescheduledPreviewTimeline(options);
  assert.deepEqual(result.map((row) => [row.item_type, row.timeRange]), [
    [1, '480-540'], [3, '540-585'], [4, '585-705'], [5, '705-755'], [6, '755-755'],
  ]);
  assert.equal(result[2].hotspot_ID, 42);
  assert.equal(result[3].hotspot_start_time, null);
  assert.equal(result[3].hotspot_end_time, null);
  assert.equal(baselineTimeline[1].durationMinutes, 595);
  assert.deepEqual(await matrix.buildMatrixRescheduledPreviewTimeline(options), result);
});
