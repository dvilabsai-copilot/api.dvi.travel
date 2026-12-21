import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { advanceElasticState, elasticDraftView, parseElasticEvents, parseElasticOpen } from '../src/modules/itineraries/services/elastic-draft';

const empty = { requests: [], preference: 'neutral' as const, declined: [], nextSequence: 1 };
const context = { allowed: new Set([71, 16, 50, 70, 80, 81, 85]), routeIds: [22, 23] };
test('intent order is assigned by the server and reselecting gets a fresh sequence', () => {
  const start = advanceElasticState(empty, [{ type: 'add', venueId: 71 }, { type: 'add', venueId: 16 }], context, 5);
  assert.deepEqual(start.requests, [{ venueId: 71, sequence: 1 }, { venueId: 16, sequence: 2 }]);
  const updated = advanceElasticState(start, [{ type: 'remove', venueId: 71 }, { type: 'add', venueId: 71 }], context, 5);
  assert.deepEqual(updated.requests, [{ venueId: 16, sequence: 2 }, { venueId: 71, sequence: 3 }]);
  assert.deepEqual(empty.requests, []);
  assert.notEqual(elasticDraftView({ id: 'one', version: 1, saved_hash: 'x', state: start }).stateHash,
    elasticDraftView({ id: 'one', version: 1, saved_hash: 'x', state: updated }).stateHash);
});

test('five new requests can coexist with earlier confirmed requests', () => {
  const first = advanceElasticState(empty, [{ type: 'add', venueId: 71 }], context, 5);
  const confirmed = new Set([71]);
  const full = advanceElasticState(first, [16, 50, 70, 80, 81].map(venueId => ({ type: 'add', venueId })), context, 5, confirmed);
  assert.equal(full.requests.length, 6);
  assert.throws(() => advanceElasticState(full, [{ type: 'add', venueId: 85 }], context, 5, confirmed), /limit/);
  const cleared = advanceElasticState(full, full.requests.map(({ venueId }) => ({ type: 'remove', venueId })), context, 5, confirmed);
  assert.deepEqual(cleared.requests, []);
  assert.equal(cleared.nextSequence, 7);
});

test('draft inputs reject forged source, invalid IDs and unknown keys', () => {
  const mutationId = randomUUID();
  assert.throws(() => parseElasticEvents({ expectedVersion: 0, mutationId, actions: [{ type: 'add', venueId: 71, source: 'auto' }] }));
  assert.throws(() => parseElasticEvents({ expectedVersion: 0, mutationId, actions: [{ type: 'add', venueId: '71' }] }));
  assert.throws(() => parseElasticOpen({ mode: 'stay', offset: -1 }));
  assert.throws(() => parseElasticOpen({ resumeId: 'somebody-else' }));
  assert.throws(() => advanceElasticState(empty, [{ type: 'decline', routeId: 24, boundary: 'LATE_RETURN', declined: true }], context, 5));
  assert.throws(() => advanceElasticState(empty, [{ type: 'add', venueId: 123 }], context, 5));
});

test('T27 · only requested stops and authorized hotel hours can be constrained', () => {
  const scope = {...context, editable:new Map([[22,{start:540,deadline:1080,earliest:450,latest:1200}]])};
  const first = advanceElasticState(empty,[{type:'add',venueId:71}],scope,5);
  assert.throws(()=>advanceElasticState(first,[{type:'place',venueId:50,routeId:22}],scope,5));
  assert.throws(()=>advanceElasticState(first,[{type:'place',venueId:71,routeId:23}],scope,5));
  assert.throws(()=>advanceElasticState(first,[{type:'hours',routeId:22,start:449,cutoff:null}],scope,5));
  assert.throws(()=>advanceElasticState(first,[{type:'hours',routeId:22,start:450,cutoff:1201}],scope,5));
  const changed=advanceElasticState(first,[{type:'hours',routeId:22,start:450,cutoff:1140}],scope,5);
  assert.equal(changed.hours?.[0].start,450);
  assert.deepEqual(changed.requests,first.requests);
});
