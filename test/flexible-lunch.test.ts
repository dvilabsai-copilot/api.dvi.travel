import assert from 'node:assert/strict';
import test from 'node:test';
import { fitLunchBeforeOpening, planFlexibleRouteLunch } from '../src/modules/itineraries/engines/helpers/timeline-flexible-lunch';
import { LUNCH_LABEL } from '../src/modules/itineraries/engines/helpers/timeline-lunch-policy';
import { TimeConverter } from '../src/modules/itineraries/engines/helpers/time-converter';
import type { HotspotDetailRow } from '../src/modules/itineraries/engines/helpers/types';
import { lunchAtVenue, savedLunchVenue } from '../src/modules/itineraries/services/en-route-lunch';
import type { RoadLeg } from '../src/modules/itineraries/services/trip-advisor-road';

const restaurant = savedLunchVenue('Lunch at Temple City Keeladi')!;
const points = new Map([
  [53, { lat: 9.863714, lon: 78.186139 }],
  [651, { lat: 9.257972, lon: 79.221272 }],
]);
const matrix: RoadLeg[][] = [
  [[0, 0], [3, 1.3], [153, 157.4]],
  [[3, 1.3], [0, 0], [157, 163.3]],
  [[153, 157.4], [157, 163.3], [0, 0]],
];
const time = (row: HotspotDetailRow) => TimeConverter.toTimeString(row.hotspot_start_time);
function rows(): HotspotDetailRow[] {
  const entry = (item_type: number, start: string, end: string, details: Partial<HotspotDetailRow> = {}): HotspotDetailRow => ({
    itinerary_plan_ID: 1, itinerary_route_ID: 2, hotspot_order: 0, item_type, hotspot_start_time: start,
    hotspot_end_time: end, hotspot_traveling_time: '00:00:00', createdby: 1, status: 1, deleted: 0, ...details,
  });
  return [
    entry(4, '11:24:00', '12:24:00', { hotspot_ID: 53 }),
    entry(3, '12:24:00', '13:00:00', { allow_break_hours: 1 }),
    entry(3, '13:00:00', '13:45:00', { allow_break_hours: 1, via_location_name: LUNCH_LABEL }),
    entry(3, '13:45:00', '17:17:00', { hotspot_ID: 651, hotspot_traveling_time: '02:33:00', hotspot_travelling_distance: '157.40' }),
    entry(4, '17:17:00', '18:02:00', { hotspot_ID: 651 }),
    entry(3, '18:02:00', '18:22:00', { hotspot_ID: 40, hotspot_travelling_distance: '6.60' }),
    entry(4, '18:22:00', '18:37:00', { hotspot_ID: 40 }),
    entry(5, '18:37:00', '19:24:00', { hotspot_travelling_distance: '12.10' }),
    entry(6, '19:24:00', '19:24:00'),
  ];
}
const options = {
  point: (id: number) => points.get(id) ?? null,
  canAdvance: () => true,
  distanceLimit: 450,
  roadTable: async () => matrix,
};

function openingWait() {
  const template = rows()[0];
  const saved = (item_type: number, start: string, end: string, extra: Partial<HotspotDetailRow> = {}) => ({
    ...template, item_type, hotspot_ID: 0, hotspot_start_time: start, hotspot_end_time: end, ...extra,
  });
  const drive = saved(3, '12:36:00', '12:59:00', { hotspot_ID: 934, hotspot_travelling_distance: '8.80' });
  const arrivalWait = saved(3, '12:59:00', '13:00:00', { allow_break_hours: 1 });
  const lunch = saved(3, '13:00:00', '13:45:00', { allow_break_hours: 1, via_location_name: LUNCH_LABEL });
  const reopeningWait = saved(3, '13:45:00', '16:00:00', { allow_break_hours: 1 });
  const visit = saved(4, '16:00:00', '17:30:00', { hotspot_ID: 934 });
  return { drive, arrivalWait, lunch, reopeningWait, visit, timeline: [visit, drive, arrivalWait, lunch, reopeningWait] };
}

