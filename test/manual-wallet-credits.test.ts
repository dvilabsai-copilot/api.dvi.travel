import assert from 'node:assert/strict';
import test from 'node:test';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { AgentController } from '../src/modules/agent/agent.controller';
import { AgentService } from '../src/modules/agent/agent.service';
import { SystemRole } from '../src/modules/auth/constants/system-role.constants';

const credit = { amount: 150, remark: 'Deposit' };
const admin = { role: SystemRole.ADMIN, userId: 5 };

function setup() {
  const calls: unknown[] = [];
  const db = {
    dvi_agent: {
      findFirst: async ({ where }: any) => {
        calls.push(where);
        return where.agent_ID === 42 ? { agent_ID: 42 } : null;
      },
      update: async (args: unknown) => calls.push(args),
    },
    $queryRawUnsafe: async (_sql: string, table: string) => {
      calls.push(table);
      return ['agent_id', 'transaction_amount', 'remarks', 'transaction_type', 'createdby']
        .map(COLUMN_NAME => ({ COLUMN_NAME }));
    },
    $executeRawUnsafe: async (_sql: string, ...values: unknown[]) => calls.push(values),
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
  };
  const controller = new AgentController(new AgentService(db as any), {} as any);
  return { controller, calls };
}

for (const type of ['cash', 'coupon'] as const) {
  const method = type === 'cash' ? 'addCashWallet' : 'addCouponWallet';

  test(`${type}: reject non-admin and impersonated credits before any database access`, async () => {
    const { controller, calls } = setup();
    const roles = [...Object.values(SystemRole), 7, 0, 99].filter(role => role !== SystemRole.ADMIN);
    const spoofedBody = { ...credit, role: SystemRole.ADMIN };
    for (const user of [
      ...roles.map(role => ({ role, agentId: 42 })),
      { roleID: SystemRole.AGENT, agentId: 99 },
      { ...admin, isImpersonating: true },
      {}, undefined,
    ]) {
      await assert.rejects(controller[method](42, spoofedBody, { user }), ForbiddenException);
    }
    assert.deepEqual(calls, []);
  });

  test(`${type}: a Super Admin credit writes one ledger entry and increments only that balance`, async () => {
    const { controller, calls } = setup();
    const result = await controller[method](42, credit, { user: admin });
    assert.equal(result.ok, true);
    assert.deepEqual(calls, [
      { agent_ID: 42, deleted: 0 },
      `dvi_${type}_wallet`,
      [42, 150, 'Deposit', 1, 5],
      { where: { agent_ID: 42 }, data: { [`total_${type}_wallet`]: { increment: 150 } } },
    ]);
  });

  test(`${type}: preserve missing-agent and invalid-input errors without writing`, async () => {
    const { controller, calls } = setup();
    await assert.rejects(controller[method](99, credit, { user: admin }), NotFoundException);
    for (const input of [{ ...credit, amount: 0 }, { ...credit, remark: ' ' }]) {
      await assert.rejects(controller[method](42, input, { user: admin }), BadRequestException);
    }
    assert.equal(calls.length, 3);
  });
}
