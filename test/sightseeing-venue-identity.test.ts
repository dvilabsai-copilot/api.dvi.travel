import assert from 'node:assert/strict';
import test from 'node:test';
import { findReviewedSightseeingAlias } from '../src/modules/itineraries/services/sightseeing-venue-identity';

test('checks both reviewed entrances against planned or reserved records without conflating other visits', () => {
  const original = process.env.DVI_SIGHTSEEING_VENUE_ALIASES;
  process.env.DVI_SIGHTSEEING_VENUE_ALIASES = '26:934,40:41';
  try {
    const earlierVisits = new Set([27, 934, 41]);
    assert.equal(findReviewedSightseeingAlias(26, earlierVisits), 934);
    assert.equal(findReviewedSightseeingAlias(934, new Set([26])), 26);
    assert.equal(findReviewedSightseeingAlias(40, earlierVisits), 41);
    assert.equal(findReviewedSightseeingAlias(934, earlierVisits), undefined);
    assert.equal(findReviewedSightseeingAlias(27, earlierVisits), undefined);

    earlierVisits.delete(934);
    assert.equal(findReviewedSightseeingAlias(26, earlierVisits), undefined);

    process.env.DVI_SIGHTSEEING_VENUE_ALIASES = '';
    assert.equal(findReviewedSightseeingAlias(26, [934]), undefined);
  } finally {
    if (original === undefined) delete process.env.DVI_SIGHTSEEING_VENUE_ALIASES;
    else process.env.DVI_SIGHTSEEING_VENUE_ALIASES = original;
  }
});
