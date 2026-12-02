import assert from 'node:assert/strict';
import test from 'node:test';
import {
  generateUniqueAgentCode,
  getAgentCodePrefix,
} from '../src/common/utils/agent-code.util';
import { PlanEngineService } from '../src/modules/itineraries/engines/plan-engine.service';

test('agent code prefixes are derived from company/name initials', async () => {
  assert.equal(getAgentCodePrefix('Goibibo'), 'GBB');
  assert.equal(getAgentCodePrefix('Goibibo - India'), 'GI');
  assert.equal(getAgentCodePrefix('Arihant Holidays'), 'AH');
  assert.equal(getAgentCodePrefix('DVI Holidays'), 'DVH');
  assert.equal(getAgentCodePrefix('Dvi Holidays'), 'DVH');

  const tx = {
    dvi_agent: {
      findMany: async () => [],
    },
  };

  const code = await generateUniqueAgentCode(tx as any, 'Goibibo');
  assert.equal(code, 'GBB');
});

test('company initials receive a random third letter when needed', async () => {
  const tx = {
    dvi_agent: {
      findMany: async () => [],
    },
  };

  const code = await generateUniqueAgentCode(tx as any, 'Arihant Holidays');
  assert.match(code, /^AH[A-Z]$/);
});

test('duplicate agent names receive a fourth random letter', async () => {
  const tx = {
    dvi_agent: {
      findMany: async () => [{ agent_name: 'Tripozee', agent_code: 'TRP' }],
    },
  };

  const code = await generateUniqueAgentCode(tx as any, 'Tripozee');
  assert.match(code, /^TRP[A-Z]$/);
  assert.notEqual(code, 'TRP');
});

test('agent code generation expands from four to five characters', async () => {
  const tx = {
    dvi_agent: {
      findMany: async () => [
        { agent_ID: 1, agent_name: 'MMT', agent_code: 'MMT' },
        ...Array.from({ length: 26 }, (_, index) => ({
          agent_ID: index + 2,
          agent_name: `Existing ${index}`,
          agent_code: `MMT${String.fromCharCode(65 + index)}`,
        })),
      ],
    },
  };

  const code = await generateUniqueAgentCode(tx as any, 'MMT');
  assert.equal(code.length, 5);
  assert.match(code, /^MMT[A-Z]{2}$/);
});

test('agent code generation expands from five to six characters', async () => {
  const fourLetterCodes = Array.from({ length: 26 }, (_, index) =>
    `MMT${String.fromCharCode(65 + index)}`,
  );
  const fiveLetterCodes = Array.from({ length: 26 ** 2 }, (_, index) => {
    const first = Math.floor(index / 26);
    const second = index % 26;
    return `MMT${String.fromCharCode(65 + first)}${String.fromCharCode(65 + second)}`;
  });

  const tx = {
    dvi_agent: {
      findMany: async () => [
        { agent_ID: 1, agent_name: 'MMT', agent_code: 'MMT' },
        ...fourLetterCodes.map((agent_code, index) => ({
          agent_ID: index + 2,
          agent_name: `Four ${index}`,
          agent_code,
        })),
        ...fiveLetterCodes.map((agent_code, index) => ({
          agent_ID: index + 28,
          agent_name: `Five ${index}`,
          agent_code,
        })),
      ],
    },
  };

  const code = await generateUniqueAgentCode(tx as any, 'MMT');
  assert.equal(code.length, 6);
  assert.match(code, /^MMT[A-Z]{3}$/);
});

test('admin quote prefixes use VSR and non-admin prefixes use the agent code', async () => {
  const service = new PlanEngineService();
  const tx = {
    dvi_agent: {
      findUnique: async () => ({ agent_ID: 313, agent_name: 'Goibibo', agent_code: 'GOT' }),
    },
    dvi_agent_configuration: {
      findFirst: async () => ({ company_name: 'Goibibo' }),
    },
  };
  const now = new Date(2026, 8, 24);

  const adminPrefix = await (service as any).resolveQuotePrefix(
    tx,
    now,
    { agent_id: 313 },
    1,
  );
  const agentPrefix = await (service as any).resolveQuotePrefix(
    tx,
    now,
    { agent_id: 313 },
    4,
  );

  assert.equal(adminPrefix, 'VSR202609');
  assert.equal(agentPrefix, 'GOT202609');
});

