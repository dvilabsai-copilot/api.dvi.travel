import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normaliseViaSelectedHotspotIds, hotspotBelongsToSelectedVia, assertSelectedOnlyVisits, normaliseViaHotspotGroups, didViaSelectionChange, removeSelectedVisitFromGroups, reserveExplicitViaVisits, mayAutoScheduleViaHotspot } from '../src/modules/itineraries/utils/via-selected-hotspot-mode';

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
test('add, replace, clear and move Via Route checkboxes all trigger persistence', () => {
  assert.equal(didViaSelectionChange([],{},[15],{'91':[15]}),true);
  assert.equal(didViaSelectionChange([15],{'91':[15]},[453],{'91':[453]}),true);
  assert.equal(didViaSelectionChange([15],{'91':[15]},[],{}),true);
  assert.equal(didViaSelectionChange([15],{'91':[15]},[15],{'92':[15]}),true);
  assert.equal(didViaSelectionChange([15],{'92':[15]},[15],{'92':[15]}),false);
  assert.equal(didViaSelectionChange([],null,[],{}),false);
});
test('groups round-trip even if a hotspot belongs to two Via Routes', () => {
  const vias = [{itinerary_via_location_ID:91,itinerary_via_location_name:'Mahabalipuram'},
    {itinerary_via_location_ID:92,itinerary_via_location_name:'ECR'}];
  assert.deepEqual(normaliseViaHotspotGroups({'92':[15]},vias,[15]),{'92':[15]});
  assert.throws(() => normaliseViaHotspotGroups(undefined,vias,[15]),/Exact checkbox groups/);
  assert.deepEqual(normaliseViaHotspotGroups({},vias,[]),{});
});
test('Day 2 explicit choice is reserved from Day 1 AUTO even if eligible there', () => {
  const reservations = reserveExplicitViaVisits([
    {itinerary_route_ID:10,via_selected_hotspot_ids:[]},
    {itinerary_route_ID:11,via_selected_hotspot_ids:[453]},
  ]);
  assert.equal(mayAutoScheduleViaHotspot(reservations,10,453), false);
  assert.equal(mayAutoScheduleViaHotspot(reservations,11,453), true);
  assert.equal(mayAutoScheduleViaHotspot(reservations,10,15), true);
  assert.throws(() => reserveExplicitViaVisits([
    {itinerary_route_ID:10,via_selected_hotspot_ids:[453]},
    {itinerary_route_ID:11,via_selected_hotspot_ids:[453]},
  ]),/multiple days/);
});
test('deletion of a legacy ambiguous selection does not guess its original Via Route', () => {
  const vias = [{itinerary_via_location_ID:91},{itinerary_via_location_ID:92}];
  assert.deepEqual(removeSelectedVisitFromGroups([15,453], null, 15, vias), {ids:[453],groups:null});
});
test('selected visit deletion removes its per-Via checkbox and day union', () => {
  const vias = [{itinerary_via_location_ID:91,itinerary_via_location_name:'Mahabalipuram'},
    {itinerary_via_location_ID:92,itinerary_via_location_name:'ECR'}];
  assert.deepEqual(removeSelectedVisitFromGroups([15,453], {'91':[453],'92':[15]}, 15, vias),
    {ids:[453],groups:{'91':[453]}});
});

// SCRUM: selected Via visits that cannot fit may be skipped, not replaced.
test('best-effort selected-only accepts a feasible subset or zero visits, never extras or duplicates', () => {
  const requested = [15, 20, 30, 40, 50, 60, 70, 80];
  const before = requested.slice();
  assert.doesNotThrow(() => assertSelectedOnlyVisits(1, requested, [20, 40, 60, 80], { allowMissing: true }));
  assert.doesNotThrow(() => assertSelectedOnlyVisits(1, requested, [], { allowMissing: true }));
  assert.throws(() => assertSelectedOnlyVisits(1, requested, [99], { allowMissing: true }), /unselected hotspot/);
  assert.throws(() => assertSelectedOnlyVisits(1, requested, [20, 20], { allowMissing: true }), /duplicate visits/);
  assert.deepEqual(requested, before);
});
