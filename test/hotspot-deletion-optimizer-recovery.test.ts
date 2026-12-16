import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { BadRequestException } from '@nestjs/common';
import { ItineraryHotspotDeletionService } from '../src/modules/itineraries/services/itinerary-hotspot-deletion.service';
import { SameCityCrossDayOptimizerService } from '../src/modules/itineraries/services/same-city-cross-day-optimizer.service';
import { SameCityOptimizerMoveRejectedError } from '../src/modules/itineraries/services/same-city-optimizer-move-rejected.error';

function setupDeletion(options: { optimizerError?: Error; pricingError?: Error; via?: boolean } = {}) {
  const calls: string[] = [];
  // Stub only the already-committed primary deletion transaction. Exercise the real
  // deleteHotspot post-commit orchestration, including its existing Via guard.
  const prisma = {
    $transaction: async () => {
      calls.push('deletion-committed');
      return { rebuildResult: { rebuildSummary: {}, warnings: [] }, restoredHotspotIds: [], deletedHotspotWasFitManual: false };
    },
    dvi_itinerary_route_details: {
      findMany: async () => options.via ? [{ via_selected_hotspot_ids: [198] }] : [],
    },
  };
  const engine = { rebuildParkingCharges: async () => { calls.push('parking'); } };
  const service = new ItineraryHotspotDeletionService(prisma as any, engine as any);
  service.setApplySameCityCrossDayOptimizerCallback(async () => {
    calls.push('optimizer');
    if (options.optimizerError) throw options.optimizerError;
  });
  service.setForceRebuildVehiclePricingCallback(async (planId, routeId) => {
    calls.push('pricing');
    assert.equal(planId, 9938);
    assert.equal(routeId, 8804);
    if (options.pricingError) throw options.pricingError;
  });
  return { service, calls };
}

const rejectedMove = () => new SameCityOptimizerMoveRejectedError('Optional move not materialized');

test('deletion completes parking and pricing after a rejected optional optimizer move', async () => {
  const { service, calls } = setupDeletion({ optimizerError: rejectedMove() });
  const result = await service.deleteHotspot(9938, 8804, 111465);
  assert.equal(result.success, true);
  assert.equal(result.parkingChargesRebuilt, true);
  assert.equal(result.vehiclePricingRebuilt, true);
  assert.deepEqual(calls, ['deletion-committed', 'optimizer', 'parking', 'pricing']);
});

test('successful optimization retains original rebuild order', async () => {
  const { service, calls } = setupDeletion();
  assert.equal((await service.deleteHotspot(9938, 8804, 111465)).success, true);
  assert.deepEqual(calls, ['deletion-committed', 'optimizer', 'parking', 'pricing']);
});

test('unexpected optimizer failure is not suppressed', async () => {
  const failure = new Error('database unavailable');
  const { service, calls } = setupDeletion({ optimizerError: failure });
  await assert.rejects(service.deleteHotspot(9938, 8804, 111465), (error) => error === failure);
  assert.deepEqual(calls, ['deletion-committed', 'optimizer']);
});

test('mandatory daily KM validation failure is not suppressed', async () => {
  const failure = new BadRequestException('Day 2: Cannot verify daily travel kilometres. Recalculate the route.');
  const { service, calls } = setupDeletion({ optimizerError: failure });
  await assert.rejects(service.deleteHotspot(9938, 8804, 111465), (error) => error === failure);
  assert.deepEqual(calls, ['deletion-committed', 'optimizer']);
});

test('pricing failure after optional optimizer rollback still fails the request', async () => {
  const failure = new Error('pricing failed');
  const { service, calls } = setupDeletion({ optimizerError: rejectedMove(), pricingError: failure });
  await assert.rejects(service.deleteHotspot(9938, 8804, 111465), (error) => error === failure);
  assert.deepEqual(calls, ['deletion-committed', 'optimizer', 'parking', 'pricing']);
});

test('selected Via hotspots retain existing optimization guard', async () => {
  const { service, calls } = setupDeletion({ via: true });
  assert.equal((await service.deleteHotspot(9938, 8804, 111465)).success, true);
  assert.deepEqual(calls, ['deletion-committed', 'parking', 'pricing']);
});

function setupOptimizer(targetItemType: number, sourceItemType = 4) {
  const source = { itinerary_route_ID: 8804, route_hotspot_ID: 10, hotspot_ID: 847, item_type: sourceItemType, status: 1, deleted: 0 };
  let rows = [source];
  let rolledBack = false;
  const tx = { dvi_itinerary_route_hotspot_details: { findMany: async () => rows.slice() } };
  const prisma = {
    $transaction: async (callback: (transaction: typeof tx) => Promise<any>) => {
      const before = rows.slice();
      try { return await callback(tx); }
      catch (error) { rows = before; rolledBack = true; throw error; }
    },
  };
  const engine = {
    rebuildRouteHotspots: async () => {
      rows = [{ ...source, itinerary_route_ID: 8803, item_type: targetItemType }];
    },
  };
  const service = new SameCityCrossDayOptimizerService(prisma as any, engine as any);
  const internal = service as any;
  // Isolate the real transaction/materialization checks from proposal generation.
  internal.loadPlanContext = async () => ({ plan: {}, routes: [{ itinerary_route_ID: 8803 }, { itinerary_route_ID: 8804 }], allRows: rows.slice(), hotspotMasterById: new Map() });
  internal.buildRouteLoad = (route: any) => ({ routeId: route.itinerary_route_ID, totalHotspotCount: 1 });
  internal.classifyRouteHotspots = () => ({ fixedRouteHotspotIds: [], fixedHotspotIds: [] });
  internal.buildProposals = () => [{ fromRouteId: 8804, toRouteId: 8803, hotspotId: 847, score: 1 }];
  internal.buildAllocationPlan = () => null;
  return { service, state: () => ({ rows, rolledBack }) };
}

test('a travel row alone does not materialize an optional visit; optimizer rejects inside its transaction', async () => {
  const { service, state } = setupOptimizer(3);
  await assert.rejects(service.analyzePlanId(9938, { dryRun: false }), SameCityOptimizerMoveRejectedError);
  assert.equal(state().rolledBack, true);
  assert.equal(state().rows[0].itinerary_route_ID, 8804);
});

test('a successfully materialized visit commits the optimizer move', async () => {
  const { service, state } = setupOptimizer(4);
  assert.equal((await service.analyzePlanId(9938, { dryRun: false })).applied, true);
  assert.equal(state().rolledBack, false);
  assert.equal(state().rows[0].itinerary_route_ID, 8803);
});

test('missing source visit is an unexpected error rather than recoverable optional rejection', async () => {
  const { service, state } = setupOptimizer(3, 3);
  await assert.rejects(service.analyzePlanId(9938, { dryRun: false }), (error: unknown) =>
    error instanceof Error && !(error instanceof SameCityOptimizerMoveRejectedError) && /source hotspot/.test(error.message));
  assert.equal(state().rolledBack, true);
});
