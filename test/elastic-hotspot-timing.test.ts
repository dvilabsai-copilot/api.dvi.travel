import assert from 'node:assert/strict';
import test from 'node:test';
import { advanceElasticState, removeUnmatchedElasticRequests, reconcileElasticRequests, type ElasticDraftState } from '../src/modules/itineraries/services/elastic-draft';
const context = {allowed:new Set([10,20]),routeIds:[22,23]};
const empty: ElasticDraftState = {requests:[],preference:'neutral',declined:[],nextSequence:1};
test('changing a pending hotspot time uses the entrance identity; removing or moving it clears only its timing', () => {
  const old = process.env.DVI_SIGHTSEEING_VENUE_ALIASES;
  process.env.DVI_SIGHTSEEING_VENUE_ALIASES = '10:101';
  try {
    const state = advanceElasticState(empty,[
      {type:'add',venueId:10},{type:'add',venueId:20},
      {type:'place',venueId:10,routeId:22},
      {type:'timeline',routeId:22,ref:'h101',field:'visit-start',value:600},
      {type:'timeline',routeId:22,ref:'h101',field:'visit-duration',value:30},
      {type:'timeline',routeId:22,ref:'h20',field:'visit-duration',value:45},
      {type:'timeline',routeId:22,ref:'lunch',field:'lunch',value:1},
    ],context,5);
    const same = advanceElasticState(state,[{type:'place',venueId:10,routeId:22}],context,5);
    assert.deepEqual(same.timeline,state.timeline);
    for (const action of [{type:'place',venueId:10,routeId:23},{type:'remove',venueId:10}] as const) {
      const result = advanceElasticState(state,[action],context,5);
      assert.deepEqual(result.timeline?.map(e=>e.ref),['h20','lunch']);
    }
    const stale = structuredClone(state);
    assert.equal(removeUnmatchedElasticRequests(stale,new Set([20]),new Set()),true);
    assert.deepEqual(stale.timeline?.map(e=>e.ref),['h20','lunch']);
    const reconciled = structuredClone(state);
    reconcileElasticRequests(reconciled,new Set([20]),new Set());
    assert.deepEqual(reconciled.timeline?.map(e=>e.ref),['h20','lunch']);
    const confirmed = advanceElasticState({...state,confirmed:[10]},[{type:'remove',venueId:10}],context,5,new Set([10]));
    assert.deepEqual(confirmed.timeline,state.timeline);
    assert.equal(state.timeline?.length,4);
  } finally {
    if (old === undefined) delete process.env.DVI_SIGHTSEEING_VENUE_ALIASES; else process.env.DVI_SIGHTSEEING_VENUE_ALIASES=old;
  }
});
