import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import test from 'node:test';
import { ItinerariesController } from '../src/modules/itineraries/itineraries.controller';
import { ItineraryScenarioSourceController } from '../src/modules/itineraries/itinerary-scenario-source.controller';
import { automaticStayScopes, ItineraryAutomaticOptimizationService } from '../src/modules/itineraries/services/itinerary-automatic-optimization.service';
import { itineraryAutomaticOptimizationEnabled } from '../src/modules/itineraries/services/itinerary-approval-state';
import { improvesSavedSightseeing, sightseeingOrderChanged } from '../src/modules/itineraries/services/itinerary-optimization-evidence';

test('a consecutive Bangalore stay has one planning scope, and route edits select that same stay', () => {
  const days = [
    { from: 'Bangalore Airport', to: 'Bangalore' }, { from: 'Bangalore', to: 'Bangalore' },
    { from: 'Bangalore', to: 'Mysore' }, { from: 'Mysore', to: 'Coorg' },
  ];
  assert.deepEqual(automaticStayScopes(days), [[1, 2, 3], [4]]);
  assert.deepEqual(automaticStayScopes(days, 2), [[1, 2, 3]]);
});

test('the automatic flag requires an explicit true value and never derives from database name', async () => {
  const value = process.env.ITINERARY_AUTO_OPTIMIZATION_ENABLED;
  try {
    delete process.env.ITINERARY_AUTO_OPTIMIZATION_ENABLED;
    assert.equal(itineraryAutomaticOptimizationEnabled(), false);
    const optimizer = new ItineraryAutomaticOptimizationService(null as any, null as any, null as any, null as any, null as any, null as any);
    assert.equal(await optimizer.afterSave(1, {userId: 1}, 'save'), undefined);
    process.env.ITINERARY_AUTO_OPTIMIZATION_ENABLED = 'true';
    assert.equal(itineraryAutomaticOptimizationEnabled(), true);
  } finally {
    if (value === undefined) delete process.env.ITINERARY_AUTO_OPTIMIZATION_ENABLED;
    else process.env.ITINERARY_AUTO_OPTIMIZATION_ENABLED = value;
  }
});

test('rebuilding cannot trade an eligible DVi P1 visit for faster driving and a P2', () => {
  const stay = {
    day: { saved: { stops: [{ ref: 'h1', kind: 'visit' }] } },
    roads: { eligible: [{ id: 1, priority: 1 }, { id: 2, priority: 2 }] },
    validation: { saved: { road: { minutes: 40, km: 20 } } },
    proposed: { stops: [{ id: 2, kind: 'visit' }], road: { minutes: 10, km: 5 } },
  } as Parameters<typeof improvesSavedSightseeing>[0][number];
  assert.equal(improvesSavedSightseeing([stay], [2]), false);
  stay.proposed.stops[0].id = 1;
  assert.equal(improvesSavedSightseeing([stay]), true);
  stay.proposed.road!.minutes = 40;
  stay.proposed.road!.km = 20;
  assert.equal(improvesSavedSightseeing([stay]), false);
});

test('Learn requires authentication and quote access before reading any decision', async () => {
  let reads = 0;
  const controller = new ItineraryScenarioSourceController({ getScenarioMarkdown: async () => ++reads } as any, {} as any,
    { getQuoteAccessDecision: async (_quote: string, user: any) => ({ exists: true, allowed: user.role === 1 }) } as any);
  const request = { hostname: 'staging.dvi.travel', headers: {} };
  assert.notEqual(Reflect.getMetadata('isPublic', controller.getScenarioMarkdown), true);
  await assert.rejects(controller.getScenarioMarkdown('DVI-TEST', request), /Forbidden/);
  await assert.rejects(controller.getScenarioMarkdown('DVI-TEST', { ...request, user: { role: 2 } }), /Not Found/);
  assert.equal(reads, 0);
  assert.equal(await controller.getScenarioMarkdown('DVI-TEST', { ...request, user: { role: 1 } }, '2'), 1);
});

test('Learn distinguishes a relative reorder from a new visit before a fixed stop', () => {
  const before = [{ id: 1, position: 3 }, { id: 2, position: 5 }];
  assert.equal(sightseeingOrderChanged(before, [{ id: 3, position: 3 }, { id: 1, position: 5 }, { id: 2, position: 7 }], 1), false);
  assert.equal(sightseeingOrderChanged(before, [{ id: 2, position: 3 }, { id: 1, position: 5 }], 1), true);
});

