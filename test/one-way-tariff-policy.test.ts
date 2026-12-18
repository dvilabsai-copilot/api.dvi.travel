import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateOneWayTariff } from '../src/modules/vendors/one-way-tariff.policy';

const valid = {
  vendor_branch_id: '1', vendor_vehicle_type_id: '2',
  pickup_city_id: '3', drop_city_id: '4',
  valid_from: '2026-12-17', valid_to: '2026-12-31', fixed_fare: '3500.50',
};
test('accepts a directional dated fixed fare', () => {
  const row = validateOneWayTariff(valid);
  assert.equal(row.pickup_city_id, 3);
  assert.equal(row.drop_city_id, 4);
  assert.equal(row.fixed_fare, 3500.50);
  assert.equal(row.valid_from.toISOString(), '2026-12-17T00:00:00.000Z');
});
test('rejects invalid cities, dates, scope and fares', () => {
  for (const change of [
    { drop_city_id: '3' }, { vendor_branch_id: '0' },
    { valid_from: '2026-02-30' }, { valid_to: '2026-12-01' },
    { fixed_fare: '0' }, { fixed_fare: '12.345' }, { fixed_fare: '-1' },
  ]) assert.throws(() => validateOneWayTariff({ ...valid, ...change }));
});
