import { ForbiddenException, Logger } from '@nestjs/common';
import { getRoleId, isLegacyTravelExpertUser, SystemRole } from './constants/system-role.constants';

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

// A converted Travel Expert can retain an old agentId. Ordinary agency staff
// retain their employer's wallet scope even when assigned to a shared plan.
export function bookingWalletScope(user: any, planId: number): number | null {
  const role = getRoleId(user);
  const userId = Number(user?.userId);
  const agentId = Number(user?.agentId ?? user?.agent_id ?? 0);
  if (!Number.isSafeInteger(userId) || userId <= 0) denyBooking(userId, planId, 'missing actor');
  if (role === SystemRole.ADMIN || role === SystemRole.ACCOUNTS) return null;
  if (Number(user?.staffId ?? user?.staff_id) > 0) {
    if (role === SystemRole.TRAVEL_EXPERT || isLegacyTravelExpertUser(user)) return null;
    if (role === SystemRole.STAFF) return agentId === 0 ? null : requireOwner(agentId, agentId, userId, planId);
  }
  if (role === SystemRole.AGENT || role === SystemRole.VEHICLE_AGENT) {
    return requireOwner(agentId, agentId, userId, planId);
  }
  denyBooking(userId, planId, 'role cannot spend');
}

export function authorizeWalletActor(user: any, owner: number, planId: number) {
  const scope = bookingWalletScope(user, planId);
  const userId = Number(user.userId);
  requireOwner(owner, scope ?? owner, userId, planId);
  return userId;
}
