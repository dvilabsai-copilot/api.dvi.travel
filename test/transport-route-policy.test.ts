import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateTransportRoutePolicy as validate } from '../src/modules/itineraries/transport-route-policy';
const cities: Record<string, string> = { 'Chennai': 'chennai', 'Airport': 'chennai', 'Marina': 'chennai', 'Pondicherry': 'puducherry', 'Puducherry': 'puducherry' };
const city = async (name: string) => cities[name] || '';
const route = (a: string, b: string) => ({ location_name: a, next_visiting_location: b });
test('Tour and legacy mode do not call city resolver', async () => {
  const fail = async () => { throw new Error('must not call'); };
  assert.equal(await validate('outstation', '', '', [], fail), null);
  assert.equal(await validate(undefined, '', '', [], fail), null);
});
test('Local accepts same-city locations and via stops', async () => {
  assert.equal(await validate('local','Airport','Chennai',[{...route('Airport','Chennai'), via_routes:[{itinerary_via_location_name:'Marina'}]}],city),null);
});
test('Local rejects intercity booking', async () => {
  assert.match((await validate('local','Chennai','Pondicherry',[route('Chennai','Pondicherry')],city))!,/same city/);
});
test('Local rejects cross-city intermediate route', async () => {
  assert.match((await validate('local','Chennai','Chennai',[route('Chennai','Pondicherry'),route('Pondicherry','Chennai')],city))!,/route cities/);
});
test('Local rejects cross-city and unknown via stops', async () => {
  for (const via of ['Pondicherry','Unknown']) assert.match((await validate('local','Chennai','Chennai',[{...route('Chennai','Chennai'),via_route:via}],city))!,/via stops/);
});
test('One Way accepts a single intercity route in either direction', async () => {
  assert.equal(await validate('transfer','Chennai','Pondicherry',[route('Chennai','Pondicherry')],city),null);
  assert.equal(await validate('transfer','Pondicherry','Chennai',[route('Pondicherry','Chennai')],city),null);
});
test('One Way rejects same city aliases and extra legs', async () => {
  assert.match((await validate('transfer','Pondicherry','Puducherry',[route('Pondicherry','Puducherry')],city))!,/different cities/);
  assert.match((await validate('transfer','Chennai','Pondicherry',[route('Chennai','Pondicherry'),route('Pondicherry','Chennai')],city))!,/exactly one/);
});
test('Explicit modes reject unverifiable cities, empty routes and standby', async () => {
  assert.match((await validate('local','Unknown','Unknown',[route('Unknown','Unknown')],city))!,/verified/);
  assert.match((await validate('local','Chennai','Chennai',[],city))!,/at least one/);
  assert.match((await validate('local','Chennai','Chennai',[{...route('Chennai','Chennai'),vehicle_usage:'STANDBY'}],city))!,/active vehicle/);
});

test('One Way rejects direct booking with via stops', async () => {
  assert.match((await validate('transfer','Chennai','Pondicherry',[{...route('Chennai','Pondicherry'),via_routes:[{itinerary_via_location_name:'Marina'}]}],city))!,/direct route/);
});
