import assert from 'node:assert/strict';
import test from 'node:test';
import { openElasticDraft, elasticDraftView } from '../src/modules/itineraries/services/elastic-draft';

const currentHash = 'a'.repeat(64);
const oldHash = 'b'.repeat(64);

function fixture(withMatchingDraft: boolean) {
  const expires = new Date(Date.now() + 600_000);
  const state = { requests: [{ venueId: 71, sequence: 1 }], preference: 'neutral' as const,
    declined: [], nextSequence: 2 };
  const stale = { id: 'stale-draft', baseline_id: 'original-baseline', saved_hash: oldHash,
    actor_id: 7, version: 9, state, discarded_at: null, expires_at: expires };
  const matching = { ...stale, id: 'matching-draft', saved_hash: currentHash, version: 3 };
  const rows = withMatchingDraft ? [stale, matching] : [stale];
  const calls = { create: 0, queriedHash: undefined as string | undefined };
  const tx = {
    $queryRaw: async () => [],
    dvi_elastic_draft: {
      findFirst: async ({ where }: { where: { saved_hash?: string; baseline_id: string; actor_id: number } }) => {
        calls.queriedHash = where.saved_hash;
        return rows.find(row => row.baseline_id === where.baseline_id && row.actor_id === where.actor_id &&
          (!where.saved_hash || row.saved_hash === where.saved_hash)) ?? null;
      },
      create: async ({ data }: { data: typeof stale }) => {
        calls.create++;
        return { ...data, version: 0, discarded_at: null };
      },
    },
  };
  const db = {
    dvi_elastic_draft: { findFirst: async () => stale },
    dvi_elastic_baseline: { findUnique: async () => ({ id: stale.baseline_id }) },
    dvi_hotspot_gallery_details: { findMany: async () => [] },
    $transaction: async (run: (client: typeof tx) => Promise<unknown>) => run(tx),
  } as unknown as Parameters<typeof openElasticDraft>[0];
  const venue = { id: 71, name: 'Test hotspot', requestable: true,
    availability: [{ routeId: 23, entranceId: 71, requestable: true }] };
  const stay = {
    days: [
      { day: { routeId: 22, date: '2030-01-01' }, protectedBy: ['fixed'] },
      { day: { routeId: 23, date: '2030-01-02' }, protectedBy: ['fixed'] },
    ],
    snapshot: { baseline: currentHash },
    all: [venue], visibleCatalogue: [venue],
    response: { beforeDays: [], candidates: [venue], matching: 1 },
  } as unknown as Parameters<typeof openElasticDraft>[2];
  const scope = { planId: 101, routeId: 23, actor: 7, costs: false };
  return { db, stay, scope, state, stale, matching, calls };
}

test('reopen does not return an applied draft whose current hash differs from its original baseline', async () => {
  const { db, stay, scope, state, stale, calls } = fixture(false);
  const result = await openElasticDraft(db, scope, stay, { mode: 'day' });
  assert.equal(calls.queriedHash, currentHash);
  assert.equal(calls.create, 1);
  assert.notEqual(result.draft.id, stale.id);
  assert.equal(result.draft.version, 0);
  assert.deepEqual(result.draft.requests, state.requests);
  assert.equal(result.draft.stateHash, elasticDraftView({
    id: result.draft.id, version: 0, saved_hash: currentHash, state,
  }).stateHash);
});

test('reopen reuses a matching active draft rather than a newer stale draft on the same baseline', async () => {
  const { db, stay, scope, matching, calls } = fixture(true);
  const result = await openElasticDraft(db, scope, stay, { mode: 'day' });
  assert.equal(calls.queriedHash, currentHash);
  assert.equal(calls.create, 0);
  assert.equal(result.draft.id, matching.id);
  assert.equal(result.draft.stateHash, elasticDraftView(matching).stateHash);
});