test('absorbs the wait before lunch while keeping the opening and every travel row unchanged', () => {
  const saved = openingWait();
  const updated = fitLunchBeforeOpening(saved.timeline, (id, arrived, start, end) =>
    id === 934 && arrived === 779 * 60 && start === 960 * 60 && end === 1050 * 60);
  assert(updated);
  assert.deepEqual(updated.lunch, { start: 779, end: 824 });
  assert.equal(updated.rows.length, 4);
  assert.equal(updated.rows[0], saved.visit);
  assert.equal(updated.rows[1], saved.drive);
  assert.equal(time(updated.rows[2]), '12:59:00');
  assert.equal(TimeConverter.toTimeString(updated.rows[2].hotspot_end_time), '13:44:00');
  assert.equal(time(updated.rows[3]), '13:44:00');
  assert.equal(TimeConverter.toTimeString(updated.rows[3].hotspot_end_time), '16:00:00');
  assert.equal(TimeConverter.toTimeString(updated.rows[3].hotspot_traveling_time), '02:16:00');
  assert.equal(time(saved.lunch), '13:00:00');
  assert.equal(fitLunchBeforeOpening(updated.rows, () => true), undefined);
});

test('keeps the existing lunch if the opening or adjacent waits cannot be verified', () => {
  const saved = openingWait();
  assert.equal(fitLunchBeforeOpening(saved.timeline, () => false), undefined);
  assert.equal(fitLunchBeforeOpening(saved.timeline.map(row => row === saved.reopeningWait
    ? { ...row, hotspot_end_time: '15:55:00' } : row), () => true), undefined);
  assert.equal(fitLunchBeforeOpening(rows(), () => true), undefined);
});

test('moves the idle lunch into a 45-minute measured stop and retains every visit duration', async () => {
  const before = rows();
  const after = await planFlexibleRouteLunch(before, options);
  assert(after);
  assert.equal(time(after.find(row => row.via_location_name === restaurant.name)!), '12:24:00');
  const lunch = after.find(row => row.via_location_name === LUNCH_LABEL)!;
  assert.equal(time(lunch), '12:34:00');
  assert.equal(TimeConverter.toTimeString(lunch.hotspot_end_time), '13:19:00');
  assert.equal(after.filter(row => row.via_location_name === LUNCH_LABEL).length, 1);
  assert.equal(time(after.find(row => row.item_type === 4 && row.hotspot_ID === 40)!), '18:01:00');
  assert.equal(time(after.at(-1)!), '19:03:00');
  assert.equal(time(before.at(-1)!), '19:24:00');
});

test('retains the baseline when either road leg is missing, the distance limit fails or a stop is protected', async () => {
  for (const overrides of [
    { roadTable: async () => [[matrix[0][0], null, matrix[0][2]], matrix[1], matrix[2]] },
    { distanceLimit: 179 },
    { canAdvance: (id: number) => id !== 40 },
  ]) {
    assert.equal(await planFlexibleRouteLunch(rows(), { ...options, ...overrides }), undefined);
  }
  const locked = rows();
  locked.find(row => row.item_type === 4 && row.hotspot_ID === 40)!.hotspot_plan_own_way = 1;
  assert.equal(await planFlexibleRouteLunch(locked, options), undefined);
});

test('allows exactly 45 minutes inside the configured window and preserves the saved break on reload', () => {
  assert.deepEqual(lunchAtVenue({ deadline: 960 }, 814), { start: 814, end: 859 });
  assert.equal(lunchAtVenue({ deadline: 960 }, 856), null);
  const saved = { deadline: 960, lunchTime: { start: 754, end: 799 } };
  assert.deepEqual(lunchAtVenue(saved, 750), saved.lunchTime);
  assert.equal(lunchAtVenue(saved, 755), null);
});
