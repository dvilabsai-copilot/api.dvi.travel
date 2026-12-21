import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { PrismaService } from '../../src/prisma.service';
import { NightHotelRouteConflict, applyNightEdit, checkNight, readNightUndo, undoNight, type NightPlanner } from '../../src/modules/itineraries/services/elastic-night';
import { readSelection } from '../../src/modules/itineraries/services/hotspot-selection-evidence';

const url = new URL(process.env.DATABASE_URL ?? '');
assert.equal(url.hostname, '127.0.0.1');
assert.equal(url.port, process.env.ELASTIC_QA_DB_PORT || '33389');
assert.equal(url.pathname, '/elastic_v3_qa');
const api = 'http://127.0.0.1:4185';
const db = new PrismaService();
const time = (minutes: number) => new Date(Date.UTC(1970, 0, 1, 0, minutes));
const date = (day: number) => new Date(Date.UTC(2099, 1, day));

after(() => db.$disconnect());

for (const withHotels of [false, true]) test(
  `T30 T31 · route-only preview, Edit, publish once and Undo (${withHotels ? 'hotels' : 'transport only'})`, async () => {
  const fixture = await (await fetch(api + '/fixture/seed', { method: 'POST' })).json();
  await Promise.all(fixture.routes.map((routeId: number, index: number) =>
    db.dvi_itinerary_route_details.update({ where: { itinerary_route_ID: routeId }, data: { no_of_days: index + 1 } })));
  if (withHotels) await db.dvi_itinerary_plan_details.update({
    where: { itinerary_plan_ID: fixture.plan }, data: { itinerary_preference: 3 },
  });
  const scope = { actor: 321, costs: true, planId: fixture.plan, routeId: fixture.routes[0] };
  const prefix =
    api + '/api/v1/itineraries/' + fixture.plan + '/routes/' + fixture.routes[0] + '/smart-add/elastic/';
  const { draft } = await (
    await fetch(prefix + 'open', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
  ).json();
  const request = { draftId: draft.id, stateHash: draft.stateHash, version: draft.version };
  const unavailable = await fetch(prefix + 'night', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
  });
  assert.equal(unavailable.status, 201);
  assert.match((await unavailable.json()).reason, /added driving day/);

  let routeIssue = 'locked transfer',
    routeShift = 0,
    fail = false,
    allHotelGroupsFail = false,
    mapFailure = false,
    mapReads = 0;
  process.env.ITINERARY_ELASTIC_EXTRA_NIGHT_ENABLED = 'true';
  const triedHotelGroups: Array<number | null> = [];
  // Controlled full-quote adapter. Real revision services, transactions and row checks.
  const planner: NightPlanner = {
    async evaluate(_tx, _scope, _draft, expiry) {
      if (routeIssue) return { reason: routeIssue };
      const days = [1, 2, 3].map((day) => {
        const count = day === 3 ? 0 : 4;
        const stops = Array.from({ length: count }, (_, i) => ({
          id: fixture.places[(day - 1) * 4 + i],
          name: 'Visit ' + i,
          kind: 'visit',
          departPrevious: 540 + i * 60,
          arrive: 555 + i * 60,
          start: 555 + i * 60,
          end: 580 + i * 60,
          km: 1,
          roadMinutes: 15,
        }));
        const end = 540 + count * 60 + routeShift;
        stops.push({
          id: null,
          name: 'Hotel',
          kind: 'end',
          departPrevious: end,
          arrive: end + 15,
          start: end + 15,
          end: end + 15,
          km: 1,
          roadMinutes: 15,
        });
        return {
          day,
          routeId: fixture.routes[day - 1] ?? 0,
          date: date(day).toISOString().slice(0, 10),
          start: 540,
          cutoff: 1080,
          target: 1060,
          arrival: end + 15,
          waiting: 0,
          previousKm: null,
          previousMinutes: null,
          roadKm: count + 1,
          roadMinutes: (count + 1) * 15,
          stops,
        };
      });
      return {
        unchangedDays: 1,
        offer: { days, nights: 2, from: '2099-02-01', oldEnd: '2099-02-02', newEnd: '2099-02-03',
          expiresAt: expiry.toISOString(),
          ...(withHotels && { pendingAdmissions: [{ id: fixture.places[4], name: 'Visit 0', date: '2099-02-02' }] }),
        },
        async reconcile(tx, child) {
          const saved = await tx.dvi_itinerary_plan_details.findUniqueOrThrow({ where: { itinerary_plan_ID: child.planId } });
          const group = saved.selected_hotel_group_type;
          triedHotelGroups.push(group);
          if (group === 1) {
            // The rejected group's writes must never leak into the next priced option.
            await tx.dvi_itinerary_plan_details.update({
              where: { itinerary_plan_ID: child.planId }, data: { no_of_nights: 99 },
            });
            throw new NightHotelRouteConflict('The first priced hotel would miss a fixed visit.');
          }
          if (allHotelGroupsFail) throw new NightHotelRouteConflict('The second hotel would miss opening hours.', 2, '2099-02-02');
          assert.equal(saved.no_of_nights, 2);
        },
        async loadMaps() {
          mapReads++;
          const revisions = await db.dvi_itinerary_quote_revision.count({ where: { original_plan_id: fixture.plan } });
          assert.equal(revisions, 0);
          if (mapFailure) throw new Error('Controlled map timeout');
          return [{ date: '2099-02-03', legs: [{
            coordinates: [[76.95, 10.01], [76.96, 10.02]], km: 1, minutes: 15,
          }] }];
        },
        async stage(tx, child) {
          await tx.dvi_itinerary_plan_details.update({
            where: { itinerary_plan_ID: child.planId },
            data: {
              trip_end_date_and_time: date(3),
              no_of_routes: 3,
              no_of_days: 3,
              no_of_nights: 2,
            },
          });
          if (fail) throw new Error('Controlled staging failure');
          const { itinerary_route_ID, ...last } = await tx.dvi_itinerary_route_details.findUniqueOrThrow({
            where: { itinerary_route_ID: child.routeIds.get(fixture.routes[1])! },
          });
          await tx.dvi_itinerary_route_details.create({
            data: {
              ...last,
              itinerary_route_date: date(3),
              no_of_days: 3,
              route_start_time: time(540),
              route_end_time: time(1080),
            },
          });
          return itinerary_route_ID;
        },
      };
    },
  };
  const evaluate = () => checkNight(db, planner, scope, request);
  assert.equal('reason' in await evaluate(), true);
  routeIssue = '';
  const result = await evaluate();
  assert.ok('fingerprint' in result, 'reason' in result ? result.reason : 'Missing preview fingerprint');
  assert.equal(result.maps?.length, 1);
  assert.deepEqual(result.pendingAdmissions, withHotels
    ? [{ id: fixture.places[4], name: 'Visit 0', date: '2099-02-02' }] : undefined);
  assert.ok(result.routePlan);
  assert.equal("after" in result, false);
  mapFailure = true;
  const withoutMap = await evaluate();
  assert.ok('fingerprint' in withoutMap);
  assert.equal(withoutMap.fingerprint, result.fingerprint);
  assert.equal(withoutMap.maps, undefined);
  assert.equal(mapReads, 2);
  const consent = {
    ...request,
    confirmed: true as const,
    fingerprint: result.fingerprint,
    operationId: randomUUID(),
    planId: scope.planId, routeId: scope.routeId, routePlan: result.routePlan,
  };
  let rebuildCount = 0;
  const apply = () => applyNightEdit(db, planner, scope, consent, {
    freeze: async () => ({ overallCost: '1000.00', costBreakdown: { vehicle: 1000 }, hotels: [] }),
    rebuild: async (_child, hotelsRequired) => {
      assert.equal(hotelsRequired, withHotels);
      rebuildCount++;
      return withHotels ? { searchRunId: 'edit-rates', pricedGroups: [1, 2] } : { searchRunId: null };
    },
    price: async (_child, hotelsRequired) => {
      assert.equal(hotelsRequired, withHotels);
      return '1500.00';
    },
  });
  routeShift = 1;
  await assert.rejects(apply, /changed/);
  routeShift = 0;
  const history = () =>
    db.dvi_itinerary_quote_revision.findMany({
      where: { original_plan_id: fixture.plan },
      orderBy: { revision_number: 'asc' },
    });
  assert.equal((await history()).length, 0);
  fail = true;
  await assert.rejects(apply, /Controlled staging failure/);
  assert.equal((await history()).length, 0);
  fail = false;
  if (withHotels) {
    allHotelGroupsFail = true;
    await assert.rejects(apply, (error: any) => {
      const diagnostic = error.getResponse();
      assert.equal(diagnostic.code, 'SMART_ADD_NIGHT_HOTEL_ROUTE');
      assert.deepEqual(diagnostic.details.conflicts.map((item: any) => item.group), [1, 2]);
      assert.equal(diagnostic.details.conflicts[1].day, 2);
      return true;
    });
    const [parent, failed] = await history();
    assert.equal(parent.superseded_at, null);
    assert.equal(failed.status, 'FAILED');
    const logged = await db.dvi_destination_planning_runs.findFirst({
      where: { scope: String(fixture.plan), kind: 'night-failed' }, orderBy: { id: 'desc' },
    });
    assert.ok(logged?.response);
    assert.equal(await readNightUndo(db, failed.plan_id, scope.actor), undefined);
    allHotelGroupsFail = false;
  }
  const receipt = await apply();
  const duplicate = await apply();
  assert.equal(rebuildCount, withHotels ? 2 : 1);
  assert.ok('child' in receipt);
  assert.deepEqual(receipt, duplicate);
  assert.equal(mapReads, 2);
  const revisions = await history();
  assert.equal(revisions.length, 2);
  assert.ok(revisions[0].superseded_at);
  assert.equal(revisions[1].status, 'READY');
  assert.equal(revisions[1].search_run_id, withHotels ? 'edit-rates' : null);
  assert.deepEqual(triedHotelGroups, withHotels ? [1, 2, 1, 2] : [null]);
  assert.equal(revisions[1].overall_cost?.toString(), '1500');
  const admissionIds = async (quote: string) => (await readSelection(db, quote, 2))?.selected
    .filter(stop => stop.admissionPending).map(stop => stop.id);
  assert.deepEqual(await admissionIds(receipt.quote), withHotels ? [fixture.places[4]] : []);
  assert.deepEqual(await readNightUndo(db, receipt.child, scope.actor),
    { planId: scope.planId, routeId: scope.routeId, quote: fixture.quote, receipt });
  assert.equal(await readNightUndo(db, receipt.child, scope.actor + 1), undefined);
  await undoNight(db, scope, receipt.operationId, receipt.child);
  const undone = await history();
  assert.equal(undone[0].superseded_at, null);
  assert.ok(undone[1].superseded_at);
  assert.equal(await readNightUndo(db, receipt.child, scope.actor), undefined);
  assert.deepEqual(await admissionIds(fixture.quote), []);
});
