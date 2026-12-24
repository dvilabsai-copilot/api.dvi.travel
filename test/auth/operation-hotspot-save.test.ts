import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HotspotsController } from '../../src/modules/hotspots/hotspots.controller';
import { SystemRole } from '../../src/modules/auth/constants/system-role.constants';
import { canOperationAccessApi } from '../../src/auth/operation-api-access';
import { StaffController } from '../../src/modules/staff/staff.controller';
import { OPERATION_ACCESS_KEY } from '../../src/auth/roles.decorator';
import { Reflector } from '@nestjs/core';

test('Operation can create and edit a hotspot with the disclaimer shown in its form', async () => {
  const calls: unknown[] = [];
  const controller = new HotspotsController({
    saveForm: (payload: unknown, userId: number) => {
      calls.push(['create', payload, userId]);
      return { id: 7 };
    },
    patchForm: (id: number, payload: unknown) => {
      calls.push(['edit', id, payload]);
      return { id };
    },
  } as never, { requireAccess: async () => 81 } as never);
  const user = { user: { userId: 81, roleID: SystemRole.OPERATION } };
  const payload = { hotspot_disclaimer: 'Remove footwear' };

  assert.equal(canOperationAccessApi('POST', '/api/v1/hotspots/form'), true);
  assert.equal(canOperationAccessApi('PATCH', '/api/v1/hotspots/7/form'), true);
  assert.deepEqual(controller.saveForm(payload as never, user), { id: 7 });
  assert.deepEqual(await controller.patchForm(7, user, payload as never), { id: 7 });
  assert.deepEqual(calls, [
    ['create', payload, 81],
    ['edit', 7, payload],
  ]);
});

test('unrelated roles cannot change a hotspot disclaimer', () => {
  const controller = new HotspotsController({ saveForm: () => ({ id: 7 }) } as never, {} as never);
  assert.throws(() => controller.saveForm(
    { hotspot_disclaimer: 'Remove footwear' } as never,
    { user: { userId: 9, roleID: SystemRole.VENDOR } },
  ), { status: 403 });
});

test('Operation can load its own sidebar name without reading another staff profile', async () => {
  const reflector = new Reflector();
  assert.equal(reflector.get(OPERATION_ACCESS_KEY, StaffController.prototype.getOne), true);
  const controller = new StaffController({ getOne: async (id: number) => ({ staffId: id, staffName: 'Gokogoko' }) } as never);
  const user = { user: { roleID: SystemRole.OPERATION, staffId: 81 } };
  assert.deepEqual(await controller.getOne(81, user), { staffId: 81, staffName: 'Gokogoko' });
  await assert.rejects(controller.getOne(82, user), { status: 403 });
});
