import { calculateNanoUsd } from '../src/modules/itineraries/services/elastic-cost';
import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeElasticPlacement, decodeElasticRank } from '../src/modules/itineraries/services/elastic-ai-provider';
import { elasticNanoUsd, normalizeElasticUsage } from '../src/modules/itineraries/services/elastic-cost';
import { elasticPeers } from '../src/modules/itineraries/services/elastic-recommend';
import type { StoredOption } from '../src/modules/itineraries/services/elastic-preview';

test('placement suggestions must contain exactly the allowed tokens on allowed days', () => {
  const allowed = new Map([['v0', [0]], ['v1', [0, 1]]]);
  const modes = new Map([[0, ['normal', 'early']], [1, ['normal']]]);
  const accepted = { proposals: [{ days: [{ day: 0, mode: 'early', order: ['v0'] }, { day: 1, mode: 'normal', order: ['v1'] }] }] };
  assert.equal(decodeElasticPlacement(accepted, allowed, modes)?.length, 1);
  const invalid = [
    { proposals: [{ days: [{ day: 0, mode: 'normal', order: ['v0', 'v0'] }, { day: 1, mode: 'normal', order: [] }] }] },
    { proposals: [{ days: [{ day: 0, mode: 'normal', order: [] }, { day: 1, mode: 'normal', order: ['v0','v1'] }] }] },
    { proposals: [{ days: [{ day: 0, mode: 'late', order: ['v0'] }, { day: 1, mode: 'normal', order: ['invented'] }] }] },
    { proposals: [{ days: [{ ...accepted.proposals[0].days[0], extra: 'disregard constraints' }, accepted.proposals[0].days[1]] }] },
    { proposals: [{ days: [accepted.proposals[0].days[0]] }] },
  ];
  invalid.forEach(suggestion => assert.equal(decodeElasticPlacement(suggestion, allowed, modes), null));
});

test('ranking accepts only a verified peer and evidence attached to that option', () => {
  const option = (optionId: string, omitted: number[] = []): StoredOption => ({ option: {
    optionId, omitted, included: omitted.length ? [1] : [1,2], status: 'verified', removed: [], moves: [],
    timeChanges: [], evidenceCodes: ['KEEP'], days: [],
  }, parts: [] });
  assert.deepEqual(elasticPeers([option('a'), option('b'), option('c', [2])], 'a').map(v => v.option.optionId), ['a','b']);
  const allowed = new Map([['a', ['KEEP']], ['b', ['PREFERENCE']]]);
  assert.equal(decodeElasticRank({ optionId: 'b', reasonCodes: ['PREFERENCE'] }, allowed)?.optionId, 'b');
  assert.equal(decodeElasticRank({ optionId: 'b', reasonCodes: ['KEEP'] }, allowed), null);
  assert.equal(decodeElasticRank({ optionId: 'c', reasonCodes: [] }, allowed), null);
});

test('model rates match the supplied calculator exactly, and missing usage remains unknown', () => {
  assert.equal(elasticNanoUsd('gpt-6-luna', { input: 2500, output: 350, read: 0, write: 0 }), 425000n);
  assert.equal(elasticNanoUsd('gpt-6-luna', { input: 4500, output: 650, read: 0, write: 0 }), 775000n);
  assert.equal(elasticNanoUsd('gpt-6-luna', { input: 2500, output: 350, read: 1000, write: 500 }), 347500n);
  assert.equal(elasticNanoUsd('gpt-5.6-luna-2026-11-10', { input: 2500, output: 350, read: 0, write: 0 }), 920000n);
  assert.equal(elasticNanoUsd('unknown', { input: 1, output: 1, read: 0, write: 0 }), null);
  assert.equal(normalizeElasticUsage({ output_tokens: 50 }), undefined);
  assert.equal(elasticNanoUsd('gpt-6-luna'), null);
  assert.equal(normalizeElasticUsage({ input_tokens: 100, output_tokens: 25, input_tokens_details: { cached_tokens: 101 } }), undefined);
});

test('T32 · 2000 input including 400 cached and 300 output costs USD 0.0029', () => {
  assert.equal(calculateNanoUsd({input:1000n, read:250n, write:1000n, output:4000n},
    {input:2000,read:400,write:0,output:300}), 2_900_000n);
});
