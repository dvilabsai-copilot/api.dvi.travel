import assert from 'node:assert/strict';
import test from 'node:test';
import { makeSources, mapGalleryVideo, mapVenues } from '../src/modules/hotspots/hotspot-ai-enrichment.mapper';

const retrievedAt = '2026-12-08T00:00:00.000Z';
const operator = 'https://tourism.example/destination';

test('shows sourced general visitor access without creating weekly hours', () => {
  const lake = { name: 'Scenic Lake', city: 'Kottayam', identityUrl: operator,
    accessNote: 'Throughout the day', accessNoteUrl: operator, hours: [] };
  const [match] = mapVenues({ venues: [lake] }, makeSources([{ url: operator }], retrievedAt),
    { hotspotTypes: [], locations: [] });
  assert.equal(match.accessNote?.text, 'Throughout the day');
  assert.equal(match.accessNote?.source.url, operator);
  assert.equal(match.suggestions.openingHours, undefined);
});

test('offers only a cited individual video and normalizes YouTube links', () => {
  const sourceUrl = 'https://www.youtube.com/watch?v=abcdefghijk';
  const source = makeSources([{ url: sourceUrl }], retrievedAt);
  const mapped = mapGalleryVideo({ url: 'https://youtu.be/abcdefghijk', title: 'Venue tour' }, source);
  assert.equal(mapped?.url, sourceUrl);
  assert.equal(mapped?.source.url, sourceUrl);
  assert.equal(mapGalleryVideo({ url: 'https://youtu.be/fghijklmnop' }, source), null);
  const channel = 'https://www.youtube.com/@venue';
  assert.equal(mapGalleryVideo({ url: channel }, makeSources([{ url: channel }], retrievedAt)), null);
});
