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
const review = async (fixture, draft, preview, route = fixture.routes[0]) => {
  const selected = preview.options.find(item => item.included.length === draft.requests.length && item.status !== 'provisional');
  assert.ok(selected, JSON.stringify(preview.reasons));
  return wire(path(fixture, route, 'options/' + selected.optionId + '/review'),
    { draftId: draft.id, previewId: preview.previewId, version: draft.version, stateHash: draft.stateHash });
};
const consent = ticket => ({
  mutationId: randomUUID(), confirmed: true, fingerprint: ticket.fingerprint, version: ticket.version, approvals: ticket.required,
});
const confirm = (fixture, ticket, body, route = fixture.routes[0]) =>
  wire(path(fixture, route, 'reviews/' + ticket.reviewId + '/confirm'), body);

test('T01 T02 T15 T20 · canonical draft open, pagination, correct counts, concurrent version and authorization', async () => {
  const fixture = await seed();
  const initial = await open(fixture);
  const fromOtherDay = await open(fixture, fixture.routes[1], 'stay', { limit: 2 });
  const single = await open(fixture, fixture.routes[0], 'day');
  assert.equal(initial.counts.remaining, 12);
  assert.equal(single.counts.remaining, 16);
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
  assert.equal((await review(fixture, resumed, replacement)).status, 201);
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
  const restored = await wire(fixture.path(fixture.routes[0]) + 'applications/' + applied.id + '/undo', { confirmed: true });
  assert.equal(accepted(restored).state, 'rolled-back');
});
