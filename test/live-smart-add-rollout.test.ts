import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { ItineraryApprovalController } from '../src/modules/itineraries/itinerary-approval.controller';
import { SmartAddController, WholeTripSettingsController } from '../src/modules/itineraries/smart-add.controller';
import { ItineraryApprovalService } from '../src/modules/itineraries/services/itinerary-approval.service';
import { approvalSmartAddEnabled, itineraryApprovalEnabled, liveItineraryOrigin, loadAppliedItineraryDays, manualAiFitEnabled,
  smartAddEnabled, staySmartAddEnabled } from '../src/modules/itineraries/services/itinerary-approval-state';
import { elasticSmartAddEnabled } from '../src/modules/itineraries/services/elastic-draft';
import { WholeTripService } from '../src/modules/itineraries/services/whole-trip.service';

const defaults = {
  BASE_URL: 'https://dvi.travel', NODE_ENV: 'production', LISTEN_HOST: '127.0.0.1',
  ITINERARY_SMART_ADD_ENABLED: 'true', ITINERARY_SMART_STAY_V2_ENABLED: 'true',
  ITINERARY_ELASTIC_SMART_ADD_ENABLED: 'true', ITINERARY_SMART_SWAPS_ENABLED: 'true',
};
function flags(t: TestContext) {
  const saved = Object.entries(defaults).map(([name]) => [name, process.env[name]] as const);
  t.after(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  Object.assign(process.env, defaults);
}

test('production Smart Add opt-in leaves the other approval gates unchanged', t => {
  flags(t);
  assert.equal(liveItineraryOrigin(), true);
  assert.equal(itineraryApprovalEnabled(), false);
  assert.equal(approvalSmartAddEnabled(), false);
  assert.equal(manualAiFitEnabled(), true);
  assert.equal(elasticSmartAddEnabled(), true);
  process.env.ITINERARY_SMART_STAY_V2_ENABLED = 'false';
  assert.equal(smartAddEnabled(), true);
  assert.equal(staySmartAddEnabled(), false);
  assert.equal(elasticSmartAddEnabled(), false);
  process.env.ITINERARY_SMART_STAY_V2_ENABLED = 'true';
  process.env.ITINERARY_ELASTIC_SMART_ADD_ENABLED = 'false';
  assert.equal(staySmartAddEnabled(), true);
  assert.equal(elasticSmartAddEnabled(), false);
  process.env.ITINERARY_ELASTIC_SMART_ADD_ENABLED = 'true';
  process.env.ITINERARY_SMART_SWAPS_ENABLED = 'false';
  assert.equal(elasticSmartAddEnabled(), false);
  process.env.ITINERARY_SMART_ADD_ENABLED = 'false';
  assert.equal(smartAddEnabled(), false);
  assert.equal(staySmartAddEnabled(), false);
});

test('Smart Add accepts exact trusted origins, and keeps local and staging behavior', t => {
  flags(t);
  process.env.BASE_URL = 'https://DVI.TRAVEL:443/';
  assert.equal(smartAddEnabled(), true);
  for (const bad of ['', 'dvi.travel', 'https:/dvi.travel', 'http://dvi.travel',
    'https://dvi.travel.example.com', 'https://dvi.travel@other.test', 'https://abc@dvi.travel',
    'https://dvi.travel:444']) {
    process.env.BASE_URL = bad;
    assert.equal(smartAddEnabled(), false, bad);
  }
  delete process.env.BASE_URL;
  assert.equal(smartAddEnabled(), false);
  process.env.BASE_URL = 'https://staging.dvi.travel';
  assert.equal(approvalSmartAddEnabled(), true);
  assert.equal(elasticSmartAddEnabled(), true);
  process.env.BASE_URL = 'http://127.0.0.1:4185';
  process.env.NODE_ENV = 'development';
  assert.equal(approvalSmartAddEnabled(), true);
  process.env.LISTEN_HOST = '0.0.0.0';
  assert.equal(smartAddEnabled(), false);
});

test('live capability uses the existing permissions and leaves Whole Trip and generic approvals closed', async t => {
  flags(t);
  const user = { userId: 17, roleID: 1 };
  const service = { capability: async () => ({ enabled: true, undo: null }) };
  const access = { assertCanEditPlan: async (plan: number) => {
    if (plan !== 45) throw new ForbiddenException();
  } };
  const trips = new WholeTripService({} as never);
  const controller = new SmartAddController(service as never, access as never, trips);
  assert.deepEqual(await controller.capability({ user }, 45),
    { enabled: true, undo: null, wholeTrip: false, staySmartAddV2: true, elasticSmartAddV3: 3, elasticUsage: true });
  await assert.rejects(controller.capability({ user: { ...user, isImpersonating: true } }, 45), ForbiddenException);
  await assert.rejects(controller.capability({ user: { ...user, roleID: 999 } }, 45), ForbiddenException);
  await assert.rejects(controller.capability({ user }, 46), ForbiddenException);
  await assert.rejects(controller.wholeTrip({ user }, 45, {}), NotFoundException);
  assert.throws(() => new WholeTripSettingsController({} as never).global({ user }), NotFoundException);
  assert.throws(() => new ItineraryApprovalController({} as never).history({ hostname: 'staging.dvi.travel', user }, 'QA'), NotFoundException);
  process.env.ITINERARY_SMART_ADD_ENABLED = 'false';
  assert.deepEqual(await controller.capability({ user }, 45), { enabled: false });
});

test('live Smart Add approval entry points reject generic, wrong-owner and wrong-route records', async t => {
  flags(t);
  let record = { request: { draft: { kind: 'daily', id: 21, day: 1 }, planId: 45 }, snapshot: {}, actor_id: 17 };
  const db = { dvi_destination_planning_runs: { findFirst: async () => record } };
  const service = new ItineraryApprovalService(db as never, {} as never, {} as never, {} as never, {} as never);
  const scope = { planId: 45, routeId: 99 };
  await assert.rejects(service.review('QA', { kind: 'daily', id: 21, day: 1 }, 17), NotFoundException);
  await assert.rejects(service.review('QA', { kind: 'smart-add', id: 21, day: 1, actor: 18, routeId: 99 }, 17), NotFoundException);
  await assert.rejects(service.apply('QA', 1, 17, false, scope), NotFoundException);
  await assert.rejects(service.rollback('QA', 1, 17, scope), NotFoundException);
  record = { ...record, request: { ...record.request, draft: {
    kind: 'smart-add', id: 21, day: 1, actor: 17, routeId: 98,
  } as never } };
  await assert.rejects(service.apply('QA', 1, 17), NotFoundException);
  await assert.rejects(service.apply('QA', 1, 17, false, scope), NotFoundException);
  await assert.rejects(service.rollback('QA', 1, 17, scope), NotFoundException);
});

test('live itinerary details can use saved Smart Add evidence without changing the Learn history filter', async t => {
  flags(t);
  const auto = process.env.ITINERARY_AUTO_OPTIMIZATION_ENABLED;
  delete process.env.ITINERARY_AUTO_OPTIMIZATION_ENABLED;
  t.after(() => {
    if (auto === undefined) delete process.env.ITINERARY_AUTO_OPTIMIZATION_ENABLED;
    else process.env.ITINERARY_AUTO_OPTIMIZATION_ENABLED = auto;
  });
  const row = (id: number, kind: string, routeId: number) => ({ id, kind: 'apply',
    request: { planId: 45, draft: { kind } }, result: { days: [{ routeId, timelineHash: 'verified' }] } });
  const db = { dvi_destination_planning_runs: {
    findMany: async () => [row(3, 'daily', 90), row(2, 'smart-add', 91), row(1, 'manual-fit', 92)],
  } };
  assert.deepEqual([...(await loadAppliedItineraryDays(db as never, 'QA', 45)).keys()], [92]);
  assert.deepEqual([...(await loadAppliedItineraryDays(db as never, 'QA', 45, undefined, true)).keys()], [91, 92]);
});
