import assert from 'node:assert/strict';
import { test } from 'node:test';
import { elasticComparisonCards } from '../src/modules/itineraries/services/elastic-comparison';
import type { ElasticPreviewResponse } from '../src/modules/itineraries/services/elastic-contract';
import { parseElasticQuickPick } from '../src/modules/itineraries/services/elastic-preview';

const option = (optionId: string): ElasticPreviewResponse['options'][number] => ({
  optionId, status: 'verified', included: [42], omitted: [], removed: [], moves: [],
  evidenceCodes: [], timeChanges: [], days: [],
});
const timing = { routeId: 1, oldStart: 540, newStart: 480, oldArrival: 1140, newArrival: 1080,
  oldCutoff: 1200, newCutoff: 1200, required: ['EARLY_START' as const] };

test('stable cards classify by verified facts rather than ranking position', () => {
  const cards = elasticComparisonCards({
    options: [{ ...option('changed'), timeChanges: [timing] }, option('current')],
    recommendedOptionId: 'changed', coverage: 'complete', reasons: [],
  });
  assert.deepEqual(cards.map(c => [c.kind, c.state, c.preferredOptionId]), [
    ['CURRENT_HOURS', 'available', 'current'],
    ['CHANGE_TIME', 'available', 'changed'],
    ['EXTRA_NIGHT', 'requires_check', undefined],
  ]);
  assert.deepEqual(cards[2].optionIds, []);
});

test('missing data and provisional candidates do not grant a reviewable option', () => {
  const cards = elasticComparisonCards({ options: [{ ...option('incomplete'), status: 'provisional' }],
    recommendedOptionId: 'incomplete', coverage: 'missing_data', reasons: [] });
  assert.equal(cards[0].state, 'unverified');
  assert.equal(cards[0].preferredOptionId, undefined);
  assert.equal(cards[1].state, 'unverified');
});

test('moving and removing saved stops can be offered under Current hours without changing the day boundaries', () => {
  const retimings = [{ routeId: 1, rowId: 4, name: 'Echo Point', oldStart: 949, oldEnd: 994, start: 918, end: 963 }];
  const removed = [{ routeId: 1, rowId: 5, venueId: 6, source: 'legacy' as const, reason: 'Admission needs confirmation.' }];
  const current = { ...option('same-hours'), status: 'needs_consent' as const, legacyRetimings: retimings, removed };
  const earlier = { ...current, optionId: 'earlier', timeChanges: [timing] };
  const cards = elasticComparisonCards({ options: [current, earlier], recommendedOptionId: current.optionId,
    coverage: 'complete', reasons: [] });
  assert.deepEqual(cards.slice(0, 2).map(card => [card.state, card.preferredOptionId]),
    [['available', 'same-hours'], ['available', 'earlier']]);
});

test('quick-pick accepts only a bounded count and an existing preview proof', () => {
  const proof = { version: 0, stateHash: 'a'.repeat(64), mode: 'day', count: 5 };
  assert.deepEqual(parseElasticQuickPick(proof), proof);
  assert.deepEqual(parseElasticQuickPick({ ...proof, search: 'museum' }), { ...proof, search: 'museum' });
  for (const body of [{ ...proof, count: 6 }, { ...proof, count: 0 }, { ...proof, search: 'a'.repeat(81) },
    { ...proof, stateHash: 'invalid' }, { ...proof, mode: 'invalid' }]) {
    assert.throws(() => parseElasticQuickPick(body));
  }
});
