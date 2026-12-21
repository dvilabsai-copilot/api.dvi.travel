// FILE: src/auth/roles.guard.ts
import {
  CanActivate,
  ExecutionContext,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { OPERATION_ACCESS_KEY, ROLES_KEY, Role } from './roles.decorator';
import { GqlExecutionContext } from '@nestjs/graphql';
import { getRoleId, SystemRole } from '../modules/auth/constants/system-role.constants';
import { canOperationAccessApi } from './operation-api-access';

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private reflector: Reflector) {}

  private getRequest(context: ExecutionContext) {
    if (context.getType<string>() === 'graphql') {
      const gqlCtx = GqlExecutionContext.create(context);
      return gqlCtx.getContext().req;
    }

    return context.switchToHttp().getRequest();
  }

  canActivate(context: ExecutionContext): boolean {
    const request = this.getRequest(context);
    const user = request?.user;
    const targets = [context.getHandler(), context.getClass()];

    if (getRoleId(user) === SystemRole.OPERATION) {
      return this.reflector.getAllAndOverride<boolean>(OPERATION_ACCESS_KEY, targets) === true ||
        (context.getType<string>() === 'http' && canOperationAccessApi(
          String(request?.method ?? ''),
          String(request?.path ?? request?.originalUrl ?? ''),
        ));
    }

    const requiredRoles =
      this.reflector.getAllAndOverride<Role[]>(ROLES_KEY, targets);

    if (!requiredRoles || requiredRoles.length === 0) {
      return true;
    }

    if (!user || !user.role) {
      return false;
    }

    return requiredRoles.includes(user.role);
  }
}
