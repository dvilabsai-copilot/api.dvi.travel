import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';

const origin = 'http://127.0.0.1:4185';
const wire = async (path, body, identity) => {
  const start = performance.now();
  const response = await fetch(origin + path, { headers: { 'content-type': 'application/json',
    ...(identity && { 'x-elastic-fixture-actor': identity }) },
    ...(body !== undefined && { method: 'POST', body: JSON.stringify(body) }) });
  return { status: response.status, data: await response.json(), millis: Math.round(performance.now() - start) };
};
const accepted = (reply, expected = 201) => {
  assert.equal(reply.status, expected, JSON.stringify(reply.data));
  return reply.data;
};
async function seed(query = '') {
  const fixture = accepted(await wire('/fixture/seed' + query, {}), 200);
  const base = '/api/v1/itineraries/' + fixture.plan;
  const path = route => base + '/routes/' + route + '/smart-add/';
  return { ...fixture, path, base, state: async () => accepted(await wire('/fixture/state?plan=' + fixture.plan), 200) };
}
const open = async (fixture, route = fixture.routes[0], mode = 'stay', body = {}) => accepted(await wire(path(fixture, route, 'open'), { mode, ...body }));
const path = (fixture, route, name) => fixture.path(route) + 'elastic/' + name;
const edit = (fixture, draft, actions, mutationId = randomUUID(), identity, route = fixture.routes[0]) =>
  wire(path(fixture, route, 'drafts/' + draft.id + '/events'), { expectedVersion: draft.version, mutationId, actions }, identity);
const preview = async (fixture, draft, more = {}, route = fixture.routes[0]) =>
  wire(path(fixture, route, 'drafts/' + draft.id + '/preview'),
    { mode: 'day', version: draft.version, stateHash: draft.stateHash, ...more });
const review = async (fixture, draft, preview, route = fixture.routes[0], option) => {
  const selected = option ?? preview.options.find(item => item.included.length === draft.requests.length && item.status !== 'provisional');
  assert.ok(selected, JSON.stringify(preview.reasons));
  return wire(path(fixture, route, 'options/' + selected.optionId + '/review'),
    { draftId: draft.id, previewId: preview.previewId, version: draft.version, stateHash: draft.stateHash });
};

test('Classic Smart Add reviews all A/B/C selections, saves once and restores the exact prior rows', async () => {
  const fixture = await seed();
  const route = fixture.routes[0];
  const base = fixture.path(route);
  const before = (await fixture.state()).rows;
  const suggestions = accepted(await wire(base + 'suggestions', { targetCount: 4, maxCandidates: 8 }));
  const [a,b,c] = suggestions.candidates.map(candidate => candidate.id);
  assert.ok(a && b && c);
  let version = 0;
  let review;
  let chosen;
  for (const ids of [[a],[b],[c],[a,b],[a,c],[b,c],[a,b,c]]) {
    const result = accepted(await wire(base + 'preview', {
      sessionId: suggestions.sessionId, selectedHotspotIds: ids, requestVersion: ++version,
    }));
    if (result.feasible) {
      assert.ok(result.reviewId);
      review = result;
      chosen = ids;
    } else {
      assert.ok(result.conflicts.length > 0);
      assert.equal(result.reviewId, undefined);
    }
  }
  assert.ok(review);
  assert.deepEqual((await fixture.state()).rows, before);
  const endpoint = base + 'reviews/' + review.reviewId + '/confirm';
  const applied = accepted(await wire(endpoint, { confirmed: true }));
  const saved = (await fixture.state()).rows;
  assert.ok(chosen.every(id => saved.timeline.some(row =>
    row.itinerary_route_ID === route && row.item_type === 4 && row.hotspot_ID === id)));
  const again = accepted(await wire(endpoint, { confirmed: true }));
  assert.equal(again.id, applied.id);
  assert.equal(again.duplicate, true);
  accepted(await wire(base + 'applications/' + applied.id + '/undo', { confirmed: true }));
  assert.deepEqual((await fixture.state()).rows, before);
});

test('Smart Stay V2 compares a multi-day stay, requires exact consent and restores the prior rows', async () => {
  const fixture = await seed();
  const route = fixture.routes[0];
  const base = fixture.path(route);
  const before = (await fixture.state()).rows;
  const stay = accepted(await wire(base + 'stay/suggestions', { mode: 'stay', limit: 50 }));
  assert.ok(stay.beforeDays.length > 1);
  const wanted = stay.candidates.filter(c => c.requestable).slice(0, 2).map(c => c.id);
  assert.equal(wanted.length, 2);
  const input = { mode: 'stay', sessionId: stay.sessionId, requestVersion: 1,
    requestedIds: wanted, allowMoves: false, release: [], earlier: false };
  const options = accepted(await wire(base + 'stay/options', input));
  const choice = options.options.find(option => option.status === 'trial' && option.included.length === wanted.length);
  assert.ok(choice);
  const ticket = accepted(await wire(base + 'stay/options/' + choice.optionId + '/review', {
    sessionId: stay.sessionId, requestVersion: input.requestVersion,
  }));
  assert.ok(ticket.consent);
  assert.deepEqual((await fixture.state()).rows, before);
  const confirm = base + 'reviews/' + ticket.reviewId + '/confirm';
  assert.equal((await wire(confirm, { confirmed: true })).status, 409);
  const applied = accepted(await wire(confirm, { confirmed: true, consent: ticket.consent }));
  assert.notDeepEqual((await fixture.state()).rows, before);
  accepted(await wire(base + 'applications/' + applied.id + '/undo', { confirmed: true }));
  assert.deepEqual((await fixture.state()).rows, before);
});

