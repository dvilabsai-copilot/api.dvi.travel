import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { PrismaService } from '../../src/prisma.service';
import { checkNight, undoNight, type NightPlanner } from '../../src/modules/itineraries/services/elastic-night';

const url = new URL(process.env.DATABASE_URL ?? '');
assert.equal(url.host, '127.0.0.1:33389');
assert.equal(url.pathname, '/elastic_v3_qa');
const api = 'http://127.0.0.1:4185';
const db = new PrismaService();
const time = (minutes: number) => new Date(Date.UTC(1970, 0, 1, 0, minutes));
const date = (day: number) => new Date(Date.UTC(2099, 1, day));

test('T30 T31 · checked extra date, rate change, rollback, publish exactly once, reverse without losing history', async () => {
  const fixture = await (await fetch(api + '/fixture/seed', { method: 'POST' })).json();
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
  assert.match((await unavailable.json()).reason, /room rates/);
  const expiresAt = new Date(Date.now() + 600000).toISOString();
  let inventory = 'sold out',
    rate = 500,
    fail = false,
    mapFailure = false,
    mapReads = 0;
  process.env.ITINERARY_ELASTIC_EXTRA_NIGHT_ENABLED = 'true';
  // Controlled full-quote adapter. Real revision services, transactions and row checks.
  const planner: NightPlanner = {
    async evaluate() {
      if (inventory !== 'available') return { reason: inventory };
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
        const end = 540 + count * 60;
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
      const total = (1000 + rate).toFixed(2);
      return {
        complete: (pricing) => ({
        offer: {
          days,
          nights: 2,
          from: '2099-02-01',
          oldEnd: '2099-02-02',
          newEnd: '2099-02-03',
          before: '1000.00',
          currency: 'INR',
          after: pricing.total,
          delta: rate.toFixed(2),
          expiresAt,
        },
        evidence: {
          rooms: inventory,
          rates: String(rate),
          driverRest: 'verified',
          vehicles: 'own',
          bookings: 'none',
          transfers: 'none',
          laterDays: 'none',
          openings: 'fixture',
          roads: 'fixture',
        },
        }),
        frozen: { overallCost: '1000.00', costBreakdown: { vehicle: 1000 }, hotels: [] },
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
              route_start_time: time(540),
              route_end_time: time(1080),
            },
          });
          return { total, searchId: 'local-' + child.planId };
        },
      };
    },
  };
  const evaluate = () => checkNight(db, planner, scope, request);
  for (inventory of ['sold out', 'missing price', 'locked transfer'])
    assert.deepEqual(await evaluate(), { reason: inventory });
  inventory = 'available';
  const result = await evaluate();
  assert.ok('fingerprint' in result);
  assert.equal(result.maps?.length, 1);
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
  };
  const apply = () => checkNight(db, planner, scope, consent);
  rate++;
  await assert.rejects(apply, /changed/);
  rate--;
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
  const [receipt, duplicate] = await Promise.all([apply(), apply()]);
  assert.ok('child' in receipt);
  assert.deepEqual(receipt, duplicate);
  assert.equal(mapReads, 2);
  const revisions = await history();
  assert.equal(revisions.length, 2);
  assert.ok(revisions[0].superseded_at);
  assert.equal(revisions[1].status, 'READY');
  assert.equal(revisions[1].overall_cost?.toString(), '1500');
  await undoNight(db, scope, receipt.operationId, receipt.child);
  const undone = await history();
  assert.equal(undone[0].superseded_at, null);
  assert.ok(undone[1].superseded_at);
}).finally(() => db.$disconnect());
