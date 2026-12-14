import test from 'node:test';
import assert from 'node:assert/strict';
import { rebuildWithOptionalDirectTransferRetry } from '../src/modules/itineraries/engines/helpers/optional-direct-transfer-retry.helper';
class TransferFailure extends Error { constructor(readonly routeId: number) { super('measured deadline failure'); } }
const classify = (error: unknown) => error instanceof TransferFailure ? error.routeId : null;
test('successful first build is unchanged', async () => {
  let calls = 0;
  const output = await rebuildWithOptionalDirectTransferRetry({ build: async ids => { calls++; assert.deepEqual(ids, []); return 'ok'; }, retryRouteId: classify, canSuppress: async () => false });
  assert.deepEqual(output, { result: 'ok', suppressedRouteIds: [] }); assert.equal(calls, 1);
});
test('rebuild discards failed rows and keeps fresh travel-only result', async () => {
  const attempts: number[][] = [];
  const output = await rebuildWithOptionalDirectTransferRetry({
    build: async ids => { attempts.push([...ids]); if (!ids.includes(3)) throw new TransferFailure(3); return { visits: [], parking: [], travel: 400 }; },
    retryRouteId: classify, canSuppress: async id => id === 3,
  });
  assert.deepEqual(attempts, [[], [3]]); assert.deepEqual(output.result, { visits: [], parking: [], travel: 400 });
});
test('mandatory or protected route is never suppressed', async () => {
  const error = new TransferFailure(3); let calls = 0;
  await assert.rejects(() => rebuildWithOptionalDirectTransferRetry({ build: async () => { calls++; throw error; }, retryRouteId: classify, canSuppress: async () => false }), e => e === error);
  assert.equal(calls, 1);
});
test('mandatory journey still fails on retry; original error propagates', async () => {
  const error = new TransferFailure(3); let calls = 0;
  await assert.rejects(() => rebuildWithOptionalDirectTransferRetry({ build: async () => { calls++; throw error; }, retryRouteId: classify, canSuppress: async () => true }), e => e === error);
  assert.equal(calls, 2);
});
test('unrelated errors are never retried', async () => {
  const error = new Error('database failure');
  await assert.rejects(() => rebuildWithOptionalDirectTransferRetry({ build: async () => { throw error; }, retryRouteId: classify, canSuppress: async () => { throw new Error('must not check'); } }), e => e === error);
});
test('no more than two route suppressions per complete build', async () => {
  const attempts: number[][] = [];
  await assert.rejects(() => rebuildWithOptionalDirectTransferRetry({ build: async ids => { attempts.push([...ids]); throw new TransferFailure(ids.length + 1); }, retryRouteId: classify, canSuppress: async () => true }), /measured deadline failure/);
  assert.deepEqual(attempts, [[], [1], [1,2]]);
});
