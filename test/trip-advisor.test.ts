import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PrismaService } from '../src/prisma.service';
import { TripAdvisorContextService } from '../src/modules/itineraries/services/trip-advisor-context';
import { tripAdvisorRequest, tripAdvisorUsage } from '../src/modules/itineraries/services/trip-advisor-luna';
import { tripAdvisorRoadTable, tripAdvisorRouteEstimate, type RoadTravel } from '../src/modules/itineraries/services/trip-advisor-road';
import { TripAdvisorService } from '../src/modules/itineraries/services/trip-advisor.service';

test('uses the search tool optionally and estimates usage without billing reasoning twice', () => {
  const payload = tripAdvisorRequest({ travelDays: [{ day: 1 }, { day: 2 }] }, 'gpt-5.6-luna');
  assert.equal(payload.model, 'gpt-5.6-luna');
  assert.equal(payload.tool_choice, 'auto');
  assert.deepEqual(JSON.parse(payload.input).travelDays, [{ day: 1 }, { day: 2 }]);
  assert.deepEqual(tripAdvisorUsage({ output: [{ type: 'web_search_call' }, { type: 'web_search_call' }, { type: 'message' }],
    usage: { input_tokens: 1800, output_tokens: 1000, total_tokens: 2800,
      input_tokens_details: { cached_tokens: 1000, cache_write_tokens: 400 }, output_tokens_details: { reasoning_tokens: 200 } } }, payload.model), {
    inputTokens: 1800, cachedInputTokens: 1000, cacheWriteTokens: 400, outputTokens: 1000, reasoningTokens: 200,
    totalTokens: 2800, webSearchCalls: 2, estimatedCostUsd: 0.0214,
  });
});

test('prices the actual provider model or preserves usage with an unknown model price', () => {
  const counts = { usage: { input_tokens: 10000, output_tokens: 1000 } };
  assert.equal(tripAdvisorUsage(counts, 'gpt-5.6-terra').estimatedCostUsd, 0.032);
  assert.equal(tripAdvisorUsage({ model: 'gpt-5.6-sol-2026-10-01', ...counts }, 'gpt-5.6-luna').estimatedCostUsd, 0.08);
  assert.equal(tripAdvisorUsage(counts, 'unpriced-model').estimatedCostUsd, null);
  assert.equal(tripAdvisorUsage(counts, 'unpriced-model').totalTokens, 11000);
});

test('preserves unavailable directions in the road matrix', async () => {
  const request: typeof fetch = async () => Response.json({ code: 'Ok', durations: [[0, 120], [null, 0]], distances: [[0, 720], [null, 0]] });
  assert.deepEqual(await tripAdvisorRoadTable([{ lat: 12, lon: 77 }, { lat: 12.01, lon: 77.02 }], request),
    [[[0, 0], [2, 0.7]], [null, [0, 0]]]);
});

test('keeps the required via stops in the estimate and propagates missing legs', () => {
  const road: RoadTravel = { refs: ['start', 'via1', 'end'],
    matrix: [[[0, 0], [12, 6.3], [40, 20]], [null, [0, 0], [20, 10.2]], [null, null, [0, 0]]] };
  assert.deepEqual(tripAdvisorRouteEstimate(road, 1), { driveMinutes: 32, roadKm: 16.5 });
  assert.deepEqual(tripAdvisorRouteEstimate(road, 0), { driveMinutes: 40, roadKm: 20 });
  assert.equal(tripAdvisorRouteEstimate(road, 2), null);
  road.matrix[1][2] = null;
  assert.equal(tripAdvisorRouteEstimate(road, 1), null);
});

test('reads the saved flight and reporting deadline separately without generation', async () => {
  const date = (value: string) => new Date(value + ':00Z');
  const db = {
    dvi_itinerary_plan_details: { findFirst: async () => ({ itinerary_plan_ID: 1, arrival_location: 'Airport',
      departure_location: 'Airport', arrival_type: 1, departure_type: 1,
      trip_start_date_and_time: date('2026-12-16T09:00'), trip_end_date_and_time: date('2026-12-17T19:00'),
      pick_up_date_and_time: date('2026-12-16T09:30') }) },
    dvi_itinerary_route_details: { findMany: async () => [
      { itinerary_route_ID: 10, itinerary_route_date: date('2026-12-16T00:00'), next_visiting_location: 'City',
        route_start_time: date('2026-12-16T09:30'), route_end_time: date('2026-12-16T20:00') },
      { itinerary_route_ID: 11, itinerary_route_date: date('2026-12-17T00:00'), next_visiting_location: 'Airport',
        route_start_time: date('2026-12-17T08:00'), route_end_time: date('2026-12-17T17:00') },
    ] },
    dvi_itinerary_via_route_details: { findMany: async () => [{ itinerary_route_ID: 10, itinerary_via_location_name: 'Required place' }] },
    dvi_itinerary_route_activity_details: { findMany: async () => [] },
    dvi_itinerary_route_hotspot_details: { findMany: async () => [] },
    dvi_activity: { findMany: async () => [] },
    dvi_hotspot_place: { findMany: async () => [] },
  } as unknown as PrismaService;
  const fixed = await new TripAdvisorContextService(db).loadCommitments('TEST-1');
  assert.equal(fixed.departure.mode, 'flight');
  assert.equal(fixed.departure.time, '19:00');
  assert.deepEqual(fixed.reportBy, { date: '2026-12-17', time: '17:00' });
  assert.equal(fixed.days[0].hotelCutoff, '20:00');
  assert.deepEqual(fixed.days[0].via, ['Required place']);
  assert.equal(fixed.days[1].hotelCutoff, null);
});