test('non-admin quotes accept four-letter duplicate-name codes', async () => {
  const service = new PlanEngineService();
  const tx = {
    dvi_agent: {
      findUnique: async () => ({ agent_ID: 310, agent_name: 'Tripozee', agent_code: 'TRPA' }),
    },
    dvi_agent_configuration: {
      findFirst: async () => ({ company_name: 'Tripozee' }),
    },
  };

  const prefix = await (service as any).resolveQuotePrefix(
    tx,
    new Date(2026, 8, 24),
    { agent_id: 310 },
    4,
  );

  assert.equal(prefix, 'TRPA202609');
});

test('non-admin quotes accept five- and six-letter agent codes', async () => {
  const service = new PlanEngineService();
  const tx = {
    dvi_agent: {
      findUnique: async () => ({ agent_ID: 310, agent_name: 'MMT', agent_code: 'MMTAA' }),
    },
    dvi_agent_configuration: {
      findFirst: async () => ({ company_name: 'MMT' }),
    },
  };

  const prefix = await (service as any).resolveQuotePrefix(
    tx,
    new Date(2026, 8, 24),
    { agent_id: 310 },
    4,
  );

  assert.equal(prefix, 'MMTAA202609');
});

test('non-admin quote IDs keep the date/month and continue the sequence', async () => {
  const service = new PlanEngineService();
  const tx = {
    $queryRawUnsafe: async (query: string) =>
      query.includes('GET_LOCK') ? [{ acquired: 1 }] : [{ released: 1 }],
    dvi_itinerary_plan_details: {
      findMany: async () => [{ itinerary_quote_ID: 'DVDT202609175' }],
      findFirst: async () => null,
    },
  };

  const quoteId = await (service as any).buildSafeQuoteId(
    tx,
    new Date(2026, 8, 24),
    'DVDT202609',
  );

  assert.equal(quoteId, 'DVDT202609176');
});

function vsrQuoteTransaction(lastSequence: number, quoteIds: string[] = []) {
  const counter = { last_sequence: lastSequence };
  let historyReads = 0;
  const tx = {
    $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      if (strings.join('').includes('SET last_sequence')) counter.last_sequence = Number(values[0]);
    },
    $queryRaw: async (strings: TemplateStringsArray) => {
      assert.match(strings.join(''), /FOR UPDATE/);
      return [{ ...counter }];
    },
    dvi_itinerary_plan_details: {
      findMany: async (args: unknown) => {
        historyReads += 1;
        assert.deepEqual(args, {
          where: {
            OR: [
              { itinerary_quote_ID: { startsWith: 'DVI202612' } },
              { itinerary_quote_ID: { startsWith: 'VSR202612' } },
            ],
          },
          select: { itinerary_quote_ID: true },
        });
        return quoteIds.map(itinerary_quote_ID => ({ itinerary_quote_ID }));
      },
    },
  };
  return { tx, counter, historyReads: () => historyReads };
}

test('VSR quotes start at 0001 and keep incrementing the saved counter', async () => {
  const service = new PlanEngineService();
  const { tx, historyReads } = vsrQuoteTransaction(0);
  const now = new Date(2026, 11, 2);
  assert.equal(await (service as any).buildSafeQuoteId(tx, now, 'VSR202612'), 'VSR2026120001');
  assert.equal(await (service as any).buildSafeQuoteId(tx, now, 'VSR202612'), 'VSR2026120002');
  assert.equal(historyReads(), 1);
});

test('VSR quotes continue after legacy quotes and route or revision suffixes', async () => {
  const service = new PlanEngineService();
  const { tx, counter } = vsrQuoteTransaction(0, ['DVI2026126-R2-V1', 'VSR2026120005-V3']);
  const now = new Date(2026, 11, 2);
  assert.equal(await (service as any).buildSafeQuoteId(tx, now, 'VSR202612'), 'VSR2026120007');
  assert.equal(counter.last_sequence, 7);
});

test('VSR issues 9999 and rejects the next allocation without advancing the counter', async () => {
  const service = new PlanEngineService();
  const { tx, counter } = vsrQuoteTransaction(9998);
  const now = new Date(2026, 11, 2);
  assert.equal(await (service as any).buildSafeQuoteId(tx, now, 'VSR202612'), 'VSR2026129999');
  await assert.rejects(
    () => (service as any).buildSafeQuoteId(tx, now, 'VSR202612'),
    /VSR quote limit of 9999 has been reached for 2026-12/,
  );
  assert.equal(counter.last_sequence, 9999);
});
