// FILE: src/auth/roles.decorator.ts
import { SetMetadata } from '@nestjs/common';

export enum Role {
  ADMIN = 'ADMIN',
  USER = 'USER',
}

export const ROLES_KEY = 'roles';
export const Roles = (...roles: Role[]) => SetMetadata(ROLES_KEY, roles);

export const OPERATION_ACCESS_KEY = 'operationAccess';
export const AllowOperation = () => SetMetadata(OPERATION_ACCESS_KEY, true);
