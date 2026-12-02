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

test('admin and agent quotes share the padded VSR sequence', async () => {
  const service = new PlanEngineService();
  const { tx } = vsrQuoteTransaction(0);
  const now = new Date(2026, 11, 2);
  assert.equal(await (service as any).buildSafeQuoteId(tx, now, {}, 1), 'VSR2026120001');

  for (const [index, agent_code] of ['HTX', 'DVDT', 'MMTAA', 'TRPAAA'].entries()) {
    const agentTx = {
      ...tx,
      dvi_agent: {
        findUnique: async () => ({ agent_ID: 313, agent_name: 'Test Agent', agent_code }),
      },
      dvi_agent_configuration: {
        findFirst: async () => null,
      },
    };
    const id = await (service as any).buildSafeQuoteId(agentTx, now, { agent_id: 313 }, 4);
    assert.equal(id, 'VSR202612000' + (index + 2));
  }
});

test('agent quote allocation still requires a valid agent', async () => {
  const service = new PlanEngineService();
  const { tx, counter } = vsrQuoteTransaction(0);
  const now = new Date(2026, 11, 2);
  await assert.rejects(
    () => (service as any).buildSafeQuoteId(tx, now, {}, 4),
    /An agent must be selected/,
  );
  const agentTx = { ...tx, dvi_agent: { findUnique: async () => null } };
  await assert.rejects(
    () => (service as any).buildSafeQuoteId(agentTx, now, { agent_id: 313 }, 4),
    /The selected agent was not found/,
  );
  assert.equal(counter.last_sequence, 0);
});

test('VSR quotes start at 0001 and keep incrementing the saved counter', async () => {
  const service = new PlanEngineService();
  const { tx, historyReads } = vsrQuoteTransaction(0);
  const now = new Date(2026, 11, 2);
  assert.equal(await (service as any).buildSafeQuoteId(tx, now, {}, 1), 'VSR2026120001');
  assert.equal(await (service as any).buildSafeQuoteId(tx, now, {}, 1), 'VSR2026120002');
  assert.equal(historyReads(), 1);
});

test('VSR quotes continue after legacy quotes and route or revision suffixes', async () => {
  const service = new PlanEngineService();
  const { tx, counter } = vsrQuoteTransaction(0, ['DVI2026126-R2-V1', 'VSR2026120005-V3']);
  const now = new Date(2026, 11, 2);
  assert.equal(await (service as any).buildSafeQuoteId(tx, now, {}, 1), 'VSR2026120007');
  assert.equal(counter.last_sequence, 7);
});

test('VSR issues 9999 and rejects the next allocation without advancing the counter', async () => {
  const service = new PlanEngineService();
  const { tx, counter } = vsrQuoteTransaction(9998);
  const now = new Date(2026, 11, 2);
  assert.equal(await (service as any).buildSafeQuoteId(tx, now, {}, 1), 'VSR2026129999');
  await assert.rejects(
    () => (service as any).buildSafeQuoteId(tx, now, {}, 1),
    /VSR quote limit of 9999 has been reached for 2026-12/,
  );
  assert.equal(counter.last_sequence, 9999);
});
