import assert from 'node:assert/strict';
import test from 'node:test';
import { planFlexibleRouteLunch } from '../src/modules/itineraries/engines/helpers/timeline-flexible-lunch';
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
