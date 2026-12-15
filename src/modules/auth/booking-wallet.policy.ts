import { ForbiddenException, Logger } from '@nestjs/common';
import { getRoleId, SystemRole } from './constants/system-role.constants';

const logger = new Logger('BookingWallet');

export function denyBooking(userId: number, planId: number, reason: string): never {
  logger.warn({ event: 'booking_wallet_denied', userId, planId, reason });
  throw new ForbiddenException('Booking wallet ownership could not be verified. Refresh and check the selected agent.');
}

export function requireOwner(owner: unknown, selected: unknown, userId: number, planId: number): number {
  const id = Number(owner);
  if (!Number.isSafeInteger(userId) || userId <= 0 || !Number.isSafeInteger(id) || id <= 0 || id !== Number(selected)) {
    denyBooking(userId, planId, 'owner mismatch or missing actor');
  }
  return id;
}

// Plan permissions are checked separately. Converted experts can retain an old agentId.
export function authorizeWalletActor(user: any, owner: number, planId: number) {
  const role = getRoleId(user);
  const userId = Number(user?.userId);
  const delegated = role === SystemRole.ADMIN || role === SystemRole.ACCOUNTS ||
    ((role === SystemRole.STAFF || role === SystemRole.TRAVEL_EXPERT) && Number(user?.staffId ?? user?.staff_id) > 0);
  if (!delegated && role !== SystemRole.AGENT && role !== SystemRole.VEHICLE_AGENT) {
    denyBooking(userId, planId, 'role cannot spend');
  }
  requireOwner(owner, delegated ? owner : user?.agentId ?? user?.agent_id, userId, planId);
  return userId;
}