test('quick pick checks the full catalogue without writing the itinerary or changing the draft', async () => {
  const fixture = await seed();
  const route = fixture.routes[0];
  const before = await fixture.state();
  const shown = await open(fixture, route, 'day', { limit: 1 });
  const { draft } = shown;
  const endpoint = path(fixture, route, 'drafts/' + draft.id + '/quick-pick');
  const input = { count: 5, mode: 'day', version: draft.version, stateHash: draft.stateHash };
  const result = accepted(await wire(endpoint, input));
  assert.equal(result.venueIds.length, 5);
  assert.ok(result.venueIds.some(id => !shown.catalogue.some(item => item.id === id)));
  assert.deepEqual((await open(fixture, route, 'day')).draft, draft);
  assert.deepEqual((await fixture.state()).rows, before.rows);
  assert.equal((await wire(endpoint, input, 'other')).status, 404);
  assert.equal((await wire(endpoint, { ...input, count: 6 })).status, 400);
  const filtered = accepted(await wire(endpoint, { ...input, search: 'No matching fixture name' }));
  assert.deepEqual(filtered.venueIds, []);
  const selected = accepted(await edit(fixture, draft, result.venueIds.map(venueId => ({ type: 'add', venueId }))));
  const comparison = accepted(await preview(fixture, selected));
  assert.deepEqual(comparison.comparisonCards.map(card => card.kind), ['CURRENT_HOURS', 'CHANGE_TIME', 'EXTRA_NIGHT']);
  assert.ok(comparison.options.some(option => option.included.length === 5 && !option.removed.length));
});

test('T14 T18 · exact vehicle mileage, timing, tariff freshness, atomic save and Undo', async () => {
  const fixture = await seed('?conditional=true&priced=true');
  const route = fixture.routes[1];
  const baseline = await fixture.state();
  const editor = (await open(fixture, route, 'day')).draft;
  const draft = accepted(await edit(fixture, editor, [{ type: 'add', venueId: fixture.places[12] },
    { type: 'add', venueId: fixture.places[13] }], undefined, undefined, route));
  const quote = async () => accepted(await review(fixture, draft, accepted(await preview(fixture, draft, {}, route)), route));
  const stale = await quote();
  assert.equal(stale.price.vehicleBefore, 3300);
  assert.ok(stale.price.vehicleAfter > stale.price.vehicleBefore);
  assert.ok(stale.required.some(approval => approval.type === 'PRICE'));
  assert.equal((await wire(path(fixture, route, 'reviews/' + stale.reviewId + '/confirm'), consent(stale), 'impersonated')).status, 403);
  await wire('/fixture/mutate?kind=tariff&plan=' + fixture.plan, {});
  assert.equal((await confirm(fixture, stale, consent(stale), route)).status, 409);
  assert.deepEqual((await fixture.state()).fleet, baseline.fleet);
  const exact = await quote();
  assert.equal(exact.price.vehicleAfter - stale.price.vehicleAfter, 125);
  const body = consent(exact);
  const fail = enabled => wire('/fixture/fail-save?enabled=' + enabled + '&plan=' + fixture.plan, {});
  await fail(true);
  try {
    assert.equal((await confirm(fixture, exact, body, route)).status, 500);
    const unchanged = await fixture.state();
    assert.deepEqual(unchanged.fleet, baseline.fleet);
    assert.deepEqual(unchanged.rows, baseline.rows);
  } finally {
    await fail(false);
  }
  const applied = accepted(await confirm(fixture, exact, body, route));
  assert.deepEqual(accepted(await confirm(fixture, exact, body, route)), { id: applied.id, duplicate: true });
  const saved = await fixture.state();
  const day = saved.fleet.vehicleDays.find(row => row.itinerary_route_id === route);
  const previousDay = baseline.fleet.vehicleDays.find(row => row.itinerary_route_id === route);
  const [vendor] = saved.fleet.vendors;
  assert.equal(day.vehicle_rental_charges, 1125);
  assert.equal(day.total_pickup_km, previousDay.total_pickup_km);
  assert.equal(day.total_pickup_duration, previousDay.total_pickup_duration);
  assert.ok(Number(day.total_travelled_km) > Number(previousDay.total_travelled_km));
  assert.ok(day.before_6_am_charges_for_driver > 0 && day.before_6_am_charges_for_vehicle > 0);
  assert.ok(vendor.total_extra_kms_charge > 0);
  assert.equal(vendor.vehicle_grand_total, exact.price.vehicleAfter);
  assert.deepEqual(saved.fleet.vehicleDays.filter(row => row.itinerary_route_id !== route),
    baseline.fleet.vehicleDays.filter(row => row.itinerary_route_id !== route));
  accepted(await wire(fixture.path(route) + 'applications/' + applied.id + '/undo', { confirmed: true }));
  const restored = await fixture.state();
  assert.deepEqual(restored.fleet, baseline.fleet);
  assert.deepEqual(restored.rows, baseline.rows);
  console.log(JSON.stringify({ vehicleBefore: exact.price.vehicleBefore, vehicleAfter: exact.price.vehicleAfter,
    km: day.total_travelled_km, extraMileage: vendor.total_extra_kms_charge, earlyDriver: day.before_6_am_charges_for_driver,
    earlyVehicle: day.before_6_am_charges_for_vehicle }));
});

