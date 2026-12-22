import assert from 'node:assert/strict';
import test from 'node:test';
import { HotspotEngineService } from '../src/modules/itineraries/engines/hotspot-engine.service';
import { TimelineBuilder } from '../src/modules/itineraries/engines/helpers/timeline.builder';
import { TimelineManualPlacementOrderingService } from '../src/modules/itineraries/engines/helpers/timeline-manual-placement-ordering.service';

test('fresh final-day selection admits new candidates and retains manual and sibling visits', async t => {
  const visit = (route: number, id: number, manual = 0) => ({ itinerary_route_ID: route, hotspot_ID: id,
    hotspot_order: 2, item_type: 4, deleted: 0, status: 1, hotspot_plan_own_way: manual });
  const rows = [visit(30, 1), visit(30, 2, 1), visit(10, 3)];
  const model = { count: async () => 0, findMany: async () => [] };
  const tx = { $queryRaw: async () => [], dvi_global_settings: { findFirst: async () => null },
    dvi_itinerary_route_details: model, dvi_itinerary_route_hotspot_details: model,
    dvi_itinerary_route_hotspot_parking_charge: model } as any;
  const stop = new Error('inspected builder boundary');
  const builder = t.mock.method(TimelineBuilder.prototype, 'buildTimelineForPlan', async (_tx, _id, saved, options) => {
    assert.deepEqual(saved, [rows[1], rows[2]]);
    const result = new TimelineManualPlacementOrderingService(() => {}).apply({
      options, route: { itinerary_route_ID: 30 }, plan: {}, planId: 1,
      selectedHotspots: [{ hotspot_ID: 4 }], existingHotspots: saved!,
    });
    assert.deepEqual(result.selectedHotspots.map(row => row.hotspot_ID), [2, 4]);
    assert.equal(result.selectedHotspots[0].isManualSelection, true);
    throw stop;
  });
  await assert.rejects(() => new HotspotEngineService(null as any).rebuildRouteHotspots(tx, 1, rows, {
    scopeToRouteId: 30, preserveExistingHotspots: false, allowScopedSameCityFallback: true,
  }), stop);
  assert.equal(builder.mock.callCount(), 1);
});

test('engine retains individual manual positions unless an explicit route anchor was supplied', async () => {
  const manual = [743,671,90,675].map((id,i)=>({itinerary_route_ID:23112,hotspot_ID:id,hotspot_order:i+2,item_type:4,deleted:0,hotspot_plan_own_way:1}));
  const model = {count:async()=>0,findMany:async()=>[],deleteMany:async()=>{throw Error('empty range must not be deleted');}};
  const tx = {$queryRaw:async()=>[],dvi_global_settings:{findFirst:async()=>null},dvi_itinerary_route_details:model,
    dvi_itinerary_route_hotspot_details:model,dvi_itinerary_route_hotspot_parking_charge:model} as any;
  const original = TimelineBuilder.prototype.buildTimelineForPlan;
  const stop = new Error('inspected builder boundary');
  try {
    for (const options of [undefined,{anchorOrderByRoute:{23112:6}},{preferredManualPlacementByRoute:{23112:{hotspotOrder:7}}}]) {
      let captured: any;
      TimelineBuilder.prototype.buildTimelineForPlan = async (_tx,_id,_rows,opts) => {captured=opts;throw stop;};
      await assert.rejects(()=>new HotspotEngineService(null as any).rebuildRouteHotspots(tx,11713,manual,options),e=>e===stop);
      if (!options) {
        assert.deepEqual(captured.manualPlacementByRoute,{});
        const result = new TimelineManualPlacementOrderingService(()=>{}).apply({options:captured,route:{itinerary_route_ID:23112},plan:{},planId:11713,selectedHotspots:[],existingHotspots:manual});
        assert.deepEqual(result.selectedHotspots.map(x=>[x.hotspot_ID,x.display_order]),manual.map(x=>[x.hotspot_ID,x.hotspot_order]));
      } else assert.equal(captured.manualPlacementByRoute[23112].hotspotOrder,options.anchorOrderByRoute?6:7);
    }
  } finally {TimelineBuilder.prototype.buildTimelineForPlan=original;}
});
