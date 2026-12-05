import assert from 'node:assert/strict';
import test from 'node:test';
import { assertManualHotspotsPreserved, loadBasicInfoHotspotSnapshot, manualHotspotKeys } from '../src/modules/itineraries/utils/vehicle-usage-hotspot-preservation.util';

const visit = (route: number, hotspot: number, manual: number, extra = {}) => ({
  itinerary_plan_ID: 81, itinerary_route_ID: route, hotspot_ID: hotspot,
  hotspot_plan_own_way: manual, item_type: 4, deleted: 0, status: 1, ...extra,
});
function fixture() {
  // Day 2 (route 20) switches to STANDBY; days 1 and 3 remain ACTIVE.
  let rows = [visit(10, 101, 0), visit(10, 102, 1), visit(20, 201, 1),
    visit(30, 301, 1), visit(30, 302, 0), visit(30, 303, 1, { deleted: 1 }),
    visit(30, 304, 1, { status: 0 }), visit(30, 305, 1, { itinerary_plan_ID: 82 })];
  const matches = (row: any, where: any): boolean => Object.entries(where).every(([key, value]: [string, any]) => {
    if (key === 'OR') return value.some((clause: any) => matches(row, clause));
    if (value && typeof value === 'object') {
      if ('not' in value) return row[key] !== value.not;
      if ('in' in value) return value.in.includes(row[key]);
      throw new Error('Unexpected query operator');
    }
    return row[key] === value;
  });
  const tx = { dvi_itinerary_route_hotspot_details: {
    findMany: async ({where}: any) => rows.filter(row => matches(row, where)).map(row => ({...row})),
  }} as any;
  // Simulates the destructive rebuild boundary, which receives the real snapshot
  // and excludes STANDBY visits. The production engine itself is not mocked as tested.
  const rebuild = (snapshot: typeof rows, omit?: number) => {
    rows = rows.filter(row => row.itinerary_plan_ID !== 81 || row.deleted !== 0)
      .concat(snapshot.filter(row => row.itinerary_route_ID !== 20 && row.hotspot_ID !== omit));
  };
  return {tx, rebuild};
}

test('No Vehicle on Day 2 retains manual stops on both other Active days at rebuild/readback', async () => {
  const {tx, rebuild} = fixture();
  const active = [10, 30];
  const snapshot = await loadBasicInfoHotspotSnapshot(tx, 81, active);
  const keys = manualHotspotKeys(snapshot, active);
  assert.deepEqual(keys, ['10:102', '30:301']);
  assert.equal(snapshot.some(row => row.hotspot_ID === 201), false);
  rebuild(snapshot);
  await assertManualHotspotsPreserved(tx, 81, active, keys);
  const persisted = await loadBasicInfoHotspotSnapshot(tx, 81, active);
  assert.deepEqual(manualHotspotKeys(persisted, active), keys);
  assert.deepEqual(persisted.map(row => row.hotspot_ID), [101, 102, 301, 302]);
});

test('save readback rejects a lost manual stop instead of silently accepting it', async () => {
  const {tx, rebuild} = fixture();
  const active = [10, 30];
  const snapshot = await loadBasicInfoHotspotSnapshot(tx, 81, active);
  const keys = manualHotspotKeys(snapshot, active);
  rebuild(snapshot, 301);
  await assert.rejects(() => assertManualHotspotsPreserved(tx, 81, active, keys), /Manual sightseeing.*30:301/);
});

test('legacy full route rebuild still snapshots generated active visits only', async () => {
  const {tx} = fixture();
  const snapshot = await loadBasicInfoHotspotSnapshot(tx, 81, []);
  assert.deepEqual(snapshot.map(row => row.hotspot_ID), [101, 302]);
});