test('T23 · legacy draft refusal does not hide verified retiming, and exact approval and Undo still apply', async () => {
  const fixture = await seed('?legacy=eligible');
  const [route, nextDay] = fixture.routes;
  const [museum, temple] = [fixture.places[0], fixture.places[12]];
  const original = await fixture.state();
  const originalDraft = (await open(fixture)).draft;
  let draft = accepted(await edit(fixture, originalDraft, [{ type: 'add', venueId: temple }]));
  const stayPreview = async () => accepted(await preview(fixture, draft, { mode: 'stay' }));
  const first = await stayPreview();
  const choice = first.options[0];
  assert.equal(choice.status, 'needs_consent');
  assert.deepEqual(choice.included, [temple]);
  assert.deepEqual(choice.days.map(day => day.routeId), [route]);
  assert.deepEqual(choice.days[0].stops.filter(stop => stop.id !== null).map(stop => stop.id), [temple, museum]);
  assert.equal(choice.legacyRetiming.oldStart, 9 * 60 + 14);
  assert.ok(choice.legacyRetiming.start > choice.legacyRetiming.oldStart);
  assert.equal(choice.legacyRetiming.end - choice.legacyRetiming.start, 25);
  const rejectedReview = accepted(await review(fixture, draft, first));
  const { routeId, rowId } = choice.legacyRetiming;
  const refuse = { type: 'decline-retiming', routeId, rowId, declined: true };
  draft = accepted(await edit(fixture, draft, [refuse]));
  assert.deepEqual(draft.requests.map(item => item.venueId), [temple]);
  draft = (await open(fixture)).draft;
  assert.deepEqual(draft.declinedRetimings, [{ routeId, rowId }]);
  const reopened = await stayPreview();
  assert.equal(reopened.options[0].status, 'needs_consent');
  assert.deepEqual(reopened.options[0].included, [temple]);
  assert.deepEqual(reopened.options[0].legacyRetiming, choice.legacyRetiming);
  assert.equal((await confirm(fixture, rejectedReview, consent(rejectedReview))).status, 409);
  const exact = accepted(await review(fixture, draft, reopened));
  assert.deepEqual((await fixture.state()).rows, original.rows);
  assert.ok(exact.maps[0].legs.length > 1);
  const required = exact.required.find(item => item.type === 'RETIME_LEGACY');
  assert.deepEqual(required, { type: 'RETIME_LEGACY', routeId, rowId, start: exact.legacyRetiming.start, end: exact.legacyRetiming.end });
  for (const approvals of [exact.required.filter(item => item !== required),
    exact.required.map(item => item === required ? { ...item, start: item.start + 1 } : item)]) {
    assert.equal((await confirm(fixture, exact, { ...consent(exact), approvals })).status, 409);
  }
  assert.deepEqual((await fixture.state()).rows, original.rows);
  const applied = accepted(await confirm(fixture, exact, consent(exact)));
  try {
    const saved = await fixture.state();
    const decisions = saved.learn.selected;
    assert.match(decisions.find(item => item.id === museum).reason, /explicit approval/);
    assert.equal(decisions.find(item => item.id === museum).source, 'unknown');
    assert.equal(decisions.find(item => item.id === temple).source, 'elastic-manual');
    assert.deepEqual(saved.rows.timeline.filter(row => row.itinerary_route_ID === nextDay),
      original.rows.timeline.filter(row => row.itinerary_route_ID === nextDay));
  } finally {
    assert.equal(accepted(await wire(fixture.path(route) + 'applications/' + applied.id + '/undo', { confirmed: true })).state, 'rolled-back');
  }
  const restored = await fixture.state();
  assert.deepEqual(restored.rows, original.rows);
  assert.deepEqual(restored.learn.selected, original.learn.selected);
});

test('five manual requests show the measured three-stop alternative with named omissions, consent and Undo', async () => {
  const fixture = await seed('?legacy=alternatives');
  const [route] = fixture.routes;
  const original = await fixture.state();
  const selected = fixture.places.slice(12, 17);
  const editor = (await open(fixture, route, 'day')).draft;
  const draft = accepted(await edit(fixture, editor, selected.map(venueId => ({ type: 'add', venueId }))));
  const measured = accepted(await preview(fixture, draft, { alternatives: true }));
  const choice = measured.options.find(option => option.legacyRetiming && option.included.length === 3 &&
    option.status === 'needs_consent' && option.omitted.every(id => selected.slice(3).includes(id)));
  assert.ok(choice, JSON.stringify(measured.options.map(option => [option.included, option.omitted, option.status])));
  assert.deepEqual(choice.omitted, selected.slice(3));
  assert.ok(choice.omissionReasons.every(item => item.reason.includes('240 min')));
  const exact = accepted(await review(fixture, draft, measured, route, choice));
  assert.deepEqual(exact.omissionReasons, choice.omissionReasons);
  assert.ok(exact.maps[0].legs.length > 1);
  for (const approval of exact.required.filter(item => ['OMIT', 'RETIME_LEGACY'].includes(item.type))) {
    assert.equal((await confirm(fixture, exact, { ...consent(exact), approvals: exact.required.filter(item => item !== approval) })).status, 409);
  }
  assert.deepEqual((await fixture.state()).rows, original.rows);
  const applied = accepted(await confirm(fixture, exact, consent(exact)));
  try {
    const state = await fixture.state();
    assert.ok(choice.included.every(id => state.learn.selected.some(item => item.id === id)));
    assert.ok(choice.omitted.every(id => state.learn.rejected.some(item => item.id === id && item.reason.includes('explicit approval'))));
  } finally {
    assert.equal(accepted(await wire(fixture.path(route) + 'applications/' + applied.id + '/undo', { confirmed: true })).state, 'rolled-back');
  }
  assert.deepEqual((await fixture.state()).rows, original.rows);
});

test('T23 · an explicit visit lock cannot be overridden by the legacy approval flow', async () => {
  const fixture = await seed('?legacy=locked');
  const original = await fixture.state();
  const draft = accepted(await edit(fixture, (await open(fixture)).draft, [{ type: 'add', venueId: fixture.places[12] }]));
  assert.ok(accepted(await preview(fixture, draft)).options.every(option => !option.legacyRetiming));
  assert.deepEqual((await fixture.state()).rows, original.rows);
});

test('T14 · changed road evidence and saved visit invalidate independent review receipts', async () => {
  const fixture = await seed();
  const original = (await open(fixture)).draft;
  const draft = accepted(await edit(fixture, original, [{ type: 'add', venueId: fixture.places[8] }]));
  const quote = async () => accepted(await review(fixture, draft, accepted(await preview(fixture, draft))));
  const first = await quote();
  await wire('/fixture/roads?missing=true', {});
  try {
    assert.equal((await confirm(fixture, first, consent(first))).status, 409);
  } finally {
    await wire('/fixture/roads?missing=false', {});
  }
  const second = await quote();
  await wire('/fixture/mutate?kind=hours&plan=' + fixture.plan, {});
  assert.equal((await confirm(fixture, second, consent(second))).status, 409);
  const third = await quote();
  await wire('/fixture/mutate?kind=saved&plan=' + fixture.plan, {});
  const mutated = await fixture.state();
  assert.equal((await confirm(fixture, third, consent(third))).status, 409);
  assert.deepEqual((await fixture.state()).rows, mutated.rows);
});

