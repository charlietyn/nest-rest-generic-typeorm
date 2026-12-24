import { ForbiddenException, Injectable, SetMetadata, UnauthorizedException } from '@nestjs/common';
import type { CanActivate, ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { rolesOfUser } from '../core/index';

export const ROLES_KEY = 'rgc:roles';

/** Roles allowed to use a handler or controller; any of them is enough. Needs `RolesGuard`. */
export const Roles = (...roles: string[]): MethodDecorator & ClassDecorator => SetMetadata(ROLES_KEY, roles);

/** Reads `request.user`, which the authentication guard must have set. `is_superuser` passes every check. */
@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const required = this.reflector.getAllAndOverride<string[] | undefined>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!required?.length) return true;
    const { user } = context.switchToHttp().getRequest<{ user?: { is_superuser?: unknown } }>();
    if (!user) throw new UnauthorizedException('Authentication required.');
    if (user.is_superuser === true) return true;
    const roles = rolesOfUser(user);
    if (required.some((role) => roles.includes(role))) return true;
    throw new ForbiddenException(`Insufficient role. Required one of: ${required.join(', ')}.`);
  }
}