test('reuses fresh advice and regenerates when requested, expired, or the itinerary or model changes', async t => {
  type Run = Record<string, any>;
  const rows: Run[] = [];
  const db = { dvi_itinerary_trip_advice_runs: {
    findFirst: async ({ where }: { where: Run }) => rows.toReversed().find(row =>
      Object.entries(where).every(([key, value]) => key === 'completed_at' ? row[key] > value.gt : row[key] === value)),
    create: async ({ data }: { data: Run }) => { const row = { ...data, id: rows.length + 1 }; rows.push(row); return row; },
    update: async ({ where, data }: { where: { id: number }; data: Run }) => Object.assign(rows[where.id - 1], data),
  } } as unknown as PrismaService;
  let time = '08:30';
  let roadCalls = 0;
  const contexts = { load: async () => ({ planId: 10, context: { travelDays: [{ day: 1, time }, { day: 2 }] } }),
    addRoadFacts: async (context: unknown) => { roadCalls++; return context; } } as unknown as TripAdvisorContextService;
  const previous = process.env.OPENAI_API_KEY;
  const previousModel = process.env.OPENAI_ITINERARY_MODEL;
  process.env.OPENAI_API_KEY = 'test-value';
  delete process.env.OPENAI_ITINERARY_MODEL;
  t.after(() => {
    if (previous === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = previous;
    if (previousModel === undefined) delete process.env.OPENAI_ITINERARY_MODEL; else process.env.OPENAI_ITINERARY_MODEL = previousModel;
  });
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => Response.json({ status: 'completed',
    output: [{ type: 'message', content: [{ type: 'output_text', text: '## Day 1\nAdvice' }] }], usage: { input_tokens: 80, output_tokens: 50 } }));
  const first = await new TripAdvisorService(db, contexts).recommend('TEST-1', false, 1);
  const cached = await new TripAdvisorService(db, contexts).recommend('TEST-1', false, 1);
  assert.equal(cached.id, first.id);
  assert.equal(cached.expiresAt!.getTime() - cached.generatedAt!.getTime(), 24 * 60 * 60 * 1000);
  assert.equal(cached.apiRequests, 0);
  assert.equal(cached.reused, true);
  assert.equal(roadCalls, 1);
  assert.equal((await new TripAdvisorService(db, contexts).recommend('TEST-1', true, 1)).id, 2);
  time = '09:30';
  assert.equal((await new TripAdvisorService(db, contexts).recommend('TEST-1', false, 1)).id, 3);
  rows[2].completed_at = new Date(Date.now() - 24 * 60 * 60 * 1000);
  assert.equal((await new TripAdvisorService(db, contexts).recommend('TEST-1', false, 1)).id, 4);
  assert.equal(roadCalls, 4);
  process.env.OPENAI_ITINERARY_MODEL = ' gpt-5.6-terra ';
  assert.equal((await new TripAdvisorService(db, contexts).recommend('TEST-1', false, 1)).model, 'gpt-5.6-terra');
  assert.equal(fetchMock.mock.callCount(), 5);
  assert.equal(rows[0].response_markdown, '## Day 1\nAdvice');
  assert.equal(JSON.parse(rows[0].request_payload).model, 'gpt-5.6-luna');
  assert.equal(JSON.parse(rows[4].request_payload).model, 'gpt-5.6-terra');
  assert.equal(JSON.parse(rows[2].request_payload).input.includes('09:30'), true);
  fetchMock.mock.mockImplementationOnce(async () => new Response(null, { status: 503 }));
  await assert.rejects(new TripAdvisorService(db, contexts).recommend('TEST-1', true, 1), /AI review could not finish/);
  assert.equal(rows[5].status, 'failed');
  assert.equal((await new TripAdvisorService(db, contexts).recommend('TEST-1', false, 1)).id, 5);
  assert.equal(fetchMock.mock.callCount(), 6);
});