test('T06 T18 · measured cross-day move preserves a legacy visit and reprices both days; Undo works with AI off', async () => {
  const fixture = await seed('?conditional=true&cross=true&priced=true');
  const before = await fixture.state();
  const editor = (await open(fixture)).draft;
  const day2 = fixture.routes[1];
  const [peerA, peerB] = fixture.places.slice(9,11);
  const rankingDraft = accepted(await edit(fixture, editor, [
    { type: 'add', venueId: peerA }, { type: 'add', venueId: peerB },
    { type: 'preference', value: 'less-driving' },
  ], undefined, undefined, day2));
  const ranking = accepted(await preview(fixture, rankingDraft, {}, day2));
  assert.ok(ranking.options.length > 1);
  await wire('/fixture/ai?mode=shadow', {});
  try {
    accepted(await wire(path(fixture, day2, 'drafts/' + rankingDraft.id + '/recommend'), {
      previewId: ranking.previewId, version: rankingDraft.version, stateHash: rankingDraft.stateHash,
    }));
  } finally {
    await wire('/fixture/ai?mode=off', {});
  }
  const billed = (await fixture.state()).usage;
  assert.equal(billed[0]?.known_nano_usd, '425000');
  const draft = accepted(await edit(fixture, rankingDraft, [
    { type: 'remove', venueId: peerA }, { type: 'remove', venueId: peerB },
    { type: 'add', venueId: fixture.places[12] },
    { type: 'preference', value: 'neutral' },
  ]));
  const selection = accepted(await preview(fixture, draft, { mode: 'stay', alternatives: true }));
  const movable = selection.options.find(item => item.status !== 'provisional' && item.included.includes(fixture.places[12]) &&
    item.removed.length === 0 && item.moves.some(move => move.fromRouteId === fixture.routes[0] && move.toRouteId === fixture.routes[1]));
  assert.ok(movable, JSON.stringify(selection));
  assert.ok(movable.moves.every(move => move.venueId !== fixture.places[0]));
  const exact = accepted(await review(fixture, draft, selection, fixture.routes[0], movable));
  assert.ok(fixture.routes.slice(0, 2).every(route => exact.maps.some(map => map.routeId === route && map.legs.length > 0)));
  assert.ok(exact.required.some(approval => approval.type === 'MOVE'));
  const applied = accepted(await confirm(fixture, exact, consent(exact)));
  const after = await fixture.state();
  const legacy = after.rows.timeline.find(row => row.hotspot_ID === fixture.places[0] && row.item_type === 4);
  assert.equal(legacy.itinerary_route_ID, fixture.routes[0]);
  assert.equal(legacy.selection_source, 'legacy-manual');
  const moved = after.rows.timeline.find(row => row.hotspot_ID === movable.moves[0].venueId && row.item_type === 4);
  assert.equal(moved.itinerary_route_ID, fixture.routes[1]);
  assert.match(moved.selection_reason, /mov/i);
  for (const route of fixture.routes.slice(0, 2)) {
    assert.notDeepEqual(after.fleet.vehicleDays.find(row => row.itinerary_route_id === route),
      before.fleet.vehicleDays.find(row => row.itinerary_route_id === route));
  }
  accepted(await wire('/fixture/ai?mode=off', {}), 200);
  accepted(await wire(fixture.path(fixture.routes[0]) + 'applications/' + applied.id + '/undo', { confirmed: true }));
  const restored = await fixture.state();
  assert.deepEqual(restored.fleet, before.fleet);
  assert.deepEqual(restored.rows, before.rows);
  assert.deepEqual(restored.usage, billed);
});

