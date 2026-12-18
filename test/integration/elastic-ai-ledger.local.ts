import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { PrismaClient } from '@prisma/client';
import { requestElasticAi, recordElasticAdoption } from '../../src/modules/itineraries/services/elastic-ai-provider';

const url = new URL(process.env.DATABASE_URL ?? '');
assert.equal(url.hostname, '127.0.0.1');
assert.equal(url.port, '33389');
assert.equal(url.pathname, '/elastic_v3_qa');
const db = new PrismaClient();
after(() => db.$disconnect());

test('atomic budget, strict response, no duplicate dispatch, local cache and known vs unknown usage', async () => {
  const family = 29990001;
  const unknownFamily = 29990002;
  await db.dvi_elastic_ai_usage.deleteMany({ where: { family_plan_id: { in: [family, unknownFamily] } } });
  process.env.OPENAI_API_KEY = 'test-key-no-network';
  process.env.ITINERARY_ELASTIC_AI_MODE = 'assist';
  process.env.ELASTIC_AI_CALLS_PER_QUOTE = '1';
  process.env.ELASTIC_AI_BUDGET_USD = '0.01';
  let calls = 0;
  const provider: typeof fetch = async (resource, options) => {
    calls++;
    assert.equal(resource, 'https://api.openai.com/v1/responses');
    const request = JSON.parse(String(options?.body));
    assert.equal(request.store, false);
    assert.equal(request.text.format.strict, true);
    assert.equal(request.tools, undefined);
    return new Response(JSON.stringify({ status: 'completed', model: 'gpt-6-luna',
      output: [{ type: 'message', content: [{ type: 'output_text', text: '{"optionId":"mock"}' }] }],
      usage: { input_tokens: 2500, output_tokens: 350 } }));
  };
  const request = { family, planId: 29990011, groupHash: 'a'.repeat(64), key: 'same', anonymous: {},
    expiresAt: new Date(Date.now() + 10_000).toISOString() };
  const valid = (data: unknown) => (data as { optionId?: string })?.optionId === 'mock' ? { optionId: 'mock' } : null;
  const [first, second] = await Promise.all([
    requestElasticAi(db, 'rank', request, Date.now() + 5000, valid, provider),
    requestElasticAi(db, 'rank', request, Date.now() + 5000, valid, provider),
  ]);
  assert.equal(calls, 1);
  const winner = first ?? second;
  assert.ok(winner);
  await recordElasticAdoption(db, winner.id, winner.result, true);
  const cache = await requestElasticAi(db, 'rank', request, Date.now() + 5000, valid, provider);
  assert.equal(cache?.cached, true);
  const capped = await requestElasticAi(db, 'rank', { ...request, planId: 29990012, key: 'new revision' }, Date.now() + 5000, valid, provider);
  assert.equal(capped, null);
  assert.equal(calls, 1);
  const usage = await db.dvi_elastic_ai_usage.findUniqueOrThrow({ where: { id: winner.id } });
  assert.equal(usage.local_reuses, 1);
  assert.equal(usage.known_nano_usd, 425000n);
  const lostProvider: typeof fetch = async () => { throw new DOMException('timeout', 'TimeoutError'); };
  await requestElasticAi(db, 'rank', { ...request, family: unknownFamily }, Date.now() + 5000, valid, lostProvider);
  const unresolved = await db.dvi_elastic_ai_usage.findFirstOrThrow({ where: { family_plan_id: unknownFamily } });
  assert.equal(unresolved.outcome, 'timeout');
  assert.equal(unresolved.known_nano_usd, null);
  assert.ok(unresolved.reserved_nano_usd > 0n);
});
