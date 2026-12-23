import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { elasticConsentMatches, parseElasticConfirm, parseElasticReview } from '../src/modules/itineraries/services/elastic-approval';
import type { ElasticApproval } from '../src/modules/itineraries/services/elastic-contract';
import { parseElasticPreview } from '../src/modules/itineraries/services/elastic-preview';
import { canCheckRetainedLunch } from '../src/modules/itineraries/services/elastic-retained-lunch';

const approvals: ElasticApproval[] = [{ type: 'EARLY_START', routeId: 22, value: 450 },
  { type: 'LATE_RETURN', routeId: 22, value: 1140 }, { type: 'MOVE', rowId: 19, toRouteId: 24 },
  { type: 'REMOVE', rowId: 20 }, { type: 'OMIT', venueId: 50 }, { type: 'PRICE', hash: 'c'.repeat(64) }];

test('review and confirmation require exact separately recorded approvals', () => {
  const input = { version: 4, fingerprint: 'a'.repeat(64), mutationId: randomUUID(), confirmed: true, approvals };
  assert.equal(parseElasticConfirm(input).approvals.length, 6);
  assert.ok(elasticConsentMatches(approvals, [...approvals].reverse()));
  assert.equal(elasticConsentMatches(approvals, approvals.slice(1)), false);
  assert.equal(elasticConsentMatches(approvals, approvals.map(a => a.type === 'MOVE' ? { ...a, toRouteId: 23 } : a)), false);
  assert.throws(() => parseElasticConfirm({ ...input, approvals: [...approvals, approvals[0]] }));
  assert.throws(() => parseElasticConfirm({ ...input, confirmed: false }));
  assert.throws(() => parseElasticConfirm({ ...input, approvals: [{ type: 'EARLY_START', routeId: 22, value: 1480 }] }));
  assert.throws(() => parseElasticReview({ version: 4, draftId: randomUUID(), previewId: randomUUID(),
    stateHash: 'b'.repeat(64), approvedStart: 450 }));
});

test('flexible lunch supports a fresh day draft and preserves existing Smart Add requests', () => {
  const proof = { version: 0, stateHash: 'b'.repeat(64), mode: 'day', lunchOnly: true };
  const input = parseElasticPreview(proof);
  const draft = {
    id: randomUUID(), version: input.version, stateHash: input.stateHash, requests: [],
    preference: 'neutral' as const, declined: [],
  };
  const visit = { venueId: 53, sequence: 1 };
  assert(canCheckRetainedLunch(draft, input));
  assert(canCheckRetainedLunch({ ...draft, requests: [visit], confirmed: [53] }, input));
  assert(!canCheckRetainedLunch({ ...draft, requests: [visit] }, input));
  assert(!canCheckRetainedLunch({ ...draft, confirmed: [53] }, input));
  assert(!canCheckRetainedLunch({ ...draft, hours: [{ routeId: 22, start: 540, cutoff: null }] }, input));
  assert.throws(() => parseElasticPreview({ ...proof, mode: 'stay' }));
  assert.throws(() => parseElasticPreview({ ...proof, lunchOnly: 'true' }));
});
