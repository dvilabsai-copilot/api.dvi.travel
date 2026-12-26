import assert from 'node:assert/strict';
import test from 'node:test';
import { reconcileElasticRequests, type ElasticDraftState } from '../src/modules/itineraries/services/elastic-draft';

const fixture = (): ElasticDraftState => ({
  requests: [{ venueId: 71, sequence: 1 }, { venueId: 72, sequence: 2 }, { venueId: 73, sequence: 3 }],
  confirmed: [71, 72], savedRequests: [{ venueId: 71, sequence: 1 }, { venueId: 72, sequence: 2 }],
  preference: 'neutral', declined: [], nextSequence: 4,
});
test('retains a selected confirmed visit even though it is absent from the available catalogue', () => {
  const state = fixture();
  reconcileElasticRequests(state, new Set([73]), new Set([71]));
  assert.deepEqual(state.requests.map(r => r.venueId), [71, 73]);
  assert.deepEqual(state.confirmed, [71]);
  assert.deepEqual(state.savedRequests?.map(r => r.venueId), [71]);
});
test('does not silently reselect a previously withdrawn confirmed visit', () => {
  const state = fixture();
  state.requests = state.requests.filter(r => r.venueId !== 71);
  reconcileElasticRequests(state, new Set([73]), new Set([71]));
  assert.deepEqual(state.requests.map(r => r.venueId), [73]);
  assert.deepEqual(state.confirmed, [71]);
});
