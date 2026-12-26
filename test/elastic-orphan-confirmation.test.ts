import assert from 'node:assert/strict';
import test from 'node:test';
import { openElasticDraft, removeOrphanedElasticConfirmations, type ElasticDraftState } from '../src/modules/itineraries/services/elastic-draft';
test('a phantom confirmed hotspot is removed without dropping real or newly requested visits', () => {
  const state: ElasticDraftState = { requests: [{ venueId: 71, sequence: 1 }, { venueId: 72, sequence: 2 }, { venueId: 73, sequence: 3 }],
    confirmed: [71, 72], savedRequests: [{ venueId: 71, sequence: 1 }, { venueId: 72, sequence: 2 }],
    placements: {71: 23}, order: [71, 72, 73], preference: 'neutral', declined: [], nextSequence: 4 };
  assert.equal(removeOrphanedElasticConfirmations(state, new Set([72])), true);
  assert.deepEqual(state.requests.map(r => r.venueId), [72, 73]);
  assert.deepEqual(state.confirmed, [72]);
  assert.deepEqual(state.savedRequests?.map(r => r.venueId), [72]);
  assert.deepEqual(state.order, [72, 73]);
  assert.equal(state.placements?.[71], undefined);
  assert.equal(removeOrphanedElasticConfirmations(state, new Set([72])), false);
});
test('opening an already-current draft repairs phantom confirmations before returning its new version', async () => {
  const hash = 'a'.repeat(64);
  const id = '11111111-1111-4111-8111-111111111111';
  const state: ElasticDraftState = { requests: [{venueId: 71, sequence: 1}, {venueId: 72, sequence: 2}],
    confirmed: [71], savedRequests: [{venueId: 71, sequence: 1}],
    preference: 'neutral', declined: [], nextSequence: 3 };
  let row = { id, version: 9, saved_hash: hash, state, discarded_at: null, expires_at: new Date(Date.now() + 60000) };
  let writes = 0;
  const db = {
    dvi_elastic_draft: {
      findFirst: async () => row,
      updateMany: async ({where, data}: {where: {id: string; version: number; saved_hash: string}; data: {state: ElasticDraftState}}) => {
        assert.equal(where.id, id);
        assert.equal(where.version, 9);
        assert.equal(where.saved_hash, hash);
        writes++;
        row = {...row, version: row.version + 1, state: data.state};
        return {count: 1};
      },
    },
    dvi_hotspot_gallery_details: {findMany: async () => []},
  } as unknown as Parameters<typeof openElasticDraft>[0];
  const venues = [71, 72].map(id => ({id, name: 'Place '+id, requestable: true,
    availability: [{routeId: 23, entranceId: id, requestable: true}]}));
  const stay = {days: [{day: {routeId: 23, date: '2030-01-01'}, protectedBy: ['fixed']}],
    snapshot: {baseline: hash}, all: venues, visibleCatalogue: venues, rows: {timeline: []},
    response: {beforeDays: [], candidates: venues, matching: 2}} as unknown as Parameters<typeof openElasticDraft>[2];
  const scope = {planId: 101, routeId: 23, actor: 7, costs: false};
  const opened = await openElasticDraft(db, scope, stay, {mode: 'day'});
  assert.equal(opened.draft.version, 10);
  assert.deepEqual(opened.draft.confirmed, []);
  assert.deepEqual(opened.draft.requests.map(r => r.venueId), [72]);
  assert.equal(writes, 1);
  await openElasticDraft(db, scope, stay, {mode: 'day'});
  assert.equal(writes, 1);
});