test('T16 · mocked malformed, timed-out and stale paid recommendations retain verified rules', async () => {
  const fixture = await seed();
  const editor = (await open(fixture)).draft;
  let draft = accepted(await edit(fixture, editor, [
    { type: 'add', venueId: fixture.places[8] }, { type: 'add', venueId: fixture.places[9] },
    { type: 'preference', value: 'less-driving' },
  ]));
  const before = await fixture.state();
  const ai = fault => wire('/fixture/ai?mode=assist&fault=' + fault, {});
  const recommend = rules => wire(path(fixture, fixture.routes[0], 'drafts/' + draft.id + '/recommend'),
    { previewId: rules.previewId, version: draft.version, stateHash: draft.stateHash });
  const rulesOnly = (results, rules) => {
    assert.equal(results.previewId, rules.previewId);
    assert.equal(results.recommendedOptionId, rules.recommendedOptionId);
    assert.equal(results.source, 'rules');
  };
  try {
    for (const fault of ['unknown', 'partial', 'evidence', 'timeout']) {
      await ai(fault);
      const rules = accepted(await preview(fixture, draft));
      assert.ok(rules.options.length > 1);
      rulesOnly(accepted(await recommend(rules)), rules);
      if (fault === 'unknown') {
        const repeated = accepted(await preview(fixture, draft));
        rulesOnly(accepted(await recommend(repeated)), repeated);
        assert.equal((await fixture.state()).usage.length, 1);
      }
      const preference = draft.preference === 'less-driving' ? 'less-waiting' : 'less-driving';
      draft = accepted(await edit(fixture, draft, [{ type: 'preference', value: preference }]));
    }
    await ai('pause');
    const rules = accepted(await preview(fixture, draft));
    const pending = recommend(rules);
    try {
      const deadline = Date.now() + 3000;
      while (!accepted(await wire('/fixture/ai-gate'), 200).waiting) {
        assert.ok(Date.now() < deadline, 'The recommendation never reached the mock provider.');
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      accepted(await edit(fixture, draft, [{ type: 'preference', value: 'neutral' }]));
    } finally {
      await wire('/fixture/ai-gate', {});
    }
    const reply = await pending;
    if (reply.status === 201) rulesOnly(accepted(reply), rules);
    else assert.equal(reply.status, 409, JSON.stringify(reply.data));
    const after = await fixture.state();
    assert.deepEqual(after.rows, before.rows);
    assert.deepEqual(after.usage.map(row => row.outcome).sort(), ['invalid', 'invalid', 'invalid', 'stale', 'timeout']);
    assert.ok(after.usage.every(row => row.adopted === false));
    assert.ok(after.usage.filter(row => row.outcome !== 'timeout').every(row => row.known_nano_usd === '425000'));
  } finally {
    await wire('/fixture/ai?mode=off', {});
  }
});

test('T09 · clearing displaced visits restores the original automatic priorities and reselecting advances FIFO', async () => {
  const fixture = await seed('?fifo=true');
  const route = fixture.routes[0];
  const before = await fixture.state();
  const opened = (await open(fixture, route, 'day')).draft;
  const [a, b] = fixture.places.slice(8,10);
  const draft = accepted(await edit(fixture, opened, [{ type: 'add', venueId: a }, { type: 'add', venueId: b }]));
  const proposal = accepted(await preview(fixture, draft));
  assert.equal(proposal.options[0].removed.length, 2);
  const first = accepted(await review(fixture, draft, proposal));
  accepted(await confirm(fixture, first, consent(first)));
  const active = (await open(fixture, route, 'day')).draft;
  const highestSequence = Math.max(...active.requests.map(item => item.sequence));
  const cleared = accepted(await edit(fixture, active, [{ type: 'remove', venueId: b }, { type: 'remove', venueId: a }]));
  const restoredPreview = accepted(await preview(fixture, cleared));
  const restoration = accepted(await review(fixture, cleared, restoredPreview));
  accepted(await confirm(fixture, restoration, consent(restoration)));
  const state = await fixture.state();
  const ids = rows => rows.timeline.filter(row => row.itinerary_route_ID === route && row.item_type === 4).map(row => row.hotspot_ID).sort();
  assert.deepEqual(ids(state.rows), ids(before.rows));
  assert.ok(state.learn.selected.filter(item => /Restored from/.test(item.reason)).length >= 2);
  const resumed = (await open(fixture, route, 'day')).draft;
  const reselected = accepted(await edit(fixture, resumed, [{ type: 'add', venueId: a }]));
  assert.ok(reselected.requests[0].sequence > highestSequence);
  assert.equal(accepted(await preview(fixture, reselected)).options[0].removed.length, 1);
  assert.deepEqual(ids((await fixture.state()).rows), ids(before.rows));
});
const consent = ticket => ({
  mutationId: randomUUID(), confirmed: true, fingerprint: ticket.fingerprint, version: ticket.version, approvals: ticket.required,
});
const confirm = (fixture, ticket, body, route = fixture.routes[0]) =>
  wire(path(fixture, route, 'reviews/' + ticket.reviewId + '/confirm'), body);

test('reverses a saved multi-stop Smart Add replacement after reopening, with an exact review and Undo', async () => {
  const fixture = await seed('?fifo=true&replacement=true');
  const route = fixture.routes[0];
  const incumbent = fixture.places[8];
  const original = await fixture.state();
  let draft = accepted(await edit(fixture, (await open(fixture, route, 'day')).draft, [{ type: 'add', venueId: incumbent }]));
  let offered = accepted(await preview(fixture, draft, { deeper: true }));
  const first = offered.options.find(item => item.status !== 'provisional' && item.included.includes(incumbent) && item.removed.length >= 2);
  assert.ok(first, JSON.stringify(offered));
  let ticket = accepted(await review(fixture, draft, offered, route, first));
  const applied = accepted(await confirm(fixture, ticket, consent(ticket)));
  const replaced = await fixture.state();
  const latest = (await open(fixture, route, 'day')).draft;
  const [requested, ...siblings] = first.removed.map(stop => stop.venueId);
  accepted(await wire(path(fixture, route, 'drafts/' + latest.id + '/discard'),
    { expectedVersion: latest.version, mutationId: randomUUID() }));
  draft = accepted(await edit(fixture, (await open(fixture, route, 'day')).draft, [{ type: 'add', venueId: requested }]));
  offered = accepted(await preview(fixture, draft, { deeper: true }));
  const reversal = offered.options.find(item => item.status !== 'provisional' && item.evidenceCodes.includes('REPLACEMENT_HISTORY'));
  assert.ok(reversal, JSON.stringify(offered));
  assert.deepEqual(reversal.removed.map(stop => stop.venueId), [incumbent]);
  assert.deepEqual(reversal.included, [requested]);
  assert.deepEqual([...reversal.restored].sort((a, b) => a - b), siblings.sort((a, b) => a - b));
  assert.deepEqual((await fixture.state()).rows, replaced.rows);
  ticket = accepted(await review(fixture, draft, offered, route, reversal));
  assert.ok(ticket.maps[0].legs.length);
  const restored = accepted(await confirm(fixture, ticket, consent(ticket)));
  assert.equal(accepted(await wire(fixture.path(route) + 'applications/' + restored.id + '/undo', { confirmed: true })).state, 'rolled-back');
  const ids = state => state.rows.timeline.filter(row => row.item_type === 4 && row.itinerary_route_ID === route)
    .map(row => row.hotspot_ID).sort((a, b) => a - b);
  assert.deepEqual(ids(await fixture.state()), ids(replaced));
  assert.notDeepEqual(ids(replaced), ids(original));
  assert.ok(applied.id);
});

test('T01 T02 T15 T20 · canonical draft open, pagination, correct counts, concurrent version and authorization', async () => {
  const fixture = await seed();
  const initial = await open(fixture);
  const fromOtherDay = await open(fixture, fixture.routes[1], 'stay', { limit: 2 });
  const single = await open(fixture, fixture.routes[0], 'day');
  assert.equal(initial.counts.remaining, 12);
  assert.equal(single.counts.remaining, 12);
  assert.equal(initial.draft.id, fromOtherDay.draft.id);
  assert.equal(initial.draft.id, single.draft.id);
  assert.equal(fromOtherDay.paging.total, 12);
  assert.equal(fromOtherDay.catalogue.length, 2);
  const page = await open(fixture, fixture.routes[1], 'stay', { limit: 2, offset: 2 });
  assert.ok(page.catalogue.every(item => !fromOtherDay.catalogue.some(first => first.id === item.id)));
  const mutationId = randomUUID(), a = [{ type: 'add', venueId: fixture.places[9] }];
  const [result, again] = await Promise.all([edit(fixture, initial.draft, a, mutationId), edit(fixture, initial.draft, a, mutationId)]);
  assert.deepEqual(accepted(result), accepted(again));
  const competing = await edit(fixture, initial.draft, [{ type: 'add', venueId: fixture.places[8] }]);
  assert.equal(competing.status, 409);
  const current = (await open(fixture)).draft;
  assert.equal(current.version, 1);
  assert.equal(current.requests[0].venueId, fixture.places[9]);
  assert.equal((await edit(fixture, current, a, randomUUID(), 'other')).status, 404);
  assert.equal((await edit(fixture, current, a, randomUUID(), 'impersonated')).status, 403);
  const denied = await wire(path(fixture, fixture.routes[0], 'usage'), undefined, 'agent');
  assert.equal(denied.status, 403);
  assert.equal(accepted(await wire(path(fixture, fixture.routes[0], 'usage')), 200).family.knownNanoUsd, '0');
});

test('assigned hotspots only appear in matching searches and remain unavailable in either scope', async () => {
  const fixture = await seed();
  const route = fixture.routes[0];
  const assignedId = fixture.places[4];
  const before = await fixture.state();
  for (const mode of ['day', 'stay']) {
    const initial = await open(fixture, route, mode);
    assert.equal(initial.paging.total, 12);
    assert.ok(initial.catalogue.some(venue => venue.id === fixture.places[8] && venue.requestable));
    assert.ok(!initial.catalogue.some(venue => venue.id === assignedId));

    const matches = await open(fixture, route, mode, { search: '  stop 05  ', limit: 1 });
    assert.equal(matches.paging.total, 1);
    assert.deepEqual(matches.counts, initial.counts);
    const [assigned] = matches.catalogue;
    assert.equal(assigned?.id, assignedId);
    assert.equal(assigned.requestable, false);
    assert.ok(assigned.availability.length);
    for (const slot of assigned.availability) {
      assert.equal(slot.requestable, false);
      assert.equal(slot.reason, 'Already reserved or scheduled on another day.');
    }
    assert.equal((await open(fixture, route, mode, { search: 'no matching hotspot' })).paging.total, 0);
    const cleared = await open(fixture, route, mode, { search: '   ' });
    assert.deepEqual(cleared.catalogue, initial.catalogue);
    assert.deepEqual(cleared.draft, initial.draft);
    assert.ok(!(await open(fixture, route, mode, { search: 'stop 01' })).catalogue.length);
  }
  assert.deepEqual((await fixture.state()).rows, before.rows);
});

test('T14 T15 T18 · stale review, exact charges, failed transaction, idempotent save and Undo with V3 disabled', async () => {
  const fixture = await seed();
  const baseline = await fixture.state();
  const start = (await open(fixture)).draft;
  let draft = accepted(await edit(fixture, start, [{ type: 'add', venueId: fixture.places[8] }]));
  let selection = accepted(await preview(fixture, draft));
  const stale = accepted(await review(fixture, draft, selection));
  draft = accepted(await edit(fixture, draft, [{ type: 'add', venueId: fixture.places[9] }]));
  assert.equal((await confirm(fixture, stale, consent(stale))).status, 409);
  assert.deepEqual((await fixture.state()).rows, baseline.rows);
  const previewResponse = await preview(fixture, draft);
  selection = accepted(previewResponse);
  const reviewResponse = await review(fixture, draft, selection);
  const exact = accepted(reviewResponse);
  assert.equal(exact.maps.length, 1);
  assert.equal(exact.maps[0].legs.length, exact.days[0].stops.length);
  assert.equal(exact.required.filter(item => item.type === 'PRICE').length, 1);
  assert.ok(exact.price.entryAfter > exact.price.entryBefore);
  assert.equal((await confirm(fixture, exact, { ...consent(exact), approvals: [] })).status, 409);
  const body = consent(exact);
  await wire('/fixture/fail-save?enabled=true&plan=' + fixture.plan, {});
  try {
    assert.equal((await confirm(fixture, exact, body)).status, 500);
    assert.deepEqual((await fixture.state()).rows, baseline.rows);
  } finally {
    await wire('/fixture/fail-save?enabled=false&plan=' + fixture.plan, {});
  }
  const applied = await confirm(fixture, exact, body);
  const id = accepted(applied).id;
  const recovered = accepted(await confirm(fixture, exact, body));
  assert.deepEqual(recovered, { id, duplicate: true });
  const saved = await fixture.state();
  const manual = saved.rows.timeline.filter(row => row.selection_source === 'elastic-manual');
  assert.equal(manual.length, 2);
  assert.ok(manual.every(visit => visit.selection_reason && visit.selection_evidence));
  for (const visit of manual) {
    const learn = saved.learn.selected.find(item => item.id === visit.hotspot_ID);
    assert.ok(learn?.reason.includes('The requested visit fits'));
  }
  assert.ok(saved.learn.rejected.some(item => item.reasonCode === 'NOT_REQUESTED' && item.reason));
  assert.equal(saved.rows.timeline.filter(row => row.itinerary_route_ID === fixture.routes[1]).length,
    baseline.rows.timeline.filter(row => row.itinerary_route_ID === fixture.routes[1]).length);
  await wire('/fixture/flag?enabled=false', {});
  try {
    const undo = await wire(fixture.path(fixture.routes[0]) + 'applications/' + id + '/undo', { confirmed: true });
    assert.equal(accepted(undo).state, 'rolled-back');
    assert.deepEqual((await fixture.state()).rows, baseline.rows);
  } finally {
    await wire('/fixture/flag?enabled=true', {});
  }
  const snapshot = (await open(fixture)).draft;
  assert.deepEqual(snapshot.requests.map(item => item.venueId), [fixture.places[8], fixture.places[9]]);
  console.log(JSON.stringify({ previewMs: previewResponse.millis, reviewMs: reviewResponse.millis, confirmMs: applied.millis, maps: exact.maps.length, legs: exact.maps[0].legs.length }));
});

test('T12 · missing road data is explicit and blocks destructive fallback', async () => {
  const fixture = await seed();
  const openDraft = (await open(fixture)).draft;
  const draft = accepted(await edit(fixture, openDraft, [{ type: 'add', venueId: fixture.places[8] }]));
  await wire('/fixture/roads?missing=true', {});
  try {
    const result = accepted(await preview(fixture, draft, { alternatives: true }));
    assert.equal(result.coverage, 'missing_data');
    assert.equal(result.options.length, 0);
    assert.ok(result.reasons.every(row => row.code === 'MISSING_DATA'));
  } finally {
    await wire('/fixture/roads?missing=false', {});
  }
});

test('T02 T19 · date gap bounds the canonical stay and an expired preview never invalidates durable intent', async () => {
  const fixture = await seed('?gap=true');
  const first = (await open(fixture)).draft;
  const second = (await open(fixture, fixture.routes[1])).draft;
  const third = (await open(fixture, fixture.routes[2])).draft;
  assert.equal(first.id, second.id);
  assert.notEqual(first.id, third.id);
  const selected = accepted(await edit(fixture, first, [{ type: 'add', venueId: fixture.places[12] }]));
  const checked = accepted(await preview(fixture, selected));
  accepted(await wire('/fixture/expire?plan=' + fixture.plan, {}), 200);
  assert.equal((await review(fixture, selected, checked)).status, 409);
  const resumed = (await open(fixture)).draft;
  assert.equal(resumed.stateHash, selected.stateHash);
  const replacement = accepted(await preview(fixture, resumed));
  assert.notEqual(replacement.previewId, checked.previewId);
  const ticket = accepted(await review(fixture, resumed, replacement));
  const revision = accepted(await wire('/fixture/revision?plan=' + fixture.plan, {}), 200);
  const prefix = '/api/v1/itineraries/' + revision.plan + '/routes/' + revision.routes[0] + '/smart-add/elastic/';
  assert.equal((await wire(prefix + 'open', { mode: 'stay', resumeId: resumed.id })).status, 404);
  assert.equal((await wire(prefix + 'reviews/' + ticket.reviewId + '/confirm', consent(ticket))).status, 404);
  const newDraft = accepted(await wire(prefix + 'open', { mode: 'stay' })).draft;
  assert.deepEqual(newDraft.requests, []);
  assert.equal((await open(fixture)).draft.stateHash, selected.stateHash);
});

test('T03 T04 T05 T09 · hotel day needs both boundaries, refusal is read-only, clear restores prior timing', async () => {
  const fixture = await seed('?conditional=true');
  const route = fixture.routes[1];
  const original = await fixture.state();
  assert.equal((await open(fixture, route)).counts.remaining, 8);
  const editor = await open(fixture, route, 'day');
  assert.deepEqual(editor.beforeDays[0].protectedBy, []);
  const a = fixture.places[12], b = fixture.places[13];
  let current = accepted(await edit(fixture, editor.draft, [{ type: 'add', venueId: a }], undefined, undefined, route));
  const early = accepted(await preview(fixture, current, {}, route));
  const earlyOption = early.options.find(item => item.included.length === 1);
  assert.deepEqual(earlyOption?.timeChanges.flatMap(change => change.required), ['EARLY_START']);
  current = accepted(await edit(fixture, current, [{ type: 'add', venueId: b }], undefined, undefined, route));
  let proposal = accepted(await preview(fixture, current, {}, route));
  assert.deepEqual(proposal.options[0]?.timeChanges.flatMap(change => change.required), ['EARLY_START', 'LATE_RETURN']);
  current = accepted(await edit(fixture, current, [{ type: 'decline', routeId: route, boundary: 'LATE_RETURN', declined: true }],
    undefined, undefined, route));
  const declined = accepted(await preview(fixture, current, { alternatives: true }, route));
  assert.ok(declined.options.every(item => item.included.length < 2));
  assert.deepEqual((await fixture.state()).rows, original.rows);
  current = accepted(await edit(fixture, current, [{ type: 'decline', routeId: route, boundary: 'LATE_RETURN', declined: false }],
    undefined, undefined, route));
  proposal = accepted(await preview(fixture, current, {}, route));
  const exact = accepted(await review(fixture, current, proposal, route));
  const applied = accepted(await confirm(fixture, exact, consent(exact), route));
  const saved = await fixture.state();
  assert.ok(saved.approvals.some(item => item.application_id === applied.id && item.status === 'active'));
  const resumed = (await open(fixture, route, 'day')).draft;
  current = accepted(await edit(fixture, resumed, [{ type: 'remove', venueId: a }, { type: 'remove', venueId: b }],
    undefined, undefined, route));
  const restore = accepted(await preview(fixture, current, {}, route));
  assert.ok(restore.options[0]?.timeChanges.some(change => change.newStart === 540 && change.newCutoff === 1080));
  const exactRestore = accepted(await review(fixture, current, restore, route));
  const restored = accepted(await confirm(fixture, exactRestore, consent(exactRestore), route));
  assert.ok(restored.id > applied.id);
  assert.ok((await fixture.state()).rows.timeline.every(row => row.hotspot_ID !== a && row.hotspot_ID !== b));
  await wire(fixture.path(route) + 'applications/' + restored.id + '/undo', { confirmed: true });
  assert.deepEqual((await open(fixture, route, 'day')).draft.requests.map(item => item.venueId), [a,b]);
});

test('T17 T21 · mocked ranking can choose a verified equal-priority route and shadow preserves the rules result', async () => {
  const fixture = await seed();
  const editor = (await open(fixture)).draft;
  const draft = accepted(await edit(fixture, editor, [
    { type: 'add', venueId: fixture.places[8] }, { type: 'add', venueId: fixture.places[9] },
    { type: 'preference', value: 'less-driving' },
  ]));
  const before = await fixture.state();
  const rules = accepted(await preview(fixture, draft));
  assert.ok(rules.options.length > 1);
  const body = { previewId: rules.previewId, version: draft.version, stateHash: draft.stateHash };
  const recommend = () => wire(path(fixture, fixture.routes[0], 'drafts/' + draft.id + '/recommend'), body);
  const ai = (mode) => wire('/fixture/ai?mode=' + mode, {});
  try {
    accepted(await ai('shadow'), 200);
    const shadow = accepted(await recommend());
    assert.equal(shadow.previewId, rules.previewId);
    assert.equal(shadow.recommendedOptionId, rules.recommendedOptionId);
    accepted(await ai('assist'), 200);
    const recommendation = accepted(await recommend());
    assert.equal(recommendation.source, 'ai_ranked');
    assert.notEqual(recommendation.recommendedOptionId, rules.recommendedOptionId);
    assert.ok(rules.options.some(item => item.optionId === recommendation.recommendedOptionId));
    const reused = accepted(await recommend());
    assert.equal(reused.source, 'cached');
    const usage = accepted(await wire(path(fixture, fixture.routes[0], 'usage')), 200);
    assert.equal(usage.revision.attempts, 2);
    assert.equal(usage.revision.localReuses, 1);
    assert.equal(usage.revision.knownNanoUsd, '850000');
    const earlier = accepted(await edit(fixture, draft, [{ type: 'preference', value: 'earlier-return' }]));
    const earlierRules = accepted(await preview(fixture, earlier));
    assert.ok(earlierRules.options.length > 1);
    const earlierRecommendation = accepted(await wire(path(fixture, fixture.routes[0], 'drafts/' + draft.id + '/recommend'), {
      previewId: earlierRules.previewId, version: earlier.version, stateHash: earlier.stateHash,
    }));
    assert.equal(earlierRecommendation.recommendedOptionId, earlierRules.recommendedOptionId);
    assert.notEqual(earlierRecommendation.recommendedOptionId, recommendation.recommendedOptionId);
    assert.equal(accepted(await wire(path(fixture, fixture.routes[0], 'usage')), 200).revision.attempts, 3);
    assert.deepEqual((await fixture.state()).rows, before.rows);
  } finally {
    await ai('off');
  }
});

test('T22 · five new requests coexist with an earlier confirmed visit and a genuinely empty draft', async () => {
  const fixture = await seed();
  const first = (await open(fixture)).draft;
  const savedVisit = fixture.places[8];
  const initial = accepted(await edit(fixture, first, [{ type: 'add', venueId: savedVisit }]));
  const firstOption = accepted(await preview(fixture, initial));
  const firstReview = accepted(await review(fixture, initial, firstOption));
  const applied = accepted(await confirm(fixture, firstReview, consent(firstReview)));
  const resumed = (await open(fixture)).draft;
  assert.deepEqual(resumed.confirmed, [savedVisit]);
  const next = accepted(await edit(fixture, resumed, fixture.places.slice(9,14).map(venueId => ({ type: 'add', venueId }))));
  assert.equal(next.requests.length, 6);
  const tooMany = await edit(fixture, next, [{ type: 'add', venueId: fixture.places[14] }]);
  assert.equal(tooMany.status, 400);
  const cleared = accepted(await edit(fixture, next, next.requests.map(({ venueId }) => ({ type: 'remove', venueId }))));
  assert.deepEqual(cleared.requests, []);
  const result = accepted(await preview(fixture, cleared));
  assert.ok(result.options.some(option => option.removed.some(item => item.venueId === savedVisit)));
  accepted(await wire(path(fixture, fixture.routes[0], 'drafts/' + cleared.id + '/discard'), {
    expectedVersion: cleared.version, mutationId: randomUUID(),
  }));
  const recovered = (await open(fixture)).draft;
  assert.deepEqual(recovered.requests, resumed.requests);
  assert.deepEqual(recovered.confirmed, [savedVisit]);
  const restored = await wire(fixture.path(fixture.routes[0]) + 'applications/' + applied.id + '/undo', { confirmed: true });
  assert.equal(accepted(restored).state, 'rolled-back');
});

test('T25 T27 T34 · placement and order are separate from FIFO, saved map is read-only and prior review expires', async () => {
  const fixture = await seed();
  const other = await seed();
  const before = await fixture.state();
  const initial = (await open(fixture)).draft;
  const [a,b] = fixture.places.slice(8);
  const draft = accepted(await edit(fixture,initial,[a,b].map(venueId => ({type:'add',venueId}))));
  const initialPreview = accepted(await preview(fixture,draft));
  const ticket = accepted(await review(fixture,draft,initialPreview));
  assert.equal((await preview(other,draft)).status,404);
  assert.equal((await edit(fixture,draft,[{type:'order',ids:[a,a]}])).status,400);
  assert.equal((await edit(fixture,draft,[{type:'place',venueId:a,routeId:other.routes[0]}])).status,400);
  const changed = accepted(await edit(fixture,draft,[{type:'place',venueId:a,routeId:fixture.routes[0]},{type:'order',ids:[b,a]}]));
  assert.deepEqual(changed.requests,draft.requests);
  assert.equal((await confirm(fixture,ticket,consent(ticket))).status,409);
  const result = accepted(await preview(fixture,changed));
  const full = result.options.filter(o=>!o.omitted.length);
  assert.ok(full.length);
  for (const option of full) {
    const day = option.days[0];
    assert.deepEqual(day.stops.map(s=>s.venueId).filter(id=>[a,b].includes(id)),[b,a]);
    assert.equal(day.visitMinutes,150);
    assert.equal(day.date,'2099-02-01');
    assert.ok(day.stops.every(s=>Number.isFinite(s.roadMinutes)));
  }
  const map = accepted(await wire(path(fixture,fixture.routes[0],'saved-map')),200);
  assert.equal(map.roads.length,map.stops.length-1);
  assert.deepEqual((await fixture.state()).rows,before.rows);
});

test('T27 T29 · a later hotel departure requires exact consent and cannot change an arrival day', async () => {
  const fixture = await seed('?conditional=true');
  const route = fixture.routes[1];
  const original = await fixture.state();
  const editor = await open(fixture, route, 'day');
  const start = 570;
  const hours = { type: 'hours', routeId: route, start, cutoff: null };
  assert.ok(editor.beforeDays[0].bounds.latestStart >= start);
  const arrival = await open(fixture, fixture.routes[0], 'day');
  assert.equal((await edit(fixture, arrival.draft, [{...hours, routeId: fixture.routes[0]}])).status, 400);
  const current = accepted(await edit(fixture, editor.draft, [{type: 'add', venueId: fixture.places[14]}, hours],
    undefined, undefined, route));
  const proposal = accepted(await preview(fixture, current, {}, route));
  const exact = accepted(await review(fixture, current, proposal, route));
  assert.equal(exact.days[0].start, start);
  assert.deepEqual(exact.required.filter(a => a.type === 'LATE_START'), [{ type: 'LATE_START', routeId: route, value: start }]);
  assert.equal((await confirm(fixture, exact, { ...consent(exact), approvals: exact.required.filter(a => a.type !== 'LATE_START') }, route)).status, 409);
  assert.deepEqual((await fixture.state()).rows, original.rows);
  const applied = accepted(await confirm(fixture, exact, consent(exact), route));
  assert.equal((await open(fixture, route, 'day')).beforeDays[0].start, start);
  accepted(await wire(fixture.path(route) + 'applications/' + applied.id + '/undo', { confirmed: true }));
  assert.equal((await open(fixture, route, 'day')).beforeDays[0].start, 540);
});
