import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import test from 'node:test';
import { ItinerariesController } from '../src/modules/itineraries/itineraries.controller';
import { ItineraryScenarioSourceController } from '../src/modules/itineraries/itinerary-scenario-source.controller';
import { automaticStayScopes, ItineraryAutomaticOptimizationService, sightseeingAiLimit } from '../src/modules/itineraries/services/itinerary-automatic-optimization.service';
import { automaticHotspotAiDisabled, itineraryAiTemplatePublishingEnabled, itineraryAutomaticHotspotAiEnabled,
  itineraryAutomaticOptimizationEnabled } from '../src/modules/itineraries/services/itinerary-approval-state';
import { improvesSavedSightseeing, selectAutomaticSightseeing, sightseeingOrderChanged, type AutomaticCandidate } from '../src/modules/itineraries/services/itinerary-optimization-evidence';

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

function plan(source: AutomaticCandidate['source'], minutes: number, ids = [1], issue: string | null = null): AutomaticCandidate {
  return { source, issue, days: [{
    day: { saved: { stops: [{ ref: 'h1', kind: 'visit' }] } },
    roads: { eligible: [{ id: 1, priority: 1 }, { id: 2, priority: 2 }] },
    validation: { saved: { road: { minutes: 60, km: 20 } },
      proposed: { stops: ids.map(id => ({ id, ref: `h${id}`, kind: 'visit' })), road: { minutes, km: 20 } } },
  } as AutomaticCandidate['days'][number]] };
}

test('ranks the saved, rules and AI schedules by DVi coverage before driving, with no rewrite on a saved tie', () => {
  assert.equal(selectAutomaticSightseeing(plan('rules', 40), plan('ai', 50), null, []).winner, 'rules');
  assert.equal(selectAutomaticSightseeing(plan('rules', 40), plan('ai', 30), null, []).winner, 'ai');
  assert.equal(selectAutomaticSightseeing(plan('rules', 40), plan('ai', 40), null, []).winner, 'rules');
  assert.equal(selectAutomaticSightseeing(plan('rules', 60), plan('ai', 60), null, []).winner, 'saved');
  assert.equal(selectAutomaticSightseeing(plan('rules', 40), plan('ai', 10, [2]), null, []).winner, 'rules');
});

test('keeps a valid baseline, uses valid rules after provider failure and reports when no schedule passes', () => {
  const invalid = plan('ai', 0, [], 'Missing road evidence');
  assert.equal(selectAutomaticSightseeing(plan('rules', 40), invalid, null, []).winner, 'rules');
  assert.equal(selectAutomaticSightseeing(plan('rules', 60), invalid, 'Saved times conflict.', []).winner, 'rules');
  const blocked = selectAutomaticSightseeing({ ...invalid, source: 'rules' }, invalid, 'Saved times conflict.', []);
  assert.equal(blocked.winner, 'saved');
  assert.equal(blocked.blocked, true);
  assert.equal(selectAutomaticSightseeing({ ...invalid, source: 'rules' }, invalid, null, []).blocked, false);
  assert.equal(selectAutomaticSightseeing(plan('rules', 40), plan('reuse', 40), null, []).winner, 'reuse');
});

test('requires independent opt-in for AI template publishing and supports bounded provider or rules-only configuration', () => {
  const flag = process.env.ITINERARY_AI_TEMPLATE_PUBLISHING_ENABLED;
  const limit = process.env.ITINERARY_AI_MAX_REQUESTS_PER_JOB;
  try {
    delete process.env.ITINERARY_AI_TEMPLATE_PUBLISHING_ENABLED;
    assert.equal(itineraryAiTemplatePublishingEnabled(), false);
    process.env.ITINERARY_AI_TEMPLATE_PUBLISHING_ENABLED = 'true';
    assert.equal(itineraryAiTemplatePublishingEnabled(), true);
    process.env.ITINERARY_AI_MAX_REQUESTS_PER_JOB = '0';
    assert.equal(sightseeingAiLimit('ITINERARY_AI_MAX_REQUESTS_PER_JOB', 1, 60), 0);
    process.env.ITINERARY_AI_MAX_REQUESTS_PER_JOB = '999';
    assert.equal(sightseeingAiLimit('ITINERARY_AI_MAX_REQUESTS_PER_JOB', 1, 60), 60);
    process.env.ITINERARY_AI_MAX_REQUESTS_PER_JOB = 'invalid';
    assert.equal(sightseeingAiLimit('ITINERARY_AI_MAX_REQUESTS_PER_JOB', 1, 60), 1);
  } finally {
    if (flag === undefined) delete process.env.ITINERARY_AI_TEMPLATE_PUBLISHING_ENABLED;
    else process.env.ITINERARY_AI_TEMPLATE_PUBLISHING_ENABLED = flag;
    if (limit === undefined) delete process.env.ITINERARY_AI_MAX_REQUESTS_PER_JOB;
    else process.env.ITINERARY_AI_MAX_REQUESTS_PER_JOB = limit;
  }
});

