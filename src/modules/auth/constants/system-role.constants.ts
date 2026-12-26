/**
 * Role IDs shared by authentication and authorization code.
 *
 * Role 7 is already used by the legacy sales/menu tables. Role 9 is the
 * first unused numeric role in the current database and is reserved for the
 * restricted vehicle-only agent account.
 */
export const SystemRole = {
  ADMIN: 1,
  VENDOR: 2,
  STAFF: 3,
  AGENT: 4,
  GUIDE: 5,
  ACCOUNTS: 6,
  TRAVEL_EXPERT: 8,
  VEHICLE_AGENT: 9,
  HOTEL_ADMIN: 10,
  // Built-in Staff option, outside the auto-incremented legacy role catalog.
  OPERATION: -11,
} as const;

/** Permission roles stored in the legacy dvi_rolemenu catalog. */
export const LegacyPermissionRole = {
  TRAVEL_EXPERT: 3,
  STAFF: 8,
} as const;

export type SystemRoleId =
  (typeof SystemRole)[keyof typeof SystemRole];

/*
 * Roles available from Admin → Agent →
 * Change Role.
 *
 * ADMIN is deliberately excluded.
 *
 * AGENT remains available because an account
 * that was previously changed to another role
 * may later be changed back to Agent.
 */
export const AGENT_ROLE_CHANGE_TARGETS = [
  SystemRole.VENDOR,
  SystemRole.STAFF,
  SystemRole.AGENT,
  SystemRole.GUIDE,
  SystemRole.ACCOUNTS,
  SystemRole.TRAVEL_EXPERT,
  SystemRole.VEHICLE_AGENT,
  SystemRole.HOTEL_ADMIN,
] as const;

export function isAgentRoleChangeTarget(
  roleId: number,
): boolean {
  return (
    AGENT_ROLE_CHANGE_TARGETS as readonly number[]
  ).includes(Number(roleId));
}

export function getRoleId(user: any): number {
  return (
    Number(
      user?.roleID ??
        user?.roleId ??
        user?.role ??
        0,
    ) || 0
  );
}

export function isLegacyTravelExpertUser(user: any): boolean {
  return (
    getRoleId(user) === SystemRole.STAFF &&
    Number(user?.permissionRoleId ?? 0) ===
      LegacyPermissionRole.TRAVEL_EXPERT &&
    Number(user?.staffId ?? user?.staff_id ?? 0) > 0
  );
}

export function canQuickOnboardAgent(user: any): boolean {
  const roleId = getRoleId(user);

  return (
    roleId === SystemRole.ADMIN ||
    roleId === SystemRole.OPERATION ||
    roleId === SystemRole.TRAVEL_EXPERT ||
    isLegacyTravelExpertUser(user)
  );
}

export function isVehicleAgentUser(
  user: any,
): boolean {
  return (
    getRoleId(user) ===
    SystemRole.VEHICLE_AGENT
  );
}

