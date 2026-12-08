import test from 'node:test';
import assert from 'node:assert/strict';
import { chooseFeasibleViaSelectedOrder } from '../src/modules/itineraries/engines/helpers/selected-via-schedule-order.helper';

const A = { hotspot_ID: 15 };
const B = { hotspot_ID: 453 };

test('reorders selected hotspots when the original order violates closing time', async () => {
  const found = await chooseFeasibleViaSelectedOrder({
    candidates: [A, B],
    initialState: { at: 13, last: 0 },
    score: (state) => state.at,
    evaluate: async (candidate, state) => {
      if (candidate.hotspot_ID === 15 && state.last === 0) {
        return { feasible: true, nextState: { at: 15.2, last: 15 } };
      }
      if (candidate.hotspot_ID === 453 && state.last === 15) {
        return { feasible: false, reason: 'closed by arrival' };
      }
      if (candidate.hotspot_ID === 453 && state.last === 0) {
        return { feasible: true, nextState: { at: 14.4, last: 453 } };
      }
      return { feasible: true, nextState: { at: 17.1, last: 15 } };
    },
  });
  assert.equal(found.complete, true);
  assert.deepEqual(found.ordered.map(x => x.hotspot_ID), [453, 15]);
});

test('keeps zero-selection days in automatic mode without scheduling checks', async () => {
  let evaluations = 0;
  const found = await chooseFeasibleViaSelectedOrder({
    candidates: [] as Array<{ hotspot_ID: number }>,
    initialState: { at: 8 },
    evaluate: async () => { evaluations += 1; return { feasible: false }; },
  });
  assert.equal(found.complete, true);
  assert.equal(evaluations, 0);
  assert.deepEqual(found.ordered, []);
});

test('does not invent a feasible schedule if both orders violate return time', async () => {
  const found = await chooseFeasibleViaSelectedOrder({
    candidates: [A, B],
    initialState: { last: 0 },
    evaluate: async (candidate, state) => state.last === 0
      ? { feasible: true, nextState: { last: candidate.hotspot_ID } }
      : { feasible: false, reason: 'cannot return before route end' },
  });
  assert.equal(found.complete, false);
  assert.deepEqual(found.ordered, [A, B]);
  assert.ok(found.rejectionReasons.some(reason => reason.includes('return')));
});

test('one checked hotspot remains unchanged', async () => {
  const found = await chooseFeasibleViaSelectedOrder({
    candidates: [A], initialState: 0,
    evaluate: async () => { throw new Error('must not evaluate single hotspot'); },
  });
  assert.equal(found.complete, true);
  assert.deepEqual(found.ordered, [A]);
});

test('bounded search does not mutate the source candidate list', async () => {
  const candidates = [A, B, { hotspot_ID: 100 }];
  const found = await chooseFeasibleViaSelectedOrder({
    candidates, initialState: 0, maxEvaluations: 2,
    evaluate: async () => ({ feasible: false, reason: 'closed' }),
  });
  assert.equal(found.evaluations, 2);
  assert.equal(found.complete, false);
  assert.deepEqual(candidates, [A, B, { hotspot_ID: 100 }]);
});

test('rejects duplicate IDs rather than choosing an invalid schedule', async () => {
  await assert.rejects(
    () => chooseFeasibleViaSelectedOrder({
      candidates: [A, A], initialState: 0,
      evaluate: async () => ({ feasible: true, nextState: 1 }),
    }), /duplicate or invalid/i,
  );
});
test('accepts a feasible completion at the exact evaluation limit', async () => {
  const found = await chooseFeasibleViaSelectedOrder({ candidates:[A,B], initialState:0, maxEvaluations:3,
    evaluate: async (_candidate,state) => ({feasible:true,nextState:state+1}) });
  assert.equal(found.complete,true);
  assert.equal(found.exhausted,false);
  assert.equal(found.evaluations,3);
});
test('supports all 25 permitted candidates without exhausting a feasible greedy path', async () => {
  const candidates = Array.from({length:25},(_,i)=>({hotspot_ID:i+1}));
  const found = await chooseFeasibleViaSelectedOrder({candidates,initialState:0,
    evaluate: async (_candidate,state) => ({feasible:true,nextState:state+1})});
  assert.equal(found.complete,true);
  assert.equal(found.ordered.length,25);
  assert.equal(found.evaluations,325);
});
test('reports search exhaustion distinctly from proven infeasibility', async () => {
  const found = await chooseFeasibleViaSelectedOrder({candidates:[A,B],initialState:0,maxEvaluations:1,
    evaluate: async (_candidate,state) => ({feasible:true,nextState:state+1})});
  assert.equal(found.complete,false);
  assert.equal(found.exhausted,true);
  assert.ok(found.rejectionReasons.some(reason=>reason.includes('budget exhausted')));
});
