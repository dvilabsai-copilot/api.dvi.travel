import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Reflector } from '@nestjs/core';
import { JwtStrategy } from '../../src/auth/jwt.strategy';
import { RolesGuard } from '../../src/auth/roles.guard';
import { SystemRole } from '../../src/modules/auth/constants/system-role.constants';
import { ItineraryAccessService } from '../../src/modules/itineraries/services/itinerary-access.service';

const payload = {
  sub: '42', role: SystemRole.OPERATION, roleID: SystemRole.OPERATION,
  staffId: 7, staffLoginVersion: 2,
};

function operationStrategy(overrides: Record<string, unknown> = {}) {
  const user = {
    staff_id: 7, agent_id: 0, roleID: SystemRole.OPERATION,
    status: 1, userbanned: 0, deleted: 0, login_session_version: 2,
    ...overrides,
  };
  return new JwtStrategy({ dvi_users: { findUnique: async () => user } } as any);
}

test('an active Operation session can allocate transport but cannot call staff APIs', async () => {
  const user = await operationStrategy().validate(payload);
  const guard = new RolesGuard(new Reflector());
  const context = (method: string, path: string) => ({
    getType: () => 'http',
    getHandler: () => function handler() {},
    getClass: () => class Controller {},
    switchToHttp: () => ({ getRequest: () => ({ user, method, path }) }),
  }) as any;
  assert.equal(guard.canActivate(context('POST', '/api/v1/vehicle-availability/assign-vehicle')), true);
  assert.equal(guard.canActivate(context('POST', '/api/v1/itineraries')), true);
  assert.equal(guard.canActivate(context('POST', '/api/v1/hotspots/form')), true);
  assert.equal(guard.canActivate(context('GET', '/api/v1/activities')), true);
  assert.equal(guard.canActivate(context('GET', '/api/v1/locations')), true);
  assert.equal(guard.canActivate(context('GET', '/api/v1/vehicle-types')), true);
  assert.equal(guard.canActivate(context('POST', '/api/v1/staff')), false);
  assert.equal(guard.canActivate(context('POST', '/api/v1/hotels/sync/all')), false);
});

test('disabled or changed Operation sessions are rejected', async () => {
  await assert.rejects(operationStrategy({ status: 0 }).validate(payload), /no longer active/);
  await assert.rejects(operationStrategy({ roleID: 2 }).validate(payload), /no longer active/);
  await assert.rejects(operationStrategy({ login_session_version: 3 }).validate(payload), /no longer active/);
});

test('Operation can reopen its draft and confirmed itineraries', async () => {
  let quotationStatus = 0;
  const access = new ItineraryAccessService({
    dvi_itinerary_plan_details: {
      findUnique: async () => ({
        itinerary_plan_ID: 42, agent_id: 7, staff_id: 0,
        quotation_status: quotationStatus, itinerary_preference: 3,
      }),
    },
  } as any);
  const viewer = { roleID: SystemRole.OPERATION, staffId: 9 };
  assert.equal((await access.getPlanAccessDecision(42, viewer)).allowed, true);
  quotationStatus = 1;
  assert.equal((await access.getPlanAccessDecision(42, viewer)).allowed, true);
});
