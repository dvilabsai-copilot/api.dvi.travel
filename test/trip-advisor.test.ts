import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PrismaService } from '../src/prisma.service';
import type { TripAdvisorContextService } from '../src/modules/itineraries/services/trip-advisor-context';
import { tripAdvisorRequest, tripAdvisorUsage } from '../src/modules/itineraries/services/trip-advisor-luna';
import { tripAdvisorRoadTable } from '../src/modules/itineraries/services/trip-advisor-road';
import { TripAdvisorService } from '../src/modules/itineraries/services/trip-advisor.service';

test('uses the search tool optionally and estimates usage without billing reasoning twice', () => {
  const payload = tripAdvisorRequest({ travelDays: [{ day: 1 }, { day: 2 }] });
  assert.equal(payload.model, 'gpt-5.6-luna');
  assert.equal(payload.tool_choice, 'auto');
  assert.deepEqual(JSON.parse(payload.input).travelDays, [{ day: 1 }, { day: 2 }]);
  assert.deepEqual(tripAdvisorUsage({ output: [{ type: 'web_search_call' }, { type: 'web_search_call' }, { type: 'message' }],
    usage: { input_tokens: 1800, output_tokens: 1000, total_tokens: 2800,
      input_tokens_details: { cached_tokens: 1000, cache_write_tokens: 400 }, output_tokens_details: { reasoning_tokens: 200 } } }), {
    inputTokens: 1800, cachedInputTokens: 1000, cacheWriteTokens: 400, outputTokens: 1000, reasoningTokens: 200,
    totalTokens: 2800, webSearchCalls: 2, estimatedCostUsd: 0.0214,
  });
});

test('preserves unavailable directions in the road matrix', async () => {
  const request: typeof fetch = async () => Response.json({ code: 'Ok', durations: [[0, 120], [null, 0]], distances: [[0, 720], [null, 0]] });
  assert.deepEqual(await tripAdvisorRoadTable([{ lat: 12, lon: 77 }, { lat: 12.01, lon: 77.02 }], request),
    [[[0, 0], [2, 0.7]], [null, [0, 0]]]);
});

test('reuses the persisted run, regenerates when requested, and invalidates on a changed trip', async t => {
  type Run = Record<string, any>;
  const rows: Run[] = [];
  const db = { dvi_itinerary_trip_advice_runs: {
    findFirst: async ({ where }: { where: Run }) => rows.toReversed().find(row => Object.entries(where).every(([key, value]) => row[key] === value)),
    create: async ({ data }: { data: Run }) => { const row = { ...data, id: rows.length + 1 }; rows.push(row); return row; },
    update: async ({ where, data }: { where: { id: number }; data: Run }) => Object.assign(rows[where.id - 1], data),
  } } as unknown as PrismaService;
  let time = '08:30';
  let roadCalls = 0;
  const contexts = { load: async () => ({ planId: 10, context: { travelDays: [{ day: 1, time }, { day: 2 }] } }),
    addRoadFacts: async (context: unknown) => { roadCalls++; return context; } } as unknown as TripAdvisorContextService;
  const previous = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'test-value';
  t.after(() => { if (previous === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = previous; });
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => Response.json({ status: 'completed',
    output: [{ type: 'message', content: [{ type: 'output_text', text: '## Day 1\nAdvice' }] }], usage: { input_tokens: 80, output_tokens: 50 } }));
  const first = await new TripAdvisorService(db, contexts).recommend('TEST-1', false, 1);
  const cached = await new TripAdvisorService(db, contexts).recommend('TEST-1', false, 1);
  assert.equal(cached.id, first.id);
  assert.equal(cached.apiRequests, 0);
  assert.equal(cached.reused, true);
  assert.equal(roadCalls, 1);
  assert.equal((await new TripAdvisorService(db, contexts).recommend('TEST-1', true, 1)).id, 2);
  time = '09:30';
  assert.equal((await new TripAdvisorService(db, contexts).recommend('TEST-1', false, 1)).id, 3);
  assert.equal(fetchMock.mock.callCount(), 3);
  assert.equal(rows[0].response_markdown, '## Day 1\nAdvice');
  assert.equal(JSON.parse(rows[2].request_payload).input.includes('09:30'), true);
});