test('Details keeps a pending state when optimization commits while the timeline is being read', async () => {
  const value = process.env.ITINERARY_AUTO_OPTIMIZATION_ENABLED;
  process.env.ITINERARY_AUTO_OPTIMIZATION_ENABLED = 'true';
  try {
    let jobState = 'running';
    const controller = {
      itineraryAccessService: { getQuoteAccessDecision: async () => ({ exists: true, allowed: true }) },
      automaticOptimization: { status: async () => ({ id: 123, state: jobState }) },
      detailsService: { getItineraryDetails: async () => {
        jobState = 'finished';
        return { planId: 42 };
      } },
    };
    const result = await ItinerariesController.prototype.getItineraryDetails.call(controller as any, 'QA-REFRESH', {} as any);
    assert.deepEqual(result.automaticOptimization, { enabled: true, run: { id: 123, state: 'running' } });
    assert.equal(jobState, 'finished');
  } finally {
    if (value === undefined) delete process.env.ITINERARY_AUTO_OPTIMIZATION_ENABLED;
    else process.env.ITINERARY_AUTO_OPTIMIZATION_ENABLED = value;
  }
});

test('Improve with AI uses fresh generation for single days and stays while normal saves reuse', async () => {
  const calls: unknown[][] = [];
  const daily = { generate: async (...args: unknown[]) => {
    calls.push(args);
    return { id: 100, source: 'ai', apiRequests: 1 };
  } };
  const stay = { preview: async (...args: unknown[]) => {
    calls.push(args);
    return { id: 101, source: 'ai', apiRequests: 1 };
  } };
  const approval = { applyAutomatically: async () => ({ state: 'no-change', id: 102 }) };
  const service = new ItineraryAutomaticOptimizationService({} as any, {} as any, {} as any,
    daily as any, stay as any, approval as any) as any;
  const request = { planId: 42, routeId: undefined, requested: [], baseline: 'base', policyVersion: 3 };
  const improveDay = await service.optimizeScope('QA-IMPROVE', 1, 7, 'base', { ...request, trigger: 'improve' }, [1]);
  const improveStay = await service.optimizeScope('QA-IMPROVE', 2, 7, 'base', { ...request, trigger: 'improve' }, [1, 2]);
  await service.optimizeScope('QA-IMPROVE', 3, 7, 'base', { ...request, trigger: 'save' }, [1]);
  await service.optimizeScope('QA-IMPROVE', 4, 7, 'base', { ...request, trigger: 'route' }, [1, 2]);
  assert.deepEqual(calls, [
    ['QA-IMPROVE', 1, undefined, true, 7, true],
    ['QA-IMPROVE', { day: 1, singleDay: false, preference: 'general', required: [], ai: 'refresh', automatic: true }, 7],
    ['QA-IMPROVE', 1, undefined, false, 7, true],
    ['QA-IMPROVE', { day: 1, singleDay: false, preference: 'general', required: [], ai: 'auto', automatic: true }, 7],
  ]);
  assert.equal(improveDay.evidence.apiRequests, 1);
  assert.equal(improveStay.evidence.state, 'no-change');
});

test('Improve with AI requires the flag and an authorized normal editor', async () => {
  const original = process.env.ITINERARY_AUTO_OPTIMIZATION_ENABLED;
  const refused = new Error('Quote is protected');
  let accessChecks = 0;
  const access = { assertCanEditPlan: async () => { accessChecks++; throw refused; } };
  const service = new ItineraryAutomaticOptimizationService({} as any, access as any, {} as any, {} as any, {} as any, {} as any);
  try {
    process.env.ITINERARY_AUTO_OPTIMIZATION_ENABLED = 'false';
    await assert.rejects(service.improveWithAi(42, { userId: 7 }), /Not Found/);
    process.env.ITINERARY_AUTO_OPTIMIZATION_ENABLED = 'true';
    await assert.rejects(service.improveWithAi(42, { userId: 7, isImpersonating: true }), /Forbidden/);
    await assert.rejects(service.improveWithAi(42), /Forbidden/);
    assert.equal(accessChecks, 0);
    await assert.rejects(service.improveWithAi(42, { userId: 7 }), refused);
    assert.equal(accessChecks, 1);
  } finally {
    if (original === undefined) delete process.env.ITINERARY_AUTO_OPTIMIZATION_ENABLED;
    else process.env.ITINERARY_AUTO_OPTIMIZATION_ENABLED = original;
  }
});
