import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normaliseViaSelectedHotspotIds, hotspotBelongsToSelectedVia, assertSelectedOnlyVisits, groupSavedViaSelectedHotspotIds } from '../src/modules/itineraries/utils/via-selected-hotspot-mode';

test('AUTO mode keeps automatic visits when no hotspots are selected', () => {
  assert.deepEqual(normaliseViaSelectedHotspotIds([]), []);
  assert.doesNotThrow(() => assertSelectedOnlyVisits(1, [], [20, 30]));
});
test('selected-only permits exactly the chosen visits, independent of scheduled order', () => {
  assert.doesNotThrow(() => assertSelectedOnlyVisits(1, [20, 30], [30, 20]));
  assert.throws(() => assertSelectedOnlyVisits(1, [20, 30], [20]), /cannot be saved/);
  assert.throws(() => assertSelectedOnlyVisits(1, [20], [20, 30]), /unselected hotspot/);
});
test('normalises duplicates and rejects invalid master IDs', () => {
  assert.deepEqual(normaliseViaSelectedHotspotIds([20, 20, 30]), [20, 30]);
  assert.throws(() => normaliseViaSelectedHotspotIds([0]));
  assert.throws(() => normaliseViaSelectedHotspotIds(['abc']));
});
test('exactly matches selected Via Route to master From and To associations', () => {
  assert.equal(hotspotBelongsToSelectedVia({hotspot_location:'Other | Mahabalipuram'}, ['Mahabalipuram']),true);
  assert.equal(hotspotBelongsToSelectedVia({hotspot_to_location:'Mahabalipuram'}, ['Mahabalipuram']),true);
  assert.equal(hotspotBelongsToSelectedVia({hotspot_location:'Mamallapuram'}, ['Mahabalipuram']),false);
});

test('selected-only forbids duplicate visit rows', () => {
  assert.throws(() => assertSelectedOnlyVisits(1, [20, 30], [20, 20, 30]), /duplicate visits/);
});
test('restores each saved ID into the first matching Via Route, preserving stale IDs', () => {
  const vias = [{itinerary_via_location_ID: 91, itinerary_via_location_name: 'Mahabalipuram'}, {itinerary_via_location_ID: 92, itinerary_via_location_name: 'Chennai'}];
  const masters = [{hotspot_ID: 15, hotspot_location: 'Mahabalipuram|Chennai'}, {hotspot_ID: 453, hotspot_to_location: 'Chennai'}];
  assert.deepEqual(groupSavedViaSelectedHotspotIds([15,453,999], vias, masters), {'91':[15,999], '92':[453]});
  assert.deepEqual(groupSavedViaSelectedHotspotIds([], vias, masters), {});
});
