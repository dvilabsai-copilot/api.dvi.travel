import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tripAdvisorRoadTable } from '../src/modules/itineraries/services/trip-advisor-road';

const points = Array.from({ length: 6 }, (_, index) => ({ lat: 12, lon: 77 + index }));
const indexes = (input: URL | RequestInfo) => new URL(String(input)).pathname.split('/').at(-1)!
  .split(';').map(value => Number(value.split(',')[0]) - 77);
const unsnappable = (index: number) => Response.json({
  code: 'NoSegment', message: `Could not find a matching segment for coordinate ${index}`,
}, { status: 400 });
const table = (ids: number[]) => Response.json({
  code: 'Ok',
  durations: ids.map(from => ids.map(to => (from * 10 + to) * 60)),
  distances: ids.map(from => ids.map(to => (from * 10 + to) * 1000)),
});

test('Smart Add skips only unroutable optional points and keeps each directional leg at its original index', async () => {
  const calls: number[][] = [];
  const request: typeof fetch = async input => {
    const ids = indexes(input);
    calls.push(ids);
    const bad = ids.findIndex(id => id === 1 || id === 4);
    return bad < 0 ? table(ids) : unsnappable(bad);
  };
  const matrix = await tripAdvisorRoadTable(points, request, 2000, false, new Set([1, 4]));
  assert.deepEqual(calls, [[0, 1, 2, 3, 4, 5], [0, 2, 3, 4, 5], [0, 2, 3, 5]]);
  assert.equal(matrix?.length, points.length);
  assert.ok(matrix?.every(row => row.length === points.length));
  assert.deepEqual(matrix[0], [[0, 0], null, [2, 2], [3, 3], null, [5, 5]]);
  assert.deepEqual(matrix[1], [null, null, null, null, null, null]);
  assert.deepEqual(matrix[4], matrix[1]);
  assert.deepEqual(matrix[5][2], [52, 52]);
});

test('Smart Add tries the next provider with all points if a required point cannot snap', async () => {
  const calls: number[][] = [];
  const request: typeof fetch = async input => {
    const ids = indexes(input);
    calls.push(ids);
    return calls.length === 1 ? unsnappable(2) : table(ids);
  };
  const matrix = await tripAdvisorRoadTable(points, request, 2000, false, new Set([1, 4]));
  assert.deepEqual(calls, [[0, 1, 2, 3, 4, 5], [0, 1, 2, 3, 4, 5]]);
  assert.deepEqual(matrix?.[2]?.[5], [25, 25]);
});

test('a missing required road point fails closed even after an optional point was removed', async () => {
  const calls: number[][] = [];
  const request: typeof fetch = async input => {
    const ids = indexes(input);
    calls.push(ids);
    return unsnappable(ids.includes(1) ? ids.indexOf(1) : ids.indexOf(2));
  };
  assert.equal(await tripAdvisorRoadTable(points, request, 2000, false, new Set([1, 4])), null);
  assert.ok(calls.length >= 4);
  assert.ok(calls.every(ids => ids.includes(2)));
});

test('unidentified road errors and callers without the Smart Add option never drop points', async () => {
  for (const [error, options] of [[unsnappable(1), undefined], [unsnappable(99), new Set([1])]] as const) {
    const calls: number[][] = [];
    const request: typeof fetch = async input => {
      const ids = indexes(input);
      calls.push(ids);
      return calls.length === 1 ? error : table(ids);
    };
    const matrix = await tripAdvisorRoadTable(points, request, 2000, false, options);
    assert.deepEqual(calls, [[0, 1, 2, 3, 4, 5], [0, 1, 2, 3, 4, 5]]);
    assert.deepEqual(matrix?.[1]?.[0], [10, 10]);
  }
});