test('Learn requires authentication and quote access before reading any decision', async () => {
  let reads = 0;
  const controller = new ItineraryScenarioSourceController({ getScenarioMarkdown: async () => ++reads } as any, {} as any,
    { getQuoteAccessDecision: async (_quote: string, user: any) => ({ exists: true, allowed: user.role === 1 }) } as any, {} as any, {} as any);
  const request = { hostname: 'staging.dvi.travel', headers: {} };
  assert.notEqual(Reflect.getMetadata('isPublic', controller.getScenarioMarkdown), true);
  await assert.rejects(controller.getScenarioMarkdown('DVI-TEST', request), /Forbidden/);
  await assert.rejects(controller.getScenarioMarkdown('DVI-TEST', { ...request, user: { role: 2 } }), /Not Found/);
  await assert.rejects(controller.getLearnMap('DVI-TEST', 1, '434-after', { ...request, user: { role: 2 } }), /Not Found/);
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
      automaticOptimization: { detailsStatus: async () => ({ enabled: true, selectionEnabled: true, run: { id: 123, state: jobState } }) },
      detailsService: { getItineraryDetails: async () => {
        jobState = 'finished';
        return { planId: 42 };
      } },
    };
    const result = await ItinerariesController.prototype.getItineraryDetails.call(controller as any, 'QA-REFRESH', {} as any);
    assert.deepEqual(result.automaticOptimization, { enabled: true, selectionEnabled: true, run: { id: 123, state: 'running' } });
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

test('the worker falls back to rules after exhausting the provider request budget', async () => {
  const calls: unknown[][] = [];
  const service = new ItineraryAutomaticOptimizationService({} as any, {} as any, {} as any, {
    generate: async (...args: unknown[]) => { calls.push(args); return { id: 100, source: 'rules', apiRequests: 0 }; },
  } as any, {
    preview: async (...args: unknown[]) => { calls.push(args); return { id: 101, source: 'rules', apiRequests: 0 }; },
  } as any, { applyAutomatically: async () => ({ state: 'no-change', id: 1 }) } as any) as any;
  const request = { planId: 42, requested: [], baseline: 'base', policyVersion: 4, trigger: 'improve' };
  await service.optimizeScope('QA-IMPROVE', 1, 7, 'base', request, [1], false);
  await service.optimizeScope('QA-IMPROVE', 1, 7, 'base', request, [2, 3], false);
  assert.deepEqual(calls, [
    ['QA-IMPROVE', 1, undefined, false, 7, true, false],
    ['QA-IMPROVE', { day: 2, singleDay: false, preference: 'general', required: [], ai: 'rules', automatic: true }, 7],
  ]);
});

test('an expired in-flight scope is recorded as interrupted without repeating the provider call', async () => {
  const updates: any[] = [];
  const job = { id: 91, request: { planId: 42 }, result: {
    state: 'running', owner: 'former-worker', lease: 1, activeScope: [2], outcomes: [{ days: [1], state: 'applied', apiRequests: 1 }],
  } };
  const tx = {
    $queryRaw: async () => [{ itinerary_plan_ID: 42 }],
    dvi_destination_planning_runs: { findUniqueOrThrow: async () => job,
      update: async (args: unknown) => { updates.push(args); } },
  };
  const db = { $queryRaw: async () => [{ id: job.id }], $transaction: async (run: (client: typeof tx) => unknown) => run(tx),
    dvi_destination_planning_runs: { findUnique: async () => job } };
  const service = new ItineraryAutomaticOptimizationService(db as any, {} as any, {} as any,
    { generate: async () => { throw new Error('Unexpected provider call'); } } as any, {} as any, {} as any) as any;
  await service.processNext();
  assert.equal(updates.length, 1);
  assert.equal(updates[0].data.result.state, 'blocked');
  assert.match(updates[0].data.result.reason, /worker stopped/);
  assert.deepEqual(updates[0].data.result.outcomes, job.result.outcomes);
});

test('the global setting defaults to off and gates automatic saves but can be switched on at runtime', async () => {
  const flag = process.env.ITINERARY_AUTO_OPTIMIZATION_ENABLED;
  process.env.ITINERARY_AUTO_OPTIMIZATION_ENABLED = 'true';
  try {
    let setting: boolean | undefined;
    const db = { dvi_global_settings: { findFirst: async () => setting === undefined ? null : { automatic_hotspot_ai_enabled: setting } } };
    const service = new ItineraryAutomaticOptimizationService(db as any, {} as any, {} as any, {} as any, {} as any, {} as any) as any;
    const enqueued: unknown[][] = [];
    service.enqueue = async (...args: unknown[]) => { enqueued.push(args); return { id: 10 }; };
    const viewer = { userId: 7 };
    assert.equal(await itineraryAutomaticHotspotAiEnabled(db as any), false);
    for (const trigger of ['save', 'hotel', 'route', 'reset']) {
      assert.equal(await service.afterSave(42, viewer, trigger), undefined);
    }
    setting = false;
    assert.equal(await service.afterSave(42, viewer, 'save'), undefined);
    assert.deepEqual(enqueued, []);
    setting = true;
    assert.deepEqual(await service.afterSave(42, viewer, 'route', 12), { id: 10 });
    setting = false;
    assert.equal(await service.afterSave(42, viewer, 'save'), undefined);
    assert.deepEqual(enqueued, [[42, viewer, 'route', 12]]);
  } finally {
    if (flag === undefined) delete process.env.ITINERARY_AUTO_OPTIMIZATION_ENABLED;
    else process.env.ITINERARY_AUTO_OPTIMIZATION_ENABLED = flag;
  }
});

test('turning off automatic hotspot AI stops a queued automatic job before routing, template reuse or AI', async () => {
  const job = { id: 92, request: { planId: 42, trigger: 'save' }, result: { state: 'queued' } };
  const updates: unknown[] = [];
  const tx = {
    $queryRaw: async () => [{ itinerary_plan_ID: 42 }],
    dvi_global_settings: { findFirst: async () => ({ automatic_hotspot_ai_enabled: false }) },
    dvi_destination_planning_runs: { findUniqueOrThrow: async () => job, update: async (args: unknown) => updates.push(args) },
  };
  const db = { $queryRaw: async () => [{ id: job.id }], $transaction: async (run: (client: typeof tx) => unknown) => run(tx),
    dvi_destination_planning_runs: { findUnique: async () => job } };
  const service = new ItineraryAutomaticOptimizationService(db as any, {} as any, {} as any,
    {} as any, {} as any, {} as any) as any;
  await service.processNext();
  assert.deepEqual(updates, [{ where: { id: job.id }, data: { result: { state: 'blocked', reason: automaticHotspotAiDisabled } } }]);
});

test('a route timing edit checks quote authorization before any schedule or pricing write', async () => {
  let writes = 0;
  const controller = {
    itineraryAccessService: { assertCanEditPlan: async () => { throw new Error('Quote cannot be edited'); } },
    svc: { updateRouteTimes: async () => ++writes },
  };
  await assert.rejects(ItinerariesController.prototype.updateRouteTimes.call(controller as any, 10, 2,
    { startTime: '09:00:00', endTime: '20:00:00' }, { user: { userId: 7 } }), /cannot be edited/);
  assert.equal(writes, 0);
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
